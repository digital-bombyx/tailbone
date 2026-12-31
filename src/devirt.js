// --vm: снятие виртуализации специализацией интерпретатора (первая проекция Футамуры).
// Байткод известен, поэтому выполняем интерпретатор символьно: чтение опкодов, счётчик команд и
// указатель стека вычисляются сразу, а операции над данными программы остаются кодом.
// Повторные точки входа дают граф блоков, из которого structure.js собирает if/while.
// Чего не понимаем — честно бросаем Fail и оставляем код как был.
import { parseCode, traverse, print, sourceOf, closure, depsSource, toLiteral, t } from './ast.js';
import { Sandbox } from './sandbox.js';
import { dispatcher, structure } from './structure.js';
import { binop } from './unflatten.js';

const NOSELF = 'неизвестно, у какого объекта вызывается интерпретатор';
const TANGLED = 'граф переходов не сводится к if/while';
class Fail extends Error {}
class Restart extends Error {}                    // узнали о интерпретаторе новое — начинаем заново
class Enter extends Error { constructor(f, self, args, discard) { super('enter'); Object.assign(this, { f, self, args, discard }); } }
class VmThrow extends Error { constructor(value) { super('throw'); this.value = value; } }   // исключение внутри интерпретатора
const NEXT = { type: 'next' };
class Fork extends Error { constructor(cond) { super('fork'); this.cond = cond; } }
const fail = m => { throw new Fail(m); };
const MAX_STR = 1e6;

// --- значения: c — известное, s — выражение, a/o — массив/объект интерпретатора, f — его функция ---
const C = v => ({ k: 'c', v });
const UNDEF = C(undefined);
const S = e => ({ k: 's', e });
const DEAD = { k: 'dead' };
const LOST = { k: 'dead', lost: true };           // замыкание не может полагаться на это значение
const D = v => { while (v && v.fwd) v = v.fwd; return v; };
const isC = v => v.k === 'c';
const size = e => { let n = 0; t.traverseFast(e, () => { n++; }); return n; };
const refs = (e, f) => { if (e) t.traverseFast(e, n => { if (t.isIdentifier(n)) f(n.name); }); };

