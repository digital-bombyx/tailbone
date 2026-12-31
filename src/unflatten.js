// Распрямление control flow flattening:
//  - порядок строкой: "2|0|1".split("|") + while(true) switch(order[i++])
//  - машина состояний: while (s !== 99) switch (s) { case 17: ...; s = 42; break; }
import { parseCode, traverse, print, t } from './ast.js';
import { structure } from './structure.js';

// while(true), while(1), while(!0), while(!![]), for(;;)
const isNot = (n, f) => t.isUnaryExpression(n, { operator: '!' }) && f(n.argument);
const isTrue = n => !n || ((t.isBooleanLiteral(n) || t.isNumericLiteral(n)) && !!n.value)
  || isNot(n, a => t.isNumericLiteral(a, { value: 0 }) || isNot(a, x => t.isArrayExpression(x)));

// break/continue, которые относятся к самому диспетчеру, а не к вложенным циклам
function freeJumps(node) {
  let hit = false;
  const visit = (n, brk, cont) => {
    if (!n || hit) return;
    if (t.isBreakStatement(n) && (n.label || brk)) { hit = true; return; }
    if (t.isContinueStatement(n) && (n.label || cont)) { hit = true; return; }
    if (t.isFunction(n) || t.isExpression(n)) return;
    const loop = t.isLoop(n);
    for (const k of t.VISITOR_KEYS[n.type] ?? []) for (const c of [].concat(n[k] ?? [])) visit(c, brk && !loop && !t.isSwitchStatement(n), cont && !loop);
  };
  visit(node, true, true);
  return hit;
}

// Константные выражения от состояния: s, числа, строки, арифметика.
const NO = Symbol('unknown');
function evalWith(n, name, val) {
  if (t.isIdentifier(n)) return n.name === name ? val : n.name === 'undefined' ? undefined : NO;
  if (t.isNumericLiteral(n) || t.isStringLiteral(n) || t.isBooleanLiteral(n)) return n.value;
  if (t.isNullLiteral(n)) return null;
  if (t.isUnaryExpression(n)) {
    const a = evalWith(n.argument, name, val);
    if (a === NO) return NO;
    return { '-': () => -a, '+': () => +a, '!': () => !a, '~': () => ~a, void: () => undefined }[n.operator]?.() ?? (n.operator === 'void' ? undefined : NO);
  }
  if (t.isBinaryExpression(n)) {
    const a = evalWith(n.left, name, val), b = evalWith(n.right, name, val);
    if (a === NO || b === NO) return NO;
    return binop(n.operator, a, b);
  }
  if (t.isLogicalExpression(n) && n.operator !== '??') {
    const a = evalWith(n.left, name, val);
    if (a === NO) return NO;
    return (n.operator === '&&') === !!a ? evalWith(n.right, name, val) : a;
  }
  return NO;
}
export function binop(op, a, b) {
  switch (op) {
    case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b; case '**': return a ** b;
    case '|': return a | b; case '&': return a & b; case '^': return a ^ b; case '<<': return a << b; case '>>': return a >> b; case '>>>': return a >>> b;
    case '==': return a == b; case '!=': return a != b; case '===': return a === b; case '!==': return a !== b;
    case '<': return a < b; case '<=': return a <= b; case '>': return a > b; case '>=': return a >= b;
    default: return NO;
  }
}

const unwrap = list => list.length === 1 && t.isBlockStatement(list[0]) ? unwrap(list[0].body) : list;

function replaceLoop(path, stmts) {
  const scope = path.parentPath.scope;
  const clash = stmts.some(s => (t.isVariableDeclaration(s) && s.kind !== 'var' || t.isClassDeclaration(s) || t.isFunctionDeclaration(s))
    && Object.keys(t.getBindingIdentifiers(s)).some(n => scope.hasBinding(n, true)));
  if (!stmts.length) path.remove(); else path.replaceWithMultiple(clash ? [t.blockStatement(stmts)] : stmts);
}

