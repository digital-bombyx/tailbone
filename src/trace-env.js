// Поддельная среда для --trace. Этот текст исполняется ВНУТРИ изолята; наружу ведут только
// две функции-обратных вызова: emit(json) — запись в журнал, xform(code) — разметка eval.
export const TRACE_ENV = String.raw`
'use strict';
const emit = $0, xform = $1, kind = $2, url = $3, HAR = $4 ? JSON.parse($4) : null, sight = $5;
const b64 = globalThis.atob;
const G = globalThis, J = JSON.stringify, ap = Reflect.apply, WM = new WeakMap(), NAT = new WeakMap();
const wmGet = WM.get.bind(WM), wmHas = WM.has.bind(WM), natGet = NAT.get.bind(NAT), natHas = NAT.has.bind(NAT);
const isObj = v => (typeof v === 'object' && v !== null) || typeof v === 'function';
let clock = 0;

// --- журнал ---
const cut = (s, n = 4000) => s.length > n ? s.slice(0, n) + '…[' + s.length + ']' : s;
const show = (v, d = 0) => {
  try {
    if (typeof v === 'string') return cut(v);
    if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
    if (!isObj(v)) return String(v);
    if (wmHas(v)) return '<' + wmGet(v) + '>';
    if (typeof v === 'function') return '<function ' + cut(String(v.name), 60) + '>';
    if (d > 3) return '<…>';
    if (v instanceof Error) return '<' + String(v.name) + ': ' + cut(String(v.message), 300) + '>';
    if (Array.isArray(v)) return v.slice(0, 50).map(x => show(x, d + 1));
    const o = {}; for (const k of Object.keys(v).slice(0, 50)) o[k] = show(v[k], d + 1);
    return o;
  } catch { return '<?>'; }
};
const log = (type, api, args = [], extra) => { try { emit(J({ type, api, args: args.map(a => show(a)), t: clock, ...extra })); } catch {} };

// --- значения, с которыми запускают интерпретатор (для --vm) ---
const plainly = v => {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') throw 1;
  if (typeof v === 'number') { if (!Number.isFinite(v) || Object.is(v, -0)) throw 1; return v; }
  if (!isObj(v)) return v;
  if (wmHas(v)) throw 1;
  if (ArrayBuffer.isView(v) || Array.isArray(v)) return Array.from(v, plainly);
  if (Object.getPrototypeOf(v) !== Object.prototype) throw 1;
  const o = {}; for (const k of Object.keys(v)) o[k] = plainly(v[k]); return o;
};
const firsts = Object.create(null); let looks = 0;
const look = (id, get) => {
  let s; try { s = J(plainly(get())); } catch { s = ''; }
  if (++looks > 20000) s = '';
  if (!(id in firsts)) { firsts[id] = s; if (s) sight(id, s); } else if (firsts[id] !== s && firsts[id] !== '') { firsts[id] = ''; sight(id, ''); }
};

// --- маскировка под родные функции ---
const ts = Function.prototype.toString;
const native = (f, name = f.name) => { NAT.set(f, 'function ' + name + '() { [native code] }'); try { Object.defineProperty(f, 'name', { value: name, configurable: true }); } catch {} return f; };
const fakeTs = { toString() { return natHas(this) ? natGet(this) : ap(ts, this, []); } }.toString;
Object.defineProperty(Function.prototype, 'toString', { value: native(fakeTs, 'toString'), writable: true, configurable: true });
const def = (o, k, v) => Object.defineProperty(o, k, { value: typeof v === 'function' && !wmHas(v) ? native(v, k) : v, writable: true, configurable: true, enumerable: false });

// --- eval и конструкторы функций ---
const realEval = eval;
let armed = false;
const code = (api, s) => { log('code', api, [], { code: s }); return xform(s); };
const evalWrap = native(function (s) { return realEval(typeof s === 'string' ? code('eval', s) : s); }, 'eval');
let evalValue = evalWrap;
Object.defineProperty(G, 'eval', { configurable: true, enumerable: false, get() { if (armed) { armed = false; if (evalValue === evalWrap) return realEval; } return evalValue; }, set(v) { evalValue = v; } });
def(G, '__tb_a', () => { armed = true; });
if (sight) { def(G, '__tb_o', (id, v) => { look(id, () => v); return v; }); def(G, '__tb_v', (id, fs) => { fs.forEach((f, i) => look(id + ':' + i, f)); }); }
def(G, '__tb_h', s => typeof s === 'string' && evalValue === evalWrap ? code('eval', s) : s);
for (const C of [Function, (async () => {}).constructor, (function* () {}).constructor, (async function* () {}).constructor]) {
  const name = C.name;
  const W = native(function (...a) {
    a = a.map(String);
    const body = a.length ? a[a.length - 1] : '';
    log('code', name, a.slice(0, -1), { code: body });
    if (a.length) a[a.length - 1] = xform(body);
    return new C(...a);
  }, name);
  W.prototype = C.prototype;
  Object.defineProperty(C.prototype, 'constructor', { value: W, writable: true, configurable: true });
  if (name === 'Function') def(G, 'Function', W);
}

// --- расшифровка строк ---
const spy = (o, k, api) => { const f = o[k]; def(o, k, function (...a) { const r = ap(f, this, a); if (typeof r === 'string' && r.length > 3 && r !== a[0]) log('string', api, [r]); return r; }); };
for (const k of ['atob', 'unescape', 'decodeURIComponent', 'decodeURI']) spy(G, k, k);
spy(String, 'fromCharCode', 'String.fromCharCode');

// --- универсальная заглушка: всё, что с ней делают, попадает в журнал ---
const mock = (path, props = {}, opts = {}) => {
  const f = function () {}, store = Object.assign(Object.create(null), props), kids = Object.create(null);
  const p = new Proxy(f, {
    get(_, k) {
      if (typeof k === 'symbol') return k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? function* () {} : undefined;
      if (k in store) return store[k];
      if (k === 'then' || k === 'toJSON') return undefined;
      if (k === 'toString' || k === 'valueOf') return () => '';
      if (k === 'call') return (_t, ...a) => p(...a);
      if (k === 'apply') return (_t, a) => p(...(a ?? []));
      if (k === 'bind') return () => p;
      if (k === 'length') return 0;
      if (k === 'prototype') return f.prototype;
      return kids[k] ??= mock(path + '.' + k);
    },
    set(_, k, v) { if (typeof k !== 'symbol') { log('set', path + '.' + k, [v]); store[k] = v; opts.set?.(k, v); } return true; },
    has: () => true,
    apply(_, __, a) {
      log('call', path, a);
      for (const cb of a) if (typeof cb === 'function' && !wmHas(cb)) later(cb, 0, path + ' callback');
      return opts.call ? opts.call(...a) : mock(path + '()');
    },
    construct(_, a) { log('new', path, a); return opts.make ? opts.make(...a) : mock('new ' + path); },
  });
  WM.set(p, path);
  return p;
};
// Обычный объект, у которого нет лишних свойств: проверки "есть ли X" работают как в браузере.
const plain = (path, props) => { const o = {}; for (const k of Object.keys(props)) { const v = props[k]; if (typeof v === 'function' && !wmHas(v)) native(v, k); o[k] = v; } WM.set(o, path); return o; };

// --- виртуальное время ---
const timers = []; let tid = 0;
const later = (fn, ms, api, every) => { const id = ++tid; timers.push({ id, at: clock + ms, fn, api, every, runs: 0 }); return id; };
const timer = (name, every) => function (fn, ms = 0, ...a) {
  ms = Math.max(0, +ms || 0);
  log('timer', name, [typeof fn === 'string' ? '<string>' : fn, ms]);
  const f = typeof fn === 'string' ? () => evalWrap(fn) : typeof fn === 'function' ? () => ap(fn, G, a) : () => {};
  return later(f, ms, name, every ? Math.max(1, ms) : 0);
};
def(G, 'setTimeout', timer('setTimeout')); def(G, 'setInterval', timer('setInterval', true));
const clear = id => { const i = timers.findIndex(x => x.id === id); if (i >= 0) timers.splice(i, 1); };
def(G, 'clearTimeout', clear); def(G, 'clearInterval', id => clear(id));
def(G, 'queueMicrotask', f => { Promise.resolve().then(f); });
const err = (where, e) => log('error', where, [e instanceof Error ? e.name + ': ' + e.message : String(e)]);
const RD = Date, offset = 1767225600000;
def(G, 'Date', new Proxy(RD, { construct: (T, a, N) => Reflect.construct(T, a.length ? a : [offset + clock], N), apply: () => new RD(offset + clock).toString(), get: (T, k) => k === 'now' ? native(() => offset + clock, 'now') : T[k] }));

const con = {}; for (const k of ['log', 'info', 'warn', 'error', 'debug', 'table', 'trace', 'dir', 'clear', 'group', 'groupEnd', 'time', 'timeEnd', 'assert', 'count']) con[k] = native((...a) => log('console', 'console.' + k, a), k);
def(G, 'console', con);

// --- общие веб-API ---
class URLSearchParams {
  #p = [];
  constructor(s = '') { if (typeof s === 'string') for (const x of s.replace(/^\?/, '').split('&')) { if (!x) continue; const [k, v = ''] = x.split('='); this.#p.push([k, v]); } else for (const k of Object.keys(s)) this.#p.push([k, String(s[k])]); }
  get(k) { return this.#p.find(x => x[0] === k)?.[1] ?? null; } has(k) { return this.#p.some(x => x[0] === k); }
  set(k, v) { const e = this.#p.find(x => x[0] === k); if (e) e[1] = String(v); else this.#p.push([k, String(v)]); } append(k, v) { this.#p.push([k, String(v)]); }
  forEach(f) { this.#p.forEach(x => f(x[1], x[0])); } toString() { return this.#p.map(x => encodeURIComponent(x[0]) + '=' + encodeURIComponent(x[1])).join('&'); }
  [Symbol.iterator]() { return this.#p[Symbol.iterator](); }
}
class URL {
  constructor(u, base) {
    u = String(u);
    if (!/^[a-z][\w+.-]*:/i.test(u)) { if (!base) throw new TypeError('Invalid URL'); const b = new URL(base); u = u.startsWith('//') ? b.protocol + u : u.startsWith('/') ? b.origin + u : b.origin + b.pathname.replace(/[^/]*$/, '') + u; }
    const m = /^([a-z][\w+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(u);
    this.protocol = m[1]; this.host = m[2] ?? ''; this.hostname = this.host.replace(/:\d+$/, ''); this.port = /:(\d+)$/.exec(this.host)?.[1] ?? '';
    this.pathname = m[3] || '/'; this.search = m[4] ?? ''; this.hash = m[5] ?? ''; this.origin = this.protocol + '//' + this.host; this.searchParams = new URLSearchParams(this.search);
  }
  get href() { return this.origin + this.pathname + this.search + this.hash; } toString() { return this.href; } toJSON() { return this.href; }
}
const utf8 = s => { s = unesc(encodeURIComponent(s)); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
const unesc = s => s.replace(/%([0-9A-F]{2})/g, (_, h) => chr(parseInt(h, 16))), chr = String.fromCharCode;
const from8 = u => { let s = ''; for (const b of new Uint8Array(u.buffer ?? u, u.byteOffset ?? 0, u.byteLength)) s += '%' + (b < 16 ? '0' : '') + b.toString(16); try { return decodeURIComponent(s); } catch { return s; } };
def(G, 'URL', URL); def(G, 'URLSearchParams', URLSearchParams);
def(G, 'TextEncoder', class TextEncoder { encode(s = '') { return utf8(String(s)); } });
def(G, 'TextDecoder', class TextDecoder { decode(u) { const r = u ? from8(u) : ''; if (r.length > 3) log('string', 'TextDecoder', [r]); return r; } });
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
def(Math, 'random', rnd);
const cryptoObj = plain('crypto', { getRandomValues(a) { for (let i = 0; i < a.length; i++) a[i] = rnd() * 256; return a; }, randomUUID: () => '00000000-0000-4000-8000-000000000000', subtle: mock('crypto.subtle') });
def(G, 'crypto', cryptoObj);
def(G, 'performance', plain('performance', { now: () => clock, timeOrigin: offset, mark() {}, measure() {}, getEntriesByType: () => [] }));
// ответы из HAR: точный адрес и метод, затем тот же путь с другими параметрами; повторные запросы идут по порядку записи
const used = new Map();
const recorded = (method, u) => {
  if (!HAR) return null;
  let full; try { full = new URL(String(u), url).href.replace(/#.*$/, ''); } catch { full = String(u); }
  method = String(method || 'GET').toUpperCase();
  const path = s => s.replace(/[?#].*$/, '');
  let l = HAR.filter(e => e.method === method && e.url === full), how = 'точно';
  if (!l.length) { l = HAR.filter(e => e.method === method && path(e.url) === path(full)); how = 'другие параметры запроса'; }
  if (!l.length) { log('har', 'нет ответа', [method, full]); return null; }
  const k = method + how + (how === 'точно' ? full : path(full)), i = used.get(k) ?? 0;
  used.set(k, i + 1);
  log('har', 'ответ', [method, full, l[Math.min(i, l.length - 1)].status, how]);
  return l[Math.min(i, l.length - 1)];
};
const bytesOf = e => e.base64 ? Uint8Array.from(b64(e.body), c => c.charCodeAt(0)) : utf8(e.body);
const textOf = e => e.base64 ? from8(bytesOf(e)) : e.body;
const headersOf = e => ({ get: k => e.headers.filter(h => h[0] === String(k).toLowerCase()).map(h => h[1]).join(', ') || null, has: k => e.headers.some(h => h[0] === String(k).toLowerCase()), forEach(f) { e.headers.forEach(h => f(h[1], h[0])); }, entries: () => e.headers[Symbol.iterator](), [Symbol.iterator]: () => e.headers[Symbol.iterator]() });
const EMPTY = { status: 200, statusText: 'OK', headers: [], body: '{}', base64: false };
const response = (u, e) => { e ??= EMPTY; const r = { ok: e.status >= 200 && e.status < 300, status: e.status, statusText: e.statusText, url: String(u), redirected: false, type: 'basic', headers: headersOf(e), text: async () => textOf(e), json: async () => JSON.parse(textOf(e)), arrayBuffer: async () => e === EMPTY ? new ArrayBuffer(0) : bytesOf(e).buffer, bytes: async () => e === EMPTY ? new Uint8Array(0) : bytesOf(e), blob: async () => ({ size: bytesOf(e).length, type: e.mime ?? '', text: async () => textOf(e), arrayBuffer: async () => bytesOf(e).buffer }) }; r.clone = () => r; WM.set(r, 'Response'); return r; };
const net = (api, ...a) => log('network', api, a);
def(G, 'fetch', function (u, o) { net('fetch', isObj(u) && u.url ? u.url : u, o ?? null); const at = isObj(u) && u.url ? u.url : u; return Promise.resolve(response(at, recorded(o?.method ?? (isObj(u) ? u.method : ''), at))); });
def(G, 'Request', class Request { constructor(u, o) { this.url = String(u); Object.assign(this, o); } });
def(G, 'Headers', class Headers { #m = {}; constructor(o) { Object.assign(this.#m, o); } set(k, v) { this.#m[k] = v; } append(k, v) { this.#m[k] = v; } get(k) { return this.#m[k] ?? null; } has(k) { return k in this.#m; } });
def(G, 'AbortController', class AbortController { signal = { aborted: false, addEventListener() {} }; abort() {} });

if (kind === 'browser') {
  const listeners = [];
  const events = path => ({
    addEventListener(ev, f) { log('listen', path + '.addEventListener', [ev]); if (typeof f === 'function' && /^(load|DOMContentLoaded|readystatechange|pageshow)$/.test(ev)) later(() => ap(f, G, [event(ev)]), 1, ev); else listeners.push(ev); },
    removeEventListener() {}, dispatchEvent: () => true,
  });
  const event = type => ({ type, isTrusted: true, target: null, preventDefault() {}, stopPropagation() {} });
  // <script src>, ответ на который есть в HAR, выполняем
  const runScript = c => { const src = HAR && c?.tagName === 'SCRIPT' ? c.src || c.getAttribute('src') : null; const e = src && recorded('GET', src); if (e) realEval(code('script ' + src, textOf(e))); };
  const element = tag => {
    const attrs = {}, name = '<' + tag + '>', kids = [];
    const props = {
      tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(), nodeType: 1, style: {}, dataset: {}, children: kids, childNodes: kids, innerHTML: '', textContent: '', value: '', id: '', className: '',
      parentNode: null, clientWidth: 1280, clientHeight: 720, offsetWidth: 100, offsetHeight: 20,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute(k, v) { attrs[k] = String(v); log(/^(src|href|action)$/.test(k) ? 'network' : 'dom', name + '.setAttribute', [k, v]); }, getAttribute: k => attrs[k] ?? null, removeAttribute(k) { delete attrs[k]; }, hasAttribute: k => k in attrs,
      appendChild(c) { log('dom', name + '.appendChild', [c]); kids.push(c); later(() => { try { runScript(c); c?.onload?.(event('load')); } catch (e) { err('onload', e); } }, 1, 'onload'); return c; },
      insertBefore(c) { log('dom', name + '.insertBefore', [c]); if (HAR && c?.tagName === 'SCRIPT') later(() => { try { runScript(c); c.onload?.(event('load')); } catch (e) { err('script', e); } }, 1, 'onload'); return c; }, append(...c) { log('dom', name + '.append', c); }, prepend(...c) { log('dom', name + '.prepend', c); },
      removeChild: c => c, remove() {}, querySelector: () => null, querySelectorAll: () => [], getElementsByTagName: () => [], contains: () => false, focus() {}, blur() {}, submit() { log('network', name + '.submit', []); },
      click() { log('dom', name + '.click', [attrs.href ?? '']); }, getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }),
      getContext: k => mock(name + '.getContext(' + k + ')'), toDataURL: () => 'data:image/png;base64,', onload: null, onerror: null, cloneNode: () => element(tag), ...events(name),
    };
    for (const k of Object.keys(props)) if (typeof props[k] === 'function') native(props[k], k);
    const p = new Proxy(props, {
      set(o, k, v) {
        if (typeof k === 'string') log(/^(src|href|action|data)$/.test(k) ? 'network' : 'dom', name + '.' + k, [v]);
        o[k] = v; return true;
      },
    });
    WM.set(p, name);
    return p;
  };
  const L = new URL(url);
  const location = {}; WM.set(location, 'location');
  for (const k of ['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin', 'href']) Object.defineProperty(location, k, { enumerable: true, get: () => L[k], set(v) { log('network', 'location.' + k, [v]); } });
  for (const k of ['assign', 'replace', 'reload']) location[k] = native((...a) => log('network', 'location.' + k, a), k);
  location.toString = native(() => L.href, 'toString');
  Object.defineProperty(G, 'location', { configurable: true, enumerable: true, get: () => location, set(v) { log('network', 'location', [v]); } });

  const storage = name => { const m = {}; return plain(name, { getItem(k) { log('storage', name + '.getItem', [k]); return m[k] ?? null; }, setItem(k, v) { log('storage', name + '.setItem', [k, v]); m[k] = String(v); }, removeItem(k) { log('storage', name + '.removeItem', [k]); delete m[k]; }, clear() { log('storage', name + '.clear'); }, key: () => null, length: 0 }); };
  const body = element('body'), head = element('head'), html = element('html');
  const query = api => s => { log('dom', 'document.' + api, [s]); return s === 'body' ? body : s === 'head' ? head : api === 'getElementById' || api === 'querySelector' ? element(String(s)) : []; };
  let cookie = '';
  const document = plain('document', {
    body, head, documentElement: html, readyState: 'complete', referrer: '', title: '', hidden: false, visibilityState: 'visible', characterSet: 'UTF-8', currentScript: element('script'),
    createElement(n) { log('dom', 'document.createElement', [n]); return element(String(n).toLowerCase()); }, createTextNode: s => ({ nodeType: 3, textContent: s }), createDocumentFragment: () => element('fragment'),
    createEvent: () => ({ initEvent() {} }), getElementById: query('getElementById'), querySelector: query('querySelector'), querySelectorAll: query('querySelectorAll'), getElementsByTagName: query('getElementsByTagName'), getElementsByClassName: query('getElementsByClassName'),
    write(...a) { log('dom', 'document.write', a); }, writeln(...a) { log('dom', 'document.writeln', a); }, hasFocus: () => true, execCommand(...a) { log('dom', 'document.execCommand', a); return true; }, ...events('document'),
  });
  Object.defineProperty(document, 'cookie', { enumerable: true, get() { log('storage', 'document.cookie (чтение)'); return cookie; }, set(v) { log('storage', 'document.cookie', [v]); cookie += (cookie ? '; ' : '') + String(v).split(';')[0]; } });
  Object.defineProperty(document, 'location', { enumerable: true, get: () => location, set(v) { log('network', 'document.location', [v]); } });
  document.defaultView = G;

  const navigator = plain('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36', appVersion: '5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', vendor: 'Google Inc.', language: 'en-US', languages: ['en-US', 'en'], webdriver: false, onLine: true, cookieEnabled: true, hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, plugins: [{}, {}, {}], mimeTypes: [{}, {}],
    sendBeacon(...a) { net('navigator.sendBeacon', ...a); return true; }, clipboard: mock('navigator.clipboard'), serviceWorker: mock('navigator.serviceWorker'), permissions: mock('navigator.permissions'), mediaDevices: mock('navigator.mediaDevices'), geolocation: mock('navigator.geolocation') });
  class XMLHttpRequest {
    readyState = 0; status = 0; statusText = ''; responseText = ''; response = ''; responseType = ''; responseURL = ''; #r = []; #sync = false; #e = null; #on = {};
    open(m, u, async = true) { this.#r = [m, u]; this.#sync = async === false; this.#e = null; net('XMLHttpRequest.open', m, u); this.readyState = 1; }
    setRequestHeader(k, v) { net('XMLHttpRequest.setRequestHeader', k, v); }
    send(b) { net('XMLHttpRequest.send', ...this.#r, b ?? null); const e = this.#e = recorded(...this.#r) ?? EMPTY; const fire = n => { this['on' + n]?.(event(n)); for (const f of this.#on[n] ?? []) ap(f, this, [event(n)]); };
      const done = () => { this.readyState = 4; this.status = e.status; this.statusText = e.statusText; this.responseURL = String(this.#r[1]); const s = textOf(e); if (!this.responseType || this.responseType === 'text') this.responseText = s; if (this.responseType === 'json') { try { this.response = JSON.parse(s); } catch { this.response = null; } } else this.response = this.responseType === 'arraybuffer' ? bytesOf(e).buffer : s; fire('readystatechange'); fire('load'); fire('loadend'); };
      if (this.#sync) done(); else later(done, 1, 'XMLHttpRequest'); }
    addEventListener(e, f) { (this.#on[e] ??= []).push(f); } abort() {} getResponseHeader(k) { return this.#e ? headersOf(this.#e).get(k) : null; } getAllResponseHeaders() { return (this.#e?.headers ?? []).map(h => h[0] + ': ' + h[1] + '\r\n').join(''); }
  }
  class WebSocket { readyState = 1; constructor(u) { net('new WebSocket', u); later(() => this.onopen?.(event('open')), 1, 'WebSocket'); (HAR?.find(e => e.ws && e.url === String(u))?.ws ?? []).forEach((d, i) => later(() => this.onmessage?.({ ...event('message'), data: d }), 2 + i, 'WebSocket')); } send(d) { net('WebSocket.send', d); } close() {} addEventListener(e, f) { this['on' + e] = f; } }
  const env = {
    document, navigator, XMLHttpRequest, WebSocket, localStorage: storage('localStorage'), sessionStorage: storage('sessionStorage'), history: plain('history', { length: 1, state: null, pushState(...a) { log('call', 'history.pushState', a); }, replaceState(...a) { log('call', 'history.replaceState', a); }, back() {}, go() {} }),
    screen: plain('screen', { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 }), innerWidth: 1280, innerHeight: 720, outerWidth: 1280, outerHeight: 800, devicePixelRatio: 1, scrollX: 0, scrollY: 0, closed: false, name: '', origin: L.origin, isSecureContext: true,
    Image: function Image() { return element('img'); }, Worker: mock('Worker'), SharedWorker: mock('SharedWorker'), EventSource: mock('EventSource'), RTCPeerConnection: mock('RTCPeerConnection'), indexedDB: mock('indexedDB'), Notification: mock('Notification'), chrome: mock('chrome'),
    alert(...a) { log('call', 'alert', a); }, confirm(...a) { log('call', 'confirm', a); return true; }, prompt(...a) { log('call', 'prompt', a); return ''; }, open(...a) { net('window.open', ...a); return null; }, close() {}, focus() {}, scrollTo() {},
    postMessage(...a) { log('call', 'postMessage', a); }, getComputedStyle: () => ({ getPropertyValue: () => '' }), matchMedia: () => ({ matches: false, addListener() {}, addEventListener() {} }),
    requestAnimationFrame: f => later(() => f(clock), 16, 'requestAnimationFrame'), cancelAnimationFrame: id => clear(id), requestIdleCallback: f => later(() => f({ timeRemaining: () => 10, didTimeout: false }), 1, 'requestIdleCallback'),
    MutationObserver: class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }, IntersectionObserver: class IntersectionObserver { observe() {} disconnect() {} }, ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
    Blob: class Blob { constructor(p = [], o) { this.size = p.join('').length; this.type = o?.type ?? ''; log('call', 'new Blob', p); } }, FormData: class FormData { append(...a) { log('call', 'FormData.append', a); } },
    Event: class Event { constructor(type) { this.type = type; } }, CustomEvent: class CustomEvent { constructor(type, o) { this.type = type; this.detail = o?.detail; } }, HTMLElement: class HTMLElement {}, Element: class Element {}, Node: class Node {}, ...events('window'),
  };
  for (const k of Object.keys(env)) { const v = env[k]; if (typeof v === 'function' && !wmHas(v)) native(v, k); Object.defineProperty(G, k, { value: v, writable: true, configurable: true, enumerable: true }); }
  for (const k of ['window', 'self', 'top', 'parent', 'frames']) Object.defineProperty(G, k, { value: G, writable: true, configurable: true, enumerable: true });
  WM.set(G, 'window');
  let onload = null;
  Object.defineProperty(G, 'onload', { configurable: true, get: () => onload, set(f) { onload = f; if (typeof f === 'function') later(() => f(event('load')), 1, 'onload'); } });
  URL.createObjectURL = native(b => { log('call', 'URL.createObjectURL', [b]); return 'blob:trace'; }, 'createObjectURL'); URL.revokeObjectURL = native(() => {}, 'revokeObjectURL');
} else {
  const hex = u => Array.from(u, b => (b < 16 ? '0' : '') + b.toString(16)).join('');
  class Buffer extends Uint8Array {
    static from(v, enc) {
      let u;
      if (typeof v !== 'string') u = new Uint8Array(v);
      else if (/^base64/.test(enc)) { const s = rawAtob(v.replace(/-/g, '+').replace(/_/g, '/')); u = Uint8Array.from(s, c => c.charCodeAt(0)); }
      else if (enc === 'hex') u = Uint8Array.from(v.match(/../g) ?? [], x => parseInt(x, 16));
      else if (/^(latin1|binary|ascii)$/.test(enc)) u = Uint8Array.from(v, c => c.charCodeAt(0));
      else u = utf8(v);
      return new Buffer(u);
    }
    static alloc(n) { return new Buffer(n); } static concat(l) { return Buffer.from(l.flatMap(x => [...x])); } static isBuffer(b) { return b instanceof Buffer; } static byteLength(s) { return utf8(String(s)).length; }
    toString(enc) { const s = /^base64/.test(enc) ? btoa(Array.from(this, b => chr(b)).join('')) : enc === 'hex' ? hex(this) : /^(latin1|binary|ascii)$/.test(enc) ? Array.from(this, b => chr(b)).join('') : from8(this); if (s.length > 3) log('string', 'Buffer.toString', [s]); return s; }
  }
  const rawAtob = G.atob;
  def(G, 'Buffer', Buffer);
  const envProxy = new Proxy({ PATH: '/usr/bin', HOME: '/home/user', USER: 'user', NODE_ENV: 'production' }, { get(o, k) { if (typeof k === 'string') log('storage', 'process.env', [k]); return o[k]; }, ownKeys(o) { log('storage', 'process.env (все переменные)'); return Reflect.ownKeys(o); } });
  WM.set(envProxy, 'process.env');
  const process = plain('process', { env: envProxy, argv: ['node', '/app/index.js'], execArgv: [], platform: 'linux', arch: 'x64', version: 'v24.0.0', versions: { node: '24.0.0', v8: '13.6' }, pid: 4242, title: 'node', cwd: () => '/app', exit(c) { log('call', 'process.exit', [c]); throw new Error('process.exit'); }, on(...a) { log('listen', 'process.on', [a[0]]); return process; }, once() { return process; }, nextTick(f, ...a) { Promise.resolve().then(() => f(...a)); }, uptime: () => 1, memoryUsage: () => ({ heapUsed: 1e7 }), hrtime: () => [0, clock * 1e6], stdout: { write(s) { log('console', 'stdout.write', [s]); return true; } }, stderr: { write(s) { log('console', 'stderr.write', [s]); return true; } }, stdin: mock('process.stdin') });
  def(G, 'process', process); def(G, 'global', G);
  const mods = {}, special = { path: { join: (...a) => a.join('/').replace(/\/+/g, '/'), resolve: (...a) => a.join('/').replace(/\/+/g, '/'), basename: p => String(p).split('/').pop(), dirname: p => String(p).replace(/\/[^/]*$/, ''), sep: '/' }, buffer: { Buffer }, url: { URL, URLSearchParams }, process };
  const require = native(function (n) { log('call', 'require', [n]); n = String(n).replace(/^node:/, ''); return mods[n] ??= special[n] ?? mock(n); }, 'require');
  require.main = {}; require.cache = {}; require.resolve = n => n;
  const module = { exports: {}, id: '.', filename: '/app/index.js', children: [] };
  def(G, 'require', require); def(G, 'module', module); def(G, 'exports', module.exports); def(G, '__filename', '/app/index.js'); def(G, '__dirname', '/app'); def(G, 'setImmediate', f => later(f, 0, 'setImmediate'));
}

G.onerror = null;
// один шаг очереди таймеров; false — очередь пуста
return () => {
  if (!timers.length) return false;
  let i = 0; for (let j = 1; j < timers.length; j++) if (timers[j].at < timers[i].at) i = j;
  const x = timers.splice(i, 1)[0];
  clock = Math.max(clock, x.at);
  if (x.every && ++x.runs < 3) timers.push({ ...x, at: clock + x.every });
  try { x.fn(); } catch (e) { err(x.api, e); }
  return true;
};`;
