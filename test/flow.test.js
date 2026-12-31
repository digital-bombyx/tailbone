import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanFlow } from '../src/flow-object.js';
import { run } from './util.js';

test('объект-посредник раскрывается, в том числе вложенными вызовами', () => {
  const src = 'const o={AwqSa:function(a,b){return a+b},VPuaY:"hi ",CdTYK:function(f,x){return f(x)}};function up(s){return s.toUpperCase()}console.log(o.AwqSa(o["VPuaY"],o.CdTYK(up,o.AwqSa("a","b"))));';
  const r = cleanFlow(src);
  assert.match(r.code, /console\.log\("hi " \+ up\("a" \+ "b"\)\)/);
  assert.deepEqual(run(r.code), run(src));
});
test('обычные объекты и ленивость не трогаем', () => {
  for (const s of ['const o={width:"1px",color:"red"};console.log(o.width)', 'const o={aBcDe:"x"};console.log(Object.keys(o))',
    'const o={aBcDe:function(a,b){return a&&b}};console.log(o.aBcDe(false,console.log("эффект")))']) assert.equal(cleanFlow(s).code, s);
});
test('this при вызове через посредника не появляется', () => {
  const src = 'const o={aBcDe:function(f,x){return f(x)}},q={v:1,m(x){return (this&&this.v)+x}};console.log(o.aBcDe(q.m,1));';
  assert.deepEqual(run(cleanFlow(src).code), run(src));
});
test('мёртвые ветки', () => {
  const src = 'if("aa"!=="aa"){boom()}else{console.log(1)}if("a"==="b")boom();else if("x"!=="y")console.log(2);console.log("q"==="q"?3:4);';
  const r = cleanFlow(src);
  assert.doesNotMatch(r.code, /boom|if|\?/);
  assert.deepEqual(run(r.code), ['1', '2', '3']);
});
