// Чтение HAR (запись сетевых ответов из DevTools) для --trace-har. Наружу запросы не уходят:
// образец получает только то, что уже лежит в файле.
import fs from 'node:fs';

const MAX_ENTRY = 10e6, MAX_TOTAL = 60e6;

export function parseHar(text) {
  let har;
  try { har = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new Error('HAR не читается: ' + e.message); }
  if (!Array.isArray(har?.log?.entries)) throw new Error('это не HAR: нет log.entries');
  const entries = [], notes = [];
  let total = 0, skipped = 0, empty = 0;
  for (const e of har.log.entries) {
    const url = e?.request?.url, r = e?.response;
    if (typeof url !== 'string') continue;
    const ws = (Array.isArray(e._webSocketMessages) ? e._webSocketMessages : []).filter(m => m.type === 'receive' && m.opcode === 1 && typeof m.data === 'string').slice(0, 1000).map(m => m.data);
    if (!r || (!(r.status > 0) && !ws.length)) continue;
    const c = r.content ?? {}, body = typeof c.text === 'string' ? c.text : '';
    if (!body && c.size > 0) empty++;
    if (body.length > MAX_ENTRY || total + body.length > MAX_TOTAL) { skipped++; continue; }
    total += body.length;
    entries.push({
      method: String(e.request.method ?? 'GET').toUpperCase(), url: url.replace(/#.*$/, ''), status: r.status, statusText: String(r.statusText ?? ''),
      headers: (Array.isArray(r.headers) ? r.headers : []).map(h => [String(h.name).toLowerCase(), String(h.value)]).filter(h => h[0] !== 'set-cookie'),
      body, base64: c.encoding === 'base64', mime: String(c.mimeType ?? ''), ...(ws.length ? { ws } : {}),
    });
  }
  if (skipped) notes.push(`HAR: пропущено слишком больших ответов: ${skipped}`);
  if (empty) notes.push(`HAR: без тела сохранено ответов: ${empty} (в DevTools нужна выгрузка с содержимым)`);
  const page = entries.find(e => e.method === 'GET' && /^text\/html/.test(e.mime))?.url ?? null;
  return { entries, page, notes };
}

export const readHar = file => parseHar(fs.readFileSync(file, 'utf8'));
