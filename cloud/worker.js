// Kahoot 題目製作編輯器：雲端草稿（Cloudflare Workers + KV）
// 綁定：KV namespace，變數名稱 DRAFTS
// POST /d        新存一份，系統產生取回碼 → {code, expires}
// POST /d?code=X 新存一份，使用者自訂取回碼（6～20 碼，要有英文和數字；已被用走回 409）
// GET  /d/CODE   用取回碼讀取
// PUT  /d/CODE   覆蓋同一個取回碼的草稿（期限重新算 30 天）
const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // 去掉容易看錯的 I L O 0 1
const TTL = 30 * 86400;                            // 最後一次儲存後 30 天自動刪除
const MAX = 90 * 1024 * 1024;                      // 一份草稿最大 90MB（Workers 免費版請求上限 100MB）
const CHUNK = 20 * 1024 * 1024;                    // KV 單筆上限 25MB → 超過就切成多筆存
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
const CODE_OK = c => /^(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{6,20}$/.test(c);
const gen = () => { for (;;) { const b = new Uint8Array(6); crypto.getRandomValues(b); const c = [...b].map(x => ALPH[x % ALPH.length]).join(''); if (CODE_OK(c)) return c; } };
const fails = new Map();
// 存：小的直接存；大的切成 CODE#0、CODE#1…，CODE 本身只放「@@CHUNKS:n」
async function store(env, code, text) {
  if (text.length <= CHUNK) { await env.DRAFTS.put(code, text, { expirationTtl: TTL }); return; }
  const n = Math.ceil(text.length / CHUNK);
  for (let i = 0; i < n; i++) await env.DRAFTS.put(code + '#' + i, text.slice(i * CHUNK, (i + 1) * CHUNK), { expirationTtl: TTL });
  await env.DRAFTS.put(code, '@@CHUNKS:' + n, { expirationTtl: TTL });
}
async function load(env, code) {
  const v = await env.DRAFTS.get(code);
  if (!v || !v.startsWith('@@CHUNKS:')) return v;
  const n = +v.slice(9); const parts = [];
  for (let i = 0; i < n; i++) { const p = await env.DRAFTS.get(code + '#' + i); if (p == null) return null; parts.push(p); }
  return parts.join('');
}   // 同一個 IP 猜錯太多次先擋 10 分鐘

async function readBody(req) {
  const t = await req.text();
  if (t.length > MAX) return { err: json({ error: 'too_large' }, 413) };
  try { JSON.parse(t); } catch (e) { return { err: json({ error: 'bad_json' }, 400) }; }
  return { t };
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (url.pathname === '/' ) return json({ ok: true, service: 'kahoot-save' });

    if (url.pathname === '/d' && req.method === 'POST') {
      const want = (url.searchParams.get('code') || '').toUpperCase();
      if (want && !CODE_OK(want)) return json({ error: 'bad_code' }, 400);
      const b = await readBody(req); if (b.err) return b.err;
      let code;
      if (want) { if (await env.DRAFTS.get(want)) return json({ error: 'taken' }, 409); code = want; }
      else { code = gen(); for (let i = 0; i < 5 && await env.DRAFTS.get(code); i++) code = gen(); }
      await store(env, code, b.t);
      return json({ code, expires: Date.now() + TTL * 1000 });
    }

    const m = url.pathname.match(/^\/d\/([A-Za-z0-9]{6,20})$/);
    if (m) {
      const code = m[1].toUpperCase();
      const ip = req.headers.get('CF-Connecting-IP') || '';
      const f = fails.get(ip);
      if (f && f.n >= 10 && Date.now() - f.t < 10 * 60e3) return json({ error: 'too_many' }, 429);
      const miss = () => { fails.set(ip, { n: (f && Date.now() - f.t < 10 * 60e3 ? f.n : 0) + 1, t: Date.now() }); return json({ error: 'not_found' }, 404); };
      if (req.method === 'GET') {
        const v = await load(env, code);
        if (!v) return miss();
        return new Response(v, { headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (req.method === 'PUT') {
        if (!(await env.DRAFTS.get(code))) return miss();
        const b = await readBody(req); if (b.err) return b.err;
        await store(env, code, b.t);
        return json({ code, expires: Date.now() + TTL * 1000 });
      }
    }
    return json({ error: 'not_found' }, 404);
  },
};
