// Восстановление структурного кода из графа блоков (по дереву доминаторов, как в "Beyond Relooper").
// blocks: Map(ключ -> { body: Statement[], term }), где term:
//   { type: 'try', err, next, handler } (тело под try, ошибка попадает в переменную err) |
//   { type: 'goto', to } | { type: 'cond', test, then, else } | { type: 'exit' } | { type: 'end' } (тело кончается return/throw)
import { t } from './ast.js';

const succ = term => term.type === 'goto' ? [term.to] : term.type === 'cond' ? [term.then, term.else] : term.type === 'try' ? [term.next, term.handler] : [];

export function negate(e) {
  const inv = { '===': '!==', '!==': '===', '==': '!=', '!=': '==' };
  if (t.isUnaryExpression(e, { operator: '!' })) return e.argument;
  if (t.isBinaryExpression(e) && inv[e.operator]) return t.binaryExpression(inv[e.operator], e.left, e.right);
  return t.unaryExpression('!', e);
}

// Запасной вариант для графа, который не выражается через if/while: цикл со switch по номеру блока.
export function dispatcher(input, entry, name) {
  const blocks = new Map();
  for (const [k, b] of input) blocks.set(k, { body: [...b.body], term: { ...b.term } });
  collapse(blocks, entry);
  const reach = new Set(), work = [entry];
  while (work.length) { const k = work.pop(); if (!reach.has(k)) { reach.add(k); work.push(...succ(blocks.get(k).term)); } }
  const num = new Map([...reach].map((k, i) => [k, i])), label = name + '_loop', id = () => t.identifier(name);
  const go = k => [t.expressionStatement(t.assignmentExpression('=', id(), t.numericLiteral(num.get(k)))), t.continueStatement(t.identifier(label))];
  const cases = [...reach].map(k => {
    const { body, term } = blocks.get(k);
    let out = body;
    if (term.type === 'goto') out = [...body, ...go(term.to)];
    if (term.type === 'cond') out = [...body, t.ifStatement(term.test, t.blockStatement(go(term.then))), ...go(term.else)];
    if (term.type === 'exit') out = [...body, t.breakStatement(t.identifier(label))];
    if (term.type === 'try') out = [t.tryStatement(t.blockStatement(body), t.catchClause(t.identifier(term.err + '_'), t.blockStatement([
      t.expressionStatement(t.assignmentExpression('=', t.identifier(term.err), t.identifier(term.err + '_'))), ...go(term.handler)]))), ...go(term.next)];
    return t.switchCase(t.numericLiteral(num.get(k)), [t.blockStatement(out)]);
  });
  return [t.variableDeclaration('let', [t.variableDeclarator(id(), t.numericLiteral(num.get(entry)))]),
    t.labeledStatement(t.identifier(label), t.whileStatement(t.booleanLiteral(true), t.blockStatement([t.switchStatement(id(), cases)])))];
}

function collapse(blocks, entry) {
  const preds = new Map();
  for (const b of blocks.values()) for (const s of succ(b.term)) preds.set(s, (preds.get(s) ?? 0) + 1);
  for (const [k, b] of blocks) {
    while (b.term.type === 'goto' && b.term.to !== k && b.term.to !== entry && preds.get(b.term.to) === 1 && blocks.has(b.term.to)) {
      const n = b.term.to, next = blocks.get(n);
      b.body.push(...next.body);
      b.term = next.term;
      blocks.delete(n);
    }
  }
}

