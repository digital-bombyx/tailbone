// Случайные программы с функциями, замыканиями, рекурсией и исключениями и компилятор в байткод.
const L = ['PUSH', 'GETV', 'SETV', 'ARG', 'ADD', 'SUB', 'MUL', 'LT', 'MOD', 'JMP', 'JF', 'PRINT', 'MKFN', 'CALL', 'RET', 'THROW', 'TRY', 'END', 'POP', 'GLOBAL', 'GETP', 'CALLM', 'HALT'];
export const OP = Object.fromEntries(L.map((n, i) => [n, i]));

export function program(rnd, { functions = true, exceptions = true } = {}) {
  const bc = [], consts = ['Math', 'max', 'boom', 'label'], pend = [];
  const op = (o, ...a) => bc.push(OP[o], ...a);
  const hole = () => bc.push(0) - 1;
  // области: { vars: число переменных, fns: [{ idx, arity }], up }
  const reach = (s, pick) => { const out = []; for (let d = 0, x = s; x; x = x.up, d++) for (const v of pick(x)) out.push([d, v]); return out; };
  const expr = (s, d = 0) => {
    const k = rnd(d > 2 ? 2 : 8), vars = reach(s, x => x.nums);
    if (k === 0 || !vars.length) op('PUSH', rnd(12));
    else if (k <= 2) { const [dep, v] = vars[rnd(vars.length)]; op('GETV', dep, v); } else if (k === 3 && s.args) op('ARG', rnd(s.args));
    else if (k === 4 && functions) {
      const f = reach(s, x => x.fns.filter(q => q.ready));
      if (f.length) { const [dep, q] = f[rnd(f.length)]; op('GETV', dep, q.idx); for (let i = 0; i < q.arity; i++) expr(s, d + 1); op('CALL', q.arity); } else op('PUSH', 3);
    } else if (k === 5) { op('GLOBAL', 0); expr(s, d + 1); expr(s, d + 1); op('CALLM', 1, 2); } else { expr(s, d + 1); expr(s, d + 1); op(['ADD', 'SUB', 'MUL'][rnd(3)]); }
    if (d === 0) { op('PUSH', 101); op('MOD'); }
  };
  const block = (s, d) => { for (let i = 1 + rnd(3); i--;) stmt(s, d); };
  const stmt = (s, d) => {
    const k = rnd(d > 2 ? 3 : 9);
    if (k === 0) { expr(s); op('PRINT'); } else if (k <= 2) {
      const vars = reach(s, x => x.nums.filter(v => !x.locked.has(v)));
      expr(s); const [dep, v] = vars[rnd(vars.length)]; op('SETV', dep, v);
    } else if (k <= 4) {
      expr(s); op('PUSH', rnd(70)); op('LT'); bc.push(OP.JF); const a = hole(); block(s, d + 1);
      if (k === 4) { bc.push(OP.JMP); const b = hole(); bc[a] = bc.length; block(s, d + 1); bc[b] = bc.length; } else bc[a] = bc.length;
    } else if (k === 5) {
      const v = s.next++; s.nums.push(v); s.locked.add(v);
      op('PUSH', 0); op('SETV', 0, v); const top = bc.length; op('GETV', 0, v); op('PUSH', 1 + rnd(3)); op('LT'); bc.push(OP.JF); const e = hole();
      block(s, d + 1); op('GETV', 0, v); op('PUSH', 1); op('ADD'); op('SETV', 0, v); op('JMP', top); bc[e] = bc.length;
    } else if (k === 6 && exceptions) {
      bc.push(OP.TRY); const h = hole(); s.tries++; block(s, d + 1);
      if (rnd(2)) { expr(s); op('PUSH', 40); op('LT'); bc.push(OP.JF); const a = hole(); expr(s); op('THROW'); bc[a] = bc.length; }
      if (rnd(3) === 0) { op('PUSH', 1); op('GETP', 2); op('CALL', 0); op('POP'); }                       // (1).boom() — настоящий TypeError
      op('END'); s.tries--; bc.push(OP.JMP); const j = hole(); bc[h] = bc.length; op('POP'); op('PUSH', 77); op('PRINT'); block(s, d + 1); bc[j] = bc.length;
    } else if (k === 7 && functions && s.depth < 2) {
      const f = { idx: s.next++, arity: 1 + rnd(2), ready: false };
      s.fns.push(f); op('MKFN'); const at = hole(); op('SETV', 0, f.idx); f.ready = d === 0;
      pend.push([at, { nums: [], locked: new Set(), fns: [], next: 0, args: f.arity, up: { ...s, nums: [...s.nums], fns: s.fns.filter(q => q.ready && q !== f) }, depth: s.depth + 1, tries: 0 }]);
    } else { expr(s); op('PRINT'); }
  };
  const init = s => { for (let i = 0; i < 2; i++) { const v = s.next++; s.nums.push(v); op('PUSH', i + 1); op('SETV', 0, v); } };
  const top = { nums: [], locked: new Set(), fns: [], next: 0, args: 0, up: null, depth: 0, tries: 0 };
  init(top); block(top, 0); block(top, 0); block(top, 0); expr(top); op('RET');
  while (pend.length) { const [at, s] = pend.shift(); bc[at] = bc.length; init(s); block(s, 1); expr(s); op('RET'); }
  return { bc, consts };
}

