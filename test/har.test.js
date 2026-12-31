import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHar } from '../src/har.js';
import { traceCode, traceReport, observer } from '../src/trace.js';
import { devirtualize } from '../src/devirt.js';
import { run } from './util.js';

const consoleOf = r => r.events.filter(e => e.type === 'console').map(e => e.args.join(' '));
const entry = (url, text, { method = 'GET', status = 200, mime = 'application/json', headers = [], base64 = false, ...x } = {}) => ({ request: { method, url }, response: { status, statusText: 'OK', headers, content: { size: text.length, text, mimeType: mime, ...(base64 ? { encoding: 'base64' } : {}) } }, ...x });
const har = (...entries) => parseHar(JSON.stringify({ log: { entries } }));

test('fetch: адрес, метод, порядок, статус, заголовки', () => {
  const h = har(entry('https://site.test/', '<html>', { mime: 'text/html' }), entry('https://site.test/api?a=1', '{"n":1}', { headers: [{ name: 'X-Key', value: 'k1' }, { name: 'Set-Cookie', value: 'sid=1' }] }), entry('https://site.test/api?a=1', '{"n":2}'), entry('https://site.test/api', 'нет', { method: 'POST', status: 403 }));
  const r = traceCode(`(async()=>{for(let i=0;i<3;i++){const r=await fetch("/api?a=1");console.log((await r.json()).n,r.headers.get("x-key"),r.headers.get("set-cookie"))}
    const p=await fetch("/api",{method:"post"});console.log(p.ok,p.status,await p.text());console.log((await(await fetch("/api?t=99")).json()).n);console.log(await(await fetch("/none")).text(),location.host)})()`, { har: h });
  assert.deepEqual(consoleOf(r), ['1 k1 ', '2  ', 'false 403 нет', '1', '{} site.test']);
  assert.match(traceReport(r), /Ответы из HAR/); assert.match(traceReport(r), /нет ответа/);
});
test('XMLHttpRequest, двоичный ответ, WebSocket, <script src>', () => {
  const h = har(entry('https://e.test/t', 'привет', { headers: [{ name: 'A', value: 'b' }] }), entry('https://e.test/b', 'AAH/', { base64: true, mime: 'application/octet-stream' }), entry('https://e.test/s.js', 'console.log("скрипт",typeof late)', { mime: 'text/javascript' }),
    { request: { method: 'GET', url: 'wss://e.test/ws' }, response: { status: 101, headers: [], content: {} }, _webSocketMessages: [{ type: 'receive', opcode: 1, data: 'из сокета' }] });
  const r = traceCode(`var s=new XMLHttpRequest;s.open("GET","https://e.test/t",false);s.send();console.log(s.responseText,s.getResponseHeader("a"),s.getAllResponseHeaders().length);
    var x=new XMLHttpRequest;x.open("GET","https://e.test/b");x.responseType="arraybuffer";x.addEventListener("load",()=>console.log([...new Uint8Array(x.response)].join()));x.send();
    fetch("https://e.test/b").then(r=>r.arrayBuffer()).then(b=>console.log(new Uint8Array(b)[2]));
    new WebSocket("wss://e.test/ws").onmessage=e=>console.log(e.data);
    var late=1,c=document.createElement("script");c.src="https://e.test/s.js";c.onload=()=>console.log("загружен");document.head.appendChild(c)`, { har: h });
  assert.deepEqual(consoleOf(r).sort(), ['255', '0,1,255', 'загружен', 'из сокета', 'привет b 6', 'скрипт number'].sort(), JSON.stringify(r.notes));
  assert.ok(r.codes.some(c => c.api === 'script https://e.test/s.js'));
});
test('плохой HAR — понятная ошибка', () => {
  assert.throws(() => parseHar('{'), /не читается/); assert.throws(() => parseHar('{}'), /не HAR/);
  assert.equal(har({ request: {} }, { request: { url: 'https://a.test' }, response: { status: 0 } }).entries.length, 0);
});

const VM = 'function vm(b,k){var p=0,s=[],r;while(true){switch(b[p++]^k){case 1:s.push(b[p++]^k);break;case 2:r=s.pop();s.push(s.pop()+r);break;case 3:console.log(s.pop());break;case 4:s.push(input);break;case 5:return}}}';
const enc = k => [4, 1, 5, 2, 3, 5].map(x => x ^ k);
const lift = (src, opts = {}) => devirtualize(src, { observe: observer({ env: 'browser', timeoutMs: 3000, ...opts }) });
const check = (src, opts, globals = {}) => {
  assert.equal(devirtualize(src).done.length, 0, 'без запуска не должно сниматься');
  const r = lift(src, opts);
  assert.equal(r.done.length, 1, r.failed.join());
  assert.match(r.code, /console\.log\(input \+ 5\)/); assert.match(r.code, /верен для этого запуска/); assert.doesNotMatch(r.code, /__tb_/);
  assert.deepEqual(run(r.code, { input: 3, ...globals }), ['8']);
};
const input = 'var input=globalThis.input||3;';
test('ключ зависит от страницы', () => {
  const host = 'shop.test';
  check(`${input}var B=${JSON.stringify(enc(host.length))};${VM}\nvm(B,location.hostname.length);`, { url: `https://${host}/x` }, { location: { hostname: host } });
});
test('байткод расшифровывается на месте циклом, переменная присваивается позже', () => {
  check(`${input}let B;B=atob("${Buffer.from(enc(9 ^ 3)).toString('base64')}").split("").map(c=>c.charCodeAt(0));for(let i=0;i<B.length;i++)B[i]^=location.protocol.length/2;${VM}\nvm(B,9)`, {}, { location: { protocol: 'https:' } });
});
test('байткод приходит с сервера (HAR)', () => {
  const h = har(entry('https://e.test/code', JSON.stringify({ b: enc(0) })));
  const src = `${input}${VM};fetch("https://e.test/code").then(r=>r.json()).then(function(d){vm(d.b,0)});`;
  assert.equal(lift(src).done.length, 0, 'без HAR');
  const r = lift(src, { har: h });
  assert.equal(r.done.length, 1, r.failed.join());
  assert.match(r.code, /console\.log\(input \+ 5\)/);
});
test('байткод от вызова к вызову разный — не подставляем', () => {
  const r = lift(`var input=3;${VM};var h=location.host.length;[[1,h,3,5],[1,h+1,3,5]].forEach(function(x){vm(x,0)});`);
  assert.equal(r.done.length, 0);
});
