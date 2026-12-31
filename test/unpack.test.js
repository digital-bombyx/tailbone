import test from 'node:test';
import assert from 'node:assert/strict';
import { unpackEval } from '../src/unpack-eval.js';
import { removeAntiDebug } from '../src/antidebug.js';
import { run } from './util.js';

const packed = `eval(function(p,a,c,k,e,d){e=function(c){return c};while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c])}}return p}('0.1("2")',3,3,'console|log|hidden'.split('|'),0,{}))`;

test('eval(atob(...))', () => assert.equal(unpackEval('eval(atob("Y29uc29sZS5sb2coMSk="));').code.trim(), 'console.log(1);'));
test('eval с вынесенной константой', () => assert.match(unpackEval('const s="MSk=";eval(atob("Y29uc29sZS5sb2co"+s));').code, /console\.log\(1\)/));
test('упаковщик Дина Эдвардса', () => assert.match(unpackEval(packed).code, /^console\.log\("hidden"\);?$/m));
test('new Function', () => {
  const r = unpackEval('console.log(new Function("a","b","return a+b")(2,3))');
  assert.equal(r.unpacked, 1);
  assert.deepEqual(run(r.code), ['5']);
});
test('Function не подменяет глобальное имя локальным', () => {
  const src = 'var x=1;(function(x){console.log(Function("return typeof x+x")())})(2)';
  assert.deepEqual(run(unpackEval(src).code), run(src));
});
test('аргумент с внешними данными не трогаем', () => assert.equal(unpackEval('eval(atob(location.hash))').unpacked, 0));
test('изменённый массив не считается константой', () => assert.equal(unpackEval('var a=["1"];a.push("2");eval(a.join("+"))').unpacked, 0));
test('JSFuck', () => {
  // минимальный JSFuck: []["flat"]["constructor"]("return 1")() с длинной строкой не нужен — собираем сами
  const n = k => k ? Array(k).fill('!![]').join('+').replace(/^!!\[\]$/, '+!![]') : '+[]';
  const M = {}; const add = (expr, s) => [...s].forEach((c, i) => { M[c] ??= `(${expr})[${n(i)}]`; });
  add('![]+[]', 'false'); add('!![]+[]', 'true'); add('[][[]]+[]', 'undefined');
  const str = s => [...s].map(c => M[c]).join('+');
  add(`[][${str('fl')}+${str('at')}]+[]`, 'function flat() { [native code] }');
  const F = `[][${str('flat')}][${str('constructor')}]`;
  const r = unpackEval(`${F}(${str('return')}+${M[' ']}+${str('eval')})()(${str('alert')}+${M['(']}+(!![]+[])+${M[')']})`);
  assert.match(r.code, /^alert\(true\);?$/m);
});
test('антиотладка: таймер с debugger убран, остальное цело', () => {
  const src = 'setInterval(function(){(function(){return true}).constructor("debugger").call("action")},4000);setInterval(function(){},5);console.log("payload");';
  const r = removeAntiDebug(unpackEval(src).code);
  assert.doesNotMatch(r.code, /debugger|4000/);
  assert.match(r.code, /payload/);
  assert.match(r.code, /, 5\)/);
});
