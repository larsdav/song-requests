// Song Requests — Cloudflare Worker (D1 + inlined static assets), multi-event.
import { ASSETS } from './assets.gen.js';
import { songKey, clean } from '../public/lib/songs.js';

const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const KEY_RE = /^[0-9a-z]{1,13}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const LIB_TABLE_RE = /^songs_[0-9]{10,16}$/;
const PLAN_RE = /^[a-f0-9]{32}$/;
const ITEM_RE = /^f?[0-9a-z]{1,13}$/;
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const PLAN_MAX_ITEMS = 150;
const PLAN_NOTE_FIELDS = ['first_dance', 'parent_dances', 'entrance', 'cake', 'last_dance', 'other'];
const RATE_DEVICE_PER_MIN = 8;
const RATE_IP_PER_MIN = 40;
const NOTE_MAX = 120;
const GUEST_CACHE_SECONDS = 4;
const TZ = 'America/Chicago';

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

async function readJSON(request) {
  try { return await request.json(); } catch { return null; }
}

async function getMeta(db) {
  const { results } = await db.prepare('SELECT key, value FROM meta').all();
  const m = {};
  for (const r of results) m[r.key] = r.value;
  return m;
}
async function setMeta(db, pairs) {
  return db.batch(Object.entries(pairs).map(([k, v]) =>
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v))));
}
function libTable(meta) {
  const t = meta.library_table || '';
  return LIB_TABLE_RE.test(t) ? t : null;
}

