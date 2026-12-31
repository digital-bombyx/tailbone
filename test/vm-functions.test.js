import test from 'node:test';
import assert from 'node:assert/strict';
import { devirtualize } from '../src/devirt.js';
import { structure, dispatcher } from '../src/structure.js';
import { MACHINES, OP, program, random } from './vm-lang.js';
import { run } from './util.js';

const COUNT = +(process.env.FUZZ ?? 9);
for (const [name, make] of Object.entries(MACHINES)) test(`фаззинг: функции и исключения, ${name}`, () => {
  let done = 0;
  const why = {};
  for (let i = 1; i <= COUNT; i++) {
    const src = make(program(random(i * 7919), { functions: i % 3 !== 0, exceptions: i % 3 !== 1 }));
    const r = devirtualize(src);
    assert.deepEqual(run(r.code), run(src), `seed ${i}`);
    if (r.done.length) { done++; assert.doesNotMatch(r.code, /case 21:|\bCore\b|class VM|function exec/, `seed ${i}`); } else for (const f of r.failed) why[f] = (why[f] ?? 0) + 1;
  }
  console.log(name, 'снято', done, 'из', COUNT, why);
  assert.ok(done >= COUNT * 0.9);
});

const P = OP;
test('функции, замыкание и try остаются читаемыми', () => {
  // var n=1; function add(x){n=n+x;return n}; try{print(add(5)); throw 7}catch(e){print(e)}; print(n)
  const bc = [P.PUSH, 1, P.SETV, 0, 0, P.MKFN, 34, P.SETV, 0, 1, P.TRY, 26, P.GETV, 0, 1, P.PUSH, 5, P.CALL, 1, P.PRINT, P.PUSH, 7, P.THROW, P.END, P.JMP, 27, P.PRINT, P.GETV, 0, 0, P.PRINT, P.PUSH, 0, P.RET,
    P.GETV, 1, 0, P.ARG, 0, P.ADD, P.SETV, 1, 0, P.GETV, 1, 0, P.RET];
  for (const make of Object.values(MACHINES)) {
    const src = make({ bc, consts: ['Math', 'max'] }), r = devirtualize(src);
    assert.deepEqual(run(src), ['6', '7', '6', 'итог 0']);
    assert.deepEqual(run(r.code), run(src));
    assert.equal(r.done.length, 1);
    assert.match(r.code, /try/); assert.match(r.code, /catch/); assert.match(r.code, /arguments\[0\]/);
    assert.match(r.done[0].listing, /функция 1/);
  }
});
test('функция из байткода отдаётся наружу: this, число параметров, повторный вход', () => {
  const src = `var B=[1,20,4,3,0, 2,0,2,1,3,0], out=[];
    function vm(pc,self,args){var s=[];while(true){switch(B[pc++]){case 1:s.push((function(a,n){return function(x,y){return vm(a,this,arguments)}})(B[pc++]===20?5:9));break;
    case 2:s.push(args[B[pc++]]);break;case 1.5:break;case 3:return s.pop()+(B[pc++]?1:0)+(self&&self.k||0);case 4:return s.pop();}}}
    var f=vm(0,null,[]);console.log(f.length,[1,2,3].map(f).join(),f.call({k:10},5));`;
  const want = run(src), r = devirtualize(src);
  assert.deepEqual(run(r.code), want);
  assert.equal(r.done.length, 1, r.failed.join());
});
test('замыкание, которому нужен изменяемый счётчик интерпретатора, не трогаем', () => {
  const src = `var B=[1,2,3,0,3,0,4];function vm(){var pc=0,s=[];while(true){switch(B[pc++]){case 1:s.push(function(){return pc});break;case 2:break;case 3:console.log(Array.from([0],s[0])[0]);pc++;break;case 4:return 1}}}vm();`;
  const r = devirtualize(src);
  assert.deepEqual(run(r.code), run(src));
  assert.equal(r.done.length, 0);
});
test('неприводимый граф: запасной диспетчер', () => {
  const mk = () => new Map([['a', { body: [], term: { type: 'cond', test: { type: 'BooleanLiteral', value: true }, then: 'b', else: 'c' } }], ['b', { body: [], term: { type: 'cond', test: { type: 'Identifier', name: 'q' }, then: 'c', else: 'd' } }], ['c', { body: [], term: { type: 'goto', to: 'b' } }], ['d', { body: [], term: { type: 'exit' } }]]);
  assert.equal(structure(mk(), 'a'), null);
  assert.equal(dispatcher(mk(), 'a', 's').length, 2);
});
test('ключи состояния с недопустимыми для имён символами', () => {
  const src = `class V{#p=0;constructor(b){this.b=b;this["s-1"]=[];this["0 x"]=0}run(){for(;;){switch(this.b[this.#p++]){case 1:this["s-1"].push(this.b[this.#p++]);break;case 2:this["0 x"]=this["0 x"]+this["s-1"].pop();break;case 3:console.log(this["0 x"]);break;case 4:if(this["0 x"]<ask())this.#p=0;break;case 5:return}}}}new V([1,5,2,3,4,5]).run();`;
  const g = { ask: () => 20 }, r = devirtualize(src);
  assert.deepEqual(run(r.code, g), ['5', '10', '15', '20']);
  assert.equal(r.done.length, 1, r.failed.join());
});