function splitOrder(path) {
  const loop = path.node;
  if (!(t.isWhileStatement(loop) || t.isForStatement(loop)) || !isTrue(loop.test) || loop.init || loop.update || !t.isBlockStatement(loop.body)) return false;
  const [sw, tail, extra] = loop.body.body;
  if (!t.isSwitchStatement(sw) || extra || (tail && !t.isBreakStatement(tail, { label: null }))) return false;
  const d = sw.discriminant;
  if (!t.isMemberExpression(d) || !d.computed || !t.isIdentifier(d.object) || !t.isUpdateExpression(d.property, { operator: '++', prefix: false }) || !t.isIdentifier(d.property.argument)) return false;
  const ob = path.scope.getBinding(d.object.name), ib = path.scope.getBinding(d.property.argument.name);
  if (!ob?.path.isVariableDeclarator() || !ib?.path.isVariableDeclarator()) return false;
  if (ob.referencePaths.length !== 1 || !ob.constant || ib.constantViolations.length !== 1 || !ib.constantViolations[0].isDescendant(path)) return false;
  if (ib.referencePaths.some(r => !r.isDescendant(path))) return false;
  if (ib.path.parentPath.container !== path.container || ob.path.parentPath.container !== path.container) return false;
  const start = ib.path.node.init;
  if (!t.isNumericLiteral(start)) return false;

  const init = ob.path.node.init;
  let order;
  if (t.isCallExpression(init) && t.isMemberExpression(init.callee) && t.isStringLiteral(init.callee.object) && init.arguments.length === 1 && t.isStringLiteral(init.arguments[0])
    && (init.callee.property.name ?? init.callee.property.value) === 'split') order = init.callee.object.value.split(init.arguments[0].value);
  else if (t.isArrayExpression(init) && init.elements.every(e => t.isStringLiteral(e) || t.isNumericLiteral(e))) order = init.elements.map(e => e.value);
  else return false;

  const cases = new Map();
  for (const c of sw.cases) { const v = evalWith(c.test, '', 0); if (!c.test || v === NO) return false; cases.set(v, unwrap(c.consequent)); }
  const out = [], done = new Set();
  let finished = false;
  for (const k of order.slice(start.value)) {
    if (!cases.has(k) || done.has(k)) return false;
    done.add(k);
    const body = [...cases.get(k)], last = body.at(-1);
    let end = false;
    if (t.isContinueStatement(last, { label: null })) body.pop();
    else if (t.isBreakStatement(last, { label: null })) { body.pop(); if (tail) end = true; } else if (t.isReturnStatement(last) || t.isThrowStatement(last)) end = true;
    else return false;                                    // проваливание в следующий case
    if (body.some(freeJumps)) return false;
    out.push(...body);
    if (end) { finished = true; break; }
  }
  // порядок кончился: order[i] === undefined, ни один case не подходит
  if (!finished && !tail) return false;
  replaceLoop(path, out);
  ob.path.remove(); ib.path.remove();
  return true;
}