export function structure(input, entry, { exit = 'fall', maxBlocks = 4000 } = {}) {
  const blocks = new Map();
  for (const [k, b] of input) blocks.set(k, { body: [...b.body], term: { ...b.term } });
  for (const b of blocks.values()) if (b.term.type === 'cond' && b.term.then === b.term.else) {
    b.body.push(t.expressionStatement(b.term.test));
    b.term = { type: 'goto', to: b.term.then };
  }
  // недостижимое — прочь
  const reach = new Set(), work = [entry];
  while (work.length) { const k = work.pop(); if (reach.has(k)) continue; if (!blocks.has(k)) return null; reach.add(k); work.push(...succ(blocks.get(k).term)); }
  for (const k of [...blocks.keys()]) if (!reach.has(k)) blocks.delete(k);
  collapse(blocks, entry);
  if (blocks.size > maxBlocks) return null;

  // обратный постпорядок, без рекурсии
  const order = [], state = new Set([entry]), stack = [[entry, 0]];
  while (stack.length) {
    const top = stack.at(-1), ss = succ(blocks.get(top[0]).term);
    if (top[1] < ss.length) { const s = ss[top[1]++]; if (!state.has(s)) { state.add(s); stack.push([s, 0]); } } else { order.push(top[0]); stack.pop(); }
  }
  order.reverse();
  const num = new Map(order.map((k, i) => [k, i]));
  const preds = new Map(order.map(k => [k, []]));
  for (const k of order) for (const s of succ(blocks.get(k).term)) preds.get(s).push(k);

  const idom = new Map([[entry, entry]]);
  const meet = (a, b) => { while (a !== b) { while (num.get(a) > num.get(b)) a = idom.get(a); while (num.get(b) > num.get(a)) b = idom.get(b); } return a; };
  for (let ch = true; ch;) {
    ch = false;
    for (const k of order.slice(1)) {
      const d = preds.get(k).filter(p => idom.has(p)).reduce((a, b) => a === null ? b : meet(a, b), null);
      if (idom.get(k) !== d) { idom.set(k, d); ch = true; }
    }
  }
  const dominates = (a, b) => { for (; num.get(b) > num.get(a);) b = idom.get(b); return a === b; };

  // естественные циклы
  const loops = new Map();
  for (const u of order) for (const v of succ(blocks.get(u).term)) {
    if (num.get(v) > num.get(u)) continue;
    if (!dominates(v, u)) return null;             // неприводимый граф
    const body = loops.get(v) ?? new Set([v]);
    const w = [u];
    while (w.length) { const x = w.pop(); if (!body.has(x)) { body.add(x); w.push(...preds.get(x)); } }
    loops.set(v, body);
  }
  const forward = k => preds.get(k).filter(p => num.get(p) < num.get(k)).length;

  // куда поставить блок: рядом с доминатором или после цикла, если он циклу не принадлежит
  const inner = new Map(), outer = new Map(), labelled = new Set();
  const put = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); labelled.add(v); };
  for (const k of order.slice(1)) {
    let after = null;
    for (let d = idom.get(k); ; d = idom.get(d)) { if (loops.get(d)?.has(idom.get(k)) && !loops.get(d).has(k)) after = d; if (d === entry) break; }
    if (after !== null) put(outer, after, k);
    else if (forward(k) >= 2) put(inner, idom.get(k), k);
  }

  const B = k => `_b${num.get(k)}`, L = k => `_l${num.get(k)}`;
  const jump = (kind, label) => { const n = kind === 'break' ? t.breakStatement(t.identifier(label)) : t.continueStatement(t.identifier(label)); n._tb = true; return n; };
  const branch = (u, v) => num.get(v) <= num.get(u) ? [jump('continue', L(v))] : labelled.has(v) ? [jump('break', B(v))] : tree(v);
  const emit = k => {
    const { body, term } = blocks.get(k);
    if (term.type === 'goto') return [...body, ...branch(k, term.to)];
    if (term.type === 'cond') return [...body, mark(t.ifStatement(term.test, t.blockStatement(branch(k, term.then)), t.blockStatement(branch(k, term.else))))];
    if (term.type === 'try') {
      const e = t.identifier(term.err + '_');
      return [mark(t.tryStatement(t.blockStatement(body), t.catchClause(e, t.blockStatement([
        t.expressionStatement(t.assignmentExpression('=', t.identifier(term.err), t.cloneNode(e))), ...branch(k, term.handler)])))), ...branch(k, term.next)];
    }
    if (term.type === 'exit') return [...body, exit === 'return' ? t.returnStatement() : jump('break', '_out')];
    return [...body];
  };
  const mark = n => { n._tb = true; return n; };
  const wrap = (acc, ys) => { for (const y of ys ?? []) acc = [mark(t.labeledStatement(t.identifier(B(y)), t.blockStatement(acc))), ...tree(y)]; return acc; };
  const tree = k => {
    let acc = wrap(emit(k), inner.get(k));
    if (loops.has(k)) acc = [mark(t.labeledStatement(t.identifier(L(k)), mark(t.whileStatement(t.booleanLiteral(true), t.blockStatement(acc)))))];
    return wrap(acc, outer.get(k));
  };
  let out;
  try { out = tree(entry); } catch (e) { if (e instanceof RangeError) return null; throw e; }
  out = [mark(t.labeledStatement(t.identifier('_out'), t.blockStatement(out)))];
  return tidy(out);
}

const isJump = s => (t.isBreakStatement(s) || t.isContinueStatement(s)) && s._tb;
const key = s => `${t.isBreakStatement(s) ? 'b' : 'c'}:${s.label?.name}`;
const abrupt = s => t.isBreakStatement(s) || t.isContinueStatement(s) || t.isReturnStatement(s) || t.isThrowStatement(s);
const NONE = new Set();