// ---------- dates / events ----------
function todayISO(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
// "Active" event = soonest non-archived event dated yesterday or later (a reception can run past midnight).
async function activeEvent(db) {
  return db.prepare(`SELECT * FROM events WHERE status = 'active' AND event_date >= ? ORDER BY event_date ASC, id ASC LIMIT 1`)
    .bind(todayISO(-1)).first();
}
// Chicago local "YYYY-MM-DDTHH:MM" <-> UTC ms (DST-aware via Intl).
function tzOffsetMs(utcMs) {
  const parts = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utcMs))) parts[x.type] = x.value;
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second) - Math.floor(utcMs / 1000) * 1000;
}
function localToUtc(local) {
  if (!local || !LOCAL_RE.test(local)) return 0;
  const guess = Date.parse(local + ':00Z');
  const first = guess - tzOffsetMs(guess);
  return guess - tzOffsetMs(first);
}
function windowLabel(ms, eventDate) {
  const time = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  if (day === eventDate) return time;
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms)) + ' at ' + time;
}
// 'paused' (manual, always wins) | 'before' | 'after' | 'open'
function windowState(e, now = Date.now()) {
  if (e.paused) return 'paused';
  const o = localToUtc(e.open_local), c = localToUtc(e.close_local);
  if (o && now < o) return 'before';
  if (c && now >= c) return 'after';
  return 'open';
}
const publicEvent = (e) => {
  const o = localToUtc(e.open_local), c = localToUtc(e.close_local);
  return {
    id: e.id, slug: e.slug, name: e.name, date: e.event_date, color: e.theme_color, status: e.status, paused: !!e.paused,
    open_ts: o, close_ts: c, open_label: o ? windowLabel(o, e.event_date) : '', close_label: c ? windowLabel(c, e.event_date) : '',
  };
};
const djEvent = (e) => ({ ...publicEvent(e), open_local: e.open_local || '', close_local: e.close_local || '', plan_token: e.plan_token || '' });
function newToken() {
  const b = new Uint8Array(16); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function parseWindow(b, cur) {
  const open = b.open !== undefined ? String(b.open || '') : cur.open_local || '';
  const close = b.close !== undefined ? String(b.close || '') : cur.close_local || '';
  if (open && !LOCAL_RE.test(open)) return { error: 'Open time must be a date and time' };
  if (close && !LOCAL_RE.test(close)) return { error: 'Close time must be a date and time' };
  if (open && close && localToUtc(close) <= localToUtc(open)) return { error: 'Close time must be after open time' };
  return { open, close };
}
function slugify(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'event';
}
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')); }
function validColor(s) { return s === '' || /^#[0-9a-fA-F]{6}$/.test(s); }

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

// ---------- caches ----------
const libCacheKey = (url, version) => new Request(new URL(`/__libcache/${version}`, url).toString());
const evCacheKey = (url, slug) => new Request(new URL(`/__evcache/${slug}`, url).toString());
async function purgeEvent(url, slug) { try { await caches.default.delete(evCacheKey(url, slug)); } catch {} }

// ---------- shared library ----------
async function library(request, env, ctx) {
  const meta = await getMeta(env.DB);
  const version = meta.library_version || '0';
  const etag = `"lib-${version}"`;
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
  const cacheKey = libCacheKey(request.url, version);
  let res = await caches.default.match(cacheKey);
  if (!res) {
    const t = libTable(meta);
    const rows = t ? (await env.DB.prepare(`SELECT key, title, artist FROM ${t}`).all()).results : [];
    const body = JSON.stringify({
      version, source: meta.library_source || '', count: rows.length, updated: Number(meta.library_updated || 0),
      songs: rows.map((r) => [r.key, r.title, r.artist]),
    });
    res = new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400', etag } });
    ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  }
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-cache');
  out.headers.set('etag', etag);
  return out;
}

async function findSong(db, meta, key) {
  const t = libTable(meta);
  if (!t || !KEY_RE.test(key)) return null;
  return db.prepare(`SELECT key, title, artist FROM ${t} WHERE key = ?`).bind(key).first();
}

// ---------- guest API ----------
// One cheap, edge-cached payload per event: event info + do-not-play keys + queue.
async function guestEvent(request, env, ctx, slug) {
  const cacheKey = evCacheKey(request.url, slug);
  const hit = await caches.default.match(cacheKey);
  if (hit) return new Response(hit.body, hit);
  const db = env.DB;
  const ev = await db.prepare('SELECT * FROM events WHERE slug = ?').bind(slug).first();
  if (!ev) return json({ error: 'Event not found' }, 404);
  const [dnp, reqs, playing, done] = await db.batch([
    db.prepare('SELECT song_key FROM do_not_play WHERE event_id = ?').bind(ev.id),
    db.prepare(`SELECT song_key AS key, title, artist, votes, created_at FROM requests
                 WHERE event_id = ? AND status = 'queue' ORDER BY votes DESC, created_at ASC LIMIT 200`).bind(ev.id),
    db.prepare(`SELECT song_key AS key, title, artist, votes, updated_at FROM requests WHERE event_id = ? AND status = 'playing' LIMIT 1`).bind(ev.id),
    db.prepare(`SELECT song_key, status, title, artist, updated_at FROM requests
                 WHERE event_id = ? AND status IN ('played', 'skipped') ORDER BY updated_at DESC LIMIT 300`).bind(ev.id),
  ]);
  // No notes, devices or IPs in here: this payload is public (guest page + big screen).
  const res = new Response(JSON.stringify({
    event: publicEvent(ev), now: Date.now(), dnp: dnp.results.map((r) => r.song_key), requests: reqs.results,
    playing: playing.results[0] || null,
    done: done.results.map((r) => [r.song_key, r.status, r.title, r.artist, r.updated_at]),
  }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${GUEST_CACHE_SECONDS}` } });
  ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-store');
  return out;
}

function cleanNote(n) {
  return clean(n).replace(/[<>]/g, '').slice(0, NOTE_MAX);
}

async function vote(request, env, slug) {
  const body = await readJSON(request);
  if (!body) return json({ error: 'Bad JSON' }, 400);
  const key = String(body.key || '');
  const device = String(body.device || '');
  const note = cleanNote(body.note || '');
  if (!KEY_RE.test(key)) return json({ error: 'Bad song' }, 400);
  if (!DEVICE_RE.test(device)) return json({ error: 'Bad device id' }, 400);

  const db = env.DB;
  const [evRes, metaRes] = await db.batch([
    db.prepare('SELECT * FROM events WHERE slug = ?').bind(slug),
    db.prepare('SELECT key, value FROM meta'),
  ]);
  const ev = evRes.results[0];
  if (!ev) return json({ error: 'Event not found' }, 404);
  if (ev.status !== 'active') return json({ error: 'Requests for this event are closed.' }, 410);
  const win = windowState(ev);
  if (win === 'paused') return json({ error: 'Requests are paused right now.', window: win }, 423);
  if (win === 'before') return json({ error: `Requests open at ${windowLabel(localToUtc(ev.open_local), ev.event_date)}.`, window: win }, 423);
  if (win === 'after') return json({ error: 'Requests are closed. Thanks for dancing!', window: win }, 423);
  const meta = {}; for (const r of metaRes.results) meta[r.key] = r.value;

  const now = Date.now();
  const ip = request.headers.get('cf-connecting-ip') || '';
  const since = now - 60_000;
  const t = libTable(meta);
  if (!t) return json({ error: 'The song library is empty.' }, 404);
  const [songR, dnpR, mineR, reqR, rateD, rateI] = await db.batch([
    db.prepare(`SELECT key, title, artist FROM ${t} WHERE key = ?`).bind(key),
    db.prepare('SELECT 1 FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, key),
    db.prepare('SELECT 1 FROM votes WHERE event_id = ? AND song_key = ? AND device = ?').bind(ev.id, key, device),
    db.prepare('SELECT status FROM requests WHERE event_id = ? AND song_key = ?').bind(ev.id, key),
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE device = ? AND created_at > ?').bind(device, since),
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE ip = ? AND created_at > ?').bind(ip, since),
  ]);
  const song = songR.results[0];
  if (!song) return json({ error: 'Song not found in the library' }, 404);
  if (dnpR.results.length) return json({ error: "Sorry, the DJ isn't taking requests for that one tonight." }, 403);
  if (mineR.results.length) return json({ ok: false, duplicate: true, error: 'You already voted for this song.' }, 409);
  const req = reqR.results[0];
  if (req && req.status !== 'queue') {
    const msg = { playing: "That one's playing right now! 🎶", played: 'The DJ already played this one!' }[req.status] || 'The DJ passed on this one — try another song.';
    return json({ error: msg, status: req.status }, 409);
  }
  if (rateD.results[0].n >= RATE_DEVICE_PER_MIN || (ip && rateI.results[0].n >= RATE_IP_PER_MIN)) {
    return json({ error: 'Whoa, slow down! Try again in a minute.' }, 429);
  }

  const res = await db.batch([
    db.prepare(`INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, 'queue', 0, ?5, ?5) ON CONFLICT(event_id, song_key) DO NOTHING`)
      .bind(ev.id, key, song.title, song.artist, now),
    db.prepare('INSERT OR IGNORE INTO votes (event_id, song_key, device, ip, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(ev.id, key, device, ip, note, now),
    db.prepare(`UPDATE requests SET votes = (SELECT COUNT(*) FROM votes WHERE event_id = ?1 AND song_key = ?2)
                WHERE event_id = ?1 AND song_key = ?2`).bind(ev.id, key),
  ]);
  await purgeEvent(request.url, slug);
  if (res[1].meta.changes === 0) return json({ ok: false, duplicate: true, error: 'You already voted for this song.' }, 409);
  return json({ ok: true, created: res[0].meta.changes > 0, song: { key: song.key, title: song.title, artist: song.artist }, noted: !!note });
}

// ---------- DJ: events ----------
async function djEvents(env) {
  const db = env.DB;
  const [evs, counts] = await db.batch([
    db.prepare('SELECT * FROM events ORDER BY event_date DESC, id DESC'),
    db.prepare(`SELECT event_id, SUM(status = 'queue') AS queued, COUNT(*) AS total FROM requests GROUP BY event_id`),
  ]);
  const c = new Map(counts.results.map((r) => [r.event_id, r]));
  const active = await activeEvent(db);
  return {
    events: evs.results.map((e) => ({ ...djEvent(e), queued: c.get(e.id)?.queued || 0, total: c.get(e.id)?.total || 0 })),
    defaultId: active ? active.id : (evs.results.find((e) => e.status === 'active') || evs.results[0] || {}).id || null,
    today: todayISO(),
  };
}

async function uniqueSlug(db, base, exceptId = 0) {
  let slug = base; let n = 2;
  while (await db.prepare('SELECT 1 FROM events WHERE slug = ? AND id <> ?').bind(slug, exceptId).first()) slug = `${base}-${n++}`;
  return slug;
}

async function createEvent(request, env) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const name = clean(b.name).slice(0, 80);
  const date = String(b.date || '');
  const color = String(b.color || '');
  if (!name) return json({ error: 'Name is required' }, 400);
  if (!validDate(date)) return json({ error: 'Date must be YYYY-MM-DD' }, 400);
  if (!validColor(color)) return json({ error: 'Color must be #rrggbb' }, 400);
  const w = parseWindow(b, {});
  if (w.error) return json({ error: w.error }, 400);
  let slug = b.slug ? String(b.slug).toLowerCase() : slugify(name);
  if (!SLUG_RE.test(slug)) return json({ error: 'Link name: lowercase letters, numbers and dashes only' }, 400);
  slug = await uniqueSlug(env.DB, slug);
  const now = Date.now();
  const r = await env.DB.prepare(`INSERT INTO events (slug, name, event_date, theme_color, status, paused, created_at, updated_at, open_local, close_local, plan_token)
                                  VALUES (?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?) RETURNING *`).bind(slug, name, date, color, now, now, w.open, w.close, newToken()).first();
  return json({ ok: true, event: djEvent(r) });
}

async function updateEvent(request, env, ev) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const next = { name: ev.name, event_date: ev.event_date, theme_color: ev.theme_color, status: ev.status, paused: ev.paused, slug: ev.slug };
  if (b.name !== undefined) { next.name = clean(b.name).slice(0, 80); if (!next.name) return json({ error: 'Name is required' }, 400); }
  if (b.date !== undefined) { if (!validDate(String(b.date))) return json({ error: 'Date must be YYYY-MM-DD' }, 400); next.event_date = String(b.date); }
  if (b.color !== undefined) { if (!validColor(String(b.color))) return json({ error: 'Color must be #rrggbb' }, 400); next.theme_color = String(b.color); }
  if (b.status !== undefined) { if (!['active', 'archived'].includes(b.status)) return json({ error: 'Bad status' }, 400); next.status = b.status; }
  if (b.paused !== undefined) next.paused = b.paused ? 1 : 0;
  const w = parseWindow(b, ev);
  if (w.error) return json({ error: w.error }, 400);
  if (b.slug !== undefined && b.slug !== ev.slug) {
    const s = String(b.slug).toLowerCase();
    if (!SLUG_RE.test(s)) return json({ error: 'Link name: lowercase letters, numbers and dashes only' }, 400);
    if (await env.DB.prepare('SELECT 1 FROM events WHERE slug = ? AND id <> ?').bind(s, ev.id).first()) return json({ error: 'That link name is taken' }, 409);
    next.slug = s;
  }
  const r = await env.DB.prepare(`UPDATE events SET name = ?, event_date = ?, theme_color = ?, status = ?, paused = ?, slug = ?, open_local = ?, close_local = ?, updated_at = ?
                                  WHERE id = ? RETURNING *`)
    .bind(next.name, next.event_date, next.theme_color, next.status, next.paused, next.slug, w.open, w.close, Date.now(), ev.id).first();
  await purgeEvent(request.url, ev.slug);
  if (next.slug !== ev.slug) await purgeEvent(request.url, next.slug);
  return json({ ok: true, event: djEvent(r) });
}
async function regenPlanToken(request, env, ev) {
  const r = await env.DB.prepare('UPDATE events SET plan_token = ?, updated_at = ? WHERE id = ? RETURNING *').bind(newToken(), Date.now(), ev.id).first();
  return json({ ok: true, event: djEvent(r) });
}

async function djRequests(env, ev) {
  const db = env.DB;
  const [reqs, notes] = await db.batch([
    db.prepare('SELECT song_key AS key, title, artist, status, votes, created_at, updated_at FROM requests WHERE event_id = ? ORDER BY votes DESC, created_at ASC').bind(ev.id),
    db.prepare(`SELECT song_key, note, created_at FROM votes WHERE event_id = ? AND note <> '' ORDER BY created_at ASC`).bind(ev.id),
  ]);
  const byKey = new Map();
  for (const n of notes.results) {
    if (!byKey.has(n.song_key)) byKey.set(n.song_key, []);
    byKey.get(n.song_key).push({ note: n.note, at: n.created_at });
  }
  return { event: djEvent(ev), requests: reqs.results.map((r) => ({ ...r, notes: byKey.get(r.key) || [] })) };
}

async function djAction(request, env, ev) {
  const b = await readJSON(request);
  const map = { playing: 'playing', played: 'played', skip: 'skipped', skipped: 'skipped', undo: 'queue', queue: 'queue' };
  const status = b && map[b.action];
  const key = b && String(b.key || '');
  if (!status || !key) return json({ error: 'Bad action' }, 400);
  const db = env.DB;
  const now = Date.now();
  let r;
  if (status === 'playing') {
    // One "now playing" per event: whatever was playing becomes played, in the same transaction.
    const res = await db.batch([
      db.prepare(`UPDATE requests SET status = 'played', updated_at = ? WHERE event_id = ? AND status = 'playing' AND song_key <> ?`).bind(now, ev.id, key),
      db.prepare(`UPDATE requests SET status = 'playing', updated_at = ? WHERE event_id = ? AND song_key = ?`).bind(now, ev.id, key),
    ]);
    r = res[1];
  } else {
    r = await db.prepare('UPDATE requests SET status = ?, updated_at = ? WHERE event_id = ? AND song_key = ?').bind(status, now, ev.id, key).run();
  }
  if (!r.meta.changes) return json({ error: 'No such request' }, 404);
  await purgeEvent(request.url, ev.slug);
  return json({ ok: true, key, status });
}

async function dnpList(env, ev) {
  const { results } = await env.DB.prepare('SELECT song_key AS key, title, artist, source, created_at FROM do_not_play WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id).all();
  return json({ items: results });
}
async function addDnp(db, ev, song, source) {
  const now = Date.now();
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO do_not_play (event_id, song_key, title, artist, created_at, source) VALUES (?, ?, ?, ?, ?, ?)').bind(ev.id, song.key, song.title, song.artist, now, source),
    // A blocked song that's already in the queue drops out as skipped.
    db.prepare(`UPDATE requests SET status = 'skipped', updated_at = ? WHERE event_id = ? AND song_key = ? AND status = 'queue'`).bind(now, ev.id, song.key),
  ]);
}
async function dnpChange(request, env, ev) {
  const b = await readJSON(request);
  const key = b && String(b.key || '');
  if (!key || !KEY_RE.test(key) && !key.startsWith('v1-')) return json({ error: 'Bad song' }, 400);
  const db = env.DB;
  if (b.remove) {
    await db.prepare('DELETE FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, key).run();
  } else {
    const song = await findSong(db, await getMeta(db), key);
    if (!song) return json({ error: 'Song not found in the library' }, 404);
    await addDnp(db, ev, song, 'dj');
  }
  await purgeEvent(request.url, ev.slug);
  return dnpList(env, ev);
}

// ---------- couple planning (per-event private link /p/<token>) ----------
function readPlanNotes(ev) {
  let n = {};
  try { n = JSON.parse(ev.plan_notes || '{}') || {}; } catch {}
  const out = {};
  for (const f of PLAN_NOTE_FIELDS) out[f] = typeof n[f] === 'string' ? n[f] : '';
  return out;
}
async function planData(env, ev) {
  const db = env.DB;
  const [must, dnp] = await db.batch([
    db.prepare('SELECT item_key AS key, title, artist, in_library, note, source, created_at FROM must_play WHERE event_id = ? ORDER BY created_at ASC').bind(ev.id),
    db.prepare('SELECT song_key AS key, title, artist, source, created_at FROM do_not_play WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id),
  ]);
  return { must: must.results, dnp: dnp.results, notes: readPlanNotes(ev) };
}
async function planGet(env, ev) {
  // Couple view: event basics + their lists. No guest requests, notes from guests, or DJ data.
  const d = await planData(env, ev);
  return json({ event: { name: ev.name, date: ev.event_date, color: ev.theme_color, status: ev.status }, ...d, limits: { items: PLAN_MAX_ITEMS } },
    200, { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
}
async function planMust(request, env, ev) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const db = env.DB;
  if (b.remove) {
    const k = String(b.itemKey || '');
    if (!ITEM_RE.test(k)) return json({ error: 'Bad item' }, 400);
    await db.prepare('DELETE FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, k).run();
    return planGet(env, ev);
  }
  const note = cleanNote(b.note || '').slice(0, 80);
  let item;
  if (b.key) {
    const song = await findSong(db, await getMeta(db), String(b.key));
    if (!song) return json({ error: 'Song not found in the library' }, 404);
    item = { key: song.key, title: song.title, artist: song.artist, in_library: 1 };
  } else {
    const title = cleanNote(b.title || '').slice(0, 120), artist = cleanNote(b.artist || '').slice(0, 120);
    if (!title) return json({ error: 'Song title is required' }, 400);
    item = { key: 'f' + songKey(title, artist), title, artist, in_library: 0 };
  }
  const [cnt, blocked] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM must_play WHERE event_id = ?').bind(ev.id),
    db.prepare('SELECT 1 FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, item.key),
  ]);
  if (cnt.results[0].n >= PLAN_MAX_ITEMS) return json({ error: `Up to ${PLAN_MAX_ITEMS} Must Play songs` }, 400);
  if (blocked.results.length) return json({ error: "That song is on the Do Not Play list. Remove it there first." }, 409);
  await db.prepare(`INSERT INTO must_play (event_id, item_key, title, artist, in_library, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?, 'couple', ?)
                    ON CONFLICT(event_id, item_key) DO UPDATE SET note = excluded.note`)
    .bind(ev.id, item.key, item.title, item.artist, item.in_library, note, Date.now()).run();
  return planGet(env, ev);
}
async function planDnp(request, env, ev) {
  const b = await readJSON(request);
  const key = b && String(b.key || '');
  if (!key || !KEY_RE.test(key)) return json({ error: 'Bad song' }, 400);
  const db = env.DB;
  if (b.remove) {
    // Couples can only remove what they added; the DJ's own blocks stay.
    await db.prepare(`DELETE FROM do_not_play WHERE event_id = ? AND song_key = ? AND source = 'couple'`).bind(ev.id, key).run();
  } else {
    const song = await findSong(db, await getMeta(db), key);
    if (!song) return json({ error: 'Song not found in the library' }, 404);
    const [cnt, must] = await db.batch([
      db.prepare(`SELECT COUNT(*) AS n FROM do_not_play WHERE event_id = ? AND source = 'couple'`).bind(ev.id),
      db.prepare('SELECT 1 FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, key),
    ]);
    if (cnt.results[0].n >= PLAN_MAX_ITEMS) return json({ error: `Up to ${PLAN_MAX_ITEMS} Do Not Play songs` }, 400);
    if (must.results.length) return json({ error: "That song is on your Must Play list. Remove it there first." }, 409);
    await addDnp(db, ev, song, 'couple');
  }
  await purgeEvent(request.url, ev.slug);
  return planGet(env, ev);
}
async function planNotes(request, env, ev) {
  const b = await readJSON(request);
  if (!b || typeof b.notes !== 'object' || !b.notes) return json({ error: 'Bad notes' }, 400);
  const cur = readPlanNotes(ev);
  for (const f of PLAN_NOTE_FIELDS) if (typeof b.notes[f] === 'string') cur[f] = clean(b.notes[f]).replace(/[<>]/g, '').slice(0, 400);
  const r = await env.DB.prepare('UPDATE events SET plan_notes = ?, updated_at = ? WHERE id = ? RETURNING *').bind(JSON.stringify(cur), Date.now(), ev.id).first();
  return planGet(env, r);
}
async function djPlan(request, env, ev) {
  if (request.method === 'POST') {
    const b = await readJSON(request);
    const k = b && String(b.itemKey || '');
    if (!b || !b.remove || !ITEM_RE.test(k)) return json({ error: 'Bad item' }, 400);
    await env.DB.prepare('DELETE FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, k).run();
  }
  return json(await planData(env, ev));
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // keep spreadsheets from treating cells as formulas
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function fmtTime(ms) {
  if (!ms) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
}
async function exportCSV(env, ev) {
  const data = await djRequests(env, ev);
  const rows = [['Title', 'Artist', 'Votes', 'Status', 'Notes', 'First requested (Central)', 'Status changed (Central)']];
  for (const r of data.requests) {
    rows.push([r.title, r.artist, r.votes, r.status, r.notes.map((n) => n.note).join(' | '), fmtTime(r.created_at), r.status === 'queue' ? '' : fmtTime(r.updated_at)]);
  }
  const csv = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="requests-${ev.slug}-${ev.event_date}.csv"`,
    },
  });
}

