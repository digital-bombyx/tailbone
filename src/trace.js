// --trace: запуск образца в изоляте с поддельным браузером или Node и журналом действий.
// Настоящей сети, файлов и процессов у кода нет, показывается только то, что он пытался сделать.
import ivm from 'isolated-vm';
import fs from 'node:fs';
import path from 'node:path';
import { parseCode, traverse, print, t } from './ast.js';
import { Sandbox } from './sandbox.js';
import { TRACE_ENV } from './trace-env.js';

const MAX_EVENTS = 5000, MAX_PER_TYPE = 1000, MAX_BYTES = 40e6;
const readable = s => { const bad = s.match(/[^\p{L}\p{N}\p{P}\p{S}\s]|[\x80-\xff]/gu)?.length ?? 0; return bad / s.length < 0.2; };

export function guessEnv(code) {
  if (/\b(document|window|navigator|localStorage|location)\b/.test(code)) return 'browser';
  return /\brequire\s*\(|\bprocess\s*\.|\bmodule\.exports\b|\bBuffer\b|from\s*['"]node:/.test(code) ? 'node' : 'browser';
}

// Прямой eval(x) -> (__tb_a(), eval(__tb_h(x))): eval остаётся прямым и видит локальные переменные.
export function instrument(code) {
  if (!/\beval\b/.test(code) || code.length > 20e6) return code;
  let ast;
  try { ast = parseCode(code); } catch { return code; }
  if (ast.errors?.length) return code;
  const ins = [];
  traverse(ast, {
    CallExpression(p) {
      const c = p.node.callee, a = p.node.arguments[0];
      if (!t.isIdentifier(c, { name: 'eval' }) || p.node.optional || p.scope.hasBinding('eval', true) || !a || t.isSpreadElement(a)) return;
      ins.push([p.node.start, '(__tb_a(),'], [a.start, '__tb_h('], [a.end, ')'], [p.node.end, ')']);
    },
  });
  // при равных позициях закрывающие скобки идут раньше открывающих
  ins.sort((x, y) => x[0] - y[0] || (x[1] === ')' ? 0 : 1) - (y[1] === ')' ? 0 : 1));
  let out = '', at = 0;
  for (const [pos, s] of ins) { out += code.slice(at, pos) + s; at = pos; }
  return out + code.slice(at);
}

// ES-модуль превращаем в обычный скрипт: import -> require/заглушка, export убираем.
function demodule(code) {
  let ast;
  try { ast = parseCode(code); } catch { return code; }
  if (!ast.program.body.some(s => t.isImportOrExportDeclaration(s))) return code;
  ast.program.body = ast.program.body.flatMap(s => {
    if (t.isImportDeclaration(s)) {
      const req = t.callExpression(t.identifier('require'), [s.source]);
      if (!s.specifiers.length) return [t.expressionStatement(req)];
      return s.specifiers.map(x => t.variableDeclaration('const', [t.variableDeclarator(x.local,
        t.isImportSpecifier(x) ? t.memberExpression(t.cloneNode(req), t.isStringLiteral(x.imported) ? x.imported : t.identifier(x.imported.name), t.isStringLiteral(x.imported)) : t.cloneNode(req))]));
    }
    if (t.isExportNamedDeclaration(s)) return s.declaration ? [s.declaration] : [];
    if (t.isExportDefaultDeclaration(s)) return t.isDeclaration(s.declaration) && s.declaration.id ? [s.declaration] : [t.expressionStatement(t.isDeclaration(s.declaration) ? t.toExpression(s.declaration) : s.declaration)];
    return t.isExportAllDeclaration(s) ? [] : [s];
  });
  return print(ast);
}

export function traceCode(code, { env, url, timeoutMs = 10000, har = null, sight = null } = {}) {
  url ??= har?.page ?? 'https://example.com/';
  env ??= guessEnv(code);
  const events = [], notes = [...(har?.notes ?? [])];
  const seen = new Map(), perType = new Map();
  let bytes = 0, dropped = 0;
  const emit = new ivm.Callback(s => {
    if (typeof s !== 'string') return;
    if (s.length > MAX_BYTES) { dropped++; return; }
    try {
      const e = JSON.parse(s);
      if (typeof e?.api !== 'string' || typeof e.type !== 'string' || !Array.isArray(e.args)) return;
      // повторы (ловушки с debugger, опросы по таймеру) только считаем, чтобы не вытеснили остальное
      const key = JSON.stringify([e.type, e.api, e.args, e.code]);
      const same = seen.get(key);
      if (same) { same.count = (same.count ?? 1) + 1; return; }
      const n = perType.get(e.type) ?? 0;
      if (events.length >= MAX_EVENTS || n >= MAX_PER_TYPE || (bytes += s.length) > MAX_BYTES) { dropped++; return; }
      perType.set(e.type, n + 1);
      seen.set(key, e);
      events.push(e);
    } catch { /* мусор от образца */ }
  });
  const xform = new ivm.Callback(s => typeof s === 'string' ? instrument(s) : '');
  const sb = new Sandbox({ memoryMb: 256, budget: timeoutMs });
  const src = demodule(code);
  if (src !== code && env === 'browser') env = /\bdocument\b|\bwindow\b/.test(code) ? env : 'node';
  try {
    const tick = sb.context.evalClosureSync(TRACE_ENV, [emit, xform, env, url, har ? JSON.stringify(har.entries) : '', sight ? new ivm.Callback((id, s) => { if (typeof id === 'string' && typeof s === 'string') sight(id, s); }) : undefined], { result: { reference: true }, timeout: 3000 });
    try { sb.eval(instrument(src), { timeout: Math.max(1000, timeoutMs * 0.6) }); } catch (e) { notes.push('основной код: ' + e.message); }
    for (let i = 0; i < 300 && !sb.isolate.isDisposed && sb.left > 0; i++) {
      const t0 = performance.now();
      let more;
      try { more = tick.applySync(undefined, [], { timeout: Math.max(1, Math.ceil(Math.min(1000, sb.left))) }); } catch (e) { notes.push('таймер: ' + e.message); more = true; }
      sb.left -= performance.now() - t0;
      if (!more) break;
    }
    if (sb.left <= 0) notes.push('время вышло, журнал неполный');
  } catch (e) { notes.push('среда: ' + e.message); } finally { sb.dispose(); }
  if (dropped) notes.push(`журнал переполнен, отброшено событий: ${dropped}`);

  const codes = [], strings = [];
  const seenCode = new Map(), seenStr = new Set();
  for (const e of events) {
    if (e.type === 'code' && typeof e.code === 'string') {
      if (!seenCode.has(e.code)) { seenCode.set(e.code, codes.length + 1); codes.push({ api: e.api, args: e.args, code: e.code }); }
      e.codeId = seenCode.get(e.code);
      delete e.code;
    } else if (e.type === 'string' && !seenStr.has(e.args[0])) { seenStr.add(e.args[0]); strings.push(e.args[0]); }
  }
  const urls = new Set();
  const text = [JSON.stringify(events.filter(e => e.type !== 'code').map(e => e.args)), ...codes.map(c => c.code)].join('\n');
  for (const m of text.matchAll(/\b(?:https?|wss?|ftp):\/\/[^\s"'`<>\\)]+/g)) urls.add(m[0]);
  return { env, events, codes, strings, urls: [...urls], notes };
}

// Наблюдатель для --vm: запускаем образец и смотрим, с какими данными он вызывает интерпретатор.
// Значение, которое от вызова к вызову меняется, не возвращаем: подставлять его нельзя.
export function observer(opts) {
  return (points, code) => {
    const ins = [], nodes = new Map(), keys = new Map(), vars = new Map();
    points.forEach((p, i) => {
      const bare = p.statement;                      // без скобок: перед ними может не стоять точка с запятой
      ins.push([p.call.start, 1, `${bare ? '' : '('}__tb_v("${i}",[${p.vars.map(n => `()=>${n}`).join()}]),`]);
      if (!bare) ins.push([p.call.end, 0, ')']);
      p.vars.forEach((n, j) => keys.set(`${i}:${j}`, v => { if (!vars.has(p.call)) vars.set(p.call, new Map()); vars.get(p.call).set(n, v); }));
      p.args.forEach((a, j) => { ins.push([a.start, 1, `__tb_o("${i}/${j}",(`], [a.end, 0, '))']); keys.set(`${i}/${j}`, v => nodes.set(a, v)); });
    });
    ins.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let out = '', at = 0;
    for (const [pos, , s] of ins) { out += code.slice(at, pos) + s; at = pos; }
    const got = new Map();
    traceCode(out + code.slice(at), { ...opts, sight: (id, s) => got.set(id, s) });
    for (const [id, s] of got) if (s && s.length < 20e6) { try { keys.get(id)?.(JSON.parse(s)); } catch { /* повреждено образцом */ } }
    return { nodes, vars };
  };
}

const TITLES = { network: 'Сеть и переходы', har: 'Ответы из HAR', storage: 'Cookie, хранилище, окружение', call: 'Вызовы API', new: 'Созданные объекты', set: 'Записи в свойства', dom: 'DOM', timer: 'Таймеры', listen: 'Подписки на события', console: 'Консоль', error: 'Ошибки образца' };

export function traceReport(r) {
  const out = [`Среда: ${r.env}. Событий: ${r.events.length}. Созданных фрагментов кода: ${r.codes.length}.`,
    'Показан только выполненный путь: ветки, до которых код не дошёл, сюда не попали.'];
  for (const n of r.notes) out.push('! ' + n);
  const section = (title, lines) => { if (lines.length) out.push('', `== ${title} (${lines.length}) ==`, ...lines.slice(0, 200), ...(lines.length > 200 ? ['… полный список в report.json'] : [])); };
  section('Адреса', r.urls);
  section('Код, созданный на лету', r.codes.map((c, i) => `code-${String(i + 1).padStart(3, '0')}.js  ${c.api}  ${c.code.length} симв.`));
  const strings = r.strings.filter(readable), garbage = r.strings.length - strings.length;
  if (garbage) out.push(`Нечитаемых промежуточных строк: ${garbage}, они только в report.json.`);
  section('Расшифрованные строки', strings.map(s => JSON.stringify(s).slice(0, 300)));
  for (const [type, title] of Object.entries(TITLES)) {
    const count = new Map();
    for (const e of r.events) if (e.type === type) { const l = `${e.api}(${e.args.map(a => JSON.stringify(a)).join(', ').slice(0, 400)})`; count.set(l, (count.get(l) ?? 0) + (e.count ?? 1)); }
    section(title, [...count].map(([l, n]) => n > 1 ? `${l}  ×${n}` : l));
  }
  // тексты приходят от образца: управляющие символы терминала в отчёт не пускаем
  return out.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?') + '\n';
}

export function saveTrace(r, dir) {
  fs.mkdirSync(dir, { recursive: true });
  // убираем только свои файлы прошлого запуска
  for (const f of fs.readdirSync(dir)) if (/^(code-\d+(\.vm)?\.js|report\.(json|txt))$/.test(f)) fs.rmSync(path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'report.txt'), traceReport(r));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(r, null, 1));
  r.codes.forEach((c, i) => fs.writeFileSync(path.join(dir, `code-${String(i + 1).padStart(3, '0')}.js`), c.code));
}