const CASES = (o, { mk, args = 'args' }) => `
case ${OP.PUSH}:${o.st}.push(${o.n}());break;
case ${OP.GETV}:a=${o.n}();c=${o.n}();x=${o.sc};while(a--)x=x.p;${o.st}.push(x.v[c]);break;
case ${OP.SETV}:a=${o.n}();c=${o.n}();x=${o.sc};while(a--)x=x.p;x.v[c]=${o.st}.pop();break;
case ${OP.ARG}:${o.st}.push(${args}[${o.n}()]);break;
case ${OP.ADD}:c=${o.st}.pop();a=${o.st}.pop();${o.st}.push(a+c);break;case ${OP.SUB}:c=${o.st}.pop();a=${o.st}.pop();${o.st}.push(a-c);break;
case ${OP.MUL}:c=${o.st}.pop();a=${o.st}.pop();${o.st}.push(a*c);break;case ${OP.LT}:c=${o.st}.pop();a=${o.st}.pop();${o.st}.push(a<c);break;
case ${OP.MOD}:c=${o.st}.pop();a=${o.st}.pop();${o.st}.push(a%c);break;case ${OP.JMP}:${o.pc}=${o.bc}[${o.pc}];break;
case ${OP.JF}:a=${o.n}();if(!${o.st}.pop())${o.pc}=a;break;case ${OP.PRINT}:console.log(${o.st}.pop());break;
case ${OP.MKFN}:${mk}break;
case ${OP.CALL}:a=${o.n}();c=[];while(a--)c.unshift(${o.st}.pop());x=${o.st}.pop();${o.st}.push(x.apply(void 0,c));break;
case ${OP.THROW}:throw ${o.st}.pop();case ${OP.TRY}:${o.h}.push(${o.n}());break;case ${OP.END}:${o.h}.pop();break;
case ${OP.POP}:${o.st}.pop();break;case ${OP.GLOBAL}:${o.st}.push(G[K[${o.n}()]]);break;case ${OP.GETP}:a=${o.st}.pop();${o.st}.push(a[K[${o.n}()]]);break;
case ${OP.CALLM}:x=K[${o.n}()];a=${o.n}();c=[];while(a--)c.unshift(${o.st}.pop());a=${o.st}.pop();${o.st}.push(a[x].apply(a,c));break;`;
const head = p => `var B=${JSON.stringify(p.bc)},K=${JSON.stringify(p.consts)},G={Math:Math};\n`;
const plain = { st: 'st', n: 'n', sc: 'sc', pc: 'pc', bc: 'B', h: 'h' };

