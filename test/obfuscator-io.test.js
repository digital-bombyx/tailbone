// Настоящий вывод javascript-obfuscator 5.12.4 (исходники — наши собственные скрипты).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deobfuscate } from '../src/pipeline.js';
import { run } from './util.js';

const dir = new URL('./fixtures/', import.meta.url);
const g = { setInterval() {}, setTimeout() {} };
const clean = c => deobfuscate(c, { skip: new Set(['vm']) }).then(r => r.code);
const verify = (out, src) => {
  assert.deepEqual(run(out, g), run(src, g));
  assert.doesNotMatch(out, /debugger|"[A-Za-z]{5}" [!=]==? "|while \(true\) \{\}|_0x[0-9a-f]+\((0x|\d)/);
  assert.ok(out.length < 1300, 'осталось лишнее: ' + out.length);
};
for (const f of fs.readdirSync(dir)) test('obfuscator.io: ' + f, async () => {
  const src = fs.readFileSync(new URL(f, dir), 'utf8');
  verify(await clean(src), src);
});
test('obfuscator.io внутри eval(atob(...))', async () => {
  const src = fs.readFileSync(new URL('mixed-calc.js', dir), 'utf8');
  const inner = `(function(){${src}})()`;
  verify(await clean(`eval(atob("${btoa(inner)}"))`), inner);
});
