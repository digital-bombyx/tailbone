// Изолированное исполнение чужого кода. node:vm для этого не годится: через
// this.constructor.constructor код добирается до process хоста. isolated-vm — отдельный
// изолят V8: в нём нет ни process, ни require, ни сети, ни файлов.
import ivm from 'isolated-vm';

const PRELUDE = `(() => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const idx = {}; for (let i = 0; i < 64; i++) idx[A[i]] = i;
  const chr = String.fromCharCode;
  const def = (n, f) => Object.defineProperty(globalThis, n, { value: f, writable: true, configurable: true });
  def('atob', function atob(s) {
    s = String(s).replace(/[\\t\\n\\f\\r ]/g, '').replace(/={1,2}$/, '');
    if (/[^A-Za-z0-9+/]/.test(s) || s.length % 4 === 1) throw new Error('InvalidCharacterError');
    let out = '', acc = 0, bits = 0;
    for (const c of s) { acc = (acc << 6 | idx[c]) & 0xffffff; bits += 6; if (bits >= 8) { bits -= 8; out += chr(acc >> bits & 255); } }
    return out;
  });
  def('btoa', function btoa(s) {
    s = String(s); let out = '';
    for (let i = 0; i < s.length; i += 3) {
      const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255) throw new Error('InvalidCharacterError');
      out += A[a >> 2] + A[(a & 3) << 4 | b >> 4] + (i + 1 < s.length ? A[(b & 15) << 2 | c >> 6] : '=') + (i + 2 < s.length ? A[c & 63] : '=');
    }
    return out;
  });
})();`;

export class Sandbox {
  // budget — сколько всего миллисекунд можно потратить на код внутри
  constructor({ memoryMb = 128, budget = 10000 } = {}) {
    this.isolate = new ivm.Isolate({ memoryLimit: memoryMb });
    this.context = this.isolate.createContextSync();
    this.left = budget;
    this.context.evalSync(PRELUDE, { timeout: 1000 });
  }

  // Наружу выходят только примитивы: объекты isolated-vm без copy не передаёт.
  eval(code, { timeout = 1000 } = {}) {
    if (this.left <= 0) throw new Error('лимит времени песочницы исчерпан');
    const t0 = performance.now();
    try {
      return this.context.evalSync(code, { timeout: Math.max(1, Math.ceil(Math.min(timeout, this.left))) });
    } finally { this.left -= performance.now() - t0; }
  }

  // Значение-данные через JSON: массивы и объекты без функций.
  evalJson(expr, opts) {
    const s = this.eval(`JSON.stringify((${expr}))`, opts);
    return typeof s === 'string' ? JSON.parse(s) : undefined;
  }

  dispose() { try { if (!this.isolate.isDisposed) this.isolate.dispose(); } catch { /* уже закрыт */ } }
}