export const MACHINES = {
  'рекурсивный exec, try внутри цикла': p => head(p) + `function exec(start,up,args){var st=[],h=[],pc=start,a,c,x;var sc={v:[],p:up};function n(){return B[pc++]}
for(;;){try{switch(B[pc++]){${CASES(plain, { mk: '(function(addr){st.push(function(){return exec(addr,sc,arguments)})})(n());' })}
case ${OP.RET}:return st.pop();}}catch(e){if(!h.length)throw e;pc=h.pop();st=[e];}}}
console.log("итог",exec(0,null,[]));`,
  'внешний цикл с try вокруг внутреннего': p => head(p) + `function make(addr,up){return function(){return exec(addr,up,arguments,this)}}
function exec(pc,up,args){var st=[],h=[],a,c,x;const sc={v:[],p:up};const n=()=>B[pc++];
while(true){try{while(true){switch(B[pc++]){${CASES(plain, { mk: 'st.push(make(n(),sc));' })}
case ${OP.RET}:return st.pop();}}}catch(e){if(h.length){pc=h.pop();st.length=0;st.push(e)}else throw e}}}
console.log("итог",make(0,null)());`,
  'класс, шаг отдельным методом': p => head(p) + `class VM{#steps=0;constructor(bc,pc,up,args){this.bc=bc;this.pc=pc;this.st=[];this.h=[];this.sc={v:[],p:up};this.args=args;this.done=false;this.ret=undefined}
n(){return this.bc[this.pc++]}
step(){var a,c,x;const self=this;switch(this.n()){${CASES({ st: 'this.st', n: 'this.n', sc: 'this.sc', pc: 'this.pc', bc: 'this.bc', h: 'this.h' }, { args: 'this.args', mk: '{const addr=this.n(),bc=this.bc,sc=this.sc;this.st.push(function(){return new VM(bc,addr,sc,arguments).run()});}' })}
case ${OP.RET}:this.ret=this.st.pop();this.done=true;break;}}
run(){while(!this.done){try{this.step()}catch(e){if(!this.h.length)throw e;this.pc=this.h.pop();this.st=[e]}}return this.ret}}
function start(b){return new VM(b,0,null,[]).run()}
console.log("итог",start(B));`,
  'прототипы и таблица обработчиков': p => head(p) + `function Core(pc,up,args){this.pc=pc;this.st=[];this.h=[];this.args=args;this.sc={v:[],p:up};this.out=null}
Core.prototype.n=function(){return B[this.pc++]};
Core.prototype.bin=function(f){var c=this.st.pop(),a=this.st.pop();this.st.push(f(a,c))};
Core.prototype.scope=function(d){var s=this.sc;while(d--)s=s.p;return s.v};
var H=[];
var T={${[
    [OP.PUSH, 'm.st.push(m.n())'], [OP.GETV, 'var v=m.scope(m.n());m.st.push(v[m.n()])'], [OP.SETV, 'var v=m.scope(m.n());v[m.n()]=m.st.pop()'], [OP.ARG, 'm.st.push(m.args[m.n()])'],
    [OP.ADD, 'm.bin(function(a,b){return a+b})'], [OP.SUB, 'm.bin(function(a,b){return a-b})'], [OP.MUL, 'm.bin(function(a,b){return a*b})'], [OP.LT, 'm.bin(function(a,b){return a<b})'], [OP.MOD, 'm.bin(function(a,b){return a%b})'],
    [OP.JMP, 'm.pc=B[m.pc]'], [OP.JF, 'var t=m.n();if(!m.st.pop())m.pc=t'], [OP.PRINT, 'console.log(m.st.pop())'],
    [OP.MKFN, 'var addr=m.n(),sc=m.sc;m.st.push(function(){return new Core(addr,sc,arguments).run()})'],
    [OP.CALL, 'var k=m.n(),g=m.st.splice(m.st.length-k,k),f=m.st.pop();m.st.push(f.apply(undefined,g))'], [OP.RET, 'm.out={value:m.st.pop()}'], [OP.THROW, 'throw m.st.pop()'],
    [OP.TRY, 'm.h.push({to:m.n(),sp:m.st.length})'], [OP.END, 'm.h.pop()'], [OP.POP, 'm.st.pop()'], [OP.GLOBAL, 'm.st.push(G[K[m.n()]])'], [OP.GETP, 'var o=m.st.pop();m.st.push(o[K[m.n()]])'],
    [OP.CALLM, 'var q=K[m.n()],k=m.n(),g=m.st.splice(m.st.length-k,k),o=m.st.pop();m.st.push(o[q].apply(o,g))'],
  ].map(([k, b]) => `${k}:function(m){${b}}`).join(',')}};
Core.prototype.run=function(){while(!this.out){try{T[this.n()](this)}catch(e){var h=this.h.pop();if(!h)throw e;this.st.length=h.sp;this.st.push(e);this.pc=h.to}}return this.out.value};
console.log("итог",new Core(0,null,[]).run());`,
};
export const random = seed => n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
