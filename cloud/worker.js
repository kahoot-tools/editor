// Kahoot 題目製作編輯器：雲端草稿（Cloudflare Workers + KV）
// 綁定：KV namespace，變數名稱 DRAFTS
// 密鑰：ADMIN_KEY（管理頁用的密碼，在 Worker 的「設定 > 變數和密碼」新增，類型選「密碼／Secret」）
//
// 客戶用：
// POST   /d          新存一份，系統產生取回碼 → {code, expires}
// POST   /d?code=X   新存一份，自訂取回碼（6～20 碼，要有英文和數字；已被用走回 409）
// GET    /d/CODE     用取回碼讀取
// PUT    /d/CODE     覆蓋同一個取回碼的草稿（期限重新算 30 天）
//                     帶 X-Base-Version（叫出／上次存檔時的版本）：雲端已被別台更新過 → 409 conflict；?force=1 直接覆蓋
// DELETE /d/CODE     刪除這份雲端資料（含分段）
// 管理頁用（要帶 Authorization: Bearer ADMIN_KEY）：
// GET    /admin/list          列出所有存檔（取回碼、標題、LINE 名稱、題數、大小、時間）；?txt=1 連題目文字一起給（搜尋用）
// POST   /admin/delete        刪除多筆 {codes:[...]}
const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // 去掉容易看錯的 I L O 0 1
const TTL = 30 * 86400;                            // 最後一次儲存後 30 天自動刪除
const MAX = 90 * 1024 * 1024;                      // 一份草稿最大 90MB（Workers 免費版請求上限 100MB）
const CHUNK = 20 * 1024 * 1024;                    // KV 單筆上限 25MB → 超過就切成多筆存
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Draft-Info,X-Base-Version',
  'Access-Control-Expose-Headers': 'X-Version',
  'Access-Control-Max-Age': '86400',
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const CODE_OK = c => /^(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{6,20}$/.test(c);
const gen = () => { for (;;) { const b = new Uint8Array(6); crypto.getRandomValues(b); const c = [...b].map(x => ALPH[x % ALPH.length]).join(''); if (CODE_OK(c)) return c; } };
const fails = new Map();   // 同一個 IP 猜錯太多次先擋 10 分鐘

// 客戶端在 X-Draft-Info 帶的摘要（遊戲標題、LINE 名稱、題數），存成 KV metadata 給管理頁看
function infoOf(req, size) {
  let o = {};
  try { o = JSON.parse(decodeURIComponent(req.headers.get('X-Draft-Info') || '')) || {}; } catch (e) {}
  const cut = (v, n) => String(v == null ? '' : v).slice(0, n);
  return { t: Date.now(), s: size, title: cut(o.title, 120), name: cut(o.name, 40), n: +o.n || 0 };
}
// 存：小的直接存；大的切成 CODE#0、CODE#1…，CODE 本身只放「@@CHUNKS:n」
// 搜尋用的題目文字：客戶端放在內容最前面 {"idx":"…",…}，另外存成 CODE~t（只有文字，很小）
function takeIdx(t) {
  if (!t.startsWith('{"idx":"')) return '';
  let i = 8, esc = false;
  for (; i < t.length && i < 300000; i++) { const c = t[i]; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') break; }
  try { return JSON.parse(t.slice(7, i + 1)).slice(0, 30000); } catch (e) { return ''; }
}
async function store(env, code, text, meta) {
  const idx = takeIdx(text);
  if (idx) await env.DRAFTS.put(code + '~t', idx, { expirationTtl: TTL }); else await env.DRAFTS.delete(code + '~t');
  const old = await env.DRAFTS.get(code);
  const n = text.length <= CHUNK ? 0 : Math.ceil(text.length / CHUNK);
  for (let i = 0; i < n; i++) await env.DRAFTS.put(code + '#' + i, text.slice(i * CHUNK, (i + 1) * CHUNK), { expirationTtl: TTL });
  await env.DRAFTS.put(code, n ? '@@CHUNKS:' + n : text, { expirationTtl: TTL, metadata: meta });
  // 舊的分段比新的多 → 多出來的刪掉
  if (old && old.startsWith('@@CHUNKS:')) for (let i = n; i < +old.slice(9); i++) await env.DRAFTS.delete(code + '#' + i);
}
async function load(env, code) {
  const v = await env.DRAFTS.get(code);
  if (!v || !v.startsWith('@@CHUNKS:')) return v;
  const n = +v.slice(9); const parts = [];
  for (let i = 0; i < n; i++) { const p = await env.DRAFTS.get(code + '#' + i); if (p == null) return null; parts.push(p); }
  return parts.join('');
}
async function remove(env, code) {
  const v = await env.DRAFTS.get(code);
  if (v == null) return false;
  if (v.startsWith('@@CHUNKS:')) for (let i = 0; i < +v.slice(9); i++) await env.DRAFTS.delete(code + '#' + i);
  await env.DRAFTS.delete(code);
  await env.DRAFTS.delete(code + '~t');
  return true;
}
async function readBody(req) {
  const t = await req.text();
  if (t.length > MAX) return { err: json({ error: 'too_large' }, 413) };
  try { JSON.parse(t); } catch (e) { return { err: json({ error: 'bad_json' }, 400) }; }
  return { t };
}
function isAdmin(req, env) {
  const k = env.ADMIN_KEY || '';
  const got = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (k.length < 8 || got.length !== k.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (url.pathname === '/') return json({ ok: true, service: 'kahoot-save', v: 3 });

    // ---------- 管理頁 ----------
    if (url.pathname.startsWith('/admin/')) {
      const ip = req.headers.get('CF-Connecting-IP') || '';
      const f = fails.get('a' + ip);
      if (f && f.n >= 5 && Date.now() - f.t < 30 * 60e3) return json({ error: 'too_many' }, 429);
      if (!env.ADMIN_KEY) return json({ error: 'no_admin_key' }, 503);
      if (!isAdmin(req, env)) { fails.set('a' + ip, { n: (f && Date.now() - f.t < 30 * 60e3 ? f.n : 0) + 1, t: Date.now() }); return json({ error: 'unauthorized' }, 401); }
      if (url.pathname === '/admin/list' && req.method === 'GET') {
        const out = []; let cursor;
        do {
          const r = await env.DRAFTS.list({ cursor, limit: 1000 });
          for (const k of r.keys) if (!/[#~]/.test(k.name)) out.push({ code: k.name, exp: k.expiration ? k.expiration * 1000 : 0, ...(k.metadata || {}) });
          cursor = r.list_complete ? null : r.cursor;
        } while (cursor);
        out.sort((a, b) => (b.t || 0) - (a.t || 0));
        if (url.searchParams.get('txt')) await Promise.all(out.map(async x => { x.txt = (await env.DRAFTS.get(x.code + '~t')) || ''; }));
        return json({ items: out });
      }
      if (url.pathname === '/admin/delete' && req.method === 'POST') {
        let codes = [];
        try { codes = (await req.json()).codes || []; } catch (e) {}
        let n = 0;
        for (const c of codes.slice(0, 200)) if (/^[A-Z0-9]{6,20}$/.test(String(c)) && await remove(env, String(c))) n++;
        return json({ deleted: n });
      }
      return json({ error: 'not_found' }, 404);
    }

    // ---------- 客戶用 ----------
    if (url.pathname === '/d' && req.method === 'POST') {
      const want = (url.searchParams.get('code') || '').toUpperCase();
      if (want && !CODE_OK(want)) return json({ error: 'bad_code' }, 400);
      const b = await readBody(req); if (b.err) return b.err;
      let code;
      if (want) { if (await env.DRAFTS.get(want)) return json({ error: 'taken' }, 409); code = want; }
      else { code = gen(); for (let i = 0; i < 5 && await env.DRAFTS.get(code); i++) code = gen(); }
      const meta = infoOf(req, b.t.length);
      await store(env, code, b.t, meta);
      return json({ code, expires: Date.now() + TTL * 1000, ver: meta.t });
    }

    const m = url.pathname.match(/^\/d\/([A-Za-z0-9]{6,20})$/);
    if (m) {
      const code = m[1].toUpperCase();
      const ip = req.headers.get('CF-Connecting-IP') || '';
      const f = fails.get(ip);
      if (f && f.n >= 10 && Date.now() - f.t < 10 * 60e3) return json({ error: 'too_many' }, 429);
      const miss = () => { fails.set(ip, { n: (f && Date.now() - f.t < 10 * 60e3 ? f.n : 0) + 1, t: Date.now() }); return json({ error: 'not_found' }, 404); };
      if (req.method === 'GET') {
        const head = await env.DRAFTS.getWithMetadata(code);
        const v = await load(env, code);
        if (!v) return miss();
        return new Response(v, { headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Version': String((head.metadata && head.metadata.t) || 0) } });
      }
      if (req.method === 'PUT') {
        const head = await env.DRAFTS.getWithMetadata(code);
        if (head.value == null) return miss();
        // 衝突檢查：雲端版本比這台叫出／上次存的還新 → 別台電腦更新過
        const cur = (head.metadata && head.metadata.t) || 0, base = +req.headers.get('X-Base-Version') || 0;
        if (!url.searchParams.get('force') && base && cur && cur > base)
          return json({ error: 'conflict', ver: cur, title: (head.metadata && head.metadata.title) || '', n: (head.metadata && head.metadata.n) || 0 }, 409);
        const b = await readBody(req); if (b.err) return b.err;
        const meta = infoOf(req, b.t.length);
        await store(env, code, b.t, meta);
        return json({ code, expires: Date.now() + TTL * 1000, ver: meta.t });
      }
      if (req.method === 'DELETE') {
        if (!(await remove(env, code))) return miss();
        return json({ deleted: code });
      }
    }
    return json({ error: 'not_found' }, 404);
  },
};
