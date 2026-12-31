// Антиотладка: debugger и пустые таймеры/вызовы, которые остаются после его удаления.
import { parseCode, traverse, print, t } from './ast.js';

const emptyFn = n => t.isFunction(n) && !n.async && !n.generator && t.isBlockStatement(n.body) && !n.body.body.length && n.params.every(p => t.isIdentifier(p));
const TIMER = /^set(Timeout|Interval)$/;

export function removeAntiDebug(code) {
  if (!/\bdebugger\b/.test(code)) return { code, removed: 0 };
  let ast;
  try { ast = parseCode(code); } catch (e) { return { code, removed: 0, error: 'parse: ' + e.message }; }
  let removed = 0;
  // чистим только функции, в которых действительно был debugger
  const touched = new WeakSet();
  traverse(ast, {
    DebuggerStatement(p) {
      const fn = p.getFunctionParent();
      if (fn) touched.add(fn.node);
      if (p.inList) p.remove(); else p.replaceWith(t.blockStatement([]));
      removed++;
    },
  });
  for (let changed = removed > 0; changed;) {
    changed = false;
    traverse(ast, {
      ExpressionStatement(p) {
        const e = p.node.expression;
        if (!t.isCallExpression(e)) return;
        const c = e.callee, a = e.arguments;
        const target = t.isMemberExpression(c) && !c.computed && /^(call|apply)$/.test(c.property.name) ? c.object : c;
        const timer = t.isIdentifier(c) && TIMER.test(c.name) && !p.scope.hasBinding(c.name, true);
        const fn = timer ? a[0] : target;
        const rest = timer ? a.slice(1) : a;
        if (!emptyFn(fn) || !touched.has(fn) || !rest.every(x => t.isLiteral(x) && !t.isTemplateLiteral(x))) return;
        const outer = p.getFunctionParent();
        if (outer) touched.add(outer.node);
        p.remove();
        removed++; changed = true;
      },
    });
  }
  return removed ? { code: print(ast), removed } : { code, removed };
}
