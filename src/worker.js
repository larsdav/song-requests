// Song Requests — Cloudflare Worker (D1 + inlined static assets)
import { ASSETS } from './assets.gen.js';

const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const RATE_DEVICE_PER_MIN = 8;   // requests+votes per device per minute
const RATE_IP_PER_MIN = 40;      // per IP per minute (a whole table on venue wifi)

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

async function getMeta(db) {
  const { results } = await db.prepare('SELECT key, value FROM meta').all();
  const m = {};
  for (const r of results) m[r.key] = r.value;
  return m;
}

// ---------- DJ auth: token = HMAC-SHA256(DJ_PASSWORD, "dj-session-v1") ----------
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function djToken(env) { return hmacHex(env.DJ_PASSWORD, 'dj-session-v1'); }
async function requireDJ(request, env) {
  if (!env.DJ_PASSWORD) return json({ error: 'DJ password is not configured on the server.' }, 503);
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!safeEqual(token, await djToken(env))) return json({ error: 'Unauthorized' }, 401);
  return null;
}

// ---------- Library (served whole, searched client-side) ----------
async function library(request, env, ctx) {
  const meta = await getMeta(env.DB);
  const version = meta.library_version || '0';
  const etag = `"lib-${version}"`;
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/__libcache/${version}`, request.url).toString());
  let res = await cache.match(cacheKey);
  if (!res) {
    const { results } = await env.DB.prepare('SELECT id, title, artist FROM songs ORDER BY artist, title').all();
    // compact array-of-arrays: [[id, title, artist], ...]
    const body = JSON.stringify({ version, source: meta.library_source || 'unknown', songs: results.map((r) => [r.id, r.title, r.artist]) });
    res = new Response(body, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400', etag },
    });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
  }
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-cache'); // browser revalidates with ETag
  out.headers.set('etag', etag);
  return out;
}

// ---------- Guest API ----------
async function guestRequests(env, device) {
  const { results } = await env.DB.prepare(
    `SELECT r.song_id AS id, s.title, s.artist, r.created_at,
            COUNT(v.device) AS votes,
            MAX(CASE WHEN v.device = ?1 THEN 1 ELSE 0 END) AS mine
       FROM requests r JOIN songs s ON s.id = r.song_id
       LEFT JOIN votes v ON v.song_id = r.song_id
      WHERE r.status = 'queue'
      GROUP BY r.song_id
      ORDER BY votes DESC, r.created_at ASC
      LIMIT 200`
  ).bind(device || '').all();
  return results;
}

async function vote(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const songId = Number(body.songId);
  const device = String(body.device || '');
  if (!Number.isInteger(songId) || songId <= 0) return json({ error: 'Bad song' }, 400);
  if (!DEVICE_RE.test(device)) return json({ error: 'Bad device id' }, 400);

  const db = env.DB;
  const meta = await getMeta(db);
  if (meta.paused === '1') return json({ error: 'Requests are paused right now.' }, 423);

  const song = await db.prepare('SELECT id, title, artist FROM songs WHERE id = ?').bind(songId).first();
  if (!song) return json({ error: 'Song not found in the library' }, 404);

  const existing = await db.prepare('SELECT 1 FROM votes WHERE song_id = ? AND device = ?').bind(songId, device).first();
  if (existing) return json({ ok: false, duplicate: true, error: 'You already voted for this song.' }, 409);

  const now = Date.now();
  const ip = request.headers.get('cf-connecting-ip') || '';
  const since = now - 60_000;
  const rate = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE device = ? AND created_at > ?').bind(device, since),
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE ip = ? AND created_at > ?').bind(ip, since),
  ]);
  if (rate[0].results[0].n >= RATE_DEVICE_PER_MIN || (ip && rate[1].results[0].n >= RATE_IP_PER_MIN)) {
    return json({ error: 'Whoa, slow down! Try again in a minute.' }, 429);
  }

  const req = await db.prepare('SELECT status FROM requests WHERE song_id = ?').bind(songId).first();
  if (req && req.status !== 'queue') {
    return json({ error: req.status === 'played' ? 'The DJ already played this one!' : 'The DJ passed on this one — try another song.' }, 409);
  }

  const res = await db.batch([
    db.prepare(`INSERT INTO requests (song_id, status, created_at, updated_at) VALUES (?1, 'queue', ?2, ?2)
                ON CONFLICT(song_id) DO NOTHING`).bind(songId, now),
    db.prepare('INSERT OR IGNORE INTO votes (song_id, device, ip, created_at) VALUES (?, ?, ?, ?)').bind(songId, device, ip, now),
  ]);
  const created = res[0].meta.changes > 0;
  if (res[1].meta.changes === 0) return json({ ok: false, duplicate: true, error: 'You already voted for this song.' }, 409);
  return json({ ok: true, created, song });
}

// ---------- DJ API ----------
async function djList(env) {
  const { results } = await env.DB.prepare(
    `SELECT r.song_id AS id, s.title, s.artist, r.status, r.created_at, r.updated_at, COUNT(v.device) AS votes
       FROM requests r JOIN songs s ON s.id = r.song_id
       LEFT JOIN votes v ON v.song_id = r.song_id
      GROUP BY r.song_id
      ORDER BY votes DESC, r.created_at ASC`
  ).all();
  const meta = await getMeta(env.DB);
  return { requests: results, paused: meta.paused === '1', librarySource: meta.library_source, libraryVersion: meta.library_version };
}

async function djAction(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const map = { played: 'played', skip: 'skipped', skipped: 'skipped', undo: 'queue', queue: 'queue' };
  const status = map[body.action];
  const songId = Number(body.songId);
  if (!status || !Number.isInteger(songId)) return json({ error: 'Bad action' }, 400);
  const r = await env.DB.prepare('UPDATE requests SET status = ?, updated_at = ? WHERE song_id = ?').bind(status, Date.now(), songId).run();
  if (!r.meta.changes) return json({ error: 'No such request' }, 404);
  return json({ ok: true, songId, status });
}

const PAGES = { '/': 'index.html', '/index.html': 'index.html', '/dj': 'dj.html', '/dj/': 'dj.html', '/card': 'card.html', '/card/': 'card.html' };

function serveAsset(path) {
  const name = PAGES[path] || path.replace(/^\//, '');
  const a = ASSETS[name];
  if (!a) return null;
  const headers = { 'content-type': a.type };
  headers['cache-control'] = name.endsWith('.html') ? 'no-cache' : 'public, max-age=300';
  if (name === 'dj.html') headers['x-robots-tag'] = 'noindex';
  return new Response(a.body, { headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;
    try {
      if (p === '/api/library' && m === 'GET') return library(request, env, ctx);
      if (p === '/api/requests' && m === 'GET') {
        const meta = await getMeta(env.DB);
        return json({ requests: await guestRequests(env, url.searchParams.get('device')), paused: meta.paused === '1' });
      }
      if (p === '/api/vote' && m === 'POST') return vote(request, env);

      if (p === '/api/dj/login' && m === 'POST') {
        if (!env.DJ_PASSWORD) return json({ error: 'DJ password is not configured on the server.' }, 503);
        let body = {};
        try { body = await request.json(); } catch {}
        const ok = safeEqual(await hmacHex('cmp', String(body.password || '')), await hmacHex('cmp', env.DJ_PASSWORD));
        if (!ok) return json({ error: 'Wrong password' }, 401);
        return json({ token: await djToken(env) });
      }
      if (p.startsWith('/api/dj/')) {
        const denied = await requireDJ(request, env);
        if (denied) return denied;
        if (p === '/api/dj/requests' && m === 'GET') return json(await djList(env));
        if (p === '/api/dj/action' && m === 'POST') return djAction(request, env);
        if (p === '/api/dj/pause' && m === 'POST') {
          let body = {};
          try { body = await request.json(); } catch {}
          const v = body.paused ? '1' : '0';
          await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(v).run();
          return json({ ok: true, paused: v === '1' });
        }
        return json({ error: 'Not found' }, 404);
      }
      if (p.startsWith('/api/')) return json({ error: 'Not found' }, 404);

      if (m === 'GET' || m === 'HEAD') {
        const res = serveAsset(p);
        if (res) return res;
      }
      return new Response('Not found', { status: 404 });
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error' }, 500);
    }
  },
};
