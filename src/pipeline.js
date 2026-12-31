import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { webcrack } from 'webcrack';
import { decodeStringArrays } from './decode.js';
import { unpackEval } from './unpack-eval.js';
import { removeAntiDebug } from './antidebug.js';
import { cleanFlow } from './flow-object.js';
import { unflatten } from './unflatten.js';
import { devirtualize } from './devirt.js';
import { parseCode } from './ast.js';

const require = createRequire(import.meta.url);
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const log = (...a) => console.error('[tailbone]', ...a);

// 1. свои проходы. Каждый открывает работу другим (в eval лежит новый массив строк и т.д.),
// поэтому повторяем, пока код меняется. Сбой прохода не портит результат остальных.
const PASSES = {
  decode: c => { const r = decodeStringArrays(c); return { ...r, n: r.decoded, msg: `расшифровано строк ${r.decoded} (${(r.decoders ?? []).join(', ')})` }; },
  eval: c => { const r = unpackEval(c); return { ...r, n: r.unpacked, msg: `развёрнуто eval/Function: ${r.unpacked}` }; },
  antidebug: c => { const r = removeAntiDebug(c); return { ...r, n: r.removed, msg: `убрано ловушек: ${r.removed}` }; },
  flow: c => { const r = cleanFlow(c); return { ...r, n: r.inlined + r.dead, msg: `раскрыто объектов control flow: ${r.inlined}, убрано мёртвых веток: ${r.dead}` }; },
  unflatten: c => { const r = unflatten(c); return { ...r, n: r.flattened, msg: `распрямлено диспетчеров: ${r.flattened}` }; },
  vm: (c, { observe }) => { const r = devirtualize(c, { observe }); return { ...r, n: r.done.length, msg: `снята виртуализация: ${r.done.map(d => `${d.name} (команд ${d.ops})`).join(', ')}${r.done.some(d => d.observed) ? '; часть байткода взята из запуска в --trace' : ''}` }; },
};

export function stageStatic(code, { skip = new Set(), maxRounds = 6, observe = null } = {}) {
  const listings = [], warned = new Set();
  let total = 0;
  const warn = m => { if (!warned.has(m)) { warned.add(m); log(m); } };
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    for (const [name, pass] of Object.entries(PASSES)) {
      if (skip.has(name)) continue;
      let r;
      try {
        r = pass(code, { observe });
        if (r.n) parseCode(r.code);
      } catch (e) { warn(`${name}: пропущено — ${e.message.split('\n')[0]}`); continue; }
      if (r.error) warn(`${name}: ${r.error}`);
      for (const f of r.failed ?? []) warn(`${name}: не снято — ${f}`);
      if (!r.n) continue;
      log(`${name}: ${r.msg}`);
      if (r.done) listings.push(...r.done);
      code = r.code; total += r.n; changed = true;
    }
    if (!changed) break;
  }
  return { code, total, listings };
}

// 2. webcrack: остальная деобфускация и чистка. Падает — оставляем как было.
export async function stageWebcrack(code) {
  try {
    const r = await webcrack(code, { jsx: true, unpack: false, deobfuscate: true, unminify: true, mangle: false });
    log('webcrack: ok');
    return r.code;
  } catch (e) {
    log('webcrack: пропущено —', e.message.split('\n')[0]);
    return code;
  }
}

// Порядок важен: webcrack узнаёт антиотладку и control flow obfuscator.io по нетронутому коду
// и только если сам нашёл массив строк. Поэтому сначала он, а свои проходы добирают остальное.
export async function deobfuscate(code, { skip = new Set(), useWebcrack = true, observe = null } = {}) {
  const listings = [];
  const onlyEval = new Set([...Object.keys(PASSES).filter(n => n !== 'eval'), ...skip]);
  const crack = async c => useWebcrack ? await stageWebcrack(c) : c;
  // в eval может лежать ещё один обфусцированный слой — webcrack должен увидеть и его
  for (let i = 0; i < 5; i++) {
    code = await crack(code);
    const r = stageStatic(code, { skip: onlyEval, maxRounds: 1 });
    code = r.code;
    if (!r.total) break;
  }
  for (let i = 0; i < 3; i++) {
    const r = stageStatic(code, { skip, observe });
    listings.push(...r.listings);
    if (!r.total) break;
    code = await crack(r.code);
  }
  return { code, listings };
}

