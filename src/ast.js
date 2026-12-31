// Общие помощники для работы с AST.
import { parse } from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';

export { t };
export const traverse = traverseMod.default ?? traverseMod;
const generate = generateMod.default ?? generateMod;

export const parseCode = code => parse(code, {
  sourceType: 'unambiguous',
  plugins: ['jsx'],
  errorRecovery: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
});

export const print = (node, opts = {}) => generate(node, { jsescOption: { minimal: true }, ...opts }).code;

// Исходный текст узла, если он есть. Печатать заново хуже: self-defending код проверяет своё форматирование.
export const sourceOf = (node, code) =>
  Number.isInteger(node.start) && Number.isInteger(node.end) ? code.slice(node.start, node.end) : print(node, { compact: true });

// Глобальные имена, вычисление которых в пустом изоляте не зависит от страницы.
export const PURE_GLOBALS = new Set(['undefined', 'NaN', 'Infinity', 'atob', 'btoa', 'escape', 'unescape',
  'String', 'Number', 'Array', 'Object', 'Boolean', 'RegExp', 'JSON', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'decodeURIComponent', 'encodeURIComponent', 'decodeURI', 'encodeURI', 'Uint8Array', 'Math', 'Map', 'Set', 'Symbol']);

const isSelfContained = n => t.isFunctionExpression(n) || t.isArrowFunctionExpression(n)
  || t.isLiteral(n) || t.isArrayExpression(n) || t.isCallExpression(n) || t.isMemberExpression(n)
  || t.isBinaryExpression(n) || t.isUnaryExpression(n);

// Собирает объявления, от которых зависит узел. null — узел зависит от чего-то, что нельзя вычислить отдельно.
export function closure(path, { deps = new Set(), maxDeps = 60 } = {}) {
  let ok = true;
  const visitId = p => {
    if (!ok) return;
    const name = p.node.name;
    const b = p.scope.getBinding(name);
    if (!b) { if (!PURE_GLOBALS.has(name)) ok = false; return; }
    if (b.path === path || b.path.isDescendant(path)) return;   // объявлено внутри самого узла
    if (deps.has(b.path)) return;
    const d = b.path;
    const fnDecl = d.isFunctionDeclaration();
    const constVar = d.isVariableDeclarator() && t.isIdentifier(d.node.id) && d.node.init && isSelfContained(d.node.init);
    if ((!fnDecl && !constVar) || (!fnDecl && !b.constant) || deps.size >= maxDeps) { ok = false; return; }
    if (constVar && !readOnlyUses(b, path)) { ok = false; return; }
    deps.add(d);
    if (!closure(fnDecl ? d : d.get('init'), { deps, maxDeps })) ok = false;
  };
  const bad = p => { ok = false; p.stop(); };
  if (path.isReferencedIdentifier()) visitId(path);
  else if (path.isThisExpression()) ok = false;
  else path.traverse({
    ReferencedIdentifier: visitId,
    AssignmentExpression(p) { if (writesOutside(p.node.left, p, path)) bad(p); },
    UpdateExpression(p) { if (writesOutside(p.node.argument, p, path)) bad(p); },
    ThisExpression(p) { if (!p.findParent(q => q.isFunction() && !q.isArrowFunctionExpression() && (q === path || q.isDescendant(path)))) bad(p); },
    AwaitExpression: bad, YieldExpression: bad, Import: bad, ImportExpression: bad,
  });
  return ok ? deps : null;
}

function writesOutside(target, p, root) {
  if (!t.isIdentifier(target)) return false;
  const b = p.scope.getBinding(target.name);
  return !b || !(b.path === root || b.path.isDescendant(root));
}

// Переменная с массивом/объектом годится, только если её нигде не меняют на месте.
function readOnlyUses(binding, except) {
  if (t.isLiteral(binding.path.node.init) || t.isFunction(binding.path.node.init)) return true;
  return binding.referencePaths.every(r => {
    if (r === except || r.isDescendant(except)) return true;
    const m = r.parentPath;
    if (!m.isMemberExpression() || r.key !== 'object') return false;
    const g = m.parentPath;
    if (g.isAssignmentExpression() && m.key === 'left') return false;
    if (g.isUpdateExpression() || g.isUnaryExpression({ operator: 'delete' })) return false;
    return !(g.isCallExpression() && m.key === 'callee' && !m.node.computed
      && /^(push|pop|shift|unshift|splice|sort|reverse|fill)$/.test(m.node.property.name));
  });
}

// Объявления зависимостей в порядке исходника — готовый текст для песочницы.
export function depsSource(deps, code) {
  return [...deps].sort((a, b) => (a.node.start ?? 0) - (b.node.start ?? 0))
    .map(d => d.isFunctionDeclaration() ? sourceOf(d.node, code) : `var ${d.node.id.name} = (${sourceOf(d.node.init, code)});`)
    .join('\n');
}

export function toLiteral(v) {
  if (v === undefined) return t.unaryExpression('void', t.numericLiteral(0));
  if (v === null) return t.nullLiteral();
  if (typeof v === 'string') return t.stringLiteral(v);
  if (typeof v === 'boolean') return t.booleanLiteral(v);
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return t.identifier('NaN');
    const abs = Math.abs(v) === Infinity ? t.identifier('Infinity') : t.numericLiteral(Math.abs(v));
    return v < 0 || Object.is(v, -0) ? t.unaryExpression('-', abs) : abs;
  }
  return null;
}
