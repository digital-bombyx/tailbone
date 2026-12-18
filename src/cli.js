#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, stageDecode, stageWebcrack, stageWakaru, stageHumanify } from './pipeline.js';

const HELP = `tailbone — деобфускация и разбор JS-бандлов

Использование:
  tailbone <input.js> [опции]

Этапы: decode (массив строк obfuscator.io) → webcrack → wakaru → humanify (только с --ai)

Опции:
  -o, --output <путь>   файл результата (по умолчанию <имя>.tb.js),
                        с --unpack — папка (по умолчанию <имя>.tb/)
  -u, --unpack          разложить бандл на модули (wakaru --unpack)
      --ai              переименовать переменные локальной моделью (humanify)
      --dry-run         с --ai: только показать команду humanify, модель не запускать
      --level <уровень> агрессивность wakaru: minimal | standard | aggressive
      --keep            сохранить промежуточные файлы этапов рядом с результатом
      --no-decode       пропустить расшифровку массива строк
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
    'no-decode': { type: 'boolean' },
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
  if (!o['no-decode']) code = stageDecode(code);
  if (!o['no-webcrack']) code = await stageWebcrack(code);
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

  if (!o.unpack) fs.copyFileSync(current, output);
  else if (o['no-wakaru']) fs.mkdirSync(output, { recursive: true }), fs.copyFileSync(current, path.join(output, 'index.js'));
  console.error('[tailbone] готово →', output);
} finally {
  for (const f of tmp) if (f !== output) fs.rmSync(f, { force: true });
}
