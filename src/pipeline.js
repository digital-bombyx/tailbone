import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { webcrack } from 'webcrack';
import { decodeStringArrays } from './decode.js';

const require = createRequire(import.meta.url);
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const log = (...a) => console.error('[tailbone]', ...a);

// 1. массив строк obfuscator.io
export function stageDecode(code) {
  const r = decodeStringArrays(code);
  if (r.error) log('decode: пропущено —', r.error);
  else if (r.decoded) log(`decode: расшифровано строк ${r.decoded} (${r.decoders.join(', ')})`);
  else log('decode: массива строк obfuscator.io не найдено');
  return r.code;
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