function stateMachine(path) {
  const loop = path.node;
  if (!(t.isWhileStatement(loop) || t.isForStatement(loop) || t.isDoWhileStatement(loop)) || loop.update) return false;
  const body = t.isBlockStatement(loop.body) ? loop.body.body : [loop.body];
  if (body.length !== 1 || !t.isSwitchStatement(body[0])) return false;
  const sw = body[0];
  if (!t.isIdentifier(sw.discriminant) || sw.cases.length < 2) return false;
  const name = sw.discriminant.name, b = path.scope.getBinding(name);
  if (!b?.path.isVariableDeclarator() || !t.isIdentifier(b.path.node.id) || !b.path.node.init) return false;
  const inFor = b.path.parentPath.parentPath === path;
  if (loop.init && !inFor) return false;
  if (!inFor && b.path.parentPath.container !== path.container) return false;
  const first = evalWith(b.path.node.init, '', 0);
  if (first === NO) return false;
  if (!b.constantViolations.every(v => v.isDescendant(path))) return false;
  if (inFor && b.path.parent.declarations.length !== 1) return false;

  const isAssign = s => t.isExpressionStatement(s) && ((t.isAssignmentExpression(s.expression) && t.isIdentifier(s.expression.left, { name }))
    || (t.isUpdateExpression(s.expression) && t.isIdentifier(s.expression.argument, { name })));
  const touches = n => { let hit = false; const v = x => { if (hit || !x) return; if (t.isIdentifier(x, { name })) { hit = true; return; } for (const k of t.VISITOR_KEYS[x.type] ?? []) for (const c of [].concat(x[k] ?? [])) v(c); }; v(n); return hit; };

  const caseVals = sw.cases.map(c => c.test ? evalWith(c.test, '', 0) : null);
  if (caseVals.includes(NO)) return false;
  const bodies = sw.cases.map(c => unwrap(c.consequent));
  const locals = bodies.map(x => x.some(s => (t.isVariableDeclaration(s) && s.kind !== 'var') || t.isClassDeclaration(s)));
  if (bodies.flat().some(s => t.isFunctionDeclaration(s))) return false;
  // let/const, которые переживают ветвление внутри case, объявляем перед циклом
  const hoisted = [];
  const split = s => t.isIfStatement(s) || (isAssign(s) && t.isConditionalExpression(s.expression.right));
  for (let i = 0; i < bodies.length; i++) {
    if (!locals[i] || !bodies[i].some(split)) continue;
    let hasFn = false;
    for (const s of bodies[i]) t.traverseFast(s, n => { if (t.isFunction(n) || t.isClass(n)) hasFn = true; });
    if (hasFn) return false;
    const decls = bodies[i].filter(s => t.isVariableDeclaration(s) && s.kind !== 'var');
    if (!decls.flatMap(s => s.declarations).every(d => t.isIdentifier(d.id))) return false;
    bodies[i] = bodies[i].flatMap(s => !decls.includes(s) ? [s] : s.declarations.map(d => {
      hoisted.push(d.id.name);
      return t.expressionStatement(t.assignmentExpression('=', t.identifier(d.id.name), d.init ?? t.identifier('undefined')));
    }));
  }
  if (new Set(hoisted).size !== hoisted.length) return false;

  const blocks = new Map();
  let fresh = 0;
  const queue = [];
  const BAIL = new Error('bail');
  const nodeFor = (state, isFirst) => {
    if (!(isFirst && t.isDoWhileStatement(loop))) {
      const go = isTrue(loop.test) ? true : evalWith(loop.test, name, state);
      if (go === NO) throw BAIL;
      if (!go) return 'exit';
    }
    let i = caseVals.findIndex((v, j) => sw.cases[j].test && v === state);
    if (i < 0) i = sw.cases.findIndex(c => !c.test);
    if (i < 0) throw BAIL;                                // бесконечный цикл вхолостую
    const k = `${i}:${typeof state}:${state}`;
    if (!blocks.has(k)) { blocks.set(k, null); queue.push([k, i, state]); }
    return k;
  };
  const sub = (list, state, rest) => {
    const k = `n${fresh++}`;
    blocks.set(k, null);
    fill(k, list, state, rest);
    return k;
  };
  const evalNext = (e, state) => {
    if (t.isUpdateExpression(e)) return typeof state === 'number' ? state + (e.operator === '++' ? 1 : -1) : NO;
    const r = evalWith(e.right, name, state);
    return e.operator === '=' || r === NO ? r : binop(e.operator.slice(0, -1), state, r);
  };
  // rest — индекс текущего case: нужен для проваливания в следующий
  function fill(k, list, state, i) {
    const out = [];
    const finish = term => blocks.set(k, { body: out, term });
    const go = to => finish(to === 'exit' ? { type: 'exit' } : { type: 'goto', to });
    list = list.flatMap(function flat(s) { return t.isBlockStatement(s) && !s.body.some(x => t.isDeclaration(x) && !(t.isVariableDeclaration(x) && x.kind === 'var')) ? s.body.flatMap(flat) : [s]; });
    for (let j = 0; j < list.length; j++) {
      const s = list[j];
      if (t.isReturnStatement(s) || t.isThrowStatement(s)) { if (touches(s)) throw BAIL; out.push(s); finish({ type: 'end' }); return; }
      if (t.isBreakStatement(s, { label: null }) || t.isContinueStatement(s, { label: null })) { go(nodeFor(state)); return; }
      if (isAssign(s)) {
        const e = s.expression;
        if (t.isConditionalExpression(e.right) && e.operator === '=') {
          const tail = list.slice(j + 1);
          if (touches(e.right.test) || tail.length > 1 || (tail.length && !t.isBreakStatement(tail[0]) && !t.isContinueStatement(tail[0]))) throw BAIL;
          const arms = [e.right.consequent, e.right.alternate].map(x => evalWith(x, name, state));
          if (arms.includes(NO) || (!tail.length && i < bodies.length - 1)) throw BAIL;
          finish(condTerm(e.right.test, nodeFor(arms[0]), nodeFor(arms[1])));
          return;
        }
        state = evalNext(e, state);
        if (state === NO) throw BAIL;
        continue;
      }
      if (t.isIfStatement(s) && (touches(s) || freeJumps(s))) {
        if (touches(s.test)) throw BAIL;
        const tail = list.slice(j + 1);
        if (tail.length > 1) throw BAIL;
        const arm = n => [...(n ? (t.isBlockStatement(n) ? n.body : [n]) : []), ...tail.map(x => t.cloneNode(x))];
        const a = sub(arm(s.consequent), state, i), c = sub(arm(s.alternate), state, i);
        finish({ type: 'cond', test: s.test, then: a, else: c });
        return;
      }
      if (touches(s) || freeJumps(s)) throw BAIL;
      out.push(s);
    }
    // конец case без break: проваливаемся в следующий
    if (i === bodies.length - 1) { go(nodeFor(state)); return; }
    if (locals[i] || locals[i + 1]) throw BAIL;
    if (bodies[i + 1].length > 0 && visits[i + 1]++ > 0) throw BAIL;   // иначе код размножится
    fill2(k, out, i + 1, state);
  }
  const visits = bodies.map(() => 0);
  function fill2(k, out, i, state) {
    const n = sub(bodies[i], state, i);
    blocks.set(k, { body: out, term: { type: 'goto', to: n } });
  }
  const condTerm = (test, a, c) => {
    const land = x => { if (x !== 'exit') return x; blocks.set('exit', { body: [], term: { type: 'exit' } }); return 'exit'; };
    return { type: 'cond', test, then: land(a), else: land(c) };
  };

  let stmts;
  try {
    const entry = nodeFor(first, true);
    if (entry === 'exit') return false;
    while (queue.length) {
      const [k, i, state] = queue.shift();
      if (bodies[i].length && visits[i]++ > 0) throw BAIL;             // один case при разных состояниях
      fill(k, bodies[i], state, i);
      if (blocks.size > 5000) throw BAIL;
    }
    stmts = structure(blocks, entry);
  } catch (e) { if (e === BAIL) return false; throw e; }
  if (!stmts) return false;
  if (hoisted.length) stmts.unshift(t.variableDeclaration('let', hoisted.map(n => t.variableDeclarator(t.identifier(n)))));
  replaceLoop(path, stmts);
  if (!inFor) b.path.remove();
  return true;
}

export function unflatten(code) {
  if (!/\bswitch\s*\(/.test(code)) return { code, flattened: 0 };
  let ast;
  try { ast = parseCode(code); } catch (e) { return { code, flattened: 0, error: 'parse: ' + e.message }; }
  let flattened = 0;
  for (let i = 0; i < 20; i++) {                          // вложенные диспетчеры — изнутри наружу
    let hit = 0;
    traverse(ast, { Loop: { exit(p) { if (p.inList && (splitOrder(p) || stateMachine(p))) { hit++; p.skip(); } } } });
    if (!hit) break;
    flattened += hit;
    ast = parseCode(print(ast));                          // заново строим области видимости
  }
  return flattened ? { code: print(ast), flattened } : { code, flattened };
}