// ---------- DJ: library upload (begin -> chunk* -> commit) ----------
async function libraryStatus(env) {
  const m = await getMeta(env.DB);
  return { count: Number(m.library_count || 0), updated: Number(m.library_updated || 0), source: m.library_source || '', version: m.library_version };
}
async function libraryBegin(env) {
  const db = env.DB;
  const meta = await getMeta(db);
  const current = libTable(meta);
  // Drop abandoned uploads (never committed).
  const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'songs_[0-9]*'`).all();
  for (const r of results) if (r.name !== current && LIB_TABLE_RE.test(r.name)) await db.prepare(`DROP TABLE ${r.name}`).run();
  const table = `songs_${Date.now()}`;
  await db.prepare(`CREATE TABLE ${table} (key TEXT PRIMARY KEY, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '') WITHOUT ROWID`).run();
  return json({ ok: true, uploadId: table });
}
async function libraryChunk(request, env) {
  const b = await readJSON(request);
  if (!b || !LIB_TABLE_RE.test(String(b.uploadId)) || !Array.isArray(b.songs)) return json({ error: 'Bad chunk' }, 400);
  if (b.songs.length > 5000) return json({ error: 'Max 5000 songs per chunk' }, 413);
  const exists = await env.DB.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).bind(b.uploadId).first();
  if (!exists) return json({ error: 'Upload not found — start again' }, 404);
  const rows = [];
  for (const s of b.songs) {
    const title = clean(Array.isArray(s) ? s[0] : s.title).slice(0, 300);
    const artist = clean(Array.isArray(s) ? s[1] : s.artist).slice(0, 300);
    if (!title) continue;
    rows.push([songKey(title, artist), title, artist]); // key computed server-side
  }
  // One statement per chunk: the rows travel as a single JSON parameter (D1 allows 100 bound params/statement).
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO ${b.uploadId} (key, title, artist)
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)`)
    .bind(JSON.stringify(rows)).run();
  return json({ ok: true, received: b.songs.length, inserted: r.meta.changes, rowsWritten: r.meta.rows_written });
}
async function libraryCommit(request, env) {
  const b = await readJSON(request);
  if (!b || !LIB_TABLE_RE.test(String(b.uploadId))) return json({ error: 'Bad upload id' }, 400);
  const db = env.DB;
  const exists = await db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).bind(b.uploadId).first();
  if (!exists) return json({ error: 'Upload not found' }, 404);
  const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM ${b.uploadId}`).first();
  if (!n) return json({ error: 'No songs were uploaded' }, 400);
  const meta = await getMeta(db);
  const old = libTable(meta);
  const now = Date.now();
  const source = clean(b.source || 'upload').slice(0, 40) || 'upload';
  await setMeta(db, { library_table: b.uploadId, library_version: String(now), library_count: String(n), library_updated: String(now), library_source: source });
  if (old && old !== b.uploadId) await db.prepare(`DROP TABLE IF EXISTS ${old}`).run();
  await db.prepare('DROP TABLE IF EXISTS songs').run(); // v1 legacy table
  return json({ ok: true, count: n, updated: now, source, version: String(now) });
}

// ---------- pages ----------
const binCache = new Map();
function assetBody(name, a) {
  if (!a.b64) return a.body;
  if (!binCache.has(name)) binCache.set(name, Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0)));
  return binCache.get(name);
}
function serveAsset(name, extraHeaders = {}) {
  const a = ASSETS[name];
  if (!a) return null;
  const cc = name.endsWith('.html') || name.endsWith('sw.js') || name.endsWith('.webmanifest') ? 'no-cache' : name.startsWith('icons/') ? 'public, max-age=86400' : 'public, max-age=300';
  return new Response(assetBody(name, a), { headers: { 'content-type': a.type, 'cache-control': cc, ...extraHeaders } });
}
const NO_EVENT_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Song Requests</title><link rel="stylesheet" href="/app.css"></head>
<body><div class="wrap"><header class="hero"><div class="ball">🪩</div><h1>Song Requests</h1><p class="sub">There's no event running right now.<br>If you're at a party, scan the QR code on your table to request songs.</p></header></div></body></html>`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const m = request.method;
    try {
      // ----- public pages -----
      if (m === 'GET' || m === 'HEAD') {
        if (p === '/') {
          const ev = await activeEvent(env.DB);
          if (ev) return Response.redirect(new URL(`/e/${ev.slug}`, url).toString(), 302);
          return new Response(NO_EVENT_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
        }
        let mm;
        if ((mm = p.match(/^\/e\/([a-z0-9-]+)$/))) return serveAsset('index.html');
        if ((mm = p.match(/^\/e\/([a-z0-9-]+)\/card$/))) return serveAsset('card.html');
        if ((mm = p.match(/^\/e\/([a-z0-9-]+)\/screen$/))) return serveAsset('screen.html');
        if ((mm = p.match(/^\/p\/([a-f0-9]{32})$/))) return serveAsset('plan.html', { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
        if (p === '/card') return serveAsset('card.html');
        if (p === '/dj') return serveAsset('dj.html', { 'x-robots-tag': 'noindex' });
      }

      // ----- public API -----
      if (p === '/api/library' && m === 'GET') return library(request, env, ctx);
      if (p === '/api/active' && m === 'GET') {
        const ev = await activeEvent(env.DB);
        return ev ? json({ event: publicEvent(ev) }) : json({ error: 'No active event' }, 404);
      }
      let mm;
      if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)$/)) && m === 'GET') return guestEvent(request, env, ctx, mm[1]);
      if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)\/vote$/)) && m === 'POST') return vote(request, env, mm[1]);
      if ((mm = p.match(/^\/api\/plan\/([^/]+)(\/[a-z]+)?$/))) {
        if (!PLAN_RE.test(mm[1])) return json({ error: 'This planning link is not valid.' }, 404);
        const ev = await env.DB.prepare('SELECT * FROM events WHERE plan_token = ?').bind(mm[1]).first();
        if (!ev) return json({ error: 'This planning link is not valid (it may have been replaced by your DJ).' }, 404);
        const sub = mm[2] || '';
        if (sub === '' && m === 'GET') return planGet(env, ev);
        if (m === 'POST' && ev.status !== 'active') return json({ error: 'This event is archived, so the lists are read-only.' }, 410);
        if (sub === '/must' && m === 'POST') return planMust(request, env, ev);
        if (sub === '/dnp' && m === 'POST') return planDnp(request, env, ev);
        if (sub === '/notes' && m === 'POST') return planNotes(request, env, ev);
        return json({ error: 'Not found' }, 404);
      }

      // ----- DJ API -----
      if (p === '/api/dj/login' && m === 'POST') {
        if (!env.DJ_PASSWORD) return json({ error: 'DJ password is not configured on the server.' }, 503);
        const body = (await readJSON(request)) || {};
        const ok = safeEqual(await hmacHex('cmp', String(body.password || '')), await hmacHex('cmp', env.DJ_PASSWORD));
        if (!ok) return json({ error: 'Wrong password' }, 401);
        return json({ token: await djToken(env) });
      }
      if (p.startsWith('/api/dj/')) {
        const denied = await requireDJ(request, env);
        if (denied) return denied;
        if (p === '/api/dj/events' && m === 'GET') return json(await djEvents(env));
        if (p === '/api/dj/events' && m === 'POST') return createEvent(request, env);
        if (p === '/api/dj/library' && m === 'GET') return json(await libraryStatus(env));
        if (p === '/api/dj/library/begin' && m === 'POST') return libraryBegin(env);
        if (p === '/api/dj/library/chunk' && m === 'POST') return libraryChunk(request, env);
        if (p === '/api/dj/library/commit' && m === 'POST') return libraryCommit(request, env);
        if ((mm = p.match(/^\/api\/dj\/events\/(\d+)(\/[a-z.-]+)?$/))) {
          const ev = await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(Number(mm[1])).first();
          if (!ev) return json({ error: 'Event not found' }, 404);
          const sub = mm[2] || '';
          if (sub === '' && m === 'PATCH') return updateEvent(request, env, ev);
          if (sub === '/requests' && m === 'GET') return json(await djRequests(env, ev));
          if (sub === '/action' && m === 'POST') return djAction(request, env, ev);
          if (sub === '/dnp' && m === 'GET') return dnpList(env, ev);
          if (sub === '/dnp' && m === 'POST') return dnpChange(request, env, ev);
          if (sub === '/export.csv' && m === 'GET') return exportCSV(env, ev);
          if (sub === '/plan-token' && m === 'POST') return regenPlanToken(request, env, ev);
          if (sub === '/plan' && (m === 'GET' || m === 'POST')) return djPlan(request, env, ev);
        }
        return json({ error: 'Not found' }, 404);
      }
      if (p.startsWith('/api/')) return json({ error: 'Not found' }, 404);

      if (m === 'GET' || m === 'HEAD') {
        const res = serveAsset(p.replace(/^\//, ''));
        if (res && !p.endsWith('.html')) return res;
      }
      return new Response('Not found', { status: 404 });
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error' }, 500);
    }
  },
};