// 3. wakaru: современный синтаксис, распаковка бандла
export function stageWakaru(inFile, outPath, { unpack = false, level = 'standard' } = {}) {
  const pkg = require.resolve('@wakaru/cli/package.json');
  const meta = require(pkg);
  const bin = path.join(path.dirname(pkg), typeof meta.bin === 'string' ? meta.bin : meta.bin.wakaru);
  const args = [bin, inFile, '-o', outPath, '--level', level];
  if (unpack) args.push('--unpack');
  const r = spawnSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) { log('wakaru: ошибка, код', r.status); return false; }
  log('wakaru: ok');
  return true;
}

// 4. humanify + локальная модель через OpenAI-совместимый сервер
export function humanifyArgs(inFile, outFile, llm) {
  return ['openai', inFile, '-o', outFile, '--base-url', llm.url, '--model', llm.model,
    '-k', llm.apiKey || 'local', '--context-size', String(llm.contextSize ?? 500),
    '--timeout-seconds', String(llm.timeoutSeconds ?? 1800), '--progress'];
}

// Дополнительные поля запроса к модели. По умолчанию рассуждения выключены:
// «думающие» модели (Qwen3) иначе пишут сотни токенов ради одного имени.
export function humanifyEnv(llm) {
  const extra = { ...(llm.extraBody ?? {}) };
  if (!llm.think) extra.chat_template_kwargs = { ...(extra.chat_template_kwargs ?? {}), enable_thinking: false };
  return Object.keys(extra).length ? { HUMANIFY_EXTRA_BODY: JSON.stringify(extra) } : {};
}

async function serverUp(url) {
  try { return (await fetch(url.replace(/\/$/, '') + '/models')).ok; } catch { return false; }
}

async function ensureServer(llm) {
  if (await serverUp(llm.url)) return null;
  if (!llm.server) throw new Error(`LLM-сервер ${llm.url} не отвечает, а llm.server в tailbone.config.json не задан`);
  const port = new URL(llm.url).port || '8080';
  log('запускаю', llm.server, 'с', path.basename(llm.modelPath));
  const proc = spawn(llm.server, ['-m', llm.modelPath, '--port', port, '-c', String(llm.ctx), '-t', String(llm.threads)],
    { stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 600; i++) {
    if (await serverUp(llm.url)) return proc;
    if (proc.exitCode !== null) throw new Error('llama-server завершился, код ' + proc.exitCode);
    await new Promise(r => setTimeout(r, 1000));
  }
  proc.kill();
  throw new Error('llama-server не поднялся за 10 минут');
}

export async function stageHumanify(inFile, outFile, llm, { dryRun = false } = {}) {
  const exe = path.join(ROOT, 'bin', process.platform === 'win32' ? 'humanify.exe' : 'humanify');
  if (!fs.existsSync(exe)) throw new Error('нет ' + exe + ' — собери humanify и положи в bin/');
  const args = humanifyArgs(inFile, outFile, llm);
  if (dryRun) { log('humanify (dry-run):', JSON.stringify(humanifyEnv(llm)), exe, args.join(' ')); return true; }
  const server = await ensureServer(llm);
  try {
    const r = spawnSync(exe, args, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...humanifyEnv(llm) } });
    if (r.status !== 0) { log('humanify: ошибка, код', r.status); return false; }
    log('humanify: ok');
    return true;
  } finally {
    server?.kill();
  }
}
