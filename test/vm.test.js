import test from 'node:test';
import assert from 'node:assert/strict';
import { devirtualize } from '../src/devirt.js';
import { run } from './util.js';

const check = (src, globals) => {
  const r = devirtualize(src);
  assert.equal(r.done.length, 1, 'не снято: ' + r.failed.join('; '));
  assert.deepEqual(run(r.code, globals), run(src, globals), r.code + '\n' + r.done[0].listing);
  return r;
};

test('стековая VM на четыре опкода', () => {
  const r = check('var bc=[1,3,1,4,2,1,5,3,4],k=["log"];(function(b){var s=[],p=0;for(;;){switch(b[p++]){case 1:s.push(b[p++]);break;case 2:var y=s.pop();s.push(s.pop()+y);break;case 3:var z=s.pop();s.push(s.pop()*z);break;case 4:console[k[0]](s.pop());return;}}})(bc);');
  assert.match(r.code, /console\.log\(35\)/);
  assert.doesNotMatch(r.code, /switch|for/);
  assert.match(r.done[0].listing, /0000/);
});

// Одна и та же программа на нескольких устройствах VM.
const OPS = { PUSH: 0, ADD: 1, SUB: 2, MUL: 3, LT: 4, LOAD: 5, STORE: 6, JMP: 7, JF: 8, PRINT: 9, HALT: 10, DUP: 11, MOD: 12, EQ: 13, CALLG: 14 };
const VMS = {
  'switch + push/pop': bc => `var B=${JSON.stringify(bc)};function run(b,x){var s=[],r=[],p=0,a,c,o;r[0]=x;while(p<b.length){o=b[p++];switch(o){
    case 0:s.push(b[p++]);break;case 1:c=s.pop();a=s.pop();s.push(a+c);break;case 2:c=s.pop();a=s.pop();s.push(a-c);break;case 3:c=s.pop();a=s.pop();s.push(a*c);break;
    case 4:c=s.pop();a=s.pop();s.push(a<c);break;case 5:s.push(r[b[p++]]);break;case 6:r[b[p++]]=s.pop();break;case 7:p=b[p];break;case 8:a=b[p++];if(!s.pop())p=a;break;
    case 9:console.log(s.pop());break;case 10:return r[1];case 11:s.push(s[s.length-1]);break;case 12:c=s.pop();a=s.pop();s.push(a%c);break;case 13:c=s.pop();s.push(s.pop()===c);break;
    case 14:c=b[p++];var g=[];for(var i=0;i<c;i++)g.unshift(s.pop());a=s.pop();s.push(a.apply(null,g));break;}}}`,
  'таблица обработчиков, указатель стека': bc => `var B=${JSON.stringify(bc)};var run=function(b,x){var s=[],q=0,r={},p=0,done=false,ret;r[0]=x;function n(){return b[p++]}function pop(){return s[--q]}function push(v){s[q++]=v}
    var h=[function(){push(n())},function(){var c=pop();push(pop()+c)},function(){var c=pop();push(pop()-c)},function(){var c=pop();push(pop()*c)},function(){var c=pop();push(pop()<c)},
    function(){push(r[n()])},function(){r[n()]=pop()},function(){p=b[p]},function(){var a=n();pop()||(p=a)},function(){console.log(pop())},function(){done=true;ret=r[1]},function(){push(s[q-1])},
    function(){var c=pop();push(pop()%c)},function(){var c=pop();push(pop()===c)},function(){var c=n(),g=[];while(c--)g.unshift(pop());push(pop().apply(null,g))}];
    while(!done&&p<b.length){h[n()]()}return ret};`,
  'состояние в объекте, base64, цепочка if': bc => `var B=${JSON.stringify(Buffer.from(bc).toString('base64'))};function run(d,x){var b=atob(d).split("").map(function(c){return c.charCodeAt(0)});var v={pc:0,st:[],mem:{}};v.mem[0]=x;
    do{var o=b[v.pc++];if(o==0)v.st.push(b[v.pc++]);else if(o==1){let c=v.st.pop();v.st.push(v.st.pop()+c)}else if(o==2){let c=v.st.pop();v.st.push(v.st.pop()-c)}else if(o==3){let c=v.st.pop();v.st.push(v.st.pop()*c)}
    else if(o==4){let c=v.st.pop();v.st.push(v.st.pop()<c)}else if(o==5)v.st.push(v.mem[b[v.pc++]]);else if(o==6)v.mem[b[v.pc++]]=v.st.pop();else if(o==7)v.pc=b[v.pc];else if(o==8){v.pc=v.st.pop()?v.pc+1:b[v.pc]}
    else if(o==9)console.log(v.st.pop());else if(o==10)return v.mem[1];else if(o==11)v.st.push(v.st[v.st.length-1]);else if(o==12){let c=v.st.pop();v.st.push(v.st.pop()%c)}else if(o==13){let c=v.st.pop();v.st.push(v.st.pop()===c)}
    else if(o==14){let c=b[v.pc++],g=[];for(let i=0;i<c;i++)g.unshift(v.st.pop());v.st.push(v.st.pop().apply(null,g))}}while(v.pc<b.length)}`,
};

