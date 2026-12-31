#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, deobfuscate, stageStatic, stageWakaru, stageHumanify } from './pipeline.js';
import { traceCode, traceReport, saveTrace, observer } from './trace.js';
import { readHar } from './har.js';

const HELP = `tailbone — деобфускация и разбор JS-бандлов

Использование:
  tailbone <input.js> [опции]

Этапы: webcrack и свои проходы (строки, eval, антиотладка, control flow,
       с --vm — виртуализация) → wakaru → humanify (только с --ai)

Опции:
  -o, --output <путь>   файл результата (по умолчанию <имя>.tb.js),
                        с --unpack — папка (по умолчанию <имя>.tb/)
  -u, --unpack          разложить бандл на модули (wakaru --unpack)
      --ai              переименовать переменные локальной моделью (humanify)
      --dry-run         с --ai: только показать команду humanify, модель не запускать
      --level <уровень> агрессивность wakaru: minimal | standard | aggressive
      --keep            сохранить промежуточные файлы этапов рядом с результатом
      --vm              снять виртуализацию: восстановить программу из байткода
                        и сохранить листинг команд в <имя>.vm.txt (экспериментально)
      --trace           выполнить образец в изоляции с поддельной средой и записать,
                        что он делает, в папку <имя>.trace/. Вместе с --vm: если байткод
                        или ключ появляются только при запуске, взять их оттуда
      --trace-env <среда>   browser | node (по умолчанию определяется по коду)
      --trace-url <адрес>   какой адрес страницы видит образец (https://example.com/)
      --trace-har <файл>    отвечать на запросы образца записью из DevTools (.har)
      --trace-time <сек>    сколько времени дать образцу (10)
      --no-decode       пропустить расшифровку массива строк
      --no-eval         не разворачивать eval/Function
      --no-antidebug    оставить debugger и связанные с ним таймеры
      --no-unflatten    не распрямлять control flow
      --no-webcrack     пропустить webcrack
      --no-wakaru       пропустить wakaru
      --config <файл>   конфиг (по умолчанию tailbone.config.json в папке tailbone,
                        а если его нет — tailbone.config.example.json)
  -h, --help            эта справка
`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: 'string', short: 'o' },
    unpack: { type: 'boolean', short: 'u' },
    ai: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    level: { type: 'string', default: 'standard' },
    keep: { type: 'boolean' },
    vm: { type: 'boolean' },
    trace: { type: 'boolean' },
    'trace-env': { type: 'string' },
    'trace-url': { type: 'string' },
    'trace-har': { type: 'string' },
    'trace-time': { type: 'string' },
    'no-decode': { type: 'boolean' },
    'no-eval': { type: 'boolean' },
    'no-antidebug': { type: 'boolean' },
    'no-unflatten': { type: 'boolean' },
    'no-webcrack': { type: 'boolean' },
    'no-wakaru': { type: 'boolean' },
    config: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (o.help || positionals.length !== 1) {
  process.stdout.write(HELP);
  process.exit(o.help ? 0 : 1);
}

const traceTime = Number(o['trace-time'] ?? 10);
if (o['trace-env'] && !['browser', 'node'].includes(o['trace-env'])) { console.error('[tailbone] --trace-env: browser или node'); process.exit(1); }
if (!(traceTime > 0 && traceTime <= 600)) { console.error('[tailbone] --trace-time: от 1 до 600 секунд'); process.exit(1); }

for (const k of ['trace-env', 'trace-url', 'trace-har', 'trace-time']) if (o[k] !== undefined && !o.trace) { console.error(`[tailbone] --${k} работает только вместе с --trace`); process.exit(1); }

const input = path.resolve(positionals[0]);
const base = path.join(path.dirname(input), path.basename(input).replace(/\.[cm]?js$/i, ''));
const output = path.resolve(o.output ?? (o.unpack ? base + '.tb' : base + '.tb.js'));
const configPath = o.config ?? [path.join(ROOT, 'tailbone.config.json'), path.join(ROOT, 'tailbone.config.example.json')]
  .find(p => fs.existsSync(p));
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const stagePath = n => (o.unpack ? output : output.replace(/\.js$/i, '')) + `.${n}.js`;
const tmp = [];
const writeStage = (n, code) => { const f = stagePath(n); fs.writeFileSync(f, code); if (!o.keep) tmp.push(f); return f; };

