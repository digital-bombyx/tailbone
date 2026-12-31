// Код, который собирается строкой: eval(...), Function(...), setTimeout("..."), упаковщик
// Дина Эдвардса, JSFuck. Аргумент вычисляем в изоляте, сам полученный код не запускаем.
import { parseCode, traverse, print, sourceOf, closure, depsSource, t } from './ast.js';
import { Sandbox } from './sandbox.js';

const MAX_CODE = 20e6;

// Function и eval внутри изолята записывают полученный текст (нужно для JSFuck).
const CAPTURE = `(() => {
  const seen = []; globalThis.__seen = seen;
  const F = Function, ts = F.prototype.toString, names = new Map();
  const W = function Function(...a) { seen.push(a.map(String).join('\\n')); return F(...a); };
  W.prototype = F.prototype; names.set(W, 'function Function() { [native code] }');
  const E = eval, e = function (s) { if (typeof s === 'string') seen.push(s); return E(s); };
  names.set(e, 'function eval() { [native code] }');
  const has = names.has.bind(names), get = names.get.bind(names), ap = Reflect.apply;
  const s = function () { return has(this) ? get(this) : ap(ts, this, []); };
  Object.defineProperty(F.prototype, 'toString', { value: s, writable: true, configurable: true });
  Object.defineProperty(F.prototype, 'constructor', { value: W, writable: true, configurable: true });
  globalThis.Function = W; globalThis.eval = e;
})();`;

function staticString(path, code) {
  if (path.isStringLiteral()) return path.node.value;
  if (path.isTemplateLiteral() && !path.node.expressions.length) return path.node.quasis[0].value.cooked;
  const deps = closure(path);
  if (!deps) return null;
  const sb = new Sandbox({ budget: 3000 });
  try {
    const v = sb.eval(`(() => { ${depsSource(deps, code)}\nreturn (${sourceOf(path.node, code)}); })()`, { timeout: 3000 });
    return typeof v === 'string' && v.length < MAX_CODE ? v : null;
  } catch { return null; } finally { sb.dispose(); }
}

const parses = src => { try { const a = parseCode(src); return a.errors?.length ? null : a.program; } catch { return null; } };

const isFunctionCtor = p => {
  if (p.isIdentifier({ name: 'Function' })) return !p.scope.hasBinding('Function', true);
  if (!p.isMemberExpression()) return false;
  const { property, computed } = p.node;
  const name = computed ? (t.isStringLiteral(property) ? property.value : null) : property.name;
  if (name === 'Function') return p.get('object').isIdentifier() && /^(window|globalThis|self|global)$/.test(p.node.object.name);
  return name === 'constructor' && p.get('object').isFunction();
};

const isGlobalEval = p => (p.isIdentifier({ name: 'eval' }) && !p.scope.hasBinding('eval', true))
  || (p.isMemberExpression() && !p.node.computed && p.get('property').isIdentifier({ name: 'eval' })
    && p.get('object').isIdentifier() && /^(window|globalThis|self|global)$/.test(p.node.object.name));

// Имена, которые код из Function() берёт из глобальной области, не должны перехватываться локальными.
function captured(path, node) {
  const file = t.file(t.program([t.expressionStatement(t.cloneNode(node, true))]));
  let globals = [];
  traverse(file, { Program(p) { globals = Object.keys(p.scope.globals); } });
  return globals.some(n => { const b = path.scope.getBinding(n); return b && !b.scope.path.isProgram(); });
}

function buildFunction(args) {
  const body = args.at(-1) ?? '', params = args.slice(0, -1).join(',');
  const prog = parses(`(function anonymous(${params}\n) {\n${body}\n})`);
  const e = prog?.body.length === 1 && prog.body[0].expression;
  if (!t.isFunctionExpression(e)) return null;
  e.id = null;
  delete e.extra;
  return e;
}

function isJsFuck(node, code) {
  const s = sourceOf(node, code);
  return s.length > 200 && /^[\s[\]()!+;]+$/.test(s);
}

export function unpackEval(code) {
  let ast;
  try { ast = parseCode(code); } catch (e) { return { code, unpacked: 0, error: 'parse: ' + e.message }; }
  if (!/eval|Function|constructor|setTimeout|setInterval|\[\]|\(!/.test(code)) return { code, unpacked: 0 };
  let unpacked = 0;

  const inlineStatements = (path, src) => {
    const prog = parses(src);
    if (!prog || prog.sourceType === 'module') return false;
    const stmts = [...prog.directives.map(d => t.expressionStatement(t.stringLiteral(d.value.value))), ...prog.body];
    const lexical = stmts.some(s => t.isClassDeclaration(s) || (t.isVariableDeclaration(s) && s.kind !== 'var'));
    if (path.isExpressionStatement()) {
      if (!stmts.length) path.remove();
      else if (lexical) path.replaceWith(t.blockStatement(stmts));
      else path.replaceWithMultiple(stmts);
      path.skip();
      return true;
    }
    if (stmts.length === 1 && t.isExpressionStatement(stmts[0])) { path.replaceWith(stmts[0].expression); path.skip(); return true; }
    return false;
  };

  traverse(ast, {
    'CallExpression|NewExpression'(p) {
      const callee = p.get('callee'), args = p.get('arguments');

      if (p.isCallExpression() && isJsFuck(p.node, code)) {
        const sb = new Sandbox({ budget: 5000 });
        let src = null;
        try {
          sb.eval(CAPTURE);
          try { sb.eval(sourceOf(p.node, code), { timeout: 4000 }); } catch { /* полезная нагрузка без страницы падает — текст уже записан */ }
          src = JSON.parse(sb.eval('JSON.stringify(__seen)')).filter(s => !/^return\s*(?:[\w$]+|"[^"]*"|\/.*\/)$/.test(s)).at(-1) ?? null;
        } catch { /* не JSFuck */ } finally { sb.dispose(); }
        const st = p.parentPath.isExpressionStatement() ? p.parentPath : p;
        if (src && inlineStatements(st, src)) { unpacked++; return; }
        p.skip();
        return;
      }

      if (p.isCallExpression() && isGlobalEval(callee) && args.length === 1) {
        const src = staticString(args[0], code);
        if (src === null) return;
        if (inlineStatements(p.parentPath.isExpressionStatement() ? p.parentPath : p, src)) unpacked++;
        else if (!args[0].isStringLiteral()) { args[0].replaceWith(t.stringLiteral(src)); unpacked++; }
        return;
      }

      if (isFunctionCtor(callee) && args.length && args.every(a => a.isExpression())) {
        const vals = args.map(a => staticString(a, code));
        if (vals.includes(null)) return;
        const fn = buildFunction(vals);
        if (!fn || captured(p, fn)) return;
        p.replaceWith(fn); p.skip(); unpacked++;
        return;
      }

      const timer = callee.isIdentifier() ? callee.node.name
        : callee.isMemberExpression() && callee.get('object').isIdentifier({ name: 'window' }) && !callee.node.computed ? callee.node.property.name : '';
      if (/^set(Timeout|Interval)$/.test(timer) && args[0] && !args[0].isFunction() && !args[0].isIdentifier()) {
        const src = staticString(args[0], code);
        const fn = src === null ? null : buildFunction([src]);
        if (fn && !captured(p, fn)) { args[0].replaceWith(fn); unpacked++; }
      }
    },
  });
  return unpacked ? { code: print(ast), unpacked } : { code, unpacked };
}