const STR = new Set(['charCodeAt', 'charAt', 'codePointAt', 'split', 'slice', 'substring', 'substr', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trim', 'concat', 'toString', 'at']);
const NUM = new Set(['toString', 'toFixed', 'valueOf']);
const MATH = new Set(['floor', 'ceil', 'round', 'abs', 'min', 'max', 'pow', 'sqrt', 'trunc', 'sign', 'imul', 'log2', 'log10', 'clz32', 'fround']);

class Machine {
  // spec: { main, shape, entry() -> {f, self, args}, lookup(name) -> value|null, fresh(base) -> имя, keepConst }
  // parent — машина, внутри которой байткод создал функцию: знания об интерпретаторе у них общие.
  constructor(spec, parent) {
    if (parent) for (const k of ['main', 'shape', 'lookup', 'fresh', 'keepConst', 'shadowed', 'unstable', 'frozen', 'exclusive', 'info', 'sites', 'pcNames', 'outer', 'deadline', 'cache', 'assigned', 'listings']) this[k] = parent[k];
    else {
      this.info = { stacky: new Set(), computed: new Set(), mutable: new Set(), early: new Set(), live: new Set(), general: new Set(), real: new Set(), control: new Set(), code: new Set() };
      this.sites = new Map();
      this.pcNames = new Set();
      this.outer = { outer: true, vars: new Map() };
      this.deadline = Date.now() + 15000;
      this.cache = new Map();
      this.listings = new Map();
    }
    Object.assign(this, spec);
    this.parent = parent;
    this.level = parent ? parent.level + 1 : 0;
    this.slotNames = new Map();
    this.slotSite = new Map();
    this.defs = new Map();                          // откуда взялось значение переменной
  }

  site(node) { if (!this.sites.has(node)) this.sites.set(node, this.sites.size); return this.sites.get(node); }
  slot(path) {
    if (!this.slotNames.has(path)) this.slotNames.set(path, this.fresh(path.replace(/[^\w$]+/g, '_').replace(/^_+|_+$/g, '') || 'v'));
    return this.slotNames.get(path);
  }

  // --- эмиссия ---
  temp(e, base = 't') {
    const c = this.cx;
    const name = c.ni < c.names.length ? c.names[c.ni] : (c.names.push(this.fresh(base)), c.names.at(-1));
    c.ni++;
    this.define(name, e);
    this.put(t.variableDeclaration('const', [t.variableDeclarator(t.identifier(name), e)]));
    return S(t.identifier(name));
  }
  define(name, e) { if (!this.defs.has(name)) this.defs.set(name, []); const l = this.defs.get(name); if (l.length < 20 && !l.includes(e)) l.push(e); }
  put(s) {
    const c = this.cx;
    if (c.pure) fail('побочный эффект там, где нужно известное значение');
    if (this.tryDepth > 0 && canThrow(s)) {
      const i = c.emits.length;
      if (c.throws?.has(i)) throw new VmThrow(S(t.identifier(c.throws.get(i))));
      c.marks?.push({ i, di: c.di, ni: c.ni });
    }
    c.emits.push(s);
  }
  sym(e) { return size(e) > 40 && !this.cx.pure ? this.temp(e) : S(e); }
  decide(v) {
    v = D(v);
    if (isC(v)) return !!v.v;
    if (v.k !== 's') return true;
    const c = this.cx;
    if (c.di < c.decisions.length) return c.decisions[c.di++];
    throw new Fork(v.e);
  }

  // значение -> выражение остаточной программы
  E(v) {
    v = D(v);
    if (v.k === 'c') return toLiteral(v.v) ?? fail('непереносимая константа');
    if (v.k === 's') return t.cloneNode(v.e, true);
    if (v.k === 'dead') return t.unaryExpression('void', t.numericLiteral(0));
    if (v.k === 'f') { if (v.env.outer && v.name) return t.identifier(v.name); return this.E(this.closure(v)); }
    if (v.k === 'm') fail('метод структуры интерпретатора уходит наружу');
    if (v.ro && v.name) return t.identifier(v.name);
    return this.E(this.materialise(v));
  }
  literal(v, seen = new Set()) {
    v = D(v);
    if (v.k !== 'a' && v.k !== 'o') return this.E(v);
    if (v.ro && v.name) return t.identifier(v.name);
    if (seen.has(v)) fail('циклическая структура данных');
    if (v.methods) fail('объект интерпретатора уходит наружу');
    if (v.open) { if (this.info.real.has(v.site)) this.stale('наружу уходит массив регистров интерпретатора'); this.info.real.add(v.site); throw new Restart(); }      // это хранилище сразу создаём настоящим
    seen.add(v);
    // на вложенное изменяемое хранилище может ссылаться кто-то ещё — у него тоже должно быть одно место
    const inner = x => { x = D(x); if ((x.k !== 'a' && x.k !== 'o') || x.ro) return this.literal(x, seen); const s = this.temp(this.literal(x, seen), 'obj'); x.fwd = s; return this.E(s); };
    const e = v.k === 'a' ? t.arrayExpression(Array.from(v.items, x => x ? inner(x) : null))
      : t.objectExpression([...v.props].map(([k, x]) => t.objectProperty(t.isValidIdentifier(k) && k !== '__proto__' ? t.identifier(k) : t.stringLiteral(k), inner(x), k === '__proto__')));
    seen.delete(v);
    return e;
  }
  // массив/объект становится обычным значением программы; все ссылки на него следуют за fwd
  materialise(v) {
    if (v.ro) return S(this.literal(v));
    const e = this.literal(v);
    const s = this.temp(e, 'obj');
    v.fwd = s;
    return s;
  }

  fresh0(v) { return this.info.real.has(v.site) && !this.cx.pure ? this.materialise(v) : v; }

  // --- окружения ---
  env(parent) { return { vars: new Map(), parent }; }
  find(env, name) {
    for (let e = env; e; e = e.parent) {
      if (e.vars.has(name)) return e;
      if (e.outer) { const v = this.lookup(name); if (v) { e.vars.set(name, v); return e; } }
    }
    return null;
  }
  getVar(env, name) {
    if (name === 'undefined') return UNDEF;
    const e = this.find(env, name);
    if (!e) {
      if (name === 'NaN' || name === 'Infinity') return C(name === 'NaN' ? NaN : Infinity);
      return this.unstable(name) ? this.temp(t.identifier(name)) : S(t.identifier(name));
    }
    const v = e.vars.get(name);
    if (v === DEAD) { this.info.live.add(name); throw new Restart(); }
    if (v === LOST) fail(`функция из байткода читает изменяемую переменную ${name}`);
    return D(v);
  }
  setVar(env, name, v) {
    const e = this.find(env, name);
    if (!e || e.outer) { if (this.frozen?.(name)) fail('интерпретатор меняет внешнюю константу'); this.put(t.expressionStatement(t.assignmentExpression('=', t.identifier(name), this.E(v)))); return; }
    e.vars.set(name, v);
  }
  hoist(fnNode, env) {
    const visit = (n, top) => {
      if (!n) return;
      if (t.isVariableDeclaration(n) && n.kind === 'var') for (const d of n.declarations) for (const k of Object.keys(t.getBindingIdentifiers(d.id))) if (!env.vars.has(k)) env.vars.set(k, UNDEF);
      if (t.isFunctionDeclaration(n)) { if (top) env.vars.set(n.id.name, { k: 'f', node: n, env }); return; }
      if (t.isFunction(n) || t.isExpression(n) || t.isClass(n)) return;
      for (const k of t.VISITOR_KEYS[n.type] ?? []) for (const c of [].concat(n[k] ?? [])) visit(c, n === fnNode.body);
    };
    visit(fnNode.body, false);
  }
  block(list, env) {
    const e = this.env(env);
    for (const s of list) {
      if (t.isFunctionDeclaration(s)) e.vars.set(s.id.name, { k: 'f', node: s, env: e });
      if (t.isClassDeclaration(s)) e.vars.set(s.id.name, this.classOf(s, e));
    }
    return e;
  }
  bind(pat, v, env, declare) {
    if (t.isIdentifier(pat)) { declare ? env.vars.set(pat.name, v) : this.setVar(env, pat.name, v); return; }
    if (t.isMemberExpression(pat)) { this.setMember(pat, v, env); return; }
    if (t.isAssignmentPattern(pat)) { v = D(v); if (v.k === 's') fail('значение по умолчанию для неизвестного'); this.bind(pat.left, isC(v) && v.v === undefined ? this.ev(pat.right, env) : v, env, declare); return; }
    if (t.isArrayPattern(pat)) {
      v = D(v);
      if (v.k !== 'a') fail('деструктуризация неизвестного массива');
      pat.elements.forEach((p, i) => { if (p) this.bind(t.isRestElement(p) ? p.argument : p, t.isRestElement(p) ? { k: 'a', items: v.items.slice(i), site: this.site(p) } : this.getIndex(v, i), env, declare); });
      return;
    }
    if (t.isObjectPattern(pat)) {
      for (const p of pat.properties) { if (t.isRestElement(p) || p.computed) fail('сложная деструктуризация'); this.bind(p.value, this.getProp(v, C(p.key.name ?? p.key.value), p), env, declare); }
      return;
    }
    fail('присваивание вида ' + pat.type);
  }

  // --- операторы ---
  step() {
    // цикл идёт, а чтения «по счётчику команд» всё нет — это обычная функция, а не интерпретатор
    if ((this.steps & 255) === 0 && !this.pcNames.size && Date.now() > this.root().entered + 300) fail('байткод не найден');
    if (++this.steps > 3e7 || ((this.steps & 4095) === 0 && Date.now() > this.deadline)) fail('слишком долгое вычисление');
  }
  list(list, env) { for (const s of list) { const r = this.ex(s, env); if (r) return r; } return null; }
  ex(s, env) {
    this.step();
    switch (s.type) {
      case 'ExpressionStatement': this.ev(s.expression, env, true); return null;
      case 'VariableDeclaration':
        for (const d of s.declarations) {
          if (s.kind === 'var') { if (d.init) this.bind(d.id, this.named(d, env), env, false); } else this.bind(d.id, d.init ? this.named(d, env) : UNDEF, env, true);
        }
        return null;
      case 'ClassDeclaration': if (!env.vars.has(s.id.name)) env.vars.set(s.id.name, this.classOf(s, env)); return null;
      case 'FunctionDeclaration': case 'EmptyStatement': case 'DebuggerStatement': return null;
      case 'BlockStatement': return this.list(s.body, this.block(s.body, env));
      case 'IfStatement': return this.decide(this.ev(s.test, env)) ? this.ex(s.consequent, env) : s.alternate ? this.ex(s.alternate, env) : null;
      case 'ReturnStatement': if (this.frameTail && t.isCallExpression(s.argument)) this.tailNode = s.argument;
        return { type: 'return', value: s.argument ? this.ev(s.argument, env) : UNDEF };
      case 'ThrowStatement': return { type: 'throw', value: this.ev(s.argument, env) };
      case 'BreakStatement': return { type: 'break', label: s.label?.name };
      case 'ContinueStatement': return { type: 'continue', label: s.label?.name };
      case 'LabeledStatement': { const r = this.loop(s.body, env, s.label.name) ?? null; return r?.type === 'break' && r.label === s.label.name ? null : r; }
      case 'SwitchStatement': return this.switch(s, env);
      case 'WhileStatement': case 'DoWhileStatement': case 'ForStatement': return this.loop(s, env);
      case 'TryStatement': return this.guard(s, env, () => this.ex(s.block, env));
      default: return fail('оператор ' + s.type);
    }
  }
  // try интерпретатора: run выполняет защищённую часть, исключение приходит как VmThrow или { type: 'throw' }
  guard(s, env, run) {
    const depth = this.depth, tail = this.frameTail;
    let r;
    this.tryDepth++; this.frameTail = false;
    try { r = run(); } catch (e) { if (!(e instanceof VmThrow)) throw e; this.depth = depth; r = { type: 'throw', value: e.value }; } finally { this.tryDepth--; this.frameTail = tail; }
    if (r === NEXT) return r;
    if (r?.type === 'throw' && s.handler) {
      const e = this.env(env);
      if (s.handler.param) this.bind(s.handler.param, r.value, e, true);
      const go = () => this.ex(s.handler.body, e);
      if (!s.finalizer) return go();
      try { r = go(); } catch (x) { if (!(x instanceof VmThrow)) throw x; r = { type: 'throw', value: x.value }; }
    }
    return (s.finalizer && this.ex(s.finalizer, env)) || r;
  }
  named(d, env) { return this.ev(d.init, env); }
  loop(s, env, label) {
    if (!t.isLoop(s)) return this.ex(s, env);
    if (t.isForInStatement(s) || t.isForOfStatement(s)) fail('for-in/of внутри обработчика');
    const e = this.env(env);
    if (s.init) t.isVariableDeclaration(s.init) ? this.ex(s.init, e) : this.ev(s.init, e, true);
    for (let first = true; ; first = false) {
      this.step();
      if (!(first && t.isDoWhileStatement(s)) && s.test && !this.decideInner(this.ev(s.test, e))) return null;
      const r = this.ex(s.body, e);
      if (r) {
        const mine = !r.label || r.label === label;
        if (r.type === 'break' && mine) return null;
        if (!(r.type === 'continue' && mine)) return r;
      }
      if (s.update) this.ev(s.update, e, true);
    }
  }
  decideInner(v) { if (D(v).k === 's' && ++this.cx.innerForks > 64) fail('цикл обработчика зависит от неизвестных данных'); return this.decide(v); }
  switch(s, env) {
    const d = this.ev(s.discriminant, env), e = this.block(s.cases.flatMap(c => c.consequent), env);
    let i = -1;
    for (let j = 0; j < s.cases.length && i < 0; j++) if (s.cases[j].test && this.decide(this.bin('===', d, this.ev(s.cases[j].test, env)))) i = j;
    if (i < 0) i = s.cases.findIndex(c => !c.test);
    if (i < 0) return null;
    for (; i < s.cases.length; i++) {
      const r = this.list(s.cases[i].consequent, e);
      if (r) return r.type === 'break' && !r.label ? null : r;
    }
    return null;
  }

  // --- выражения ---
  ev(n, env, drop = false) {
    this.step();
    switch (n.type) {
      case 'NumericLiteral': case 'StringLiteral': case 'BooleanLiteral': return C(n.value);
      case 'NullLiteral': return C(null);
      case 'RegExpLiteral': return S(n);
      case 'ParenthesizedExpression': return this.ev(n.expression, env, drop);
      case 'Identifier': return this.getVar(env, n.name);
      case 'ThisExpression': { const e = this.find(env, 'this'); return e ? D(e.vars.get('this')) : fail('this'); }
      case 'TemplateLiteral': {
        let v = C(n.quasis[0].value.cooked);
        n.expressions.forEach((x, i) => { v = this.bin('+', this.bin('+', v, this.ev(x, env)), C(n.quasis[i + 1].value.cooked)); });
        return v;
      }
      case 'ArrayExpression': {
        const items = [];
        for (const x of n.elements) {
          if (!x) items.length++;
          else if (t.isSpreadElement(x)) { const a = this.ev(x.argument, env); if (a.k !== 'a') fail('развёртка неизвестного массива'); this.needShape(a); for (const y of a.items) items.push(y ?? UNDEF); } else items.push(this.ev(x, env));
        }
        return this.fresh0({ k: 'a', items, site: this.site(n) });
      }
      case 'ObjectExpression': {
        const o = { k: 'o', props: new Map(), site: this.site(n) };
        for (const p of n.properties) {
          if (t.isObjectMethod(p) && p.kind === 'method' && !p.computed) { o.props.set(String(p.key.name ?? p.key.value), { k: 'f', node: p, env }); continue; }
          if (!t.isObjectProperty(p)) fail('сложный литерал объекта');
          const k = p.computed ? D(this.ev(p.key, env)) : C(p.key.name ?? p.key.value);
          if (!isC(k)) fail('неизвестный ключ объекта');
          o.props.set(String(k.v), this.ev(p.value, env));
        }
        return this.fresh0(o);
      }
      case 'FunctionExpression': case 'ArrowFunctionExpression':
        if (n.async || n.generator) fail('async/generator');
        return { k: 'f', node: n, env };
      case 'SequenceExpression': { let v = UNDEF; n.expressions.forEach((x, i) => { v = this.ev(x, env, drop || i < n.expressions.length - 1); }); return v; }
      case 'UnaryExpression': return this.unary(n, env);
      case 'UpdateExpression': {
        const old = this.read(n.argument, env);
        const num = isC(old.v) ? C(+old.v.v) : drop ? old.v : S(t.unaryExpression('+', this.E(old.v)));
        const nv = isC(num) ? C(num.v + (n.operator === '++' ? 1 : -1)) : this.bin(n.operator === '++' ? '+' : '-', S(t.unaryExpression('+', this.E(old.v))), C(1));
        old.set(nv);
        return n.prefix ? nv : num;
      }
      case 'BinaryExpression': return this.bin(n.operator, this.ev(n.left, env), this.ev(n.right, env));
      case 'LogicalExpression': {
        const a = D(this.ev(n.left, env));
        if (n.operator === '??') { if (a.k === 's') fail('?? с неизвестным'); return isC(a) && a.v == null ? this.ev(n.right, env) : a; }
        if (a.k === 's') {
          const r = n.right;
          if (t.isIdentifier(r) || (t.isLiteral(r) && !t.isTemplateLiteral(r))) { const b = D(this.ev(r, env)); if (b.k === 's' || b.k === 'c') return this.sym(t.logicalExpression(n.operator, this.E(a), this.E(b))); }
        }
        return this.decide(a) === (n.operator === '&&') ? this.ev(n.right, env) : a;
      }
      case 'ConditionalExpression': return this.decide(this.ev(n.test, env)) ? this.ev(n.consequent, env) : this.ev(n.alternate, env);
      case 'AssignmentExpression': {
        if (n.operator === '=') {
          if (t.isMemberExpression(n.left)) { const r = this.ref(n.left, env), v = this.ev(n.right, env); r.set(v); return D(v); }
          const v = this.ev(n.right, env); this.bind(n.left, v, env, false); return D(v);
        }
        const op = n.operator.slice(0, -1);
        if (/^(&&|\|\||\?\?)$/.test(op)) fail('логическое присваивание');
        const old = this.read(n.left, env), v = this.bin(op, old.v, this.ev(n.right, env));
        old.set(v);
        return v;
      }
      case 'MemberExpression': { const r = this.ref(n, env); return r.get(); }
      case 'CallExpression': return this.call(n, env, drop);
      case 'NewExpression': return this.construct(n, env);
      default: return fail('выражение ' + n.type);
    }
  }
  read(target, env) {
    if (t.isIdentifier(target)) return { v: this.getVar(env, target.name), set: v => this.setVar(env, target.name, v) };
    const r = this.ref(target, env);
    return { v: D(r.get()), set: r.set };
  }
  unary(n, env) {
    if (n.operator === 'typeof') {
      if (t.isIdentifier(n.argument) && !this.find(env, n.argument.name) && n.argument.name !== 'undefined') return S(t.unaryExpression('typeof', t.identifier(n.argument.name)));
      const v = D(this.ev(n.argument, env));
      return isC(v) ? C(typeof v.v) : v.k === 's' ? S(t.unaryExpression('typeof', this.E(v))) : C(v.k === 'f' ? 'function' : 'object');
    }
    if (n.operator === 'delete') {
      if (!t.isMemberExpression(n.argument)) fail('delete');
      const o = D(this.ev(n.argument.object, env)), k = this.keyOf(n.argument, env);
      if (o.k !== 's') fail('delete из структуры интерпретатора');
      return this.temp(t.unaryExpression('delete', this.memberExpr(o, k)));
    }
    const v = D(this.ev(n.argument, env));
    if (n.operator === 'void') return UNDEF;
    if (n.operator === '!') return v.k === 's' ? S(t.unaryExpression('!', this.E(v))) : C(isC(v) ? !v.v : false);
    if (isC(v)) return C(n.operator === '-' ? -v.v : n.operator === '+' ? +v.v : ~v.v);
    return this.sym(t.unaryExpression(n.operator, this.E(v)));
  }
  bin(op, a, b) {
    a = D(a); b = D(b);
    if (isC(a) && isC(b) && !['in', 'instanceof'].includes(op)) {
      if (op === '+' && (typeof a.v === 'string' || typeof b.v === 'string') && String(a.v).length + String(b.v).length > MAX_STR) fail('слишком длинная строка');
      const r = binop(op, a.v, b.v);
      if (typeof r === 'symbol') fail('оператор ' + op);
      return C(r);
    }
    const eq = /^[!=]==?$/.test(op), stat = v => v.k === 'a' || v.k === 'o' || v.k === 'f';
    if (eq && (stat(a) || stat(b)) && a.k !== 's' && b.k !== 's') return C((a === b) === (op[0] === '='));
    if (op === 'in' && isC(a) && b.k === 'o' && !b.open) { this.needShape(b); return C(b.props.has(String(a.v))); }
    return this.sym(t.binaryExpression(op, this.E(a), this.E(b)));
  }

  // --- свойства ---
  keyOf(n, env) { if (t.isPrivateName(n.property)) return C('#' + n.property.id.name); return n.computed ? D(this.ev(n.property, env)) : C(n.property.name); }
  memberExpr(o, k) {
    const e = this.E(o);
    if (isC(k) && typeof k.v === 'string' && t.isValidIdentifier(k.v, false)) return t.memberExpression(e, t.identifier(k.v));
    return t.memberExpression(e, this.E(k), true);
  }
  needShape(v) { if (v.open) { this.info.stacky.add(v.site); throw new Restart(); } }
  // Вложенная машина могла узнать об интерпретаторе новое после того, как начали мы: тогда не отказ, а новый заход.
  known() { let n = 0; for (const s of Object.values(this.info)) n += s.size; return n; }
  stale(msg) { if (this.known() > this.knew) throw new Restart(); return fail(msg); }
  own(v) {                                           // перед изменением
    if (!v.ro && !v.fixed) return;
    if (v.name && !this.exclusive?.(v.name)) fail('байткод или таблица меняется во время работы');
    const known = this.prologue ? this.info.early : this.info.mutable;
    if (this.info.mutable.has(v.site)) this.stale('не удалось отследить изменение таблицы интерпретатора');
    (known.has(v.site) ? this.info.mutable : known).add(v.site);
    throw new Restart();
  }
  ref(n, env) {
    const o = D(this.ev(n.object, env)), k = this.keyOf(n, env);
    if (n.computed && o.k === 'o' && !t.isStringLiteral(n.property) && !this.info.computed.has(o.site) && !o.ro) { this.info.computed.add(o.site); throw new Restart(); }
    if (o.k === 'a' && (o.ro || this.info.code.has(o.site)) && isC(k) && typeof k.v === 'number' && n.computed) this.fetched(n.property, k.v, o);
    return { o, k, get: () => this.getProp(o, k, n), set: v => this.putProp(o, k, v) };
  }
  indexName(p) {
    if (t.isUpdateExpression(p) || t.isAssignmentExpression(p)) p = p.argument ?? p.left;
    return t.isIdentifier(p) ? p.name : t.isMemberExpression(p) && !p.computed ? (p.property.name ?? '#' + p.property.id?.name) : null;
  }
  isPc(p) { const n = p && this.indexName(p); return !!n && this.pcNames.has(n); }
  // запоминаем, какая переменная служит счётчиком команд, и какие байты прочитаны
  fetched(p, i, arr) {
    const name = this.indexName(p);
    if (name) { this.pcNames.add(name); if (arr.site !== undefined) this.info.code.add(arr.site); }
    const x = arr.items[i];
    this.cx.bytes?.push(x && isC(D(x)) ? D(x).v : '…');
  }
  getIndex(o, i) {
    const x = o.items[i];
    if (x) return D(x);
    return o.open && Number.isInteger(i) && i >= 0 ? S(t.identifier(this.slot(`${o.base}_${i}`))) : UNDEF;
  }
  getProp(o, k, node) {
    o = D(o);
    if (o.k === 's') return this.temp(this.memberExpr(o, k));
    if (!isC(k)) {
      if (o.ro && o.name && !this.isPc(node?.property) && !(o.k === 'a' ? o.items : [...o.props.values()]).some(x => x && D(x).k === 'f')) return this.temp(t.memberExpression(t.identifier(o.name), this.E(k), true));
      this.needControl(k.e);
    }
    if (o.k === 'a') {
      if (k.v === 'length') { this.needShape(o); return C(o.items.length); }
      const i = typeof k.v === 'string' && /^(0|[1-9]\d*)$/.test(k.v) ? +k.v : k.v;
      if (typeof i === 'number') return this.getIndex(o, i);
      return { k: 'm', o, name: k.v };
    }
    if (o.k === 'o') {
      const key = String(k.v), x = o.props.get(key);
      if (x === DEAD) { this.info.live.add(`${o.site}.${key}`); throw new Restart(); }
      if (x === LOST) fail(`функция из байткода читает изменяемое поле ${key}`);
      if (x) return D(x);
      if (o.methods?.has(key)) return o.methods.get(key);
      if (key in Object.prototype) return fail('метод Object.prototype');
      return o.open ? S(t.identifier(this.slot(`${o.base}_${key}`))) : UNDEF;
    }
    if (o.k === 'f') return ['call', 'apply'].includes(k.v) ? { k: 'm', o, name: k.v } : fail('свойство функции интерпретатора');
    if (o.k === 'm') return ['call', 'apply'].includes(k.v) ? { k: 'm', o, name: k.v } : fail('свойство метода');
    if (o.v === null || o.v === undefined) return this.temp(this.memberExpr(o, k));      // настоящий TypeError останется в программе
    if (typeof o.v === 'string') {
      if (k.v === 'length') return C(o.v.length);
      if (typeof k.v === 'number') { if (node?.computed && node.property) this.fetched(node.property, k.v, { items: [], ro: true }); return C(o.v[k.v]); }
    }
    if (!(k.v in Object(o.v))) return UNDEF;
    return { k: 'm', o, name: k.v };
  }
  putProp(o, k, v) {
    o = D(o);
    if (o.k === 's') { this.put(t.expressionStatement(t.assignmentExpression('=', this.memberExpr(o, k), this.E(v)))); return; }
    if (!isC(k)) this.needControl(k.e);
    if (o.k !== 'a' && o.k !== 'o') fail('запись свойства');
    this.own(o);
    if (o.k === 'a') {
      if (k.v === 'length') { this.needShape(o); const n = D(v); if (!isC(n)) this.needControl(n.e ?? fail('изменение длины')); if (!(n.v >= 0 && n.v <= 1e5)) fail('изменение длины'); o.items.length = n.v; return; }
      const i = +k.v;
      if (!Number.isInteger(i) || i < 0 || i > 1e6) fail('нецелый индекс массива');
      o.items[i] = v;
    } else o.props.set(String(k.v), v);
  }
  // Адрес или индекс оказался в данных программы (стек обработчиков, адреса возврата):
  // находим хранилище, откуда он пришёл, и дальше держим его содержимое известным.
  needControl(e) {
    let hit = false;
    const seen = new Set();
    const look = x => refs(x, n => {
      if (seen.has(n)) return;
      seen.add(n);
      const site = this.slotSite.get(n);
      if (site !== undefined && !this.info.control.has(site)) { this.info.control.add(site); hit = true; }
      for (const x of this.defs.get(n) ?? []) look(x);
    });
    look(e);
    if (hit) throw new Restart();
    return this.stale('адрес или индекс в структуре интерпретатора зависит от неизвестных данных');
  }
  setMember(n, v, env) { this.ref(n, env).set(v); }

  // --- вызовы ---
  args(list, env) {
    const out = [];
    for (const a of list) {
      if (!t.isSpreadElement(a)) { out.push(this.ev(a, env)); continue; }
      const v = this.ev(a.argument, env);
      if (v.k !== 'a') fail('развёртка неизвестного');
      this.needShape(v);
      for (const x of v.items) out.push(x ?? UNDEF);
    }
    return out;
  }
  invoke(f, self, args, tail = false) {
    const n = f.node;
    if (t.isClass(n)) fail('вызов класса без new');
    if (n === this.main) { if (tail) throw new Enter(f, self, args, this.discard); return this.inner(f, self, args); }
    if (n.async || n.generator) fail('async/generator');
    if (++this.depth > 200) fail('рекурсия интерпретатора');
    const env = this.env(f.env);
    if (!t.isArrowFunctionExpression(n)) { env.vars.set('this', self); env.vars.set('arguments', args.symbolic ?? { k: 'a', items: [...args], site: this.site(n) }); }
    if (t.isFunctionExpression(n) && n.id) env.vars.set(n.id.name, f);
    n.params.forEach((p, i) => this.bind(t.isRestElement(p) ? p.argument : p, t.isRestElement(p) ? { k: 'a', items: args.slice(i), site: this.site(p) } : args[i] ?? UNDEF, env, true));
    let r;
    const saved = [this.frameTail, this.discard];
    this.frameTail = tail; this.tailNode = null;
    if (!t.isBlockStatement(n.body)) { if (tail && t.isCallExpression(n.body)) this.tailNode = n.body; r = this.ev(n.body, env); } else {
      this.hoist(n, env);
      const list = n.body.body, last = list.at(-1), e = this.block(list, env);
      if (tail && t.isExpressionStatement(last) && t.isCallExpression(last.expression)) {      // ...; run();
        r = this.list(list.slice(0, -1), e);
        if (!r) { this.discard = true; this.tailNode = last.expression; this.ev(last.expression, e, true); }
      } else r = this.list(list, e);
      if (r?.type === 'throw') throw new VmThrow(r.value);
      r = r ? r.value : UNDEF;
    }
    [this.frameTail, this.discard] = saved;
    this.depth--;
    return D(r);
  }
  emitCall(callee, args) { return this.temp(t.callExpression(callee, args.map(a => this.E(a)))); }
  call(n, env) {
    if (n.optional) fail('?.');
    const tail = this.frameTail && this.tailNode === n;
    this.tailNode = null;
    const cn = n.callee;
    if (t.isMemberExpression(cn)) {
      const r = this.ref(cn, env);
      if (r.o.k === 's') {
        const args = this.args(n.arguments, env);
        const folded = this.fold(r.o.e, r.k, args, n);
        if (folded) return folded;
        // f.apply(obj, [a, b]) / f.call(obj, a, b)
        if (isC(r.k) && (r.k.v === 'apply' || r.k.v === 'call') && args.length) {
          const self = D(args[0]), list = r.k.v === 'call' ? args.slice(1) : args[1] ? D(args[1]) : { k: 'a', items: [] };
          const items = Array.isArray(list) ? list : list.k === 'a' ? (this.needShape(list), Array.from(list.items, x => x ?? UNDEF)) : null;
          if (items) {
            if (isC(self) && self.v == null) return this.emitCall(this.E(r.o), items);
            const m = this.methodOf(r.o.e, self);
            if (m) return this.emitCall(m, items);
            return this.temp(t.callExpression(t.memberExpression(this.E(r.o), t.identifier('call')), [this.E(self), ...items.map(x => this.E(x))]));
          }
        }
        return this.emitCall(this.memberExpr(r.o, r.k), args);
      }
      const f = r.get();
      const args = this.args(n.arguments, env);
      return this.apply(f, r.o, args, n, tail);
    }
    const f = D(this.ev(cn, env));
    return this.apply(f, UNDEF, this.args(n.arguments, env), n, tail);
  }
  // t1 = obj.log; t1.apply(obj, ...) -> obj.log(...), если между чтением и вызовом ничего не менялось
  methodOf(e, self) {
    if (!t.isIdentifier(e) || self.k !== 's') return null;
    const em = this.cx.emits;
    for (let i = em.length - 1; i >= 0; i--) {
      const d = t.isVariableDeclaration(em[i]) ? em[i].declarations[0] : null;
      if (!d || !t.isMemberExpression(d.init)) return null;
      if (d.id.name === e.name) return t.isNodesEquivalent(d.init.object, self.e) ? t.cloneNode(d.init, true) : null;
    }
    return null;
  }
  apply(f, self, args, node, tail = false) {
    f = D(f);
    if (f.k === 'f') return this.invoke(f, self, args, tail);
    if (f.k === 'm') return this.method(f, args, node, tail);
    if (f.k === 's') { const g = t.isIdentifier(f.e) ? this.fold(null, C(f.e.name), args, node) : null; return g ?? this.emitCall(this.E(f), args); }
    return fail('вызов не функции');
  }
  // чистые глобальные функции от известных аргументов
  fold(objExpr, key, args, node) {
    if (!isC(key)) return null;
    const vals = args.map(D), known = vals.every(isC);
    if (objExpr && !t.isIdentifier(objExpr)) return null;
    const o = objExpr?.name, k = key.v;
    if (this.shadowed(o ?? k)) return null;
    if (o === 'Array' && k === 'isArray' && vals[0] && vals[0].k !== 's') return C(vals[0].k === 'a');
    if (o === 'Object' && k === 'create' && known && vals[0]?.v === null) return { k: 'o', props: new Map(), site: this.site(node) };
    if (!o && k === 'Array') return this.newArray(vals, node);
    if (!known) return null;
    const v = vals.map(x => x.v);
    if (o === 'Math' && MATH.has(k)) return C(Math[k](...v));
    if (o === 'String' && (k === 'fromCharCode' || k === 'fromCodePoint')) return C(String.fromCharCode(...v));
    if (!o && ['parseInt', 'parseFloat', 'isNaN', 'Number', 'String', 'Boolean'].includes(k)) return C({ parseInt, parseFloat, isNaN, Number, String, Boolean }[k](...v));
    if (!o && k === 'atob' && typeof v[0] === 'string') { try { return C(atob(v[0])); } catch { fail('atob'); } }
    return null;
  }
  newArray(vals, node) {
    if (vals.length === 1 && isC(vals[0]) && typeof vals[0].v === 'number') { if (!(vals[0].v >= 0 && vals[0].v <= 1e5)) fail('размер массива'); const items = []; items.length = vals[0].v; return { k: 'a', items, site: this.site(node) }; }
    if (vals.length === 1 && vals[0].k === 's') fail('размер массива неизвестен');
    return { k: 'a', items: vals, site: this.site(node) };
  }
  construct(n, env) {
    const f = D(this.ev(n.callee, env)), args = this.args(n.arguments, env);
    if (f.k === 's' && t.isIdentifier(f.e, { name: 'Array' }) && !this.shadowed('Array')) return this.newArray(args.map(D), n);
    if (f.k === 's') return this.temp(t.newExpression(this.E(f), args.map(a => this.E(a))));
    if (f.k !== 'f' || t.isArrowFunctionExpression(f.node)) return fail('new от неизвестного');
    const o = { k: 'o', props: new Map(), site: this.site(n), methods: f.methods ?? new Map() };
    if (!t.isClass(f.node)) { const r = this.invoke(f, o, args); return r.k === 'o' || r.k === 'a' ? r : o; }
    const e = this.env(f.env);
    e.vars.set('this', o);
    for (const p of f.node.body.body) if ((t.isClassProperty(p) || t.isClassPrivateProperty(p)) && !p.static) {
      if (p.computed) fail('вычисляемое поле класса');
      o.props.set(t.isPrivateName(p.key) ? '#' + p.key.id.name : String(p.key.name ?? p.key.value), p.value ? this.ev(p.value, e) : UNDEF);
    }
    if (f.ctor) this.invoke(f.ctor, o, args);
    return o;
  }
  classOf(node, env) {
    if (node.superClass) return { k: 'f', node, env, methods: new Map([['constructor', LOST]]) };
    const f = { k: 'f', node, env, methods: new Map() };
    for (const m of node.body.body) {
      if (!t.isClassMethod(m) && !t.isClassPrivateMethod(m)) continue;
      const v = { k: 'f', node: m, env };
      if (m.kind === 'constructor') f.ctor = v;
      else if (m.kind === 'method' && !m.static && !m.computed) f.methods.set(t.isPrivateName(m.key) ? '#' + m.key.id.name : String(m.key.name ?? m.key.value), v);
      else f.methods.set(String(m.key.name ?? m.key.value ?? '?'), LOST);
    }
    return f;
  }
  method({ o, name }, args, node, tail = false) {
    if (o.k === 'm') {                                // [].slice.call(x, ...)
      const self = D(args[0] ?? UNDEF);
      const list = name === 'call' ? args.slice(1) : args[1] ? D(args[1]).items ?? fail('apply с неизвестными аргументами') : [];
      if (self.k === 'a' || (self.k === 'c' && self.v != null)) return this.method({ o: self, name: o.name }, list, node);
      if (self.k !== 's' || o.o.k !== 'a') return fail('метод ' + o.name);
      return this.temp(t.callExpression(t.memberExpression(t.memberExpression(t.arrayExpression([]), t.identifier(o.name)), t.identifier('call')), [this.E(self), ...list.map(x => this.E(x ?? UNDEF))]));
    }
    if (o.k === 'f') {
      const self = args[0] ?? UNDEF;
      if (name === 'call') return this.invoke(o, self, args.slice(1), tail);
      const list = args[1] ? D(args[1]) : { k: 'a', items: [] };
      if (list.k !== 'a') fail('apply с неизвестными аргументами');
      this.needShape(list);
      return this.invoke(o, self, Array.from(list.items, x => x ?? UNDEF), tail);
    }
    if (o.k === 'c') {
      const vals = args.map(D);
      const ok = typeof o.v === 'string' ? STR.has(name) : typeof o.v === 'number' && NUM.has(name);
      if (ok && vals.every(isC)) { const r = o.v[name](...vals.map(x => x.v)); return Array.isArray(r) ? { k: 'a', items: r.map(C), site: this.site(node) } : C(r); }
      return this.emitCall(this.memberExpr(o, C(name)), args);
    }
    // методы массивов интерпретатора
    const it = o.items, mut = /^(push|pop|shift|unshift|splice|reverse|fill)$/.test(name);
    if (o.k !== 'a') fail('метод ' + name);
    this.needShape(o);
    if (mut) this.own(o);
    const ints = args.map(D), num = (i, d) => ints[i] === undefined ? d : isC(ints[i]) ? ints[i].v : fail('неизвестная граница');
    const arr = items => ({ k: 'a', items, site: this.site(node) });
    switch (name) {
      case 'push': for (const a of args) it.push(a); return C(it.length);
      case 'pop': return it.length ? D(it.pop() ?? UNDEF) : (it.pop(), UNDEF);
      case 'shift': return D(it.shift() ?? UNDEF);
      case 'unshift': it.unshift(...args); return C(it.length);
      case 'reverse': it.reverse(); return o;
      case 'fill': if (args.length > 1) fail('fill'); for (let i = 0; i < it.length; i++) it[i] = args[0]; return o;
      case 'slice': return arr(it.slice(num(0, undefined), num(1, undefined)));
      case 'splice': return arr(args.length < 2 ? it.splice(num(0, 0)) : it.splice(num(0, 0), num(1, 0), ...args.slice(2)));
      case 'concat': return arr(it.concat(...ints.map(a => a.k === 'a' ? (this.needShape(a), a.items) : a.k === 'c' ? [a] : fail('concat с неизвестным'))));
      case 'at': { const i = num(0, 0); return D(it.at(i) ?? UNDEF); }
      case 'map': case 'forEach': { const r = Array.from(it, (x, i) => this.apply(ints[0], UNDEF, [x ?? UNDEF, C(i), o], node)); return name === 'map' ? arr(r) : UNDEF; }
      case 'join': { const s = num(0, ','); const v = Array.from(it, x => D(x ?? UNDEF)); if (v.every(isC)) return C(v.map(x => x.v ?? '').join(s)); return this.emitCall(t.memberExpression(this.literal(o), t.identifier('join')), args); }
      case 'indexOf': case 'includes': { const v = it.map(x => D(x ?? UNDEF)); if (v.every(isC) && isC(ints[0])) return C(v.map(x => x.v)[name](ints[0].v)); return fail(name + ' с неизвестным'); }
      default: return fail('метод массива ' + name);
    }
  }

  // --- состояние между итерациями ---
  clone(st) {
    const m = new Map();
    const val = v => {
      v = D(v);
      if (!v || v.k === 'c' || v.k === 's' || v.k === 'dead' || v.ro) return v;
      if (m.has(v)) return m.get(v);
      if (v.k === 'f') { if (v.env.outer) return v; const f = { ...v }; m.set(v, f); f.env = env(v.env); if (v.methods) f.methods = new Map([...v.methods].map(([k, x]) => [k, val(x)])); if (v.ctor) f.ctor = val(v.ctor); return f; }
      if (v.k === 'a') { const a = { ...v }; m.set(v, a); a.items = v.items.map(val); return a; }
      if (v.k === 'o') { const o = { ...v }; m.set(v, o); o.props = new Map([...v.props].map(([k, x]) => [k, val(x)])); if (v.methods) o.methods = new Map([...v.methods].map(([k, x]) => [k, val(x)])); return o; }
      return fail('сохранённый метод');
    };
    const env = e => {
      if (!e || e.outer) return e;
      if (m.has(e)) return m.get(e);
      const n = { vars: new Map(), parent: null }; m.set(e, n);
      n.parent = env(e.parent);
      for (const [k, v] of e.vars) n.vars.set(k, val(v));
      return n;
    };
    const p = st.pending;
    return { ...st, env: env(st.env), top: env(st.top), pending: p && { f: val(p.f), self: val(p.self), args: Object.assign(p.args.map(val), { symbolic: p.args.symbolic }), discard: p.discard } };
  }
  scalars(st) {
    const out = new Map(), seen = new Set();
    const go = (v, name) => { v = D(v); if (isC(v)) out.set(name, v.v); else if (v.k === 'o' && !v.ro && !seen.has(v)) { seen.add(v); for (const [k, x] of v.props) if (this.info.computed.has(v.site) || this.info.live.has(`${v.site}.${k}`)) go(x, k); } };
    // мёртвые переменные не считаем: в них остались случайные значения
    for (let e = st.env; e && !e.outer; e = e.parent) for (const [k, v] of e.vars) if (!out.has(k) && (e !== st.top || k === 'this' || this.info.live.has(k))) go(v, k);
    out.delete('arguments');
    return out;
  }
  pc(st) { const s = this.scalars(st); return [...this.pcNames].filter(n => s.has(n)).map(n => s.get(n)).join('/'); }

  // Обобщение состояния: данные программы уходят в переменные, управление остаётся известным.
  seal(st, forced) {
    const key = [], moves = [], seen = new Map(), late = [];
    const toVar = (v, path, site) => { const name = this.slot(path); if (site !== undefined) this.slotSite.set(name, site); if (!t.isIdentifier(v.e, { name })) { moves.push([name, this.E(v)]); this.define(name, v.e ?? toLiteral(v.v)); } return S(t.identifier(name)); };
    const leaf = (v, path, data, keep = this.keepConst, site) => {
      v = D(v);
      if (v.k === 'dead') { key.push(path + '=x'); return v; }
      if (v.k === 's' || (v.k === 'c' && (data ? !keep : forced?.has(path) || this.info.general.has(path)))) { key.push(path + '=$'); return toVar(v, path, site); }
      if (v.k === 'c') { key.push(`${path}=${typeof v.v}:${Object.is(v.v, -0) ? '-0' : v.v}`); this.lastScalars?.set(path, v.v); return v; }
      if (v.k === 'm') fail('сохранённый метод');
      if (seen.has(v)) { key.push(path + '=&' + seen.get(v)); return v; }
      seen.set(v, path);
      if (v.ro) { key.push(path + '=ro' + (v.name ?? v.site)); return v; }
      if (v.k === 'f' && data && !keep) { const s = v.env.outer && v.name ? S(t.identifier(v.name)) : D(this.closure(v)); key.push(path + '=$'); return toVar(s, path, site); }
      if (v.k === 'f') { key.push(path + '=f' + this.site(v.node)); if (!v.env.outer) env(v.env, path); return v; }
      if (data && !keep) { const s = this.materialise(v); key.push(path + '=$'); return toVar(s, path, site); }
      const hold = this.keepConst || this.info.control.has(v.site) || this.info.code.has(v.site), items = !v.fixed;
      v.base = path;
      if (v.k === 'a') {
        const stacky = this.info.stacky.has(v.site);
        if (stacky) key.push(`${path}#${v.items.length}`);
        for (let i = 0; i < v.items.length; i++) {
          if (v.items[i]) { v.items[i] = leaf(v.items[i], `${path}_${i}`, items, hold, v.site); if (!stacky && D(v.items[i]).k === 's') key.pop(); } else if (stacky) key.push(`${path}_${i}=h`);
        }
        if (!stacky) v.open = true;
      } else {
        const data2 = this.info.computed.has(v.site), stacky = this.info.stacky.has(v.site);
        for (const [k, x] of v.props) {
          if (!data2 && !this.info.live.has(`${v.site}.${k}`)) { v.props.set(k, DEAD); continue; }
          v.props.set(k, leaf(x, `${path}_${k}`, data2 && items, hold, v.site));
          if (data2 && !stacky && D(v.props.get(k)).k === 's') key.pop();
        }
        if (data2 && !stacky) v.open = true;
      }
      return v;
    };
    const env = (e, prefix) => {
      if (!e || e.outer) return;
      if (seen.has(e)) return;
      seen.set(e, prefix);
      for (const [k, v] of e.vars) {
        if (k === 'arguments' || k === 'this') { if (D(v).k !== 'c') late.push([e, k, v, prefix]); continue; }
        if (e === st.top && !this.info.live.has(k)) { e.vars.set(k, DEAD); continue; }
        if (D(v).k === 'dead') { key.push(`${prefix}_${k}=x`); continue; }
        // массив/объект в самой переменной — структура интерпретатора
        e.vars.set(k, leaf(v, prefix ? `${prefix}_${k}` : k, false));
      }
      env(e.parent, prefix + '^');
    };
    env(st.env, '');
    // arguments и this неизменны, пока их не трогают: неизвестные значения в них — параметры функции
    for (const [e, k, v, p] of late) { const x = D(v); if (k === 'arguments' && x.k === 'a') continue; if (x.k !== 's' && x.k !== 'dead') e.vars.set(k, leaf(v, p + k, false)); }
    // параллельное присваивание
    const names = new Set(moves.map(m => m[0])), out = [];
    for (const m of moves) { let dep = false; refs(m[1], n => { if (n !== m[0] && names.has(n)) dep = true; }); if (dep) m[1] = this.temp(m[1]).e; }
    for (const [n, e] of moves) out.push(t.expressionStatement(t.assignmentExpression('=', t.identifier(n), e)));
    return { key: key.join(';'), moves: out };
  }

  // Один шаг: от начала итерации главного цикла до следующей (или до выхода).
  segment(st) {
    this.depth = 0; this.tryDepth = 0; this.tailNode = null; this.discard = false; this.prologue = st.start === true || !!st.pending;
    try {
      if (st.pending) {
        const { f, self, args, discard } = st.pending;
        st.pending = null;
        if (this.info.real.size) this.realise([self, ...args]);
        if (f.node !== this.main) {                  // обёртка вокруг интерпретатора: return run(...)
          const v = this.invoke(f, self, args, true);
          return { value: isC(v) && v.v === undefined ? null : this.E(v) };
        }
        this.enterMain(st, f, self, args, discard);
      }
      return this.step1(st);
    } catch (e) {
      if (e instanceof VmThrow) return { thrown: this.E(e.value) };
      if (!(e instanceof Enter)) throw e;
      Object.assign(st, { env: null, top: null, pending: { f: e.f, self: e.self, args: e.args, discard: st.discard || e.discard } });
      return { next: true, again: true };
    }
  }
  // хранилища, созданные ещё до запуска интерпретатора, но нужные программе настоящими объектами
  realise(list) {
    const seen = new Set();
    const go = v => {
      v = D(v);
      if (!v || seen.has(v) || (v.k !== 'a' && v.k !== 'o') || v.ro) return;
      seen.add(v);
      if (this.info.real.has(v.site)) { this.materialise(v); return; }
      for (const x of v.k === 'a' ? v.items : v.props.values()) go(x);
    };
    list.forEach(go);
  }
  enterMain(st, f, self, args, discard) {
    const n = f.node, env = this.env(f.env);
    if (!t.isArrowFunctionExpression(n)) { env.vars.set('this', self); env.vars.set('arguments', args.symbolic ?? { k: 'a', items: [...args], site: this.site(n) }); }
    if (t.isFunctionExpression(n) && n.id) env.vars.set(n.id.name, f);
    n.params.forEach((p, i) => this.bind(t.isRestElement(p) ? p.argument : p, t.isRestElement(p) ? { k: 'a', items: args.slice(i), site: this.site(p) } : args[i] ?? UNDEF, env, true));
    this.hoist(n, env);
    for (const w of this.shape.wraps) for (const s of w.list) if (t.isFunctionDeclaration(s)) env.vars.set(s.id.name, { k: 'f', node: s, env });
    Object.assign(st, { env, top: env, start: true, first: false, discard });
  }
  step1(st) {
    // from — с какого уровня вложенности исполнять код перед циклом (true — с самого начала)
    const { wraps, loop, label } = this.shape, e = st.env, first = st.start === true, from = first ? 0 : st.start === false ? Infinity : st.start;
    if (from === Infinity) this.root().entered ??= Date.now();
    this.frameTail = !wraps.some(w => w.guard);
    let restart = null;
    const init = (l) => { if (l.init) t.isVariableDeclaration(l.init) ? this.initLoop(l.init, e) : this.ev(l.init, e, true); };
    const mine = (r, lb) => !r.label || r.label === lb;
    const iterate = () => {
      if (from !== Infinity) { init(loop); return NEXT; }
      if (!(st.first && t.isDoWhileStatement(loop)) && loop.test && !this.decide(this.ev(loop.test, e))) return null;
      const r = this.ex(loop.body, e);
      if (!r || (r.type === 'continue' && mine(r, label))) { if (loop.update) this.ev(loop.update, e, true); return NEXT; }
      return r.type === 'break' && mine(r, label) ? null : r;
    };
    // цикл может лежать внутри try и внешнего цикла: проходим уровни снаружи внутрь, на выходе — обратно
    const level = i => {
      if (i === wraps.length) return iterate();
      const w = wraps[i], o = w.outer;
      const body = () => (from <= i && this.list(w.list.slice(0, w.at), e)) || level(i + 1) || this.list(w.list.slice(w.at + 1), e);
      if (o && from <= i) {
        if (first) init(o);
        if (!(first && t.isDoWhileStatement(o)) && o.test && !this.decide(this.ev(o.test, e))) return null;
      }
      const inner = w.guard ? this.guard(w.guard, e, body) : body();
      if (!o || inner === NEXT) return inner;
      if (inner && !(inner.type === 'continue' && mine(inner, w.outerLabel))) return inner.type === 'break' && mine(inner, w.outerLabel) ? null : inner;
      if (o.update) this.ev(o.update, e, true);
      restart = i;
      return NEXT;
    };
    const r = level(0);
    if (r === NEXT) {
      if (first) this.freezePrologue(st);
      return { next: true, first: from !== Infinity && restart === null, restart };
    }
    if (!r) return { value: null };
    if (r.type === 'throw') return { thrown: this.E(r.value) };
    if (r.type !== 'return') return fail('переход за пределы интерпретатора');
    const v = D(r.value);
    if (st.discard) { if (v.k === 's' || v.k === 'c') return { value: null }; }
    return { value: isC(v) && v.v === undefined ? null : this.E(v) };
  }
  // Созданное до главного цикла (например, раскодированный байткод) считаем константой,
  // пока интерпретатор не попробует это изменить: тогда own() запомнит место и начнёт заново.
  freezePrologue(st) {
    const all = new Set(), envs = new Set();
    const go = v => {
      v = D(v);
      if (!v || all.has(v)) return;
      if (v.k === 'f') env(v.env);
      if (v.k !== 'a' && v.k !== 'o') return;
      all.add(v);
      for (const x of v.k === 'a' ? v.items : v.props.values()) if (x) go(x);
    };
    const env = e => { if (!e || e.outer || envs.has(e)) return; envs.add(e); for (const [k, v] of e.vars) if (k !== 'arguments') go(v); env(e.parent); };
    env(st.env);
    // контейнер с живыми замыканиями замораживать нельзя: их окружение копируется вместе с состоянием
    const moving = new Set([...all].filter(v => !v.ro && this.info.mutable.has(v.site)));
    for (let ch = true; ch;) {
      ch = false;
      for (const v of all) if (!v.ro && !moving.has(v)) for (const x0 of v.k === 'a' ? v.items : v.props.values()) {
        const x = D(x0);
        if (x && ((x.k === 'f' && !x.env.outer) || moving.has(x))) { moving.add(v); ch = true; break; }
      }
    }
    for (const v of all) if (!moving.has(v)) v.ro = true; else if (!v.methods && !this.info.mutable.has(v.site)) v.fixed = true;
  }
  initLoop(d, e) { for (const x of d.declarations) this.bind(x.id, x.init ? this.ev(x.init, e) : UNDEF, e, true); }

  initial() {
    this.knew = this.known();
    this.steps = 0;
    this.tryDepth = 0; this.depth = 0; this.tailNode = null; this.frameTail = false; this.prologue = true;
    if (!this.parent) this.outer.vars.clear();
    this.cx = { emits: [], names: [], ni: 0, decisions: [], di: 0, innerForks: 0, pure: true };
    return { env: null, top: null, pending: this.entry() };
  }

  // --- функции, которые создаёт байткод ---
  // Замыкание интерпретатора превращаем в обычную функцию программы, сняв виртуализацию с её тела.
  closure(f) { f = D(f); const s = this.specialise(f, null); f.fwd = s; return s; }
  // Интерпретатор вызвал сам себя: то же самое, но аргументы уже известны.
  inner(f, self, args) { return this.specialise(f, { self, args }); }

  specialise(f, bound) {
    if (this.level > 25) fail('слишком глубокая вложенность функций байткода');
    const caps = [], sig = [], envs = new Map(), vals = new Map(), byText = new Map();
    const cap = e => {
      const k = print(e, { compact: true });
      if (!byText.has(k)) { const name = this.fresh('c'); byText.set(k, name); caps.push([name, e]); }
      sig.push('$' + [...byText.keys()].indexOf(k));
      return S(t.identifier(byText.get(k)));
    };
    const names = this.reachable(f);
    const plain = v => { v = D(v); return v.k === 'c' || (v.k === 'f' && v.env.outer) || (v.ro && (v.k === 'a' ? v.items : [...v.props.values()]).every(x => !x || plain(x))); };
    const val = v => {
      v = D(v);
      if (v.k === 'c') { sig.push(`${typeof v.v}:${v.v}`); return v; }
      if (v.k === 's') return cap(v.e);
      if (v.k === 'dead') { sig.push('x'); return LOST; }
      if (vals.has(v)) { sig.push('&'); return vals.get(v); }
      if (v.k === 'f') {
        sig.push('f' + this.site(v.node));
        if (v.env.outer) return v;
        const g = { ...v }; vals.set(v, g); g.env = env(v.env);
        if (v.methods) g.methods = new Map([...v.methods].map(([k, x]) => [k, val(x)]));
        if (v.ctor) g.ctor = val(v.ctor);
        return g;
      }
      if (v.k === 'm') fail('сохранённый метод');
      if (v.ro && plain(v)) { sig.push('ro' + (v.name ?? this.idOf(v))); return v; }
      if (v.ro || v.fixed) {
        const g = { ...v }; vals.set(v, g); sig.push('[');
        if (v.k === 'a') g.items = v.items.map(x => x && val(x)); else g.props = new Map([...v.props].map(([k, x]) => [k, val(x)]));
        sig.push(']');
        return g;
      }
      if (v.methods) {                                // сам объект VM: доступны только неизменяемые поля
        const g = { ...v, props: new Map(), captured: true }; vals.set(v, g); sig.push('{');
        for (const [k, x0] of v.props) { const x = D(x0); sig.push(k); g.props.set(k, !this.assigned.has('.' + k) && (x.k === 'c' || x.k === 'f' || x.k === 's' || x.ro || x.fixed) ? val(x) : LOST); }
        sig.push('}');
        return g;
      }
      return cap(this.materialise(v).e);              // общее изменяемое хранилище становится настоящим объектом
    };
    const env = e => {
      if (!e || e.outer) return e;
      if (envs.has(e)) return envs.get(e);
      const g = { vars: new Map(), parent: null }; envs.set(e, g);
      sig.push('(');
      for (const [k, v] of e.vars) if (names.has(k)) { sig.push(k); g.vars.set(k, this.assigned.has(k) && D(v).k !== 'f' ? LOST : val(v)); }
      sig.push(')');
      g.parent = env(e.parent);
      return g;
    };
    const g = val(f);
    let entry;
    if (bound) entry = { f: g, self: val(bound.self), args: bound.args.map(val) };
    const key = (bound ? 'call ' : 'fn ') + sig.join(' ');
    let done = this.cache.get(key);
    if (!done) {
      done = { name: this.fresh('fn'), used: false, node: null };
      this.cache.set(key, done);
      try {
        const params = [];
        if (!bound) {
          if (f.node.async || f.node.generator) fail('async/generator');
          for (const p of f.node.params) { if (!t.isIdentifier(p)) fail('сложные параметры функции'); params.push(this.fresh(p.name)); }
          const args = params.map(p => S(t.identifier(p)));
          args.symbolic = S(t.identifier('arguments'));
          entry = { f: g, self: S(t.thisExpression()), args };
        }
        const sub = new Machine({ entry: () => ({ ...sub.clone({ pending: entry }).pending, args: Object.assign(entry.args.map(x => sub.clone({ pending: { f: g, self: x, args: [] } }).pending.self), { symbolic: entry.args.symbolic }) }) }, this);
        const body = t.blockStatement(sub.compile().stmts);
        const capIds = caps.map(c => t.identifier(c[0]));
        done.node = bound ? t.functionExpression(null, capIds, body)
          : t.functionExpression(null, capIds, t.blockStatement([t.returnStatement(t.functionExpression(null, params.map(p => t.identifier(p)), body))]));
        if (done.used) done.node.id = t.identifier(done.name);
      } catch (e) { this.cache.delete(key); if (e instanceof Fail) this.stale(e.message); throw e; }
    } else if (!done.node) done.used = true;
    let callee = done.node ? t.cloneNode(done.node, true) : t.identifier(done.name);
    if (done.node && !bound && !caps.length && !done.used) return this.temp(callee.body.body[0].argument, 'fn');
    return this.temp(t.callExpression(callee, caps.map(c => t.cloneNode(c[1], true))), bound ? 't' : 'fn');
  }
  idOf(v) { this.ids ??= new WeakMap(); const m = this.root().ids ??= new WeakMap(); if (!m.has(v)) m.set(v, `${v.site}#${this.root().idn = (this.root().idn ?? 0) + 1}`); return m.get(v); }
  root() { return this.parent ? this.parent.root() : this; }
  // имена, до которых функция может дотянуться сама или через другие функции интерпретатора
  reachable(f) {
    const names = new Set(), seen = new Set();
    const go = f => {
      f = D(f);
      if (!f || f.k !== 'f' || seen.has(f.node)) return;
      seen.add(f.node);
      for (const m of f.methods?.values() ?? []) go(m);
      go(f.ctor);
      for (const n of freeNames(f.node)) {
        names.add(n);
        for (let e = f.env; e && !e.outer; e = e.parent) if (e.vars.has(n)) {
          const v = D(e.vars.get(n));
          if (v.k === 'f') go(v);
          else if (v.k === 'a' && (v.ro || v.fixed)) for (const x of v.items) x && go(x);
          else if (v.k === 'o') { for (const x of v.props.values()) go(x); for (const x of v.methods?.values() ?? []) go(x); }
          break;
        }
      }
    };
    go(f);
    return names;
  }

  // leaders === null: первый проход, каждая итерация — отдельный блок (он же листинг).
  explore(leaders, forced) {
    const blocks = new Map(), rows = [], edges = new Map(), scal = new Map(), queue = [], byPc = new Map();
    let n = 0;
    const pcOf = new Map();
    const land = (st, body) => {               // состояние пришло на границу блока
      const pc = this.pc(st);
      this.cx = { ...this.cx, emits: [], names: [], ni: 0, throws: null, marks: null };
      this.tryDepth = 0;
      this.lastScalars = new Map();
      const sealed = this.seal(st, forced?.get(pc)), moves = sealed.moves, key = `${st.start}/${sealed.key}`;
      body.push(...this.cx.emits, ...moves);
      if (!scal.has(pc)) scal.set(pc, new Map());
      for (const x of sealed.key.split(';')) { const i = x.indexOf('='); if (i > 0) { const p = x.slice(0, i); if (!scal.get(pc).has(p)) scal.get(pc).set(p, new Set()); scal.get(pc).get(p).add(x.slice(i + 1)); } }
      edges.set(key, (edges.get(key) ?? 0) + 1);
      if (!blocks.has(key)) {
        blocks.set(key, null); pcOf.set(key, pc);
        byPc.set(pc, (byPc.get(pc) ?? 0) + 1);
        if (!leaders && !this.keepConst && byPc.get(pc) > 24) this.generalise(scal.get(pc));
        queue.push([key, st]);
        if (blocks.size > 6000) fail('слишком много состояний');
      }
      return key;
    };
    const exec = (snap, script, names, bytes) => {
      const st = this.clone(snap);
      this.cx = { emits: [], names, ni: 0, decisions: script.d, di: 0, innerForks: 0, bytes, throws: script.throws, marks: [] };
      let r;
      try { r = this.segment(st); } catch (e) { if (!(e instanceof Fork)) throw e; r = { fork: e.cond }; }
      return { r, st, cx: this.cx };
    };
    const walk = (key, st0, script, skip, names, body, row) => {
      for (;;) {
        const snap = st0;
        const { r, st, cx } = exec(snap, script, names, row ? [] : null);
        if (row) { row.bytes = cx.bytes; if (row.sub) rows.push(row); }
        // операции, которые могут бросить исключение под защитой интерпретатора
        let from = skip;
        for (const m of cx.marks) {
          if (m.i < skip) continue;
          const err = this.fresh('err');
          const sc = { d: script.d.slice(0, m.di), throws: new Map([...(script.throws ?? []), [m.i, err]]) };
          const nm = names.slice(0, m.ni);
          const probe = exec(snap, sc, [...nm], null);
          if (probe.r.thrown && t.isIdentifier(probe.r.thrown, { name: err }) && probe.cx.emits.length === m.i) continue;   // интерпретатор просто пробрасывает
          body.push(...cx.emits.slice(from, m.i + 1));
          from = m.i + 1;
          const next = `n${n++}`, handler = `n${n++}`;
          blocks.set(key, { body, term: { type: 'try', err, next, handler } });
          blocks.set(next, null); blocks.set(handler, null);
          walk(handler, snap, sc, m.i, nm, [], row ? { sub: true, bytes: [] } : null);
          key = next; body = [];
        }
        this.cx = cx;
        body.push(...cx.emits.slice(from));
        if (r.fork) {
          const count = cx.emits.length, keys = [0, 1].map(() => `n${n++}`), nm = names.slice(0, cx.ni);
          blocks.set(key, { body, term: { type: 'cond', test: t.cloneNode(r.fork, true), then: keys[0], else: keys[1] } });
          keys.forEach((k, i) => { blocks.set(k, null); walk(k, snap, { ...script, d: [...script.d, i === 0] }, count, [...nm], [], row ? { sub: true, bytes: [] } : null); });
          return;
        }
        if (!r.next) {
          if (r.thrown) body.push(t.throwStatement(r.thrown)); else if (r.value) body.push(t.returnStatement(r.value));
          blocks.set(key, { body, term: { type: r.thrown || r.value ? 'end' : 'exit' } });
          return;
        }
        if (!r.again) {
          st.start = r.restart ?? false; st.first = !!r.first;
          if (!leaders || leaders.has(this.pc(st))) {
            const first = st.first, to = land(st, body);
            st.first = first && t.isDoWhileStatement(this.shape.loop);
            blocks.set(key, { body, term: { type: 'goto', to } });
            return;
          }
        }
        st0 = st; script = { d: [] }; skip = 0; names = [];
        if (body.length > 20000 || Date.now() > this.deadline) fail('слишком большой результат');
      }
    };
    const entry = 'start';
    blocks.set(entry, null);
    walk(entry, this.initial(), { d: [] }, 0, [], [], leaders ? null : {});
    while (queue.length) {
      if (Date.now() > this.deadline) fail('слишком долгое вычисление');
      const [key, st] = queue.shift();
      const row = leaders ? null : { key, pc: pcOf.get(key), bytes: [] };
      if (row) rows.push(row);
      walk(key, st, { d: [] }, 0, [], [], row);
    }
    return { blocks, entry, rows, edges, scal, pcOf };
  }
  // Скаляр, который на одном адресе принимает всё новые значения, — данные, а не управление.
  generalise(vals) {
    let hit = false;
    for (const [p, set] of vals) if (set.size > 8 && ![...this.pcNames].some(n => p === n || p.endsWith('_' + n)) && !this.info.general.has(p)) { this.info.general.add(p); hit = true; }
    if (hit) throw new Restart();
    if (vals.size) this.overflow = (this.overflow ?? 0) + 1;
    if (this.overflow > 200) fail('слишком много вариантов одного адреса');
  }
  retry(f) {
    for (let i = 0; i < 200; i++) { try { return f(); } catch (e) { if (!(e instanceof Restart)) throw e; } }
    return fail('не удалось подобрать модель интерпретатора');
  }

  run() {
    const one = this.retry(() => this.explore(null, null));
    if (!this.parent && (!this.pcNames.size || (new Set(one.pcOf.values()).size < 2 && !this.listings.size))) fail('байткод не найден');
    const inputs = new Map();
    for (const [k, c] of one.edges) inputs.set(one.pcOf.get(k), (inputs.get(one.pcOf.get(k)) ?? 0) + c);
    const leaders = new Set([...inputs].filter(([, c]) => c > 1).map(([pc]) => pc));
    const forced = new Map([...one.scal].map(([pc, m]) => [pc, new Set([...m].filter(([p, s]) => s.has('$') && !p.includes('#')).map(([p]) => p))]));
    const listing = this.listing(one);
    const two = this.retry(() => this.explore(leaders, forced));
    return { ...two, listing, ops: new Set(one.pcOf.values()).size };
  }
  // граф -> готовые операторы
  compile() {
    const r = this.run();
    if (this.parent && r.ops) this.root().listings.set(r.listing, r.ops);
    const slots = new Set(this.slotNames.values());
    const hoisted = finish(r.blocks, slots);
    const stmts = structure(r.blocks, r.entry) ?? (this.root().dispatch ? dispatcher(r.blocks, r.entry, this.fresh('state')) : fail(TANGLED));
    const seen = new Set();
    for (const s of stmts) refs(s, n => seen.add(n));
    const decl = [...slots, ...hoisted].filter(n => seen.has(n));
    if (decl.length) stmts.unshift(t.variableDeclaration('let', decl.map(n => t.variableDeclarator(t.identifier(n)))));
    return { stmts, listing: r.listing, ops: r.ops, seen, slots };
  }

  listing({ blocks, rows, pcOf }) {
    const pad = pc => String(pc).split('/').map(x => x.padStart(4, '0')).join('/');
    const text = s => print(s, { compact: false }).replace(/\s*\n\s*/g, ' ');
    const describe = k => {
      const b = blocks.get(k);
      const acts = tidyBlock(b.body.map(x => t.cloneNode(x, true)), null).body.map(text);
      const to = b.term.type === 'goto' ? `→ ${pad(pcOf.get(b.term.to))}` : b.term.type === 'exit' ? '→ конец' : '';
      if (b.term.type === 'try') return `try {${acts.join('  ')}} catch (${b.term.err}) {${describe(b.term.handler)}} ${describe(b.term.next)}`;
      if (b.term.type !== 'cond') return [...acts, to].filter(Boolean).join('  ');
      return [...acts, `if (${text(b.term.test)}) {${describe(b.term.then)}} else {${describe(b.term.else)}}`].join('  ');
    };
    const seen = new Set(), out = [];
    for (const r of rows.filter(x => !x.sub).sort((a, b) => parseFloat(a.pc) - parseFloat(b.pc))) {
      const line = `${pad(r.pc)}  ${('[' + r.bytes.map(x => JSON.stringify(x)).join(' ') + ']').slice(0, 40).padEnd(16)}  ${describe(r.key)}`;
      if (!seen.has(line)) { seen.add(line); out.push(line); }
    }
    return out.join('\n');
  }
}

// Может ли оператор бросить исключение (чтение свойства, вызов, new, неизвестное имя).
const canThrow = s => {
  if (t.isVariableDeclaration(s) && t.isIdentifier(s.declarations[0].init)) return true;
  let hit = false;
  t.traverseFast(s, n => { if (t.isMemberExpression(n) || t.isCallExpression(n) || t.isNewExpression(n) || t.isBinaryExpression(n, { operator: 'in' }) || t.isBinaryExpression(n, { operator: 'instanceof' })) hit = true; });
  return hit;
};
const freeCache = new WeakMap();
function freeNames(node) {
  if (freeCache.has(node)) return freeCache.get(node);
  const used = new Set(), bound = new Set();
  const visit = (n, parent, key) => {
    if (!n) return;
    if (t.isIdentifier(n)) { if (!((t.isMemberExpression(parent) && key === 'property' && !parent.computed) || ((t.isObjectProperty(parent) || t.isMethod(parent)) && key === 'key' && !parent.computed))) used.add(n.name); return; }
    if (t.isThisExpression(n)) used.add('this');
    if (t.isVariableDeclarator(n)) for (const k of Object.keys(t.getBindingIdentifiers(n.id))) bound.add(k);
    if ((t.isFunctionDeclaration(n) || t.isClassDeclaration(n)) && n !== node) bound.add(n.id.name);
    if (t.isFunction(n)) for (const p of n.params) for (const k of Object.keys(t.getBindingIdentifiers(p))) bound.add(k);
    for (const k of t.VISITOR_KEYS[n.type] ?? []) for (const c of [].concat(n[k] ?? [])) visit(c, n, k);
  };
  visit(node, null, null);
  if (!t.isArrowFunctionExpression(node)) { used.delete('this'); used.delete('arguments'); }
  for (const b of bound) used.delete(b);
  freeCache.set(node, used);
  return used;
}
// Имена и поля, которым где-то присваивают после объявления: замыкания не могут считать их постоянными.
function assignedNames(root) {
  const out = new Set();
  const target = (n, ctor) => { if (t.isIdentifier(n)) out.add(n.name); else if (t.isMemberExpression(n) && !n.computed && !ctor) out.add('.' + (t.isPrivateName(n.property) ? '#' + n.property.id.name : n.property.name)); else if (t.isPattern(n)) for (const k of Object.keys(t.getBindingIdentifiers(n))) out.add(k); };
  const visit = (n, inLoop, ctor) => {
    if (!n) return;
    if (t.isAssignmentExpression(n)) target(n.left, ctor && t.isThisExpression(n.left.object));
    if (t.isUpdateExpression(n)) target(n.argument, false);
    if (t.isVariableDeclaration(n, { kind: 'var' }) && inLoop) for (const k of Object.keys(t.getBindingIdentifiers(n))) out.add(k);
    const c = t.isFunction(n) ? t.isClassMethod(n, { kind: 'constructor' }) || (t.isFunctionDeclaration(n) && /^[A-Z]/.test(n.id.name)) : ctor;
    const l = t.isFunction(n) ? false : inLoop || t.isLoop(n);
    for (const k of t.VISITOR_KEYS[n.type] ?? []) for (const x of [].concat(n[k] ?? [])) visit(x, l, c);
  };
  visit(root, false, false);
  return out;
}

// --- чистка остаточной программы ---
const pureExpr = e => {
  if (t.isIdentifier(e) || (t.isLiteral(e) && !t.isTemplateLiteral(e)) || t.isThisExpression(e)) return true;
  if (t.isMemberExpression(e)) return !t.isUnaryExpression(e.object, { operator: 'void' }) && !t.isNullLiteral(e.object) && pureExpr(e.object) && (!e.computed || pureExpr(e.property));
  if (t.isBinaryExpression(e) || t.isLogicalExpression(e)) return pureExpr(e.left) && pureExpr(e.right);
  if (t.isUnaryExpression(e)) return e.operator !== 'delete' && pureExpr(e.argument);
  if (t.isFunctionExpression(e)) return true;
  if (t.isArrayExpression(e)) return e.elements.every(x => !x || pureExpr(x));
  if (t.isObjectExpression(e)) return e.properties.every(p => pureExpr(p.value));
  return false;
};
const constant = e => !!e && (t.isIdentifier(e) || (t.isLiteral(e) && !t.isTemplateLiteral(e)) || t.isThisExpression(e)
  || (t.isUnaryExpression(e) && e.operator !== 'delete' && constant(e.argument)) || ((t.isBinaryExpression(e) || t.isLogicalExpression(e)) && constant(e.left) && constant(e.right)));

// Подставить name -> e, если до места использования в узле ничего с эффектами не вычисляется.
function inlineInto(root, name, e) {
  const isMember = t.isMemberExpression(e);
  const go = (holder, key) => {                    // 'found' | 'pure' | 'stop'
    const n = holder[key];
    if (!n) return 'pure';
    if (t.isIdentifier(n)) { if (n.name !== name) return 'pure'; holder[key] = e; return 'found'; }
    if (constantShape(n)) return 'pure';
    const seq = (...parts) => { for (const [h, k] of parts) { const r = go(h, k); if (r !== 'pure') return r; } return null; };
    if (t.isExpressionStatement(n)) return go(n, 'expression');
    if (t.isReturnStatement(n) || t.isThrowStatement(n)) return go(n, 'argument');
    if (t.isVariableDeclaration(n)) return go(n.declarations[0], 'init');
    if (t.isAssignmentExpression(n)) {
      if (t.isIdentifier(n.left)) return go(n, 'right');
      return seq([n.left, 'object'], ...(n.left.computed ? [[n.left, 'property']] : []), [n, 'right']) ?? 'stop';
    }
    if (t.isMemberExpression(n)) return seq([n, 'object'], ...(n.computed ? [[n, 'property']] : [])) ?? 'stop';
    if (t.isBinaryExpression(n)) return seq([n, 'left'], [n, 'right']) ?? 'pure';
    if (t.isLogicalExpression(n) || t.isConditionalExpression(n)) return go(n, t.isLogicalExpression(n) ? 'left' : 'test') === 'found' ? 'found' : 'stop';
    if (t.isUnaryExpression(n)) return seq([n, 'argument']) ?? (n.operator === 'delete' ? 'stop' : 'pure');
    if (t.isCallExpression(n) || t.isNewExpression(n)) {
      if (t.isIdentifier(n.callee, { name }) && (isMember || t.isNewExpression(n))) return 'stop';      // изменился бы this
      return seq([n, 'callee'], ...n.arguments.map((_, i) => [n.arguments, i])) ?? 'stop';
    }
    if (t.isArrayExpression(n)) return seq(...n.elements.map((_, i) => [n.elements, i])) ?? 'pure';
    if (t.isObjectExpression(n)) return seq(...n.properties.map(p => [p, 'value'])) ?? 'pure';
    return 'stop';
  };
  return go(root, 'x') === 'found';
}
const constantShape = n => (t.isLiteral(n) && !t.isTemplateLiteral(n)) || t.isThisExpression(n);

function tidyBlock(body, test, outsideUses = new Map(), strict = false) {
  const holder = { x: test };
  for (let i = body.length - 1; i >= 0; i--) {
    const s = body[i];
    if (!t.isVariableDeclaration(s)) continue;
    const { id, init } = s.declarations[0], name = id.name;
    let uses = outsideUses.get(name) ?? 0;
    for (let j = i + 1; j < body.length; j++) refs(body[j], x => { if (x === name) uses++; });
    refs(holder.x, x => { if (x === name) uses++; });
    if (!uses) { if (strict ? constant(init) && !t.isIdentifier(init) : pureExpr(init)) body.splice(i, 1); else body[i] = t.expressionStatement(init); continue; }
    if (uses > 1 || outsideUses.get(name)) continue;
    // переносим только через присваивания, которые ни на что не влияют
    let j = i + 1;
    for (; j < body.length; j++) {
      const e = t.isExpressionStatement(body[j]) ? body[j].expression : null;
      if (!t.isAssignmentExpression(e, { operator: '=' }) || !t.isIdentifier(e.left) || !constant(e.right)) break;
      let clash = false;
      refs(e.right, x => { if (x === name) clash = true; });
      refs(init, x => { if (x === e.left.name) clash = true; });
      if (clash) break;
    }
    const next = j < body.length ? { x: body[j] } : holder;
    if (next.x && inlineInto(next, name, init)) { if (next !== holder) body[j] = next.x; body.splice(i, 1); }
  }
  return { body, test: holder.x };
}

function finish(blocks, slots) {
  const isSlot = n => slots.has(n);
  // живость: присваивания переменным, которые дальше никто не читает, убираем
  const succ = b => b.term.type === 'goto' ? [b.term.to] : b.term.type === 'cond' ? [b.term.then, b.term.else] : b.term.type === 'try' ? [b.term.next, b.term.handler] : [];
  const assign = s => t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression, { operator: '=' }) && t.isIdentifier(s.expression.left) && isSlot(s.expression.left.name) ? s.expression : null;
  const liveIn = new Map([...blocks.keys()].map(k => [k, new Set()]));
  const back = (b, live, kill) => {
    refs(b.term.test, n => { if (isSlot(n)) live.add(n); });
    for (let i = b.body.length - 1; i >= 0; i--) {
      const a = assign(b.body[i]);
      if (a) {
        if (kill && !live.has(a.left.name) && pureExpr(a.right)) { b.body.splice(i, 1); continue; }
        if (b.term.type !== 'try' || !liveIn.get(b.term.handler).has(a.left.name)) live.delete(a.left.name);
        refs(a.right, n => { if (isSlot(n)) live.add(n); });
      } else refs(b.body[i], n => { if (isSlot(n)) live.add(n); });
    }
    return live;
  };
  const out = b => new Set(succ(b).flatMap(k => [...liveIn.get(k)]));
  const order = [...blocks.keys()].reverse();
  const flow = () => { for (let ch = true; ch;) { ch = false; for (const k of order) { if (!blocks.has(k)) continue; const l = back(blocks.get(k), out(blocks.get(k)), false); if (l.size !== liveIn.get(k).size) { liveIn.set(k, l); ch = true; } } } };
  flow();
  // соседние try с одинаковым обработчиком — это один try программы
  const preds = new Map();
  for (const b of blocks.values()) for (const k of succ(b)) preds.set(k, (preds.get(k) ?? 0) + 1);
  const text = (k, err) => { const b = blocks.get(k), seen = new Set(); let s = ''; for (let x = b, i = 0; x && i < 3; i++) { s += x.body.map(y => print(y, { compact: true })).join(';').replace(new RegExp('\\b' + err + '\\b', 'g'), '#') + '>'; if (x.term.type !== 'goto') { s += x.term.type + (x.term.type === 'exit' || x.term.type === 'end' ? '' : k); break; } s += x.term.to; if (seen.has(x.term.to)) break; seen.add(x.term.to); break; } return s; };
  for (const [k, b] of blocks) {
    while (b.term.type === 'try') {
      const mid = [];
      let q = b.term.next, m = blocks.get(q), ok = preds.get(q) === 1 && q !== k;
      while (ok && m.term.type === 'goto' && preds.get(m.term.to) === 1 && m.term.to !== k) { mid.push(q); q = m.term.to; m = blocks.get(q); }
      if (!ok || m.term.type !== 'try' || text(m.term.handler, m.term.err) !== text(b.term.handler, b.term.err)) break;
      const parts = [...mid.map(x => blocks.get(x)), m], keep = liveIn.get(b.term.handler);
      if (parts.some(p => p.body.some(s => { const a = assign(s); return a && keep.has(a.left.name); }))) break;
      for (const p of parts) b.body.push(...p.body);
      b.term.next = m.term.next;
      for (const x of [...mid, q]) blocks.delete(x);
    }
  }
  // обработчики объединённых try больше недостижимы
  const reach = new Set(), work = [blocks.keys().next().value];
  while (work.length) { const k = work.pop(); if (!reach.has(k)) { reach.add(k); work.push(...succ(blocks.get(k))); } }
  for (const k of [...blocks.keys()]) if (!reach.has(k)) blocks.delete(k);
  flow();
  for (const b of blocks.values()) back(b, out(b), true);

  // временные, которые используются в другом блоке, объявляем снаружи
  const uses = new Map();
  for (const [k, b] of blocks) { const add = n => { if (!uses.has(n)) uses.set(n, new Map()); const m = uses.get(n); m.set(k, (m.get(k) ?? 0) + 1); }; for (const s of b.body) refs(s, add); refs(b.term.test, add); }
  const hoisted = new Set();
  for (const b of blocks.values()) if (b.term.type === 'try') hoisted.add(b.term.err);
  for (const [k, b] of blocks) {
    const outside = new Map();
    for (const s of b.body) if (t.isVariableDeclaration(s)) { const n = s.declarations[0].id.name; let c = 0; for (const [kk, x] of uses.get(n)) if (kk !== k) c += x; if (c) outside.set(n, c); }
    const r = tidyBlock(b.body, b.term.test ?? null, outside, b.term.type === 'try');
    b.body = r.body.map(s => {
      const d = t.isVariableDeclaration(s) ? s.declarations[0] : null;
      if (!d || !outside.has(d.id.name)) return s;
      hoisted.add(d.id.name);
      return t.expressionStatement(t.assignmentExpression('=', d.id, d.init));
    });
    if (b.term.test) b.term.test = r.test;
  }
  return hoisted;
}

// --- поиск интерпретатора ---
const dispatches = n => { let hit = false; t.traverseFast(n, x => { if ((t.isSwitchStatement(x) && x.cases.length > 2) || (t.isCallExpression(x) && t.isMemberExpression(x.callee) && x.callee.computed && !t.isLiteral(x.callee.property))) hit = true; }); return hit; };
function shapeOf(fn, loose) {
  if (!t.isBlockStatement(fn.body)) return null;
  const find = (list, guard, depth) => {
    for (let i = 0; i < list.length; i++) {
      let loop = list[i], label = null;
      if (t.isTryStatement(loop) && depth < 3) { const r = find(loop.block.body, loop, depth + 1); if (r) return { ...r, wraps: [{ list, at: i, guard }, ...r.wraps] }; continue; }
      if (t.isLabeledStatement(loop)) { label = loop.label.name; loop = loop.body; }
      if (!(t.isWhileStatement(loop) || t.isForStatement(loop) || t.isDoWhileStatement(loop))) continue;
      if (t.isBlockStatement(loop.body) && depth < 3) {
        const inner = find(loop.body.body, null, depth + 1);
        if (inner && dispatches(inner.loop) && !loop.body.body.some(s => s !== inner.wraps[0].list[inner.wraps[0].at] && dispatches(s))) {
          inner.wraps[0] = { ...inner.wraps[0], outer: loop, outerLabel: label };
          return { ...inner, wraps: [{ list, at: i, guard }, ...inner.wraps] };
        }
      }
      let fetch = false, dispatch = 0;
      t.traverseFast(loop, n => {
        if (t.isMemberExpression(n) && n.computed && !t.isLiteral(n.property)) fetch = true;
        if (t.isSwitchStatement(n)) dispatch += n.cases.length;
        if (t.isCallExpression(n)) dispatch += t.isMemberExpression(n.callee) && n.callee.computed ? 3 : 1;
        if (t.isBinaryExpression(n) && /^===?$/.test(n.operator)) dispatch++;
      });
      if (fetch ? dispatch >= 2 : loose && dispatch >= 1) return { loop, label, wraps: [{ list, at: i, guard }] };
    }
    return null;
  };
  return find(fn.body.body, null, 0);
}

const SERIAL = `(v => { const f = v => { if (v === undefined || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') throw 1; if (typeof v === 'number') { if (!Number.isFinite(v) || Object.is(v, -0)) throw 1; return v; } if (typeof v !== 'object' || v === null) return v; if (ArrayBuffer.isView(v)) return Array.from(v, f); if (Array.isArray(v)) return Array.from(v, f); if (Object.getPrototypeOf(v) !== Object.prototype) throw 1; const o = {}; for (const k of Object.keys(v)) o[k] = f(v[k]); return o; }; return f(v); })`;

export function devirtualize(code, { observe = null } = {}) {
  let ast;
  try { ast = parseCode(code); } catch (e) { return { code, done: [], failed: [], skipped: 0, error: 'parse: ' + e.message }; }
  const done = [], failed = [], helpers = main => { const root = main.findParent(q => q.isClass()) ?? null; return root ? freeNames(root.node) : allNames; };
  let skipped = 0;
  const names = new Set(), allNames = new Set();
  let bigSwitch = false;
  const methodCalls = new Map();
  traverse(ast, {
    Identifier(p) { names.add(p.node.name); },
    SwitchStatement(p) { if (p.node.cases.length >= 3) bigSwitch = true; },
    CallExpression(p) {
      const c = p.node.callee;
      if (t.isMemberExpression(c) && c.computed && !t.isLiteral(c.property)) bigSwitch = true;
      if (!t.isMemberExpression(c) || (c.computed && !t.isStringLiteral(c.property)) || t.isPrivateName(c.property)) return;
      const k = c.property.name ?? c.property.value;
      if (!methodCalls.has(k)) methodCalls.set(k, []);
      methodCalls.get(k).push(p);
    },
  });
  const nameOf = p => p.node.id?.name ?? (p.isMethod() ? p.node.key.name ?? p.node.key.value : p.parentPath.isVariableDeclarator() ? p.parent.id.name
    : p.parentPath.isAssignmentExpression() && t.isMemberExpression(p.parent.left) ? p.parent.left.property.name : p.parentPath.isObjectProperty() ? p.parent.key.name : null);
  const isMethod = p => p.isMethod() || p.parentPath.isObjectProperty() || (p.parentPath.isAssignmentExpression() && t.isMemberExpression(p.parent.left));
  // места, где функцию вызывают
  const callsOf = p => {
    if ((p.isFunctionExpression() || p.isArrowFunctionExpression()) && p.key === 'callee') return p.parentPath.isCallExpression() ? [p.parentPath] : [];
    const id = nameOf(p);
    if (!id) return [];
    let out;
    if (isMethod(p)) out = (methodCalls.get(id) ?? []).slice(0, 20);
    else { const b = p.scope.parent.getBinding(id); out = b?.constant ? b.referencePaths.filter(r => r.key === 'callee' && r.parentPath.isCallExpression()).map(r => r.parentPath) : []; }
    return out.filter(c => !c.node.optional && !c.findParent(q => q === p));
  };

  const mains = [];
  traverse(ast, { VariableDeclarator(p) { if (t.isIdentifier(p.node.id)) allNames.add(p.node.id.name); }, Function(p) { const shape = shapeOf(p.node, bigSwitch); if (shape && !p.node.async && !p.node.generator) mains.push({ main: p, shape }); } });
  const related = relatives(mains);
  const gone = c => c.removed || !c.node || !!c.findParent(q => q.removed) || !c.findParent(q => q.isProgram());
  const finished = new Set(), stopAt = Date.now() + 60000;
  const probes = new Map();
  const jobsFor = ({ main, shape }) => {
    // сначала прямые вызовы, затем вызовы функций, внутри которых всё это лежит
    const list = [], seen = new Set();
    let front = [main];
    for (let depth = 0; depth < 4 && front.length; depth++) {
      const up = [];
      for (const f of front) {
        if (seen.has(f)) continue;
        seen.add(f);
        const calls = callsOf(f);
        for (const c of calls) { list.push({ main, shape, target: f, call: c }); const q = c.getFunctionParent(); if (q) up.push(q); }
        const w = f.getFunctionParent();
        if (w) up.push(w);
      }
      front = up;
    }
    return list;
  };

  let assigned = null;
  const attempt = ({ main, shape, target, call }, hints) => {
    const outerScope = target.scope.parent;
    let reason, fetched = false;
    if (call.node.arguments.some(a => t.isSpreadElement(a))) return { reason: 'вызов с развёрткой' };
    let tangled = false;
    for (const [keepConst, dispatch] of [[false, false], [true, false], [false, true]]) {
      if (dispatch && !tangled) continue;              // цикл со switch — только если иначе никак
      const local = new Set(names);
      const counters = new Map();
      const fresh = raw => { const base = raw.replace(/[^\w$]/g, '_').replace(/^(?=\d|$)/, '_'); let n = base, i = counters.get(base) ?? 1; for (; local.has(n) || !t.isValidIdentifier(n); i++) n = `${base}${i}`; counters.set(base, i); local.add(n); return n; };
      const params = [], used = new Set();
      const inside = r => r.findParent(q => q === main || q === target || q === call);
      const readOnly = m => { const u = m.parentPath; return !(u.isAssignmentExpression() && m.key === 'left') && !u.isUpdateExpression() && !u.isUnaryExpression({ operator: 'delete' }) && !u.isPattern() && !u.isObjectProperty({ shorthand: true }) && !(u.isObjectProperty() && u.parentPath.isObjectPattern()) && !u.isForXStatement() && m.key !== 'callee'; };
      const safeRef = r => inside(r) || (r.parentPath.isMemberExpression() && r.key === 'object'
        && readOnly(r.parentPath));
      const cache = new Map();
      let m;
      // известное значение выражения снаружи интерпретатора
      const known = path => {
        const n = path.node;
        if (cache.has(n)) return cache.get(n);
        cache.set(n, null);
        let v = null;
        const saved = m.cx;
        try {
          m.cx = { emits: [], names: [], ni: 0, decisions: [], di: 0, innerForks: 0, pure: true };
          v = D(m.ev(n, m.outer));
          if (v.k === 's' || v.k === 'm') v = null;
        } catch (e) { if (![Fail, Fork, Restart, VmThrow, Enter].some(c => e instanceof c)) throw e; v = null; }
        m.cx = saved;
        if (!v) {
          const deps = closure(path);
          if (deps) {
            const sb = new Sandbox({ budget: 3000 });
            try { v = fromJs(sb.evalJson(`(() => { ${depsSource(deps, code)}\nreturn ${SERIAL}(${sourceOf(n, code)}); })()`, { timeout: 3000 }), m.site(n)); } catch { v = null; } finally { sb.dispose(); }
          }
        }
        if (!v && hints?.nodes.has(n)) { hints.hit.add(n); v = fromJs(hints.nodes.get(n), m.site(n)); }
        cache.set(n, v);
        return v;
      };
      const freeze = (v, nm) => {
        const seen = new Set(), kids = x => (x.k === 'a' ? x.items : [...x.props.values()]).map(D);
        const go = x => { x = D(x); if (!x || seen.has(x) || (x.k !== 'a' && x.k !== 'o')) return; seen.add(x); kids(x).forEach(go); };
        go(v);
        // то, что содержит изменяемое, само константой не считается
        const moving = new Set([...seen].filter(x => m.info.mutable.has(x.site) || m.info.early.has(x.site) || x.methods));
        for (let ch = true; ch;) { ch = false; for (const x of seen) if (!moving.has(x) && kids(x).some(y => moving.has(y))) { moving.add(x); ch = true; } }
        for (const x of seen) if (!moving.has(x)) x.ro = true;
        if (nm && !moving.has(D(v))) D(v).name = nm;
        return v;
      };
      const copy = v => { const mm = new Map(); const go = x => { x = D(x); if (!x || (x.k !== 'a' && x.k !== 'o')) return x; if (mm.has(x)) return mm.get(x); const c = { ...x, ro: false, fixed: false, name: undefined }; mm.set(x, c); if (x.k === 'a') c.items = x.items.map(go); else c.props = new Map([...x.props].map(([k, y]) => [k, go(y)])); return c; }; return go(v); };
      const bindingOf = n => outerScope.getBinding(n);
      const fnValue = (node, n) => {
        if (node.async || node.generator) return null;
        const v = t.isClass(node) ? m.classOf(node, m.outer) : { k: 'f', node, env: m.outer, methods: new Map() };
        v.name = n;
        if (!t.isClass(node)) for (const r of bindingOf(n).referencePaths) {       // VM.prototype.run = function () {...}
          const a = r.parentPath, x = a.parentPath;
          if (!a.isMemberExpression() || a.node.property.name !== 'prototype' || a.node.computed) continue;
          if (x.isMemberExpression() && x.parentPath.isAssignmentExpression() && x.key === 'left' && t.isFunction(x.parent.right)) v.methods.set(x.node.property.name ?? x.node.property.value, { k: 'f', node: x.parent.right, env: m.outer });
          else if (x.isAssignmentExpression() && a.key === 'left' && t.isObjectExpression(x.node.right)) for (const p of x.node.right.properties) {
            if (t.isObjectMethod(p) && p.kind === 'method') v.methods.set(p.key.name ?? p.key.value, { k: 'f', node: p, env: m.outer });
            else if (t.isObjectProperty(p) && t.isFunction(p.value)) v.methods.set(p.key.name ?? p.key.value, { k: 'f', node: p.value, env: m.outer });
          }
        }
        return v;
      };
      m = new Machine({
        main: main.node, shape, keepConst, dispatch, fresh, assigned: assigned ??= assignedNames(ast.program),
        shadowed: n => outerScope.hasBinding(n, true),
        unstable: n => { const b = bindingOf(n); return !!b && !b.constant; },
        frozen: n => used.has(n),
        exclusive: n => bindingOf(n).referencePaths.every(inside) && !call.findParent(q => q.isLoop() || (q.isFunction() && q.key !== 'callee')),
        lookup: n => {
          const v = m.lookupStatic(n);
          if (v || !hints?.vars.has(n)) return v;
          used.add(n); hints.hit.add(n);
          return freeze(fromJs(hints.vars.get(n), m.site(bindingOf(n).path.node)), n);
        },
        lookupStatic: n => {
          const b = bindingOf(n);
          if (!b || !b.constant) return null;
          if (b.path.isFunctionDeclaration() || b.path.isClassDeclaration()) return fnValue(b.path.node, n);
          if (!b.path.isVariableDeclarator() || !t.isIdentifier(b.path.node.id) || !b.path.node.init) return null;
          const init = b.path.node.init;
          if (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init) || t.isClassExpression(init)) return fnValue(init, n);
          const v = known(b.path.get('init'));
          if (!v) return null;
          if (v.k === 'a' || v.k === 'o') {
            if (v.methods) return b.referencePaths.length === 1 && !call.findParent(q => q.isLoop() || (q.isFunction() && q.key !== 'callee')) ? freeze(copy(v), null) : null;
            if (!b.referencePaths.every(safeRef)) return null;
            used.add(n);
            return freeze(copy(v), n);
          }
          return v;
        },
        entry: () => {
          params.length = 0;
          const args = call.get('arguments').map((a, i) => {
            const v = (a.isIdentifier() && m.lookup(a.node.name)) || known(a);
            if (v) return v.k === 'f' || v.ro ? v : freeze(copy(v), null);
            const p = target.node.params[i], nm = paramName(i, t.isIdentifier(p) ? p.name : 'arg');
            params.push({ name: nm, node: a.node });
            return S(t.identifier(nm));
          });
          const cn = call.node.callee;
          if (cn === target.node) return { f: { k: 'f', node: target.node, env: m.outer }, self: UNDEF, args };
          if (!t.isMemberExpression(cn)) { const f = D(m.ev(cn, m.outer)); return f.k === 'f' ? { f, self: UNDEF, args } : fail('неизвестно, какая функция вызывается'); }
          const op = call.get('callee.object');
          let self = op.isIdentifier() ? m.lookup(op.node.name) : known(op);
          if (!self || self.k !== 'o') fail(NOSELF);
          if (!op.isIdentifier()) self = freeze(copy(self), null);
          const f = m.getProp(self, C(cn.property.name ?? cn.property.value));
          return f.k === 'f' ? { f, self, args } : fail('неизвестный метод');
        },
      });
      const pn = new Map(), paramName = (i, base) => { if (!pn.has(i)) pn.set(i, fresh(base)); return pn.get(i); };
      try {
        const r = m.compile();
        // имена из области интерпретатора должны значить то же самое в месте вызова
        for (const n of r.seen) if (names.has(n) && call.scope.getBinding(n) !== outerScope.getBinding(n) && !r.slots.has(n)) fail(`имя ${n} перекрыто в месте вызова`);
        const extra = [...m.listings];
        return { stmts: r.stmts, params: [...params], ops: r.ops + extra.reduce((a, x) => a + x[1], 0), listing: [r.listing, ...extra.map((x, i) => `-- функция ${i + 1} --\n${x[0]}`)].join('\n') };
      } catch (e) {
        fetched ||= m.pcNames.size > 0;
        if (e instanceof RangeError) reason ??= 'слишком глубокая вложенность';
        else if (e instanceof Fail) { reason ??= e.message; tangled ||= e.message === TANGLED; if (e.message === NOSELF) break; }
        else if (e instanceof VmThrow) reason ??= 'интерпретатор бросает исключение при запуске';
        else throw e;
      }
    }
    return { reason, fetched };
  };

  const apply = (job, result) => {
    const { call, main } = job, { stmts, params } = result;
    let hasReturn = false, hasThis = false;
    const scan = n => { if (!n || t.isFunction(n)) return; if (t.isReturnStatement(n)) hasReturn = true; if (t.isThisExpression(n)) hasThis = true; for (const k of t.VISITOR_KEYS[n.type] ?? []) for (const c of [].concat(n[k] ?? [])) scan(c); };
    stmts.forEach(scan);
    const st = call.parentPath;
    done.push({ name: `${nameOf(main) ?? 'анонимная функция'}${main.node.loc ? ':' + main.node.loc.start.line : ''}`, ops: result.ops, listing: result.listing, observed: !!result.observed });
    if (result.observed) t.addComment(stmts[0] ?? st.node, 'leading', ' tailbone: байткод получен запуском в --trace и верен для этого запуска ');
    if (st.isExpressionStatement() && !hasReturn && !hasThis && !params.length) { st.replaceWith(t.blockStatement(stmts)); st.skip(); } else {
      call.replaceWith(t.callExpression(t.functionExpression(null, params.map(p => t.identifier(p.name)), t.blockStatement(stmts)), params.map(p => p.node)));
      call.skip();
    }
  };

  const vms = new Set();
  for (const M of mains) {
    const why = [];
    let ok = 0, idle = 0;
    for (const job of jobsFor(M)) {
      if (Date.now() > stopAt) { why.push('вышло время'); break; }
      if (gone(job.call) || finished.has(job.call) || job.call.findParent(q => finished.has(q))) continue;
      if (idle > 2000) break;                          // ни разу не похоже на интерпретатор
      const t0 = Date.now(), r = attempt(job, null);
      if (!r.fetched && !r.stmts) idle += Date.now() - t0;
      if (r.stmts) { apply(job, r); finished.add(job.call); vms.add(nameOf(M.main)); ok++; continue; }
      why.push([r.reason, r.fetched, job]);
    }
    if (ok) continue;
    if (why.length) probes.set(M, why);
  }

  // Байткод не вычисляется статически — берём значения, которые увидел --trace.
  if (observe && probes.size) {
    const points = [];
    for (const [M, why] of probes) for (const [, , job] of why) if (job && !gone(job.call)) {
      const at = job.call.node, vars = [];
      if (typeof at.start !== 'number' || points.some(p => p.call === at)) continue;
      for (const n of new Set([...freeNames(M.main.node), ...helpers(M.main)])) {
        if (vars.length >= 200) break;
        const b = job.target.scope.parent.getBinding(n);
        if (b?.path.isVariableDeclarator() && t.isIdentifier(b.path.node.id) && !t.isFunction(b.path.node.init) && job.call.scope.getBinding(n) === b) vars.push(n);
      }
      points.push({ call: at, args: at.arguments.filter(a => !t.isSpreadElement(a)), vars, statement: job.call.parentPath.isExpressionStatement() });
    }
    const seen = points.length ? observe(points, code) : { nodes: new Map(), vars: new Map() };
    for (const [M, why] of [...probes]) for (const [, , job] of why) {
      if (!job || gone(job.call) || finished.has(job.call) || (!seen.nodes.size && !seen.vars.get(job.call.node)?.size)) continue;
      // сначала только массивы: число или строка могут быть обычным вводом программы
      for (const kind of [v => typeof v === 'object', v => typeof v === 'object' || (typeof v === 'string' && v.length > 15), () => true]) {
        const pick = m => new Map([...(m ?? [])].filter(([, v]) => v !== null && kind(v)));
        const hints = { nodes: pick(seen.nodes), vars: pick(seen.vars.get(job.call.node)), hit: new Set() };
        let r = attempt(job, hints);
        if (!r.stmts) continue;
        // оставляем только то, без чего не обойтись: остальное — обычный ввод программы, ему место в переменной
        const weight = ([m, k]) => { const v = m.get(k); return typeof v === 'object' ? 1 : 0; };
        const all = [hints.nodes, hints.vars].flatMap(m => [...m.keys()].map(k => [m, k]));
        for (const [m, k] of all) if (!hints.hit.has(k)) m.delete(k);
        for (const [m, k] of all.filter(([m, k]) => m.has(k)).sort((a, b) => weight(a) - weight(b)).slice(0, 40)) {
          if (Date.now() > stopAt + 30000) break;
          const v = m.get(k);
          m.delete(k);
          const less = attempt(job, hints);
          if (less.stmts) r = less; else m.set(k, v);
        }
        apply(job, { ...r, observed: true }); finished.add(job.call); vms.add(nameOf(M.main)); probes.delete(M);
        break;
      }
      if (!probes.has(M)) break;
    }
  }
  for (const [M, why] of probes) {
    const w = why.find(x => x[1]);                    // обычные функции с циклом тоже попадают в кандидаты — о них молчим
    if (w) failed.push(`${nameOf(M.main) ?? 'анонимная функция'}:${M.main.node.loc?.start.line}: ${w[0]}`); else skipped++;
  }
  if (!done.length) return { code, done, failed, skipped };
  return { code: sweep(print(ast), related), done, failed, skipped };
}