try {
  let code = fs.readFileSync(input, 'utf8');

  const traceOpts = { env: o['trace-env'], url: o['trace-url'], timeoutMs: traceTime * 1000, har: null };
  if (o.trace) {
    if (o['trace-har']) traceOpts.har = readHar(o['trace-har']);
    const dir = (o.output ? output.replace(/\.tb(\.js)?$|\.js$/i, '') : base) + '.trace';
    const r = traceCode(code, traceOpts);
    saveTrace(r, dir);
    // код, созданный на лету, тоже может быть интерпретатором
    if (o.vm) r.codes.slice(0, 50).forEach((c, i) => {
      const s = stageStatic(c.code, {});
      if (s.listings.length) fs.writeFileSync(path.join(dir, `code-${String(i + 1).padStart(3, '0')}.vm.js`), s.code);
    });
    console.error(traceReport(r).split('\n').slice(0, 60).join('\n'));
    console.error('[tailbone] trace: журнал →', dir);
  }

  const skip = new Set(['decode', 'eval', 'antidebug', 'unflatten'].filter(n => o['no-' + n]));
  if (o['no-unflatten']) skip.add('flow');
  if (!o.vm) skip.add('vm');
  const { code: clean, listings } = await deobfuscate(code, { skip, useWebcrack: !o['no-webcrack'], observe: o.vm && o.trace ? observer(traceOpts) : null });
  code = clean;
  if (o.vm && !listings.length) console.error('[tailbone] vm: интерпретатора с известным байткодом не нашлось');
  if (listings.length) {
    const f = (o.output ? output.replace(/\.tb(\.js)?$|\.js$/i, '') : base) + '.vm.txt';
    fs.writeFileSync(f, listings.map(l => `== ${l.name}: команд ${l.ops}${l.observed ? ', байткод взят из запуска' : ''} ==\n${l.listing}\n`).join('\n'));
    console.error('[tailbone] vm: листинг →', f);
  }
  let current = writeStage('1-deobf', code);

  if (!o['no-wakaru']) {
    const target = o.unpack ? output : stagePath('2-wakaru');
    if (stageWakaru(current, target, { unpack: o.unpack, level: o.level }) && !o.unpack) {
      if (!o.keep) tmp.push(target);
      current = target;
    }
  }

  if (o.ai) {
    if (o.unpack) {
      const files = fs.readdirSync(output, { recursive: true }).filter(f => /\.[cm]?jsx?$/.test(f));
      for (const f of files) {
        const p = path.join(output, f);
        await stageHumanify(p, p, config.llm, { dryRun: o['dry-run'] });
      }
    } else {
      const target = stagePath('3-ai');
      if (await stageHumanify(current, target, config.llm, { dryRun: o['dry-run'] }) && !o['dry-run']) {
        if (!o.keep) tmp.push(target);
        current = target;
      }
    }
  }

  // комментарии из середины кода следующие этапы могут выбросить, поэтому пишем и в начало
  const seen = listings.filter(l => l.observed).map(l => l.name);
  const note = seen.length ? `// tailbone: байткод (${seen.join(', ').replace(/[\r\n\u2028\u2029]/g, ' ')}) получен запуском в --trace, результат верен для этого запуска\n` : '';
  if (!o.unpack) fs.writeFileSync(output, fs.readFileSync(current, 'utf8').replace(/^(#!.*\n)?/, m => m + note));
  else if (o['no-wakaru']) fs.mkdirSync(output, { recursive: true }), fs.copyFileSync(current, path.join(output, 'index.js'));
  console.error('[tailbone] готово →', output);
} finally {
  for (const f of tmp) if (f !== output) fs.rmSync(f, { force: true });
}
