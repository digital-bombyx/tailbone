import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeStringArrays } from '../src/decode.js';
import { run } from './util.js';

const ARR = `function arr(){const a=["log","hello","three","four","five"];arr=function(){return a};return arr();}`;

test('массив и расшифровщик исчезают, строки подставлены', () => {
  const r = decodeStringArrays(`${ARR}\nfunction dec(i){i=i-10;return arr()[i];}\nconst z=dec;console[z(10)](dec(11));`);
  assert.equal(r.decoded, 2);
  assert.equal(r.code.trim(), 'console.log("hello");');
});

test('массив внутри IIFE', () => {
  const r = decodeStringArrays(`(function(){${ARR}function dec(i){i=i-10;return arr()[i];}console[dec(10)](dec(11));})();`);
  assert.match(r.code, /console\.log\("hello"\)/);
  assert.doesNotMatch(r.code, /three/);
});

test('старый формат: var-массив, вращение, обёртка', () => {
  const src = `var _0xab=['b','c','hello','log','a'];(function(a,n){while(--n){a.push(a.shift());}}(_0xab,0x3));
var _0xcd=function(i,k){i=i-0x0;return _0xab[i];};function _0xw(k,i){return _0xcd(i-0x5,k);}
console[_0xcd('0x1')](_0xw('z',0x5));`;
  const r = decodeStringArrays(src);
  assert.deepEqual(run(r.code), run(src));
  assert.equal(r.code.trim(), 'console.log("hello");');
});

test('одноимённая локальная функция не подменяется', () => {
  const src = `${ARR}function dec(i){return arr()[i];}console.log(dec(1));(function(dec){console.log(dec(1))})(x=>x+1);`;
  assert.deepEqual(run(decodeStringArrays(src).code), ['hello', '2']);
});

test('расшифровщик с состоянием не подставляется', () => {
  const src = `${ARR}function dec(i){return arr().shift()+i;}console.log(dec(1),dec(1));`;
  assert.equal(decodeStringArrays(src).decoded, 0);
});

test('код образца не видит process хоста', () => {
  const r = decodeStringArrays(`${ARR}function dec(i){const p=this.constructor.constructor("return process")();return "HOST "+p.pid;}console.log(dec(0));`);
  assert.equal(r.decoded, 0);
  assert.doesNotMatch(r.code, /HOST \d/);
});

test('зависший расшифровщик прерывается', () => {
  const t0 = Date.now();
  const r = decodeStringArrays(`${ARR}function dec(i){while(true){}return arr()[i];}` + 'console.log(dec(0));'.repeat(50));
  assert.equal(r.decoded, 0);
  assert.match(r.error, /прервано/);
  assert.ok(Date.now() - t0 < 6000);
});

test('прожорливый расшифровщик не роняет процесс', () => {
  const r = decodeStringArrays(`${ARR}function dec(i){const x=[];while(true)x.push(new Array(1e5).fill(i));return arr()[i];}console.log(dec(0));`);
  assert.equal(r.decoded, 0);
});