// Убираем лишние переходы и метки, не меняя порядок выполнения.
function tidy(list) {
  for (let i = 0, changed = true; changed && i < 50; i++) {
    changed = false;
    const hit = () => { changed = true; };
    list = clean(list, NONE, null, hit);
    const used = new Set();
    walk(list, s => { if (isJump(s) && s.label) used.add(s.label.name); });
    list = dropLabels(list, used, hit);
  }
  return list;
}

function clean(list, fall, loop, hit) {
  list = [...list];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (abrupt(s) && i < list.length - 1) { list.length = i + 1; hit(); }
    const last = i === list.length - 1, f = last ? fall : NONE;
    if (!s._tb) continue;
    if (isJump(s)) {
      const k = key(s);
      if (s.label && f.has(k)) { list.splice(i, 1); hit(); i = Math.max(-1, i - 2); continue; }
      if (s.label && loop && t.isBreakStatement(s) && loop.after.has(k)) { s.label = null; hit(); }
      if (s.label && loop && t.isContinueStatement(s) && loop.label === s.label.name) { s.label = null; hit(); }
      if (!s.label && t.isContinueStatement(s) && loop && f.has(`c:${loop.label}`)) { list.splice(i, 1); hit(); i = Math.max(-1, i - 2); }
    } else if (t.isIfStatement(s)) {
      s.consequent.body = clean(s.consequent.body, f, loop, hit);
      if (s.alternate) s.alternate.body = clean(s.alternate.body, f, loop, hit);
      if (s.alternate && !s.alternate.body.length) { s.alternate = null; hit(); }
      if (!s.consequent.body.length) {
        hit();
        if (s.alternate) { s.test = negate(s.test); s.consequent = s.alternate; s.alternate = null; } else list[i] = t.expressionStatement(s.test);
      }
      if (t.isIfStatement(list[i]) && s.alternate) {
        const a = s.consequent.body.at(-1), b = s.alternate.body.at(-1);
        // короткий выход из цикла/функции — вперёд, остальное без вложенности
        if (abrupt(b) && (!abrupt(a) || s.alternate.body.length < s.consequent.body.length)) {
          s.test = negate(s.test); [s.consequent, s.alternate] = [s.alternate, s.consequent];
        }
        if (abrupt(s.consequent.body.at(-1))) { list.splice(i + 1, 0, ...s.alternate.body); s.alternate = null; hit(); }
      }
    } else if (t.isTryStatement(s)) {
      s.handler.body.body = clean(s.handler.body.body, f, loop, hit);
    } else if (t.isLabeledStatement(s)) {
      if (t.isWhileStatement(s.body)) cleanLoop(s.body, s.label.name, f, hit);
      else s.body.body = clean(s.body.body, new Set([...f, `b:${s.label.name}`]), loop, hit);
    } else if (t.isWhileStatement(s)) cleanLoop(s, null, f, hit);
  }
  return list;
}

function cleanLoop(w, label, after, hit) {
  label ??= w._label;
  w._label = label;
  w.body.body = clean(w.body.body, new Set([`c:${label}`]), { label, after }, hit);
  const first = w.body.body[0];
  if (t.isBooleanLiteral(w.test, { value: true }) && t.isIfStatement(first) && first._tb && !first.alternate
    && first.consequent.body.length === 1 && isJump(first.consequent.body[0]) && t.isBreakStatement(first.consequent.body[0]) && !first.consequent.body[0].label) {
    w.test = negate(first.test);
    w.body.body.shift();
    hit();
  }
}

function walk(list, f) {
  for (const s of list) {
    f(s);
    if (t.isBlockStatement(s)) { walk(s.body, f); continue; }
    if (!s._tb) continue;
    if (t.isIfStatement(s)) { walk(s.consequent.body, f); if (s.alternate) walk(s.alternate.body, f); } else if (t.isLabeledStatement(s)) walk([s.body], f);
    else if (t.isTryStatement(s)) walk(s.handler.body.body, f);
    else if (t.isWhileStatement(s)) walk(s.body.body, f);
  }
}

function dropLabels(list, used, hit) {
  return list.flatMap(s => {
    if (!s._tb) return [s];
    if (t.isIfStatement(s)) { s.consequent.body = dropLabels(s.consequent.body, used, hit); if (s.alternate) s.alternate.body = dropLabels(s.alternate.body, used, hit); }
    if (t.isTryStatement(s)) s.handler.body.body = dropLabels(s.handler.body.body, used, hit);
    const w = t.isLabeledStatement(s) ? s.body : s;
    if (t.isWhileStatement(w) || t.isBlockStatement(w)) w.body.body ? w.body.body = dropLabels(w.body.body, used, hit) : w.body = dropLabels(w.body, used, hit);
    if (t.isLabeledStatement(s) && !used.has(s.label.name)) { hit(); return t.isWhileStatement(w) ? [w] : w.body; }
    return [s];
  });
}
