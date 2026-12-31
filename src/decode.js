// Расшифровка «массива строк» obfuscator.io.
// Находим массив, расшифровщик и IIFE вращения, исполняем только их в isolated-vm
// и подставляем вместо вызовов готовые строки. Работает на любом уровне вложенности.
import { parseCode, traverse, print, sourceOf, closure, depsSource, t } from './ast.js';
import { Sandbox } from './sandbox.js';

const GENERATED = /^(?:a\d+_)?_0x[0-9a-f]+$/i;
const strings = n => t.isArrayExpression(n) && n.elements.length > 0 && n.elements.every(e => t.isStringLiteral(e));

function hasBigArray(fnPath) {
  const min = GENERATED.test(fnPath.node.id.name) ? 1 : 5;
  let found = false;
  fnPath.traverse({ ArrayExpression(p) { if (strings(p.node) && p.node.elements.length >= min) { found = true; p.stop(); } } });
  return found;
}

const within = (p, root) => p === root || p.isDescendant(root);
const literal = a => t.isNumericLiteral(a) || t.isStringLiteral(a) ? a.value
  : t.isUnaryExpression(a, { operator: '-' }) && t.isNumericLiteral(a.argument) ? -a.argument.value : undefined;

function findHolders(ast) {
  const out = [];
  traverse(ast, {
    FunctionDeclaration(p) {
      if (!p.node.id || !hasBigArray(p)) return;
      // берём саму функцию-массив, а не обёртку всего приложения вокруг неё
      let inner = false;
      p.traverse({ FunctionDeclaration(q) { if (q.node.id && hasBigArray(q)) { inner = true; q.stop(); } } });
      if (!inner) out.push(p.parentPath.scope.getBinding(p.node.id.name));
    },
    VariableDeclarator(p) {
      if (t.isIdentifier(p.node.id) && GENERATED.test(p.node.id.name) && strings(p.node.init)) out.push(p.scope.getBinding(p.node.id.name));
    },
  });
  return out.filter(Boolean);
}

// функция, объявленная рядом с массивом, внутри которой лежит ссылка на него
function ownerFunction(ref, scope) {
  let owner = null;
  for (let p = ref.parentPath; p && p.scope !== scope.parent; p = p.parentPath) {
    if (p.isFunctionDeclaration() && p.parentPath.scope === scope) owner = { path: p, name: p.node.id.name };
    if ((p.isFunctionExpression() || p.isArrowFunctionExpression()) && p.parentPath.isVariableDeclarator()
      && p.parentPath.scope === scope && t.isIdentifier(p.parent.id)) owner = { path: p.parentPath, name: p.parent.id.name };
  }
  return owner;
}

// IIFE вращения: (function(arr, n){...})(arrayFn, 123456), в том числе склеенный через запятую.
function rotationCall(ref) {
  const c = ref.parentPath;
  if (!c.isCallExpression() || ref.listKey !== 'arguments') return null;
  if (!c.get('callee').isFunction()) return null;
  if (!c.node.arguments.some(a => t.isNumericLiteral(a) || t.isUnaryExpression(a) || t.isBinaryExpression(a))) return null;
  let top = c;
  while (top.parentPath.isUnaryExpression()) top = top.parentPath;
  return top.parentPath.isSequenceExpression() || top.parentPath.isExpressionStatement() ? { call: c, top } : null;
}

