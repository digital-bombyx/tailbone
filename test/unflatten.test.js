import test from 'node:test';
import assert from 'node:assert/strict';
import { unflatten } from '../src/unflatten.js';
import { run } from './util.js';

const same = (src, must = true) => {
  const r = unflatten(src);
  if (must) { assert.ok(r.flattened > 0, 'не распрямлено:\n' + src); assert.doesNotMatch(r.code, /switch/); }
  assert.deepEqual(run(r.code), run(src), r.code);
  return r.code;
};

test('порядок строкой', () => {
  const c = same('function f(x){const o="2|0|1".split("|");let i=0;while(true){switch(o[i++]){case"0":x=x*2;continue;case"1":return x;case"2":x=x+1;continue;}break;}}console.log(f(3));');
  assert.doesNotMatch(c, /while|split/);
});
test('состояние с ветвлением', () => {
  const c = same('function f(x){var s=17;while(s!==99){switch(s){case 17:x+=1;s=x>3?42:58;break;case 42:x*=2;s=99;break;case 58:x-=5;s=99;break;}}return x;}console.log(f(3),f(0));');
  assert.doesNotMatch(c, /while|_out|_b\d/);
});
test('состояние с циклом', () => {
  const c = same('function f(n){var s=0,r=0,i=0;for(;;){switch(s){case 0:s=1;break;case 1:if(i<n){s=2}else{s=3}break;case 2:r+=i;i++;s=1;break;case 3:return r;}}}console.log(f(5),f(0));');
  assert.match(c, /while \(i < n\)/);
});
test('вложенные диспетчеры, проваливание, default', () => {
  same('function f(x){var a=1;while(a){switch(a){case 1:var b=5;while(b!=0){switch(b){case 5:x++;b=6;break;case 6:x*=3;b=0;break;}}a=2;break;case 2:x-=1;a=3;case 3:x+=100;a=7;break;default:a=0;}}return x}console.log(f(1));');
});
test('let внутри case виден после выхода из цикла', () => {
  same('function f(n){var s=0,i=0;while(true){switch(s){case 0:{let q=i*2;i++;if(q>n){return "r"+q}s=1;break}case 1:s=0;break;}}}console.log(f(5));');
});
test('обычный switch и неизвестное состояние не трогаем', () => {
  for (const s of ['var s=1;while(s){switch(s){case 1:s=Math.floor(0);break;case 2:s=1;break;}}console.log(s)',
    'function f(s){while(s!==3){switch(s){case 1:s=2;break;case 2:s=3;break;}}return s}console.log(f(1))']) assert.equal(unflatten(s).flattened, 0);
});

// Случайные машины состояний: результат обязан печатать то же самое, что исходник.
test('фаззинг: 400 случайных графов', () => {
  let seed = 12345;
  const rnd = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  let ok = 0;
  for (let q = 0; q < 400; q++) {
    const n = 2 + rnd(7), ids = Array.from({ length: n }, (_, i) => i * 7 + 3);
    const pick = () => rnd(6) ? ids[rnd(n)] : 99;
    const cases = ids.map((id, i) => {
      const w = `L.push(${i});if(++c>40)return L.join();`;
      const k = rnd(5);
      const c1 = `(c*${1 + rnd(5)}+x)%${2 + rnd(3)}==0`;
      const t = k === 0 ? `s=${pick()};break;` : k === 1 ? `s=${c1}?${pick()}:${pick()};break;` : k === 2 ? `if(${c1}){s=${pick()}}else{L.push("e");s=${pick()}}break;`
        : k === 3 ? `if(${c1})return "r"+L.join();s=${pick()};break;` : `if(${c1}){s=${pick()};break}s=${pick()};break;`;
      return `case ${id}:${w}${t}`;
    });
    const src = `function f(x){var L=[],c=0,s=${ids[0]};while(s!==99){switch(s){${cases.join('')}}}L.push("end");return L.join()}for(var q=0;q<6;q++)console.log(f(q));`;
    const r = unflatten(src);
    if (r.flattened) ok++;
    assert.deepEqual(run(r.code), run(src), `#${q}\n${src}\n---\n${r.code}`);
  }
  console.log('распрямлено', ok, 'из 400');
  assert.ok(ok > 100);
});