// Компилятор: случайная программа -> байткод.
function compile(rnd) {
  const bc = [], op = (o, ...a) => bc.push(OPS[o], ...a);
  let loops = 5;
  const expr = d => {
    const k = rnd(d > 2 ? 2 : 6);
    if (k === 0) op('PUSH', rnd(10)); else if (k === 1) op('LOAD', rnd(4));
    else if (k === 5) { expr(d + 1); op('DUP'); op('ADD'); } else { expr(d + 1); expr(d + 1); op(['ADD', 'SUB', 'MUL'][k - 2]); }
    if (d === 0) { op('PUSH', 97); op('MOD'); }
  };
  const patch = () => { bc.push(0); return bc.length - 1; };
  const block = d => { for (let i = 1 + rnd(3); i--;) stmt(d); };
  const stmt = d => {
    const k = rnd(d > 2 ? 2 : 5);
    if (k === 0) { expr(0); op('PRINT'); } else if (k === 1) { expr(0); op('STORE', rnd(4)); } else if (k < 4) {
      expr(0); op('PUSH', rnd(60)); op('LT'); bc.push(OPS.JF); const a = patch(); block(d + 1);
      if (k === 3) { bc.push(OPS.JMP); const b = patch(); bc[a] = bc.length; block(d + 1); bc[b] = bc.length; } else bc[a] = bc.length;
    } else {
      const v = loops++;
      op('PUSH', 0); op('STORE', v);
      const top = bc.length; op('LOAD', v); op('PUSH', 1 + rnd(4)); op('LT'); bc.push(OPS.JF); const e = patch();
      block(d + 1); op('LOAD', v); op('PUSH', 1); op('ADD'); op('STORE', v); op('JMP', top); bc[e] = bc.length;
    }
  };
  for (let i = 1; i < 4; i++) { op('PUSH', i); op('STORE', i); }
  block(0); op('HALT');
  return bc;
}

for (const [name, make] of Object.entries(VMS)) test(`фаззинг: ${name}`, () => {
  let seed = 99;
  const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  let ok = 0;
  const why = {};
  for (let i = 0; i < 80; i++) {
    const bc = compile(rnd);
    if (bc.length > 250) continue;                // адреса должны помещаться в байт
    const src = make(bc) + `\nvar input=[7,30,2];console.log(run(B,input[0]));`;
    const r = devirtualize(src);
    if (!r.done.length) { why[r.failed.join()] = (why[r.failed.join()] ?? 0) + 1; continue; }
    ok++;
    assert.deepEqual(run(r.code), run(src), `#${i}\n${src}\n---\n${r.code}\n${r.done[0].listing}`);
    assert.doesNotMatch(r.code, /switch|atob|\bh\[/);
  }
  console.log(name, 'снято', ok, why);
  assert.ok(ok > 40);
});

test('цикл и вызов внешних функций остаются читаемыми', () => {
  const bc = [0, 0, 6, 1, 5, 1, 5, 0, 4, 8, 26, 5, 2, 5, 1, 14, 1, 9, 5, 1, 0, 1, 1, 6, 1, 7, 4];
  bc[10] = 27; bc[26] = 4; bc.push(10);
  const src = VMS['switch + push/pop'](bc).replace('r[0]=x;', 'r[0]=x;r[2]=Math.sqrt;') + 'console.log(run(B,Number("4")));';
  const r = check(src);
  assert.match(r.code, /while \(|Math\.sqrt/);
});
test('обычный код не трогаем', () => {
  const src = 'function f(a){var s=0;for(var i=0;i<a.length;i++){switch(a[i]){case 1:s+=1;break;case 2:s+=2;break;case 3:s=0;break;}}return s}console.log(f(window.data))';
  const r = devirtualize(src);
  assert.equal(r.done.length, 0);
  assert.equal(r.code, src);
});