function decodeGroup(holder, code, budget) {
  const scope = holder.scope;
  const decoders = new Map(), rotations = [];
  for (const ref of holder.referencePaths) {
    if (within(ref, holder.path)) continue;
    const rot = rotationCall(ref);
    if (rot) { rotations.push(rot); continue; }
    const o = ownerFunction(ref, scope);
    if (o && o.path !== holder.path) decoders.set(o.name, o.path);
  }
  if (!decoders.size) return { decoded: 0 };

  const deps = new Set([holder.path]);
  for (const p of decoders.values()) deps.add(p);
  // вспомогательные функции расшифровщика (например, base64/rc4 отдельно)
  for (const p of [...deps]) closure(p, { deps });

  const sb = new Sandbox({ budget });
  let decoded = 0, unresolved = 0, failures = 0, error;
  const owned = new Set([holder.path, ...decoders.values()]);
  try {
    const setup = depsSource(new Set([...deps].filter(d => d.isFunctionDeclaration() || d.isVariableDeclarator())), code)
      + '\n' + rotations.map(r => `(${sourceOf(r.call.node, code)});`).join('\n');
    sb.eval(setup, { timeout: budget });
    sb.eval('globalThis.__tb = [' + [...decoders.keys()].join(',') + ']');

    let next = decoders.size;
    const inOwned = p => [...owned].some(o => within(p, o)) || rotations.some(r => within(p, r.call));
    const call = (id, vals) => {
      const src = `(() => { const f = __tb[${id}], a = ${JSON.stringify(vals)}, x = f(...a), y = f(...a); return typeof x === 'string' && x === y ? x : undefined; })()`;
      try { return sb.eval(src, { timeout: 500 }); } catch (e) { if (/timed out|лимит/.test(e.message)) failures++; return undefined; }
    };

    // Обёртка вида function w(a, b) { return dec(b - 0x1f, a); }
    const wrapperOf = ref => {
      const c = ref.parentPath;
      if (!c.isCallExpression() || ref.key !== 'callee' || !c.parentPath.isReturnStatement()) return null;
      const fn = c.getFunctionParent();
      if (!fn || fn.node.body.body?.length !== 1 || !fn.node.params.every(x => t.isIdentifier(x))) return null;
      const params = new Set(fn.node.params.map(x => x.name));
      let ok = true;
      c.traverse({ Identifier(p) { if (p !== ref && p.isReferencedIdentifier() && !params.has(p.node.name)) ok = false; } });
      if (!ok || !params.size) return null;
      if (fn.isFunctionDeclaration()) return { fn, name: fn.node.id.name, path: fn, binding: fn.parentPath.scope.getBinding(fn.node.id.name) };
      const d = fn.parentPath;
      if (d.isVariableDeclarator() && t.isIdentifier(d.node.id)) return { fn, name: d.node.id.name, path: d, binding: d.scope.getBinding(d.node.id.name) };
      return null;
    };

    const seen = new Set();
    const resolve = (binding, id) => {
      if (!binding || seen.has(binding)) return;
      seen.add(binding);
      if (!binding.constant && binding.constantViolations.some(v => !inOwned(v))) { unresolved++; return; }
      for (const ref of binding.referencePaths) {
        if (inOwned(ref)) continue;
        if (failures >= 3) { unresolved++; continue; }
        const parent = ref.parentPath;
        if (parent.isVariableDeclarator() && ref.key === 'init' && t.isIdentifier(parent.node.id)) {
          owned.add(parent);
          resolve(parent.scope.getBinding(parent.node.id.name), id);
          continue;
        }
        const w = wrapperOf(ref);
        if (w?.binding) {
          const src = w.fn.isFunctionDeclaration() || w.fn.isFunctionExpression() || w.fn.isArrowFunctionExpression() ? sourceOf(w.fn.node, code) : null;
          sb.eval(`__tb.push((function(${ref.node.name}){ return (${src}); })(__tb[${id}]))`);
          owned.add(w.path);
          resolve(w.binding, next++);
          continue;
        }
        if (parent.isCallExpression() && ref.key === 'callee' && parent.node.arguments.length) {
          const vals = parent.node.arguments.map(literal);
          const s = vals.includes(undefined) ? undefined : call(id, vals);
          if (typeof s === 'string') { parent.replaceWith(t.stringLiteral(s)); decoded++; continue; }
        }
        unresolved++;
      }
    };
    let i = 0;
    for (const [name] of decoders) resolve(scope.getBinding(name), i++);
  } catch (e) { error = 'sandbox: ' + e.message; } finally { sb.dispose(); }
  if (failures) error = `вызовов расшифровщика прервано по времени: ${failures}`;

  // Всё расшифровано — сам расшифровщик больше не нужен.
  const holderFree = holder.referencePaths.every(r => rotations.some(x => within(r, x.call)) || [...owned].some(o => within(r, o)));
  if (decoded && !unresolved && !error && holderFree) {
    for (const r of rotations) if (r.top.node) r.top.remove();
    for (const o of owned) if (o.node && !o.removed) o.remove();
  }
  return { decoded, error, names: [...decoders.keys()] };
}

export function decodeStringArrays(code, { timeout = 10000 } = {}) {
  let ast, holders;
  try { ast = parseCode(code); holders = findHolders(ast); } catch (e) { return { code, decoded: 0, error: 'parse: ' + e.message }; }
  let decoded = 0;
  const decoders = [], errors = [];
  for (const h of holders) {
    const r = decodeGroup(h, code, timeout);
    decoded += r.decoded;
    if (r.decoded) decoders.push(...r.names);
    if (r.error) errors.push(r.error);
  }
  const error = errors[0];
  if (!decoded) return { code, decoded, error };

  // obj["prop"] -> obj.prop там, где это валидный идентификатор
  traverse(ast, {
    MemberExpression(p) {
      const { property, computed } = p.node;
      if (computed && t.isStringLiteral(property) && t.isValidIdentifier(property.value, false)) {
        p.node.property = t.identifier(property.value);
        p.node.computed = false;
      }
    },
  });
  return { code: print(ast), decoded, decoders, error };
}
