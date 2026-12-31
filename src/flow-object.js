// Остатки control flow flattening и dead code injection из obfuscator.io:
//  - объекты-посредники { AwqSa: function (a, b) { return a === b; }, VPuaY: "admin" }
//  - ветки, выбранные сравнением двух строковых констант: if ("SmRHA" !== "SmRHA")
// webcrack убирает их, только если сам нашёл массив строк.
import { parseCode, traverse, print, t } from './ast.js';

const keyName = p => !p.computed && t.isIdentifier(p.key) ? p.key.name : t.isStringLiteral(p.key) ? p.key.value : null;
const simple = n => t.isIdentifier(n) || t.isThisExpression(n) || (t.isLiteral(n) && !t.isTemplateLiteral(n))
  || (t.isUnaryExpression(n) && n.operator !== 'delete' && simple(n.argument))
  || ((t.isBinaryExpression(n) || t.isLogicalExpression(n)) && simple(n.left) && simple(n.right));

// function (a, b) { return a + b; }  |  function (f, x) { return f(x); }
function proxyOf(n) {
  if (!t.isFunctionExpression(n) || n.async || n.generator || !n.params.length || !n.params.every(p => t.isIdentifier(p))) return null;
  const s = n.body.body.length === 1 && n.body.body[0];
  if (!t.isReturnStatement(s) || !s.argument) return null;
  const names = n.params.map(p => p.name), e = s.argument;
  if (new Set(names).size !== names.length) return null;
  const same = list => list.length === names.length && list.every((x, i) => t.isIdentifier(x, { name: names[i] }));
  if ((t.isBinaryExpression(e) || t.isLogicalExpression(e)) && same([e.left, e.right])) return { type: t.isBinaryExpression(e) ? 'binary' : 'logical', op: e.operator, count: 2 };
  if (t.isCallExpression(e) && same([e.callee, ...e.arguments])) return { type: 'call', count: names.length };
  return null;
}

function inlineObject(path) {
  const { id, init } = path.node;
  if (!t.isIdentifier(id) || !t.isObjectExpression(init) || !init.properties.length) return 0;
  const table = new Map();
  for (const p of init.properties) {
    const k = t.isObjectProperty(p) ? keyName(p) : null;
    if (k === null || !/^[A-Za-z]{5}$/.test(k) || table.has(k)) return 0;
    const v = t.isStringLiteral(p.value) ? { type: 'string', value: p.value.value } : proxyOf(p.value);
    if (!v) return 0;
    table.set(k, v);
  }
  // случайные ключи отличаем от обычных слов из пяти букв
  if (![...table.keys()].some(k => /[A-Z]/.test(k.slice(1)))) return 0;
  const b = path.scope.getBinding(id.name);
  if (!b?.constant) return 0;
  const uses = [];
  for (const r of b.referencePaths) {
    const m = r.parentPath;
    if (!m.isMemberExpression() || r.key !== 'object') return 0;
    const k = m.node.computed ? (t.isStringLiteral(m.node.property) ? m.node.property.value : null) : m.node.property.name;
    const v = table.get(k), up = m.parentPath;
    if (!v) return 0;
    if ((up.isAssignmentExpression() && m.key === 'left') || up.isUpdateExpression() || up.isUnaryExpression({ operator: 'delete' })) return 0;
    if (v.type === 'string') { uses.push([m, v]); continue; }
    const a = up.node.arguments;
    if (!up.isCallExpression() || m.key !== 'callee' || a.length !== v.count || a.some(x => t.isSpreadElement(x))) return 0;
    if (v.type === 'logical' && !simple(a[1])) return 0;                       // иначе правая часть стала бы ленивой
    uses.push([up, v]);
  }
  // изнутри наружу: аргументы одного посредника сами бывают вызовами другого
  for (const [p, v] of uses.reverse()) {
    if (v.type === 'string') { p.replaceWith(t.stringLiteral(v.value)); continue; }
    const [x, ...rest] = p.node.arguments;
    if (v.type === 'binary') p.replaceWith(t.binaryExpression(v.op, x, rest[0]));
    else if (v.type === 'logical') p.replaceWith(t.logicalExpression(v.op, x, rest[0]));
    else p.replaceWith(t.callExpression(t.isMemberExpression(x) ? t.sequenceExpression([t.numericLiteral(0), x]) : x, rest));   // this не должен появиться
  }
  path.remove();
  return 1;
}

const verdict = n => t.isBinaryExpression(n) && /^[!=]==?$/.test(n.operator) && t.isStringLiteral(n.left) && t.isStringLiteral(n.right)
  ? (n.left.value === n.right.value) === (n.operator[0] === '=') : null;

// var и функции из выброшенной ветки видны снаружи — такую ветку оставляем
function leaks(node) {
  let hit = false;
  const visit = n => {
    if (!n || hit) return;
    if (t.isFunctionDeclaration(n) || t.isVariableDeclaration(n, { kind: 'var' })) { hit = true; return; }
    if (t.isFunction(n) || t.isExpression(n)) return;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) for (const c of [].concat(n[k] ?? [])) visit(c);
  };
  visit(node);
  return hit;
}

export function cleanFlow(code) {
  let ast;
  try { ast = parseCode(code); } catch (e) { return { code, inlined: 0, dead: 0, error: 'parse: ' + e.message }; }
  let inlined = 0, dead = 0;
  for (let ch = true; ch;) {
    ch = false;
    traverse(ast, { VariableDeclarator(p) { if (inlineObject(p)) { inlined++; ch = true; } } });
    if (ch) traverse(ast, { Program(p) { p.scope.crawl(); } });
  }
  traverse(ast, {
    ConditionalExpression(p) { const v = verdict(p.node.test); if (v !== null) { p.replaceWith(v ? p.node.consequent : p.node.alternate); dead++; } },
    IfStatement: { exit(p) {
      const v = verdict(p.node.test);
      if (v === null) return;
      const keep = v ? p.node.consequent : p.node.alternate, drop = v ? p.node.alternate : p.node.consequent;
      if (leaks(drop)) return;
      dead++;
      if (!keep) { if (p.inList) p.remove(); else p.replaceWith(t.blockStatement([])); return; }
      const flat = p.inList && t.isBlockStatement(keep) && !keep.body.some(s => t.isDeclaration(s) && !t.isVariableDeclaration(s, { kind: 'var' }));
      if (flat) p.replaceWithMultiple(keep.body); else p.replaceWith(keep);
    } },
  });
  return inlined || dead ? { code: print(ast), inlined, dead } : { code, inlined, dead };
}