// Имена, до которых дотягивается интерпретатор: сам, его байткод, таблицы, обёртки и классы.
function relatives(mains) {
  const out = new Set(), work = [];
  const add = (n, scope) => { const b = scope.getBinding(n); if (b?.referenced && !out.has(n)) { out.add(n); work.push(b); } };
  for (const { main } of mains) {
    for (let q = main; q && !q.isProgram(); q = q.parentPath) {
      if (q.isFunctionDeclaration() || q.isClassDeclaration()) add(q.node.id.name, q.scope.parent);
      if (q.isVariableDeclarator() && t.isIdentifier(q.node.id)) add(q.node.id.name, q.scope);
      if (q.isAssignmentExpression()) { let l = q.node.left; while (t.isMemberExpression(l)) l = l.object; if (t.isIdentifier(l)) add(l.name, q.scope); }
    }
    for (const n of freeNames(main.node)) add(n, main.scope);
  }
  while (work.length) {
    const b = work.pop();
    for (const n of freeNames(b.path.node)) add(n, b.path.scope);
    for (const r of b.referencePaths) {
      const st = r.findParent(q => q.isStatement());                    // X.prototype.f = function ...
      if (st && protoOf(st.node) === b.identifier.name) for (const n of freeNames(st.node)) add(n, r.scope);
      if (r.key === 'callee') for (const a of r.parent.arguments ?? []) if (t.isIdentifier(a)) add(a.name, r.scope);   // vm(B, 0)
      const f = r.key === 'callee' ? r.getFunctionParent() : null;       // function start(b) { return run(b) }
      if (f?.isFunctionDeclaration()) add(f.node.id.name, f.scope.parent);
    }
  }
  return out;
}
const protoOf = s => {
  const e = t.isExpressionStatement(s) && s.expression;
  if (!t.isAssignmentExpression(e, { operator: '=' }) || !(t.isFunction(e.right) || t.isObjectExpression(e.right))) return null;
  let l = e.left, proto = false;
  while (t.isMemberExpression(l)) { if (!l.computed && l.property.name === 'prototype') proto = true; else if (l.computed && !t.isLiteral(l.property)) return null; l = l.object; }
  return proto && t.isIdentifier(l) ? l.name : null;
};
// Убираем то из related, на что живой код больше не ссылается (в том числе взаимные ссылки).
function sweep(code, related) {
  const ast = parseCode(code), owned = new Map(), classes = new Set();
  const inert = (n, scope) => !n || t.isFunction(n) || t.isRegExpLiteral(n) || (t.isLiteral(n) && !t.isTemplateLiteral(n)) || (t.isIdentifier(n) && (scope.hasBinding(n.name, true) || n.name in globalThis))
    || (t.isUnaryExpression(n) && n.operator !== 'delete' && inert(n.argument, scope)) || (t.isArrayExpression(n) && n.elements.every(e => !t.isSpreadElement(e) && inert(e, scope)))
    || (t.isObjectExpression(n) && n.properties.every(p => t.isObjectMethod(p) || (t.isObjectProperty(p) && !p.computed && inert(p.value, scope))))
    || (t.isNewExpression(n) && t.isIdentifier(n.callee) && related.has(n.callee.name) && scope.hasBinding(n.callee.name, true) && n.arguments.every(a => inert(a, scope)));
  const own = (b, p) => { if (!owned.has(b)) owned.set(b, []); owned.get(b).push(p); };
  traverse(ast, {
    FunctionDeclaration(q) { const b = q.node.id && related.has(q.node.id.name) && q.scope.parent.getBinding(q.node.id.name); if (b?.constant && b.path === q && !t.isExportDeclaration(q.parent)) own(b, q); },
    ClassDeclaration(q) { const b = q.node.id && related.has(q.node.id.name) && q.scope.parent.getBinding(q.node.id.name); if (b?.constant && !q.node.superClass && !t.isExportDeclaration(q.parent) && !q.node.body.body.some(m => m.static || m.computed || t.isStaticBlock(m))) { own(b, q); classes.add(b); } },
    VariableDeclarator(q) {
      const b = t.isIdentifier(q.node.id) && related.has(q.node.id.name) && q.scope.getBinding(q.node.id.name);
      if (b?.constant && b.path === q && (inert(q.node.init, q.scope) || t.isClassExpression(q.node.init, { superClass: null })) && !t.isLoop(q.parentPath.parent) && !t.isExportDeclaration(q.parentPath.parent)) own(b, q);
    },
    ExpressionStatement(q) { const n = protoOf(q.node), b = n && related.has(n) && q.scope.getBinding(n); if (b) own(b, q); },
  });
  const holder = new Map();
  for (const [b, ps] of owned) if (ps.some(p => !p.isExpressionStatement())) for (const p of ps) holder.set(p.node, b); else owned.delete(b);
  const live = new Set(), work = [], edges = new Map();
  for (const b of owned.keys()) for (const r of b.referencePaths) {
    const p = r.findParent(q => holder.has(q.node)), from = p && holder.get(p.node);
    if (!from) { if (!live.has(b)) { live.add(b); work.push(b); } } else { if (!edges.has(from)) edges.set(from, new Set()); edges.get(from).add(b); }
  }
  while (work.length) for (const b of edges.get(work.pop()) ?? []) if (!live.has(b)) { live.add(b); work.push(b); }
  let removed = false;
  for (const [b, ps] of owned) if (!live.has(b)) for (const p of ps) { p.remove(); removed = true; }
  return removed ? print(ast) : code;
}

function fromJs(v, site) {
  if (Array.isArray(v)) return { k: 'a', items: v.map(x => fromJs(x, site)), site };
  if (v && typeof v === 'object') return { k: 'o', props: new Map(Object.entries(v).map(([k, x]) => [k, fromJs(x, site)])), site };
  return C(v);
}
