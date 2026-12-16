// Song Requests — Cloudflare Worker (D1 + inlined static assets), multi-event.
import { ASSETS } from './assets.gen.js';
import { songKey, clean, norm, groupKey, groupSongs, pickVersion, baseTitle, primaryArtist, leadArtist, artistMatches, checkGuestName, NAME_MAX, genreOf, genreMatches, normGenre, bucketOf, bucketValue, bucketByValue, MOMENTS, GUEST_REQUESTS, explicitOnly, isExplicitVersion, pathOf, secondsOf, PLAN_LIMITS, checkNote } from '../public/lib/songs.js';

// A guest phone's id. Ids starting "dj-" are the booth's own (hand-added requests), which can't be blocked, so guests may not use them.
const DEVICE_RE = /^(?!dj-)[A-Za-z0-9_-]{16,64}$/;
const KEY_RE = /^[0-9a-z]{1,13}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const LIB_TABLE_RE = /^songs_[0-9]{10,16}$/;
const PLAN_RE = /^[a-f0-9]{32}$/;
const ITEM_RE = /^f?[0-9a-z]{1,13}$/;
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/; // a moment's time on the couple's timeline, 24 h "18:30"
const PLAN_MAX_ITEMS = 150;
const MUST_LIMIT_DEFAULT = 25;
// Songs one phone can have waiting in the queue at once (requests it started + open asks). New events get 3;
// events from before this setting have 0 (no limit) until the DJ sets it.
const GUEST_CAP_DEFAULT = 3;
const GUEST_CAP_MAX = 20;
const HASHTAG_RE = /^#[\p{L}\p{N}_]{1,40}$/u;
const WELCOME_MAX = 140;
const LIB_CHUNK_MAX = 2500;
const REGROUP_INPLACE_MAX = 50_000;
// Round 1-3 stored six free-text boxes in events.plan_notes; Round 4 stores {v:2, moments, other}.
// Old notes are converted on read (readPlan), so nothing typed before is lost.
const LEGACY_NOTES = { first_dance: 'first_dance', entrance: 'couple_entrance', cake: 'cake', last_dance: 'last_song', parent_dances: 'father_daughter' };
const MOMENT_IDS = new Set(MOMENTS.map((m) => m.id));
const MOMENT_NOTE_MAX = 400;
const RULES_MAX = 50;
// Spam limits. A whole venue usually shares one WiFi address, so the IP limit is counted per event and set
// high; the per-device limit does the real work. The song guard stops one address piling votes on one song.
const RATE_DEVICE_PER_MIN = 8;
const RATE_IP_PER_MIN = 150;
const RATE_IP_SONG_MAX = 30;
const RATE_IP_SONG_WINDOW_MS = 10 * 60_000;
const RATE_MESSAGES = {
  device: 'Whoa, slow down! Try again in a minute.',
  ip: 'Lots of requests right now, try again in a few seconds.',
  song: 'That song already has lots of votes from here. Try another one!',
};
// Ceilings per event. A big wedding (300 guests) sees a few thousand votes and a few hundred different songs, so
// no real night meets these; a script rotating phone ids and addresses does, and they stop it filling the database.
// Counted from the requests table (its cached vote counts), at most 2,000 rows a check.
const EVENT_VOTES_MAX = 20_000;
const EVENT_SONGS_MAX = 2_000;
const EVENT_ASKS_MAX = 2_000;   // rows: one per phone per song asked for (the 300 different songs below, ~7 phones each)
const FULL_MESSAGES = {
  votes: 'This party has had so many requests that the list is full. Thanks for all of them, and enjoy the music!',
  songs: "Tonight's request list is full, so no new songs. You can still upvote one that's already on it!",
};
// Votes of an event archived this long ago are deleted by the daily cron (autoArchive); its requests and their
// vote counts stay.
const VOTE_KEEP_DAYS = 365;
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
// Library schema 2: (gkey, key, title, artist), PRIMARY KEY (gkey, key) WITHOUT ROWID, so a lookup by
// group key is a primary-key prefix scan and no extra index (= no extra row writes) is needed.
const libGrouped = (meta) => meta.library_schema === '2';
// "info" = optional DJ-only track facts "bpm|key|year|genre|seconds" (never sent to guests). Tables
// created before it existed have no info column; meta library_info = '1' marks ones that do.
const LIB_CREATE = (t) => `CREATE TABLE ${t} (gkey TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '', base TEXT NOT NULL DEFAULT '', info TEXT NOT NULL DEFAULT '', PRIMARY KEY (gkey, key)) WITHOUT ROWID`;
// Row for a schema-2 table. "base" = title without version tags, stored so reads need no regex work.
const libRow = (title, artist, info = '') => { const base = baseTitle(title); return [groupKey(title, artist, base), songKey(title, artist), title, artist, base, info]; };
const cleanInfo = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, 520) : ''); // 5 short facts + an optional file location

// ---------- dates / events ----------
function todayISO(offsetDays = 0, now = Date.now()) {
  const d = new Date(now + offsetDays * 86400000);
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
    display_name: e.display_name || '', welcome: e.welcome || '', hashtag: e.hashtag || '',
    // 'off' = the couple (or DJ) turned guest requests off. Names, notes and rules never go out here.
    requests_off: e.guest_requests === 'off', rules_rev: Number(e.rules_rev || 0),
    clean: !!e.clean_only, // guests' search hides songs the library only has in explicit versions (/api/explicit)
    guest_cap: Number(e.guest_cap || 0), // songs one phone can have waiting at once (0 = no limit)
  };
};
const guestMode = (e) => (GUEST_REQUESTS[e.guest_requests] ? e.guest_requests : 'free');
const mustLimit = (e) => (e.must_limit === null || e.must_limit === undefined ? MUST_LIMIT_DEFAULT : Number(e.must_limit));
const djEvent = (e) => ({ ...publicEvent(e), open_local: e.open_local || '', close_local: e.close_local || '', plan_token: e.plan_token || '', must_limit: mustLimit(e),
  guest_requests: guestMode(e), guest_requests_by: e.guest_requests_by || '', plan_lock: e.plan_lock || '', plan_locked: planLocked(e),
  plan_edited_at: Number(e.plan_edited_at || 0), plan_seen_at: Number(e.plan_seen_at || 0), clean_only: !!e.clean_only });
// The couple's page turns read-only the day after the planning deadline (Central time).
const planLocked = (e) => !!e.plan_lock && todayISO() > e.plan_lock;
// Guest-facing touches + couple limit. Text is stored as typed (control chars removed) and always
// rendered with textContent, never as HTML.
function parseExtras(b, cur) {
  const out = { display_name: cur.display_name || '', welcome: cur.welcome || '', hashtag: cur.hashtag || '', must_limit: mustLimit(cur), guest_requests: guestMode(cur),
    plan_lock: cur.plan_lock || '', clean_only: cur.clean_only ? 1 : 0, guest_cap: cur.guest_cap === undefined ? GUEST_CAP_DEFAULT : Number(cur.guest_cap || 0) };
  if (b.guest_cap !== undefined && b.guest_cap !== '') {
    const n = Number(b.guest_cap);
    if (!Number.isInteger(n) || n < 0 || n > GUEST_CAP_MAX) return { error: `Songs per guest: 0 (no limit) to ${GUEST_CAP_MAX}` };
    out.guest_cap = n;
  }
  if (b.plan_lock !== undefined) {
    const v = String(b.plan_lock || '');
    if (v && !validDate(v)) return { error: 'Planning deadline must be a date' };
    out.plan_lock = v;
  }
  if (b.clean !== undefined) out.clean_only = b.clean ? 1 : 0;
  if (b.display_name !== undefined) out.display_name = clean(b.display_name).slice(0, 80);
  if (b.welcome !== undefined) {
    out.welcome = clean(b.welcome);
    if (out.welcome.length > WELCOME_MAX) return { error: `Welcome line: ${WELCOME_MAX} characters max` };
  }
  if (b.hashtag !== undefined) {
    let h = clean(b.hashtag).replace(/\s+/g, '');
    if (h && !h.startsWith('#')) h = '#' + h;
    if (h && !HASHTAG_RE.test(h)) return { error: 'Hashtag: letters, numbers and _ only (e.g. #RogersWedding)' };
    out.hashtag = h;
  }
  if (b.must_limit !== undefined && b.must_limit !== '') {
    const n = Number(b.must_limit);
    if (!Number.isInteger(n) || n < 0 || n > PLAN_MAX_ITEMS) return { error: `Must Play limit: 0 (unlimited) to ${PLAN_MAX_ITEMS}` };
    out.must_limit = n;
  }
  if (b.guest_requests !== undefined) {
    if (!GUEST_REQUESTS[b.guest_requests]) return { error: 'Guest requests: free, discretion or off' };
    out.guest_requests = b.guest_requests;
  }
  return out;
}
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
  const slug = String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'event';
  return slug.length < 2 ? `${slug}-event` : slug; // SLUG_RE needs 2+ characters (an event named "J")
}
// "2026-12-01" -> "Tue, Dec 1"
const fmtDay = (d) => (validDate(d) ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(d + 'T12:00:00Z')) : d);
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')); }
function validColor(s) { return s === '' || /^#[0-9a-fA-F]{6}$/.test(s); }

// ---------- DJ auth ----------
// Session token "v2.<issued, base36 ms>.<HMAC-SHA256(sessionKey, "dj-session-v2|<epoch>|<issued>")>". Valid for
// SESSION_MS; a token older than SESSION_RENEW_MS gets a fresh one back in the x-dj-token header, so a booth
// in use never expires. "Sign out all devices" bumps meta.dj_epoch, which invalidates every token at once.
const SESSION_MS = 30 * 86400000;
const SESSION_RENEW_MS = 86400000;
const SESSION_RE = /^v2\.([0-9a-z]{1,12})\.([0-9a-f]{64})$/;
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
async function djEpoch(env) {
  const r = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'dj_epoch'`).first();
  return r ? r.value : '0';
}
// With the optional SESSION_SECRET secret set, tokens are signed with it and the password together, so a token that
// leaks can't be used to guess the password offline; changing either one signs every device out.
const sessionKey = (env) => (env.SESSION_SECRET ? `${env.SESSION_SECRET}|${env.DJ_PASSWORD}` : env.DJ_PASSWORD);
async function djToken(env, epoch, issued = Date.now()) {
  const t = issued.toString(36);
  return `v2.${t}.${await hmacHex(sessionKey(env), `dj-session-v2|${epoch}|${t}`)}`;
}
// { denied: Response } or { renew: new token | '' }
async function requireDJ(request, env) {
  if (!env.DJ_PASSWORD) return { denied: json({ error: 'DJ password is not configured on the server.' }, 503) };
  const auth = request.headers.get('authorization') || '';
  const m = (auth.startsWith('Bearer ') ? auth.slice(7) : '').match(SESSION_RE);
  const issued = m ? parseInt(m[1], 36) : 0;
  const age = Date.now() - issued;
  const epoch = m && age < SESSION_MS && age > -60_000 ? await djEpoch(env) : null;
  if (epoch === null || !safeEqual(m[0], await djToken(env, epoch, issued))) return { denied: json({ error: 'Unauthorized' }, 401) };
  return { renew: age > SESSION_RENEW_MS ? await djToken(env, epoch) : '' };
}

// ---------- caches ----------
// LIB_FORMAT changes whenever the /api/library JSON shape or keys change, so cached copies from an
// older deploy are never served (g3 = [title, artist, versions?] per song; clients recompute group keys).
const LIB_FORMAT = 'g3';
const libCacheKey = (url, version) => new Request(new URL(`/__libcache/${LIB_FORMAT}-${version}`, url).toString());
const evCacheKey = (url, slug) => new Request(new URL(`/__evcache/${slug}`, url).toString());
async function purgeEvent(url, slug) { try { await caches.default.delete(evCacheKey(url, slug)); } catch {} }

// ---------- change counter (events.rev) ----------
// Every write that changes what the DJ booth, guests or the big screen show bumps events.rev by one, in
// the same batch as the write. The DJ booth and big screen poll with ?rev=<last seen>; when nothing
// changed they get a tiny {unchanged:true, rev} reply instead of the full payload (no heavy reads).
// Clients that don't send ?rev (older cached JS) always get the full payload.
const bumpRev = (db, eventId) => db.prepare('UPDATE events SET rev = rev + 1 WHERE id = ?').bind(eventId);
// A library upload or regroup changes every event's DJ data (track info, grouped keys).
const bumpAllRevs = (db) => db.prepare('UPDATE events SET rev = rev + 1');

// ---------- live updates (Durable Object per event, EventLive below) ----------
// Guest phones, the big screen and the DJ booth hold a WebSocket to /api/e/<slug>/live. After every
// successful write (2xx; rejected writes don't bump rev) the Worker tells that event's Durable Object, which
// sends {"t":"changed"} to every socket; the pages then fetch exactly what they already poll for. The socket
// carries no event data (rev is already public via /api/e/<slug>?rev=), so it needs no auth, and the
// Durable Object is keyed by event id so renaming an event's link doesn't strand anyone. Without the LIVE
// binding (older wrangler.toml, or the tests that don't set it) every helper here is a no-op and the
// pages fall back to polling.
const LIVE_MAX_SOCKETS = 3000; // per event; a huge wedding is a few hundred phones plus the booth and screen
const liveStub = (env, eventId) => env.LIVE.get(env.LIVE.idFromName(`event:${eventId}`));
// The nudge carries the event's new rev; pages fetch with ?min=<rev> so a stale edge-cached copy (a guest read
// that finished caching just after this write purged the cache) is skipped instead of shown.
async function sendLive(env, eventId) {
  try {
    const row = await env.DB.prepare('SELECT rev FROM events WHERE id = ?').bind(eventId).first();
    const r = await liveStub(env, eventId).fetch(`https://live.internal/notify?rev=${Number((row && row.rev) || 0)}`, { method: 'POST' });
    await r.arrayBuffer();
  } catch (err) { console.error('live notify', err); }
}
// Runs after the response is sent (ctx.waitUntil), so a slow notify never delays the write's reply.
function notifyLive(env, ctx, eventId) {
  if (env.LIVE && ctx && eventId) ctx.waitUntil(sendLive(env, eventId));
}
// Library upload / regroup: every active event's DJ data changed.
function notifyAllLive(env, ctx) {
  if (!env.LIVE || !ctx) return;
  ctx.waitUntil(env.DB.prepare(`SELECT id FROM events WHERE status = 'active'`).all()
    .then(({ results }) => Promise.all(results.map((r) => sendLive(env, r.id)))).catch((err) => console.error('live notify', err)));
}
async function liveConnect(request, env, url, slug) {
  if (!env.LIVE) return json({ error: 'Live updates are not enabled' }, 501);
  if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return json({ error: 'Expected a WebSocket upgrade' }, 426);
  // Browsers always send Origin on a WebSocket; refuse other sites opening sockets to this one.
  const origin = request.headers.get('origin');
  if (origin) { try { if (new URL(origin).host !== url.host) return json({ error: 'Forbidden' }, 403); } catch { return json({ error: 'Forbidden' }, 403); } }
  const ev = await env.DB.prepare('SELECT id FROM events WHERE slug = ?').bind(slug).first();
  if (!ev) return json({ error: 'Event not found' }, 404);
  return liveStub(env, ev.id).fetch(request);
}
// "?rev=12" -> 12; missing or malformed -> null (= send the full payload).
function sinceRev(url) {
  const v = new URL(url).searchParams.get('rev');
  return v !== null && /^\d{1,15}$/.test(v) ? Number(v) : null;
}
const unchanged = (rev) => json({ unchanged: true, rev, now: Date.now() });

// ---------- shared library ----------
async function library(request, env, ctx) {
  const meta = await getMeta(env.DB);
  const version = meta.library_version || '0';
  const etag = `"lib-${LIB_FORMAT}-${version}"`;
  // Cloudflare marks the ETag weak (W/"...") when it compresses the body, and browsers send it back that way.
  const inm = (request.headers.get('if-none-match') || '').split(',').map((v) => v.trim().replace(/^W\//, ''));
  if (inm.includes(etag)) return new Response(null, { status: 304, headers: { etag } });
  const cacheKey = libCacheKey(request.url, version);
  let res = await caches.default.match(cacheKey);
  if (!res) {
    const t = libTable(meta);
    // Guests see one entry per song: [display title, display artist, number of versions if > 1]. The group
    // key is left out (it is ~40% of the download) because groupKey(title, artist) recomputes it exactly.
    let songs, count = 0;
    if (t && libGrouped(meta)) {
      // Grouped and serialized inside D1, so a 35k-song library costs the Worker almost no CPU (cheap on a
      // cache miss, and it was needed under the old free-plan 10 ms limit). Split by group-key range to keep each result string well under D1's 2 MB value limit.
      // The bare base/artist columns come from the MIN(score) row: the same "plainest version" rule as pickVersion.
      const q = `SELECT json_group_array(json(CASE WHEN c > 1 THEN json_array(b, a, c) ELSE json_array(b, a) END)) AS j, COUNT(*) AS n
        FROM (SELECT CASE WHEN base = '' THEN title ELSE base END AS b, artist AS a, COUNT(*) AS c,
          MIN((length(title) - length(CASE WHEN base = '' THEN title ELSE base END)) * 1000 + length(title) + length(artist) / 1000.0) AS score
          FROM ${t} WHERE gkey >= ?1 AND gkey < ?2 GROUP BY gkey)`;
      // Group keys are base-36 hashes of uneven length, so most start with '1' or '2'; these cuts give
      // parts of roughly equal size (~1/16 of the library each).
      const cuts = ['', '13', '16', '19', '1c', '1f', '1i', '1l', '1o', '1r', '1u', '2', '2c', '2o', '3', 'i', '~'];
      const parts = await env.DB.batch(cuts.slice(0, -1).map((lo, i) => env.DB.prepare(q).bind(lo, cuts[i + 1])));
      songs = parts.map((r) => r.results[0]).filter((r) => r && r.n).map((r) => r.j.slice(1, -1)).join(',');
      count = parts.reduce((n, r) => n + ((r.results[0] && r.results[0].n) || 0), 0);
    } else {
      const rows = t ? (await env.DB.prepare(`SELECT title, artist FROM ${t}`).all()).results : [];
      const groups = groupSongs(rows);
      songs = JSON.stringify(groups.map((g) => (g.versions > 1 ? [g.title, g.artist, g.versions] : [g.title, g.artist]))).slice(1, -1);
      count = groups.length;
    }
    const head = JSON.stringify({ format: LIB_FORMAT, version, source: meta.library_source || '', count,
      versions: Number(meta.library_count || 0), updated: Number(meta.library_updated || 0) });
    const body = `${head.slice(0, -1)},"songs":[${songs}]}`;
    res = new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400', etag } });
    ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  }
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-cache');
  out.headers.set('etag', etag);
  return out;
}

// A "song" everywhere (requests, votes, Do Not Play, Must Play) is a version group.
async function groupVersions(db, meta, gkey) {
  const t = libTable(meta);
  if (!t || !KEY_RE.test(gkey)) return [];
  if (libGrouped(meta)) return (await db.prepare(`SELECT key, title, artist, base${meta.library_info === '1' ? ', info' : ''} FROM ${t} WHERE gkey = ? ORDER BY title`).bind(gkey).all()).results;
  // Old (pre-grouping) table until the DJ runs the one-time regroup: full scan.
  return (await db.prepare(`SELECT key, title, artist FROM ${t}`).all()).results.filter((r) => groupKey(r.title, r.artist) === gkey);
}
async function findSong(db, meta, gkey) {
  const vs = await groupVersions(db, meta, gkey);
  if (!vs.length) return null;
  return { key: gkey, ...pickVersion(vs), versions: vs.length, vs };
}
// Do Not Play rule (artist / genre / genre group) that blocks any version of a song, or null.
function ruleFor(rules, versions) {
  for (const r of rules) {
    if (r.kind === 'artist' && versions.some((v) => artistMatches(r.value, v.artist))) return r;
    if (r.kind === 'genre' && versions.some((v) => genreMatches(r.value, genreOf(v.info)))) return r;
    if (r.kind === 'bucket' && versions.some((v) => { const b = bucketOf(genreOf(v.info)); return !!b && bucketValue(b) === r.value; })) return r;
  }
  return null;
}
const RULE_KIND_LABEL = { artist: 'Artist', genre: 'Genre', bucket: 'Genre group' };
const ruleLabel = (r) => `${RULE_KIND_LABEL[r.kind] || 'Genre'}: ${r.label}`;

// ---------- guest API ----------
// One cheap, edge-cached payload per event: event info + do-not-play keys + queue.
// The big screen sends ?rev=<last seen>; guests don't (their polls are served from the 4 s edge cache).
async function guestEvent(request, env, ctx, slug) {
  const cacheKey = evCacheKey(request.url, slug);
  const since = sinceRev(request.url);
  // ?min=<rev> (sent after a live nudge): a cached copy older than that is stale, so read D1 instead.
  const min = Number(new URL(request.url).searchParams.get('min'));
  let hit = await caches.default.match(cacheKey);
  if (hit && min > 0 && !(Number(hit.headers.get('x-rev')) >= min)) hit = null;
  if (hit) {
    const hitRev = Number(hit.headers.get('x-rev'));
    if (since === null || !hit.headers.has('x-rev') || hitRev > since) return new Response(hit.body, hit);
    if (hitRev === since) return unchanged(since);
    // The cached copy is older than what this screen already has (cache from before a write): ask D1.
  }
  const db = env.DB;
  if (since !== null) {
    const row = await db.prepare('SELECT rev FROM events WHERE slug = ?').bind(slug).first();
    if (!row) return json({ error: 'Event not found' }, 404);
    if (Number(row.rev) === since) return unchanged(since);
  }
  const ev = await db.prepare('SELECT * FROM events WHERE slug = ?').bind(slug).first();
  if (!ev) return json({ error: 'Event not found' }, 404);
  const rev = Number(ev.rev || 0);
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
    event: publicEvent(ev), rev, now: Date.now(), dnp: dnp.results.map((r) => r.song_key), requests: reqs.results,
    playing: playing.results[0] || null,
    done: done.results.map((r) => [r.song_key, r.status, r.title, r.artist, r.updated_at]),
  }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${GUEST_CACHE_SECONDS}`, 'x-rev': String(rev) } });
  ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-store');
  return out;
}

// Song keys blocked by this event's artist / genre rules, for hiding them in guest search. Fetched only
// when event.rules_rev changes, and edge-cached per revision (genre rules can cover thousands of songs).
async function guestBlocked(request, env, ctx, slug) {
  const ev = await env.DB.prepare('SELECT id, rules_rev FROM events WHERE slug = ?').bind(slug).first();
  if (!ev) return json({ error: 'Event not found' }, 404);
  const key = new Request(new URL(`/__blkcache/${slug}/${ev.rules_rev}`, request.url).toString());
  const hit = await caches.default.match(key);
  if (hit) return new Response(hit.body, hit);
  const { results } = await env.DB.prepare('SELECT keys FROM dnp_rules WHERE event_id = ?').bind(ev.id).all();
  const keys = new Set(); for (const r of results) for (const k of JSON.parse(r.keys || '[]')) keys.add(k);
  const res = new Response(JSON.stringify({ rev: ev.rules_rev, keys: [...keys] }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400' } });
  ctx.waitUntil(caches.default.put(key, res.clone()));
  const out = new Response(res.body, res); out.headers.set('cache-control', 'no-cache'); return out;
}

function cleanNote(n) {
  return clean(n).replace(/[<>]/g, '').slice(0, NOTE_MAX);
}

// The network an address belongs to, which every per-address guest limit counts (and which votes.ip and
// song_asks.ip store): an IPv4 address as it is, an IPv6 address by its /64, written out in full
// ("2001:0db8:0001:0002::/64"). A phone, a home or a venue is given a whole /64 and can use any address in it, so
// counting addresses one by one would let a script rotate through them. An IPv4-mapped IPv6 address is its IPv4.
function ipNet(ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/%.*$/, '');
  if (!s.includes(':')) return s.slice(0, 64);
  const halves = s.split('::');
  if (halves.length > 2) return s.slice(0, 64);
  const groups = (h) => (h ? h.split(':') : []).flatMap((g) => {
    const v4 = g.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/); // an IPv4 tail ("::1.2.3.4") is two groups
    return v4 ? [((+v4[1] << 8) | +v4[2]).toString(16), ((+v4[3] << 8) | +v4[4]).toString(16)] : [g];
  });
  const head = groups(halves[0]), tail = halves.length === 2 ? groups(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return s.slice(0, 64);
  const all = [...head, ...Array(fill).fill('0'), ...tail];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return s.slice(0, 64);
  const n = all.map((g) => parseInt(g, 16));
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join('.');
  return all.slice(0, 4).map((g) => g.padStart(4, '0')).join(':') + '::/64';
}
// The first thing every guest write (a vote, an ask) does, before any database work: GUEST_LIMIT (wrangler.toml)
// counts writes per network (ipNet) across every event. It is set above the database limits below, which still
// apply after it; its job is that a script hammering the Worker costs no database reads or writes. With no
// binding (tests, local dev) or if the binding itself fails, the request goes on to those database limits.
async function guestNetLimited(request, env) {
  if (!env.GUEST_LIMIT) return null;
  try {
    const { success } = await env.GUEST_LIMIT.limit({ key: ipNet(request.headers.get('cf-connecting-ip')) || 'unknown' });
    if (success !== false) return null;
  } catch (err) { console.error('guest limit', err); return null; }
  return json({ error: RATE_MESSAGES.ip, limit: 'ip', retryAfter: 10 }, 429, { 'retry-after': '10' });
}

async function vote(request, env, ctx, slug) {
  const limited0 = await guestNetLimited(request, env);
  if (limited0) return limited0;
  const body = await readJSON(request);
  if (!body) return json({ error: 'Bad JSON' }, 400);
  const key = String(body.key || '');
  const device = String(body.device || '');
  const nc = checkNote(body.note || '');
  if (nc.error) return json({ error: nc.error, badNote: true }, 400);
  const note = cleanNote(nc.note);
  if (!KEY_RE.test(key)) return json({ error: 'Bad song' }, 400);
  if (!DEVICE_RE.test(device)) return json({ error: 'Bad device id' }, 400);
  const who = checkGuestName(body.name);
  if (who.error) return json({ error: who.error, needName: true }, 400);

  const db = env.DB;
  const [evRes, metaRes] = await db.batch([
    db.prepare('SELECT * FROM events WHERE slug = ?').bind(slug),
    db.prepare('SELECT key, value FROM meta'),
  ]);
  const ev = evRes.results[0];
  if (!ev) return json({ error: 'Event not found' }, 404);
  if (ev.status !== 'active') return json({ error: 'Requests for this event are closed.' }, 410);
  if (ev.guest_requests === 'off') return json({ error: 'Song requests are turned off for this event. Enjoy the music!', off: true }, 403);
  const win = windowState(ev);
  if (win === 'paused') return json({ error: 'Requests are paused right now.', window: win }, 423);
  if (win === 'before') return json({ error: `Requests open at ${windowLabel(localToUtc(ev.open_local), ev.event_date)}.`, window: win }, 423);
  if (win === 'after') return json({ error: 'Requests are closed. Thanks for dancing!', window: win }, 423);
  const meta = {}; for (const r of metaRes.results) meta[r.key] = r.value;

  const now = Date.now();
  const ip = ipNet(request.headers.get('cf-connecting-ip'));
  const since = now - 60_000;
  const t = libTable(meta);
  if (!t) return json({ error: 'The song library is empty.' }, 404);
  const mineQ = () => db.prepare('SELECT 1 FROM votes WHERE event_id = ? AND song_key = ? AND device = ?').bind(ev.id, key, device);
  const rateQ = () => [
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE device = ? AND created_at > ?').bind(device, since),
    // Both use idx_votes_ip_time (ip, created_at); event_id / song_key filter the few rows in range.
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE ip = ? AND created_at > ? AND event_id = ?').bind(ip, since, ev.id),
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE ip = ? AND created_at > ? AND event_id = ? AND song_key = ?').bind(ip, now - RATE_IP_SONG_WINDOW_MS, ev.id, key),
  ];
  const sizeQ = () => db.prepare('SELECT COUNT(*) AS songs, COALESCE(SUM(votes), 0) AS votes FROM requests WHERE event_id = ?').bind(ev.id);
  // 'votes' or 'songs' when the event is at its ceiling for this vote (a new song needs room for a song too).
  const fullOf = (z, isNew) => (z.results[0].votes >= EVENT_VOTES_MAX ? 'votes' : isNew && z.results[0].songs >= EVENT_SONGS_MAX ? 'songs' : '');
  const full = (what) => json({ error: FULL_MESSAGES[what], limit: 'event' }, 409);
  const [song, [dnpR, mineR, reqR, rateD, rateI, rateS, rulesR, blockR, capR, sizeR]] = await Promise.all([findSong(db, meta, key), db.batch([
    db.prepare('SELECT 1 FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, key),
    mineQ(),
    db.prepare('SELECT status FROM requests WHERE event_id = ? AND song_key = ?').bind(ev.id, key),
    ...rateQ(),
    db.prepare('SELECT kind, value, label FROM dnp_rules WHERE event_id = ?').bind(ev.id),
    blockedQ(db, ev.id, device),
    waitingQ(db, ev.id, device),
    sizeQ(),
  ])]);
  if (blockR.results.length) return json({ error: BLOCKED_MSG, blocked: true }, 403);
  if (!song) return json({ error: 'Song not found in the library' }, 404);
  if (dnpR.results.length || ruleFor(rulesR.results, song.vs)) return json({ error: "Sorry, the DJ isn't taking requests for that one tonight." }, 403);
  if (ev.clean_only && explicitOnly(song.vs) && !reqR.results.length) return json({ error: "Tonight's a clean night, and the DJ only has an explicit version of that one. Try another song!", clean: true }, 403);
  if (mineR.results.length) return json({ ok: false, duplicate: true, error: 'You already voted for this song.' }, 409);
  const req = reqR.results[0];
  const cap = Number(ev.guest_cap || 0);
  // Upvotes are always fine; a new song counts toward this phone's "waiting" limit.
  if (!req && cap && capR.results[0].n >= cap) return json({ error: capMsg(cap), limit: 'cap' }, 409);
  if (req && req.status !== 'queue') {
    const msg = { playing: "That one's playing right now! 🎶", played: 'The DJ already played this one!' }[req.status] || 'The DJ passed on this one — try another song.';
    return json({ error: msg, status: req.status }, 409);
  }
  const isFull = fullOf(sizeR, !req);
  if (isFull) return full(isFull);
  // limit: 'device' (this phone, wait a minute), 'ip' (busy venue WiFi, the phone retries once by itself
  // after ~10 s) or 'song' (vote stuffing from one address). Older cached guest JS just shows `error`.
  const limitOf = (d, i, s) => (d.results[0].n >= RATE_DEVICE_PER_MIN ? 'device'
    : ip && i.results[0].n >= RATE_IP_PER_MIN ? 'ip'
    : ip && s.results[0].n >= RATE_IP_SONG_MAX ? 'song' : '');
  const tooMany = (limited) => json({ error: RATE_MESSAGES[limited], limit: limited, retryAfter: limited === 'ip' ? 10 : 60 }, 429, { 'retry-after': limited === 'ip' ? '10' : '60' });
  const limited = limitOf(rateD, rateI, rateS);
  if (limited) return tooMany(limited);

  // The limits and the event's ceilings are checked again inside the vote INSERT (same transaction), so a burst
  // of parallel requests can't all pass the check above before any of them is written. The request row and rev
  // bump only happen when this vote was really stored.
  const mine = 'EXISTS (SELECT 1 FROM votes WHERE event_id = ?1 AND song_key = ?2 AND device = ?3 AND created_at = ?4)';
  const res = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO votes (event_id, song_key, device, ip, note, created_at, name) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
                WHERE (SELECT COUNT(*) FROM votes WHERE device = ?3 AND created_at > ?8) < ?9
                  AND (?4 = '' OR (SELECT COUNT(*) FROM votes WHERE ip = ?4 AND created_at > ?8 AND event_id = ?1) < ?10)
                  AND (?4 = '' OR (SELECT COUNT(*) FROM votes WHERE ip = ?4 AND created_at > ?11 AND event_id = ?1 AND song_key = ?2) < ?12)
                  AND (SELECT COALESCE(SUM(votes), 0) FROM requests WHERE event_id = ?1) < ?13
                  AND (EXISTS (SELECT 1 FROM requests WHERE event_id = ?1 AND song_key = ?2) OR (SELECT COUNT(*) FROM requests WHERE event_id = ?1) < ?14)`)
      .bind(ev.id, key, device, ip, note, now, who.name, since, RATE_DEVICE_PER_MIN, RATE_IP_PER_MIN, now - RATE_IP_SONG_WINDOW_MS, RATE_IP_SONG_MAX,
        EVENT_VOTES_MAX, EVENT_SONGS_MAX),
    db.prepare(`INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at)
                SELECT ?1, ?2, ?5, ?6, 'queue', 0, ?4, ?4 WHERE ${mine} ON CONFLICT(event_id, song_key) DO NOTHING`)
      .bind(ev.id, key, device, now, song.title, song.artist),
    db.prepare(`UPDATE requests SET votes = (SELECT COUNT(*) FROM votes WHERE event_id = ?1 AND song_key = ?2)
                WHERE event_id = ?1 AND song_key = ?2`).bind(ev.id, key),
    db.prepare(`UPDATE events SET rev = rev + 1 WHERE id = ?1 AND ${mine}`).bind(ev.id, key, device, now),
  ]);
  await purgeEvent(request.url, slug);
  if (res[0].meta.changes === 0) {
    // Lost a race: either this phone's vote landed from a parallel request, or a limit or ceiling filled up meanwhile.
    const [m2, d2, i2, s2, z2, r2] = await db.batch([mineQ(), ...rateQ(), sizeQ(),
      db.prepare('SELECT 1 FROM requests WHERE event_id = ? AND song_key = ?').bind(ev.id, key)]);
    if (m2.results.length) return json({ ok: false, duplicate: true, error: 'You already voted for this song.' }, 409);
    const limited2 = limitOf(d2, i2, s2);
    if (limited2) return tooMany(limited2);
    const full2 = fullOf(z2, !r2.results.length);
    return full2 ? full(full2) : tooMany('device');
  }
  notifyLive(env, ctx, ev.id);
  return json({ ok: true, created: res[1].meta.changes > 0, song: { key: song.key, title: song.title, artist: song.artist }, noted: !!note });
}

// ---------- guest limits: songs waiting per phone, blocked phones ----------
const BLOCKED_MSG = "The DJ isn't taking requests from this phone tonight.";
const capMsg = (cap) => `You have ${cap} song${cap === 1 ? '' : 's'} waiting already. Once one plays you can add another, and you can still upvote!`;
const blockedQ = (db, eventId, device) => db.prepare('SELECT 1 FROM blocked_devices WHERE event_id = ? AND device = ?').bind(eventId, device);
// Songs this phone has waiting: queued requests it started (first vote) plus its open asks.
const waitingQ = (db, eventId, device) => db.prepare(`SELECT
    (SELECT COUNT(*) FROM requests r WHERE r.event_id = ?1 AND r.status = 'queue'
       AND (SELECT v.device FROM votes v WHERE v.event_id = r.event_id AND v.song_key = r.song_key ORDER BY v.created_at, v.device LIMIT 1) = ?2)
  + (SELECT COUNT(*) FROM song_asks WHERE event_id = ?1 AND device = ?2 AND status IN ('new', 'ok')) AS n`).bind(eventId, device);
// The DJ blocks the guest who started a request or ask: their votes and asks for this event go (requests nobody
// else voted for drop out of the queue) and new ones from that phone are refused. Hand-added requests can't be blocked.
async function djBlock(request, env, ev) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const db = env.DB;
  if (b.unblock) {
    const r = await db.batch([db.prepare('DELETE FROM blocked_devices WHERE event_id = ? AND device = ?').bind(ev.id, String(b.unblock)), bumpRev(db, ev.id)]);
    if (!r[0].meta.changes) return json({ error: 'Not blocked' }, 404);
    return json({ ok: true });
  }
  const key = String(b.key || '');
  if (!ITEM_RE.test(key)) return json({ error: 'Bad song' }, 400);
  const who = await (key.startsWith('f')
    ? db.prepare('SELECT device, name FROM song_asks WHERE event_id = ? AND ask_key = ? ORDER BY created_at, device LIMIT 1').bind(ev.id, key)
    : db.prepare('SELECT device, name FROM votes WHERE event_id = ? AND song_key = ? ORDER BY created_at, device LIMIT 1').bind(ev.id, key)).first();
  if (!who) return json({ error: 'No such request' }, 404);
  if (who.device.startsWith('dj-')) return json({ error: 'You added that one yourself. Use Skip instead.' }, 400);
  const now = Date.now();
  // Only the songs this phone voted for change: each loses this phone's votes (a queued one left with none goes).
  // Never a recount of the whole event from votes: an event archived over a year ago has had its votes deleted
  // (autoArchive) and keeps only the counts on its requests.
  const theirs = `SELECT COUNT(*) FROM votes v WHERE v.event_id = ?1 AND v.song_key = requests.song_key AND v.device = ?2`;
  const [, , , votes, asks] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO blocked_devices (event_id, device, name, created_at) VALUES (?, ?, ?, ?)').bind(ev.id, who.device, who.name || '', now),
    db.prepare(`DELETE FROM requests WHERE event_id = ?1 AND status = 'queue' AND votes <= (${theirs}) AND (${theirs}) > 0`).bind(ev.id, who.device),
    db.prepare(`UPDATE requests SET votes = max(0, votes - (${theirs})) WHERE event_id = ?1 AND (${theirs}) > 0`).bind(ev.id, who.device),
    db.prepare('DELETE FROM votes WHERE event_id = ? AND device = ?').bind(ev.id, who.device),
    db.prepare('DELETE FROM song_asks WHERE event_id = ? AND device = ?').bind(ev.id, who.device),
    bumpRev(db, ev.id),
  ]);
  await purgeEvent(request.url, ev.slug);
  return json({ ok: true, name: who.name || '', votes: votes.meta.changes, asks: asks.meta.changes });
}
// End of the night: pause requests and answer everything still waiting with "Not tonight", so guests aren't
// left watching "Queued · #14". The song playing now is left alone. Undo per song in the Done tab.
// The whole wrap can be taken back ({ undo: true }): meta "wrap:<event id>" remembers when it happened, which asks
// were already 👍, and whether requests were paused before. Only rows the wrap itself changed (same timestamp, still
// "Not tonight") go back, so anything the DJ touched since stays as it is.
const wrapKey = (ev) => `wrap:${ev.id}`;
async function wrapInfo(db, ev) {
  const r = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(wrapKey(ev)).first();
  try { const w = r && JSON.parse(r.value); return w && Number.isFinite(w.at) ? w : null; } catch { return null; }
}
async function djUnwrap(request, env, ev) {
  const db = env.DB, w = await wrapInfo(db, ev);
  if (!w) return json({ error: 'There is no wrap-up to undo.' }, 404);
  const now = Date.now(), ok = JSON.stringify(Array.isArray(w.ok) ? w.ok : []);
  const [reqs, asksOk, asksNew] = await db.batch([
    // a song blocked since (Do Not Play) stays out of the queue
    db.prepare(`UPDATE requests SET status = 'queue', updated_at = ?1 WHERE event_id = ?2 AND status = 'skipped' AND updated_at = ?3
                AND song_key NOT IN (SELECT song_key FROM do_not_play WHERE event_id = ?2)`).bind(now, ev.id, w.at),
    db.prepare(`UPDATE song_asks SET status = 'ok', updated_at = ?1 WHERE event_id = ?2 AND status = 'no' AND updated_at = ?3 AND ask_key IN (SELECT value FROM json_each(?4))`).bind(now, ev.id, w.at, ok),
    db.prepare(`UPDATE song_asks SET status = 'new', updated_at = ?1 WHERE event_id = ?2 AND status = 'no' AND updated_at = ?3`).bind(now, ev.id, w.at),
    db.prepare('UPDATE events SET paused = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(w.paused ? 1 : 0, now, ev.id),
    db.prepare('DELETE FROM meta WHERE key = ?').bind(wrapKey(ev)),
  ]);
  await purgeEvent(request.url, ev.slug);
  return json({ ok: true, undone: true, requests: reqs.meta.changes, asks: asksOk.meta.changes + asksNew.meta.changes, paused: !!w.paused });
}
async function djWrap(request, env, ev) {
  const b = (await readJSON(request)) || {};
  if (b.undo) return djUnwrap(request, env, ev);
  const db = env.DB, now = Date.now();
  const okAsks = (await db.prepare(`SELECT DISTINCT ask_key FROM song_asks WHERE event_id = ? AND status = 'ok'`).bind(ev.id).all()).results.map((r) => r.ask_key);
  await setMeta(db, { [wrapKey(ev)]: JSON.stringify({ at: now, ok: okAsks, paused: ev.paused ? 1 : 0 }) });
  const [reqs, asks] = await db.batch([
    db.prepare(`UPDATE requests SET status = 'skipped', updated_at = ? WHERE event_id = ? AND status = 'queue'`).bind(now, ev.id),
    db.prepare(`UPDATE song_asks SET status = 'no', updated_at = ? WHERE event_id = ? AND status IN ('new', 'ok')`).bind(now, ev.id),
    db.prepare('UPDATE events SET paused = 1, updated_at = ?, rev = rev + 1 WHERE id = ?').bind(now, ev.id),
  ]);
  await purgeEvent(request.url, ev.slug);
  return json({ ok: true, requests: reqs.meta.changes, asks: asks.meta.changes, at: now });
}

// ---------- the night in numbers (DJ booth: Recap) ----------
// Counted from what's already kept: votes (one per guest per song), requests, asks, the couple's lists. Guests are
// counted by phone; the booth's own hand-added requests (device ids "dj-...") are counted separately.
async function djRecap(env, ev) {
  const db = env.DB;
  const [votes, reqs, asks, must, blocked] = await db.batch([
    db.prepare('SELECT device, created_at FROM votes WHERE event_id = ? ORDER BY created_at').bind(ev.id),
    db.prepare('SELECT title, artist, status, votes FROM requests WHERE event_id = ? ORDER BY votes DESC, created_at ASC').bind(ev.id),
    db.prepare('SELECT ask_key, device, status, created_at FROM song_asks WHERE event_id = ? ORDER BY created_at').bind(ev.id),
    db.prepare('SELECT m.list, m.played_at, (SELECT 1 FROM requests r WHERE r.event_id = m.event_id AND r.song_key = m.item_key AND r.status IN (\'played\', \'playing\')) AS via FROM must_play m WHERE m.event_id = ?').bind(ev.id),
    db.prepare('SELECT COUNT(*) AS n FROM blocked_devices WHERE event_id = ?').bind(ev.id),
  ]);
  const guestVotes = votes.results.filter((v) => !v.device.startsWith('dj-'));
  const phones = new Set([...guestVotes.map((v) => v.device), ...asks.results.map((a) => a.device)]);
  const count = (s) => reqs.results.filter((r) => r.status === s).length;
  const askSongs = new Map(); for (const a of asks.results) askSongs.set(a.ask_key, a.status);
  // activity per local hour: every guest vote and ask
  const stamps = [...guestVotes.map((v) => v.created_at), ...asks.results.map((a) => a.created_at)].sort((x, y) => x - y);
  const hourOf = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric' }).format(new Date(ms));
  const hours = []; for (const t of stamps) { const label = hourOf(t); const last = hours[hours.length - 1]; if (last && last.label === label) last.n++; else hours.push({ label, n: 1 }); }
  const list = (name) => { const xs = must.results.filter((m) => (name === 'nice') === (m.list === 'nice')); return { total: xs.length, played: xs.filter((m) => m.played_at || m.via).length }; };
  return json({
    event: { id: ev.id, name: ev.display_name || ev.name, date: ev.event_date },
    guests: phones.size, votes: guestVotes.length, hand_added: votes.results.length - guestVotes.length,
    songs: { total: reqs.results.length, played: count('played') + count('playing'), skipped: count('skipped'), waiting: count('queue') },
    asks: { total: askSongs.size, played: [...askSongs.values()].filter((s) => s === 'played').length, passed: [...askSongs.values()].filter((s) => s === 'no').length },
    top: reqs.results.filter((r) => r.votes > 0).slice(0, 10).map((r) => ({ title: r.title, artist: r.artist, votes: r.votes, status: r.status })),
    hours, busiest: hours.reduce((b, h) => (!b || h.n > b.n ? h : b), null),
    first_at: stamps[0] || 0, last_at: stamps[stamps.length - 1] || 0,
    must: list('must'), nice: list('nice'), blocked: blocked.results[0].n, generated: Date.now(),
  });
}

// ---------- guests: ask for a song that isn't in the library ----------
// The guest types a title (and artist). It goes to the DJ only, as "asked for, not in library"; the DJ answers
// 👍 Will play / ✓ Played / ✕ Pass, and the guest's "Your requests" shows that answer. One row per phone.
const ASK_DEVICE_MAX = 3;            // per phone per 10 minutes
const ASK_IP_MAX = 40;               // per address per event per 10 minutes (busy venue WiFi)
const ASK_EVENT_MAX = 300;           // different songs asked for per event
const ASK_WINDOW_MS = 10 * 60_000;
const ASK_STATUS = { new: 'new', ok: 'ok', played: 'played', no: 'no' };
const ASKS_FULL_MSG = 'The DJ has lots of songs to look for already. Try one from the library!';
async function guestAsk(request, env, ctx, slug) {
  const limited0 = await guestNetLimited(request, env);
  if (limited0) return limited0;
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const device = String(b.device || '');
  if (!DEVICE_RE.test(device)) return json({ error: 'Bad device id' }, 400);
  const who = checkGuestName(b.name);
  if (who.error) return json({ error: who.error, needName: true }, 400);
  const title = cleanNote(b.title || '').trim().slice(0, 120), artist = cleanNote(b.artist || '').trim().slice(0, 120);
  const bad = [checkNote(title), checkNote(artist), checkNote(b.note || '')].find((x) => x.error);
  if (bad) return json({ error: bad.error, badNote: true }, 400);
  const note = cleanNote(b.note || '');
  if (title.length < 2) return json({ error: 'Type the song title' }, 400);
  const db = env.DB;
  const ev = await db.prepare('SELECT * FROM events WHERE slug = ?').bind(slug).first();
  if (!ev) return json({ error: 'Event not found' }, 404);
  if (ev.status !== 'active') return json({ error: 'Requests for this event are closed.' }, 410);
  if (ev.guest_requests === 'off') return json({ error: 'Song requests are turned off for this event. Enjoy the music!', off: true }, 403);
  const win = windowState(ev);
  if (win !== 'open') return json({ error: win === 'paused' ? 'Requests are paused right now.' : win === 'before' ? `Requests open at ${windowLabel(localToUtc(ev.open_local), ev.event_date)}.` : 'Requests are closed. Thanks for dancing!', window: win }, 423);
  const meta = await getMeta(db);
  const gkey = groupKey(title, artist);
  // Typed something the library has after all: send the guest to the normal request instead.
  const lib = await findSong(db, meta, gkey);
  if (lib) return json({ error: `Good news: “${lib.title}” is in the library!`, inLibrary: true, song: { key: lib.key, title: lib.title, artist: lib.artist } }, 409);
  const key = 'f' + gkey;
  const now = Date.now(), ip = ipNet(request.headers.get('cf-connecting-ip'));
  const [rules, mine, rateD, rateI, distinct, cur, blockR, capR] = await db.batch([
    db.prepare('SELECT kind, value, label FROM dnp_rules WHERE event_id = ?').bind(ev.id),
    db.prepare('SELECT 1 FROM song_asks WHERE event_id = ? AND ask_key = ? AND device = ?').bind(ev.id, key, device),
    db.prepare('SELECT COUNT(*) AS n FROM song_asks WHERE device = ? AND created_at > ?').bind(device, now - ASK_WINDOW_MS),
    db.prepare('SELECT COUNT(*) AS n FROM song_asks WHERE event_id = ? AND ip = ? AND created_at > ?').bind(ev.id, ip, now - ASK_WINDOW_MS),
    db.prepare('SELECT COUNT(DISTINCT ask_key) AS n, COUNT(*) AS asks FROM song_asks WHERE event_id = ?').bind(ev.id),
    db.prepare('SELECT status FROM song_asks WHERE event_id = ? AND ask_key = ? LIMIT 1').bind(ev.id, key),
    blockedQ(db, ev.id, device),
    waitingQ(db, ev.id, device),
  ]);
  if (blockR.results.length) return json({ error: BLOCKED_MSG, blocked: true }, 403);
  if (ruleFor(rules.results, [{ title, artist }])) return json({ error: "Sorry, the DJ isn't taking requests for that one tonight." }, 403);
  if (mine.results.length) return json({ ok: false, duplicate: true, error: 'You already asked for this one. The DJ has it!' }, 409);
  if (Number(ev.guest_cap || 0) && capR.results[0].n >= Number(ev.guest_cap)) return json({ error: capMsg(Number(ev.guest_cap)), limit: 'cap' }, 409);
  if (rateD.results[0].n >= ASK_DEVICE_MAX) return json({ error: 'Whoa, slow down! Try again in a few minutes.', limit: 'device' }, 429, { 'retry-after': '600' });
  if (ip && rateI.results[0].n >= ASK_IP_MAX) return json({ error: 'Lots of requests right now, try again in a minute.', limit: 'ip' }, 429, { 'retry-after': '60' });
  const status = cur.results[0] ? cur.results[0].status : 'new';
  if (!cur.results[0] && distinct.results[0].n >= ASK_EVENT_MAX) return json({ error: ASKS_FULL_MSG }, 429);
  const asksFull = () => json({ error: ASKS_FULL_MSG, limit: 'event' }, 409);
  if (distinct.results[0].asks >= EVENT_ASKS_MAX) return asksFull();
  // The ceiling is checked again inside the INSERT, so parallel asks can't all slip past the check above.
  const [ins] = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO song_asks (event_id, ask_key, device, title, artist, note, name, ip, status, created_at, updated_at)
                SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10 WHERE (SELECT COUNT(*) FROM song_asks WHERE event_id = ?1) < ?11`)
      .bind(ev.id, key, device, title, artist, note, who.name, ip, status, now, EVENT_ASKS_MAX),
    // only when this ask was really stored
    db.prepare('UPDATE events SET rev = rev + 1 WHERE id = ?1 AND EXISTS (SELECT 1 FROM song_asks WHERE event_id = ?1 AND ask_key = ?2 AND device = ?3 AND created_at = ?4)')
      .bind(ev.id, key, device, now),
  ]);
  if (!ins.meta.changes && !(await db.prepare('SELECT 1 FROM song_asks WHERE event_id = ? AND ask_key = ? AND device = ?').bind(ev.id, key, device).first())) return asksFull();
  await purgeEvent(request.url, slug);
  notifyLive(env, ctx, ev.id);
  return json({ ok: true, ask: { key, title, artist, status } });
}
// This phone's asks with the DJ's answers (no names: the device id is the phone's own). Not cached.
async function guestAsks(request, env, slug) {
  const device = new URL(request.url).searchParams.get('device') || '';
  if (!DEVICE_RE.test(device)) return json({ error: 'Bad device id' }, 400);
  const ev = await env.DB.prepare('SELECT id FROM events WHERE slug = ?').bind(slug).first();
  if (!ev) return json({ error: 'Event not found' }, 404);
  const { results } = await env.DB.prepare('SELECT ask_key AS key, title, artist, status, created_at, updated_at FROM song_asks WHERE event_id = ? AND device = ? ORDER BY created_at DESC LIMIT 20').bind(ev.id, device).all();
  return json({ asks: results });
}
// DJ view: asks grouped by song, with who asked and their notes.
async function djAsks(env, ev) {
  const { results } = await env.DB.prepare('SELECT ask_key, title, artist, note, name, status, created_at, updated_at FROM song_asks WHERE event_id = ? ORDER BY created_at ASC').bind(ev.id).all();
  const m = new Map();
  for (const r of results) {
    if (!m.has(r.ask_key)) m.set(r.ask_key, { key: r.ask_key, title: r.title, artist: r.artist, status: r.status, created_at: r.created_at, updated_at: r.updated_at, names: [], notes: [] });
    const g = m.get(r.ask_key);
    g.names.push(r.name || ''); g.updated_at = Math.max(g.updated_at, r.updated_at);
    if (r.note) g.notes.push({ note: r.note, name: r.name || '', at: r.created_at });
  }
  return [...m.values()].map((g) => ({ ...g, count: g.names.length, by: g.names[0] || '', voters: g.names.slice(1) }));
}
async function djAskAction(request, env, ev) {
  const b = await readJSON(request);
  const key = b && String(b.key || '');
  if (!/^f[0-9a-z]{1,13}$/.test(key)) return json({ error: 'Bad song' }, 400);
  const db = env.DB;
  if (b.action === 'remove') {
    const r = await db.batch([db.prepare('DELETE FROM song_asks WHERE event_id = ? AND ask_key = ?').bind(ev.id, key), bumpRev(db, ev.id)]);
    if (!r[0].meta.changes) return json({ error: 'No such request' }, 404);
    return json({ ok: true });
  }
  const status = ASK_STATUS[b.action];
  if (!status) return json({ error: 'Bad action' }, 400);
  const r = await db.batch([db.prepare('UPDATE song_asks SET status = ?, updated_at = ? WHERE event_id = ? AND ask_key = ?').bind(status, Date.now(), ev.id, key), bumpRev(db, ev.id)]);
  if (!r[0].meta.changes) return json({ error: 'No such request' }, 404);
  return json({ ok: true, key, status });
}

// ---------- clean-only nights ----------
// Group keys of songs the library only has in explicit versions (every version tagged Dirty / Explicit),
// edge-cached per library version. Guests hide these when the event is clean only; the vote API refuses them.
async function explicitKeys(request, env, ctx) {
  const meta = await getMeta(env.DB);
  const t = libTable(meta);
  const version = meta.library_version || '0';
  const cacheKey = new Request(new URL(`/__explicit/${version}`, request.url).toString());
  const hit = await caches.default.match(cacheKey);
  if (hit) { const out = new Response(hit.body, hit); out.headers.set('cache-control', 'no-cache'); return out; }
  let keys = [];
  if (t && libGrouped(meta)) {
    const like = ['dirty', 'explicit', 'uncensored', 'nsfw'].map(() => 'title LIKE ?').join(' OR ');
    const { results } = await env.DB.prepare(`SELECT gkey, title FROM ${t} WHERE gkey IN (SELECT gkey FROM ${t} WHERE ${like})`).bind('%dirty%', '%explicit%', '%uncensored%', '%nsfw%').all();
    const g = new Map();
    for (const r of results) { if (!g.has(r.gkey)) g.set(r.gkey, []); g.get(r.gkey).push(r); }
    keys = [...g].filter(([, vs]) => explicitOnly(vs)).map(([k]) => k);
  }
  const res = new Response(JSON.stringify({ version, keys }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400' } });
  ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  const out = new Response(res.body, res); out.headers.set('cache-control', 'no-cache'); return out;
}

// ---------- DJ: default timeline for new events ----------
// meta.plan_defaults = {"hidden": [moment ids new couples start with as "Not doing this"], "custom": ["Dinner", ...]}.
// Only new events use it; couples can still untick anything or add their own items.
function readDefaults(meta) {
  let d = {};
  try { d = JSON.parse(meta.plan_defaults || '{}') || {}; } catch {}
  return { hidden: (Array.isArray(d.hidden) ? d.hidden : []).filter((id) => MOMENT_IDS.has(id)),
    custom: (Array.isArray(d.custom) ? d.custom : []).map((l) => clean(l).replace(/[<>]/g, '').slice(0, PLAN_LIMITS.customLabel)).filter(Boolean).slice(0, PLAN_LIMITS.custom) };
}
async function defaultPlanNotes(db) {
  const d = readDefaults(await getMeta(db));
  if (!d.hidden.length && !d.custom.length) return '';
  const moments = {};
  for (const id of d.hidden) moments[id] = { ...EMPTY_MOMENT, skip: 1 };
  return planJSON({ moments, other: '', order: [], custom: d.custom.map((label, i) => ({ id: 'c' + (i + 1), label })), intros: [] });
}

// ---------- DJ: events ----------
// How far each couple has got, for the Events list: list sizes, timeline moments filled, introductions.
function planProgress(e, lists) {
  const plan = readPlan(e);
  const ms = momentList(plan).filter((m) => !m.skip);
  const l = lists.get(e.id) || {};
  return { must: l.must || 0, nice: l.nice || 0, dnp: l.dnp || 0, moments_done: ms.filter((m) => m.title || m.note || m.choice).length, moments_total: ms.length, intros: plan.intros.length };
}
async function djEvents(env) {
  const db = env.DB;
  const [evs, counts, listsR, dnpR] = await db.batch([
    db.prepare('SELECT * FROM events ORDER BY event_date DESC, id DESC'),
    db.prepare(`SELECT event_id, SUM(status = 'queue') AS queued, COUNT(*) AS total FROM requests GROUP BY event_id`),
    db.prepare('SELECT event_id, list, COUNT(*) AS n FROM must_play GROUP BY event_id, list'),
    db.prepare('SELECT event_id, COUNT(*) AS n FROM do_not_play GROUP BY event_id'),
  ]);
  const c = new Map(counts.results.map((r) => [r.event_id, r]));
  const lists = new Map();
  for (const r of listsR.results) { const x = lists.get(r.event_id) || {}; x[r.list === 'nice' ? 'nice' : 'must'] = r.n; lists.set(r.event_id, x); }
  for (const r of dnpR.results) { const x = lists.get(r.event_id) || {}; x.dnp = r.n; lists.set(r.event_id, x); }
  const active = await activeEvent(db);
  return {
    events: evs.results.map((e) => ({ ...djEvent(e), queued: c.get(e.id)?.queued || 0, total: c.get(e.id)?.total || 0, progress: planProgress(e, lists) })),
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
  const x = parseExtras(b, {});
  if (x.error) return json({ error: x.error }, 400);
  let slug = b.slug ? String(b.slug).toLowerCase() : slugify(name);
  if (!SLUG_RE.test(slug)) return json({ error: 'Link name: lowercase letters, numbers and dashes only' }, 400);
  slug = await uniqueSlug(env.DB, slug);
  const now = Date.now();
  const r = await env.DB.prepare(`INSERT INTO events (slug, name, event_date, theme_color, status, paused, created_at, updated_at, open_local, close_local, plan_token, display_name, welcome, hashtag, must_limit, guest_requests, guest_requests_by, plan_lock, clean_only, guest_cap, plan_notes)
                                  VALUES (?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
    .bind(slug, name, date, color, now, now, w.open, w.close, newToken(), x.display_name, x.welcome, x.hashtag, x.must_limit, x.guest_requests, b.guest_requests ? 'dj' : '', x.plan_lock, x.clean_only, x.guest_cap,
      await defaultPlanNotes(env.DB)).first();
  return json({ ok: true, event: djEvent(r) });
}

async function updateEvent(request, env, ev) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const now = Date.now();
  const next = { name: ev.name, event_date: ev.event_date, theme_color: ev.theme_color, status: ev.status, paused: ev.paused, slug: ev.slug };
  if (b.name !== undefined) { next.name = clean(b.name).slice(0, 80); if (!next.name) return json({ error: 'Name is required' }, 400); }
  if (b.date !== undefined) { if (!validDate(String(b.date))) return json({ error: 'Date must be YYYY-MM-DD' }, 400); next.event_date = String(b.date); }
  if (b.color !== undefined) { if (!validColor(String(b.color))) return json({ error: 'Color must be #rrggbb' }, 400); next.theme_color = String(b.color); }
  if (b.status !== undefined) { if (!['active', 'archived'].includes(b.status)) return json({ error: 'Bad status' }, 400); next.status = b.status; }
  if (b.paused !== undefined) next.paused = b.paused ? 1 : 0;
  const w = parseWindow(b, ev);
  if (w.error) return json({ error: w.error }, 400);
  const x = parseExtras(b, ev);
  if (x.error) return json({ error: x.error }, 400);
  if (b.slug !== undefined && b.slug !== ev.slug) {
    const s = String(b.slug).toLowerCase();
    if (!SLUG_RE.test(s)) return json({ error: 'Link name: lowercase letters, numbers and dashes only' }, 400);
    if (await env.DB.prepare('SELECT 1 FROM events WHERE slug = ? AND id <> ?').bind(s, ev.id).first()) return json({ error: 'That link name is taken' }, 409);
    next.slug = s;
  }
  const r = await env.DB.prepare(`UPDATE events SET name = ?, event_date = ?, theme_color = ?, status = ?, paused = ?, slug = ?, open_local = ?, close_local = ?,
                                  display_name = ?, welcome = ?, hashtag = ?, must_limit = ?, guest_requests = ?, guest_requests_by = ?, plan_lock = ?, clean_only = ?, guest_cap = ?, updated_at = ?,
                                  archived_at = ?, rev = rev + 1
                                  WHERE id = ? RETURNING *`)
    .bind(next.name, next.event_date, next.theme_color, next.status, next.paused, next.slug, w.open, w.close,
      x.display_name, x.welcome, x.hashtag, x.must_limit, x.guest_requests,
      x.guest_requests !== guestMode(ev) ? 'dj' : ev.guest_requests_by || '', x.plan_lock, x.clean_only, x.guest_cap, now,
      // when it was archived (kept while it stays archived), 0 while active: the cron deletes votes a year on
      next.status !== 'archived' ? 0 : ev.status === 'archived' ? Number(ev.archived_at) || now : now, ev.id).first();
  await purgeEvent(request.url, ev.slug);
  if (next.slug !== ev.slug) await purgeEvent(request.url, next.slug);
  return json({ ok: true, event: djEvent(r) });
}
async function regenPlanToken(request, env, ev) {
  const r = await env.DB.prepare('UPDATE events SET plan_token = ?, updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING *').bind(newToken(), Date.now(), ev.id).first();
  return json({ ok: true, event: djEvent(r) });
}

async function djRequests(env, ev) {
  const db = env.DB;
  const [reqs, votes] = await db.batch([
    db.prepare('SELECT song_key AS key, title, artist, status, votes, created_at, updated_at FROM requests WHERE event_id = ? ORDER BY votes DESC, created_at ASC').bind(ev.id),
    db.prepare('SELECT song_key, name, note, created_at FROM votes WHERE event_id = ? ORDER BY created_at ASC').bind(ev.id),
  ]);
  // DJ-only: who requested (first vote) and who upvoted, plus notes with the guest's name.
  const byKey = new Map();
  for (const v of votes.results) {
    if (!byKey.has(v.song_key)) byKey.set(v.song_key, { names: [], notes: [] });
    const g = byKey.get(v.song_key);
    g.names.push(v.name || '');
    if (v.note) g.notes.push({ note: v.note, at: v.created_at, name: v.name || '' });
  }
  const [info, asks, blocked] = await Promise.all([libInfo(db, reqs.results.map((r) => r.key)), djAsks(env, ev),
    db.prepare('SELECT device, name, created_at FROM blocked_devices WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id).all().then((r) => r.results)]);
  const wrap = await wrapInfo(db, ev);
  return { event: djEvent(ev), rev: Number(ev.rev || 0), asks, blocked, wrapped_at: wrap ? wrap.at : 0, requests: reqs.results.map((r) => {
    const g = byKey.get(r.key) || { names: [], notes: [] };
    return { ...r, by: g.names[0] || '', voters: g.names.slice(1), notes: g.notes, info: info.get(r.key) || [] };
  }) };
}
// DJ-only track facts for a set of songs: Map(groupKey -> ["bpm|key|year|genre|seconds", ...] one per version).
// One primary-key prefix lookup per song in a single query; nothing when the library has no info column.
async function libInfo(db, keys) {
  const out = new Map();
  if (!keys.length) return out;
  const meta = await getMeta(db);
  const t = libTable(meta);
  if (!t || !libGrouped(meta) || meta.library_info !== '1') return out;
  const { results } = await db.prepare(`SELECT gkey, info FROM ${t} WHERE gkey IN (SELECT value FROM json_each(?)) AND info <> ''`)
    .bind(JSON.stringify(keys.slice(0, 500))).all();
  for (const r of results) { if (!out.has(r.gkey)) out.set(r.gkey, []); if (out.get(r.gkey).length < 6) out.get(r.gkey).push(r.info); }
  return out;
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
  // The rev bump only fires when the request row really changed (same batch = same transaction).
  const bump = db.prepare('UPDATE events SET rev = rev + 1 WHERE id = ?1 AND EXISTS (SELECT 1 FROM requests WHERE event_id = ?1 AND song_key = ?2 AND status = ?3 AND updated_at = ?4)')
    .bind(ev.id, key, status, now);
  if (status === 'playing') {
    // One "now playing" per event: whatever was playing becomes played, in the same transaction
    // (only when the new song really is a request, so a stale or bad key can't end the current song).
    const res = await db.batch([
      db.prepare(`UPDATE requests SET status = 'played', updated_at = ?1 WHERE event_id = ?2 AND status = 'playing' AND song_key <> ?3
                  AND EXISTS (SELECT 1 FROM requests WHERE event_id = ?2 AND song_key = ?3)`).bind(now, ev.id, key),
      db.prepare(`UPDATE requests SET status = 'playing', updated_at = ? WHERE event_id = ? AND song_key = ?`).bind(now, ev.id, key),
      bump,
    ]);
    r = res[1];
  } else {
    [r] = await db.batch([
      db.prepare('UPDATE requests SET status = ?, updated_at = ? WHERE event_id = ? AND song_key = ?').bind(status, now, ev.id, key),
      bump,
    ]);
  }
  if (!r.meta.changes) return json({ error: 'No such request' }, 404);
  await purgeEvent(request.url, ev.slug);
  return json({ ok: true, key, status });
}

// DJ adds a request by hand (a guest asked at the booth). One vote, under the guest's name or "DJ". The request
// window, pause and spam limits don't apply; Do Not Play does (it's the couple's wish).
async function djAddRequest(request, env, ev) {
  const b = await readJSON(request);
  const key = b && String(b.key || '');
  if (!KEY_RE.test(key)) return json({ error: 'Bad song' }, 400);
  if (ev.status !== 'active') return json({ error: 'This event is archived. Restore it in the Events tab first.' }, 410);
  const db = env.DB;
  const song = await findSong(db, await getMeta(db), key);
  if (!song) return json({ error: 'Song not found in the library' }, 404);
  const [dnpR, reqR, rulesR] = await db.batch([
    db.prepare('SELECT 1 FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, key),
    db.prepare('SELECT status FROM requests WHERE event_id = ? AND song_key = ?').bind(ev.id, key),
    db.prepare('SELECT kind, value, label FROM dnp_rules WHERE event_id = ?').bind(ev.id),
  ]);
  const rule = ruleFor(rulesR.results, song.vs);
  if (dnpR.results.length || rule) return json({ error: `That song is on this event's Do Not Play list${rule ? ` (${ruleLabel(rule)})` : ''}. Remove the block first.` }, 409);
  const cur = reqR.results[0];
  if (cur && cur.status !== 'queue') return json({ error: cur.status === 'playing' ? "That one's playing right now." : `Already ${cur.status}. Use Undo in the Done tab to queue it again.` }, 409);
  const name = clean(b.name || '').replace(/[<>"`\\{}[\]=]/g, '').slice(0, NAME_MAX) || 'DJ';
  const now = Date.now();
  const device = `dj-${now.toString(36)}-${newToken().slice(0, 8)}`; // unique: each hand-added request is one vote
  const res = await db.batch([
    db.prepare(`INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, 'queue', 0, ?5, ?5) ON CONFLICT(event_id, song_key) DO NOTHING`).bind(ev.id, key, song.title, song.artist, now),
    db.prepare('INSERT INTO votes (event_id, song_key, device, ip, note, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(ev.id, key, device, '', cleanNote(b.note || ''), now, name),
    db.prepare(`UPDATE requests SET votes = (SELECT COUNT(*) FROM votes WHERE event_id = ?1 AND song_key = ?2) WHERE event_id = ?1 AND song_key = ?2`).bind(ev.id, key),
    bumpRev(db, ev.id),
  ]);
  await purgeEvent(request.url, ev.slug);
  return json({ ok: true, created: res[0].meta.changes > 0, song: { key: song.key, title: song.title, artist: song.artist } });
}

// ---------- Do Not Play: songs + artist / genre rules ----------
async function dnpList(env, ev) {
  const db = env.DB;
  const [songs, rules] = await db.batch([
    db.prepare('SELECT song_key AS key, title, artist, source, created_at FROM do_not_play WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id),
    db.prepare('SELECT kind, value, label, source, n, created_at FROM dnp_rules WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id),
  ]);
  return json({ items: songs.results, rules: rules.results, rules_rev: Number(ev.rules_rev || 0) });
}
async function addDnp(db, ev, song, source) {
  const now = Date.now();
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO do_not_play (event_id, song_key, title, artist, created_at, source) VALUES (?, ?, ?, ?, ?, ?)').bind(ev.id, song.key, song.title, song.artist, now, source),
    // A blocked song that's already in the queue drops out as skipped.
    db.prepare(`UPDATE requests SET status = 'skipped', updated_at = ? WHERE event_id = ? AND song_key = ? AND status = 'queue'`).bind(now, ev.id, song.key),
    bumpRev(db, ev.id),
  ]);
}
async function dnpChange(request, env, ev) {
  const b = await readJSON(request);
  if (b && b.rule) {
    const r = await ruleChange(request, env, ev, b, 'dj');
    if (r) return r;
    return dnpList(env, await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(ev.id).first());
  }
  const key = b && String(b.key || '');
  if (!key || !KEY_RE.test(key) && !key.startsWith('v1-')) return json({ error: 'Bad song' }, 400);
  const db = env.DB;
  if (b.remove) {
    await db.batch([db.prepare('DELETE FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, key), bumpRev(db, ev.id)]);
  } else {
    const song = await findSong(db, await getMeta(db), key);
    if (!song) return json({ error: 'Song not found in the library' }, 404);
    await addDnp(db, ev, song, 'dj');
  }
  await purgeEvent(request.url, ev.slug);
  return dnpList(env, ev);
}

// Genre is the 4th field of the library's info column "bpm|key|year|genre|seconds"; extracted in SQL
// so scans run inside D1 (cheaper than pulling every row into the Worker; written for the free plan's 10 ms CPU limit).
const GENRE_SQL = (() => {
  const f1 = "substr(info, instr(info, '|') + 1)";
  const f2 = `substr(${f1}, instr(${f1}, '|') + 1)`;
  const f3 = `substr(${f2}, instr(${f2}, '|') + 1)`;
  return `substr(${f3}, 1, instr(${f3}, '|') - 1)`;
})();
// [{genre, n}] — distinct genres in the library with song counts, edge-cached per library version.
async function libGenres(env, url) {
  const meta = await getMeta(env.DB);
  const t = libTable(meta);
  if (!t || !libGrouped(meta) || meta.library_info !== '1') return [];
  const key = new Request(new URL(`/__genres/${meta.library_version}`, url).toString());
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const { results } = await env.DB.prepare(`SELECT g AS genre, COUNT(DISTINCT gkey) AS n FROM (SELECT ${GENRE_SQL} AS g, gkey FROM ${t} WHERE info <> '') WHERE g <> '' GROUP BY g ORDER BY n DESC LIMIT 400`).all();
  await caches.default.put(key, new Response(JSON.stringify(results), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' } }));
  return results;
}
// [{bucket, value, n, genres}] — genre groups present in the library. n counts distinct songs (a song whose
// versions carry two tags of one group counts once), via one SQL pass with a {raw tag: group} JSON map.
async function libBuckets(env, url) {
  const genres = await libGenres(env, url);
  const map = {};
  for (const g of genres) { const b = bucketOf(g.genre); if (b) map[g.genre] = b; }
  if (!Object.keys(map).length) return [];
  const meta = await getMeta(env.DB);
  const key = new Request(new URL(`/__buckets/${meta.library_version}`, url).toString());
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const { results } = await env.DB.prepare(`WITH m(g, b) AS MATERIALIZED (SELECT key, value FROM json_each(?)) SELECT m.b AS bucket, COUNT(DISTINCT gkey) AS n FROM ${libTable(meta)} JOIN m ON m.g = ${GENRE_SQL} WHERE info <> '' GROUP BY m.b ORDER BY n DESC`).bind(JSON.stringify(map)).all();
  const out = results.map((r) => ({ bucket: r.bucket, value: bucketValue(r.bucket), n: r.n, genres: genres.filter((g) => map[g.genre] === r.bucket).map((g) => g.genre) }));
  await caches.default.put(key, new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' } }));
  return out;
}
const genresPayload = async (env, url) => { const [genres, buckets] = await Promise.all([libGenres(env, url), libBuckets(env, url)]); return { genres, buckets }; };
// Group keys a rule covers in the current library.
async function ruleKeys(env, url, kind, value) {
  const db = env.DB;
  const meta = await getMeta(db);
  const t = libTable(meta);
  if (!t || !libGrouped(meta)) return [];
  if (kind === 'genre' || kind === 'bucket') {
    const match = kind === 'genre' ? (g) => genreMatches(value, g) : (g) => { const b = bucketOf(g); return !!b && bucketValue(b) === value; };
    const genres = (await libGenres(env, url)).filter((g) => match(g.genre)).map((g) => g.genre);
    if (!genres.length) return [];
    return (await db.prepare(`SELECT DISTINCT gkey FROM ${t} WHERE info <> '' AND ${GENRE_SQL} IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(genres)).all()).results.map((r) => r.gkey);
  }
  // Artist: narrow with LIKE on one word, then match the lead act (or, for old rules, primary artist) exactly.
  // LIKE only folds ASCII case, so vowels become wildcards: "beyonce" -> %b%y%nc% also finds "Beyoncé".
  const w = artistLike(value);
  if (!w) return [];
  const arts = (await db.prepare(`SELECT DISTINCT artist FROM ${t} WHERE artist LIKE ?`).bind(w).all()).results.map((r) => r.artist).filter((a) => artistMatches(value, a));
  if (!arts.length) return [];
  return (await db.prepare(`SELECT DISTINCT gkey FROM ${t} WHERE artist IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(arts)).all()).results.map((r) => r.gkey);
}
// LIKE pattern for a normalized artist name: its word with the most consonants, vowels as wildcards (a word
// with under two consonants is kept as typed, so the pattern stays narrow). '' for an empty name.
function artistLike(value) {
  const cons = (x) => x.replace(/[aeiou]/g, '').length;
  const w = value.split(' ').filter(Boolean).sort((a, b) => cons(b) - cons(a) || b.length - a.length)[0];
  if (!w) return '';
  return cons(w) < 2 ? `%${w}%` : `%${w.replace(/[aeiou]+/g, '%')}%`.replace(/%+/g, '%');
}
// Add or remove an artist / genre / genre-group rule. Returns an error Response, or null on success.
const RULE_WHAT = { artist: 'That artist', genre: 'That genre', bucket: 'That genre group' };
async function ruleChange(request, env, ev, b, source) {
  const db = env.DB;
  const kind = ['genre', 'artist', 'bucket'].includes(b.rule) ? b.rule : '';
  if (!kind) return json({ error: 'Bad rule' }, 400);
  const now = Date.now();
  if (b.remove) {
    const value = String(b.value || '');
    await db.batch([
      db.prepare(`DELETE FROM dnp_rules WHERE event_id = ? AND kind = ? AND value = ?${source === 'couple' ? " AND source = 'couple'" : ''}`).bind(ev.id, kind, value),
      db.prepare('UPDATE events SET rules_rev = ?, rev = rev + 1 WHERE id = ?').bind(now, ev.id),
    ]);
  } else {
    let label = cleanNote(b.value || '').slice(0, 80);
    const value = kind === 'artist' ? leadArtist(label) : normGenre(label);
    if (!value) return json({ error: kind === 'artist' ? 'Type an artist name' : 'Pick a genre' }, 400);
    if (kind === 'bucket') { const g = bucketByValue(value); if (!g) return json({ error: 'Pick a genre group' }, 400); label = g.name; }
    const [cnt, have] = await db.batch([
      db.prepare('SELECT COUNT(*) AS n FROM dnp_rules WHERE event_id = ?').bind(ev.id),
      db.prepare('SELECT 1 FROM dnp_rules WHERE event_id = ? AND kind = ? AND value = ?').bind(ev.id, kind, value),
    ]);
    if (have.results.length) return json({ error: `${RULE_WHAT[kind]} is already blocked.` }, 409);
    if (cnt.results[0].n >= RULES_MAX) return json({ error: `Up to ${RULES_MAX} artist and genre blocks per event` }, 400);
    const keys = await ruleKeys(env, request.url, kind, value);
    if (!keys.length) return json({ error: kind === 'artist' ? `No songs by “${label}” in the library.` : `No songs ${kind === 'bucket' ? 'in the genre group' : 'with the genre'} “${label}” in the library.` }, 404);
    if (source === 'couple') {
      let { results } = await db.prepare(`SELECT title, list FROM must_play WHERE event_id = ? AND item_key IN (SELECT value FROM json_each(?)) LIMIT 1`).bind(ev.id, JSON.stringify(keys)).all();
      if (!results.length && kind === 'artist') { // typed songs aren't in the rule's keys: match them by the artist typed
        const typed = await db.prepare('SELECT title, artist, list FROM must_play WHERE event_id = ? AND in_library = 0').bind(ev.id).all();
        results = typed.results.filter((m) => artistMatches(value, m.artist));
      }
      if (results.length) return json({ error: `“${results[0].title}” is on your ${results[0].list === 'nice' ? 'Nice to Play' : 'Must Play'} list. Remove it there first.` }, 409);
    }
    await db.batch([
      db.prepare('INSERT INTO dnp_rules (event_id, kind, value, label, source, keys, n, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(ev.id, kind, value, label, source, JSON.stringify(keys), keys.length, now),
      db.prepare(`UPDATE requests SET status = 'skipped', updated_at = ? WHERE event_id = ? AND status = 'queue' AND song_key IN (SELECT value FROM json_each(?))`).bind(now, ev.id, JSON.stringify(keys)),
      db.prepare('UPDATE events SET rules_rev = ?, rev = rev + 1 WHERE id = ?').bind(now, ev.id),
    ]);
  }
  await purgeEvent(request.url, ev.slug);
  return null;
}
// Rules with their song keys (DJ booth + couple page show which rule blocks a song).
async function rulesWithKeys(env, ev) {
  const { results } = await env.DB.prepare('SELECT kind, value, label, source, n, keys FROM dnp_rules WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id).all();
  return json({ rev: Number(ev.rules_rev || 0), rules: results.map((r) => ({ ...r, keys: JSON.parse(r.keys || '[]') })) });
}
// After a library upload, rules are re-matched against the new songs, and queued requests they now cover
// drop out as skipped (the same as adding the rule would have done).
async function refreshRuleKeys(env, url) {
  const db = env.DB;
  const { results } = await db.prepare('SELECT event_id, kind, value FROM dnp_rules').all();
  if (!results.length) return 0;
  const now = Date.now(); const stmts = [];
  for (const r of results) {
    const keys = await ruleKeys(env, url, r.kind, r.value);
    stmts.push(db.prepare('UPDATE dnp_rules SET keys = ?, n = ? WHERE event_id = ? AND kind = ? AND value = ?').bind(JSON.stringify(keys), keys.length, r.event_id, r.kind, r.value));
    if (keys.length) stmts.push(db.prepare(`UPDATE requests SET status = 'skipped', updated_at = ? WHERE event_id = ? AND status = 'queue' AND song_key IN (SELECT value FROM json_each(?))`).bind(now, r.event_id, JSON.stringify(keys)));
  }
  stmts.push(db.prepare('UPDATE events SET rules_rev = ? WHERE id IN (SELECT DISTINCT event_id FROM dnp_rules)').bind(now));
  await db.batch(stmts);
  return results.length;
}

// ---------- couple planning (per-event private link /p/<token>) ----------
// plan_notes JSON v2: { v: 2, moments: { <id>: { title, artist, key, in_library, note, choice, time, skip } }, other,
//   order: [moment ids, the couple's timeline order], custom: [{ id: 'c1', label: 'Dinner' }], intros: [{ who, role, say }] }.
// order / custom / intros / time / skip came later; plans without them read as before.
const CUSTOM_RE = /^c\d{1,3}$/;
function readPlan(ev) {
  let n = {};
  try { n = JSON.parse(ev.plan_notes || '{}') || {}; } catch {}
  const out = { moments: {}, other: '', order: [], custom: [], intros: [] };
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  if (n.v === 2) {
    const seenC = new Set();
    for (const c of Array.isArray(n.custom) ? n.custom : []) {
      if (!c || !CUSTOM_RE.test(c.id) || seenC.has(c.id) || out.custom.length >= PLAN_LIMITS.custom) continue;
      seenC.add(c.id); out.custom.push({ id: c.id, label: str(c.label, PLAN_LIMITS.customLabel) || 'Timeline item' });
    }
    const ids = momentIds(out);
    for (const [id, m] of Object.entries(n.moments || {})) {
      if (!ids.has(id) || !m || typeof m !== 'object') continue;
      out.moments[id] = { title: str(m.title, 120), artist: str(m.artist, 120), key: str(m.key, 14), in_library: m.in_library ? 1 : 0,
        note: str(m.note, MOMENT_NOTE_MAX), choice: ['yes', 'no', 'more'].includes(m.choice) ? m.choice : '',
        time: TIME_RE.test(m.time) ? m.time : '', skip: m.skip ? 1 : 0 };
    }
    out.order = [...new Set((Array.isArray(n.order) ? n.order : []).filter((id) => ids.has(id)))];
    out.intros = (Array.isArray(n.intros) ? n.intros : []).slice(0, PLAN_LIMITS.intros).map(cleanIntro).filter((x) => x.who);
    out.other = str(n.other, 1000);
  } else {
    // Round 1-3 free-text boxes -> the matching moment's notes line (parent dances -> father/daughter).
    for (const [old, id] of Object.entries(LEGACY_NOTES)) {
      const t = str(n[old], MOMENT_NOTE_MAX).trim();
      if (t) out.moments[id] = { title: '', artist: '', key: '', in_library: 0, note: old === 'parent_dances' ? `Parent dances: ${t}` : t, choice: '' };
    }
    out.other = str(n.other, 1000);
  }
  return out;
}
const planJSON = (plan) => JSON.stringify({ v: 2, moments: plan.moments, other: plan.other, order: plan.order, custom: plan.custom, intros: plan.intros });
const momentIds = (plan) => new Set([...MOMENT_IDS, ...plan.custom.map((c) => c.id)]);
// One person (or pair) on the introductions list. Text only, shown escaped.
const cleanIntro = (x) => ({ who: cleanNote((x && x.who) || '').slice(0, PLAN_LIMITS.introWho), role: cleanNote((x && x.role) || '').slice(0, PLAN_LIMITS.introRole),
  say: cleanNote((x && x.say) || '').slice(0, PLAN_LIMITS.introSay) });
// Timeline order: the couple's order first, then every moment not in it (the usual moments in their usual
// order, then the couple's own items), so a new built-in moment or an old plan still shows everything.
function timeline(plan) {
  const all = [...MOMENTS.map((m) => ({ id: m.id, label: m.label, custom: 0 })), ...plan.custom.map((c) => ({ id: c.id, label: c.label, custom: 1 }))];
  const by = new Map(all.map((m) => [m.id, m]));
  const seen = new Set(); const out = [];
  for (const id of plan.order) if (by.has(id) && !seen.has(id)) { seen.add(id); out.push(by.get(id)); }
  for (const m of all) if (!seen.has(m.id)) out.push(m);
  return out;
}
const EMPTY_MOMENT = { title: '', artist: '', key: '', in_library: 0, note: '', choice: '', time: '', skip: 0 };
// What blocks a song on the couple's lists or in a moment, if anything: { by: 'dj' | 'couple', label } or null.
// Library songs are matched by key (a blocked song, or a rule's song keys); a typed song (not in the library) by
// its artist against artist rules (its genre is unknown). Couples are refused when they cause a conflict; the DJ's
// blocks win, so a song the DJ blocks stays on the couple's list, marked, and nothing conflicts silently.
function blockedBy(dnp, rules) {
  const byKey = new Map(dnp.map((d) => [d.key, d]));
  const sets = rules.map((r) => ({ r, keys: new Set(typeof r.keys === 'string' ? JSON.parse(r.keys || '[]') : r.keys || []) }));
  const who = (source) => (source === 'couple' ? 'couple' : 'dj');
  return (item) => {
    if (item.key && item.in_library && byKey.has(item.key)) return { by: who(byKey.get(item.key).source), label: 'Do Not Play' };
    for (const { r, keys } of sets) {
      const hit = item.in_library ? keys.has(item.key) : r.kind === 'artist' && artistMatches(r.value, item.artist);
      if (hit) return { by: who(r.source), label: ruleLabel(r) };
    }
    return null;
  };
}
const momentList = (plan) => timeline(plan).map((m) => ({ ...m, ...EMPTY_MOMENT, ...(plan.moments[m.id] || {}) }));
async function planData(env, ev) {
  const db = env.DB;
  const [must, dnp, rules, played] = await db.batch([
    db.prepare('SELECT item_key AS key, title, artist, in_library, note, source, list, created_at, played_at FROM must_play WHERE event_id = ? ORDER BY created_at ASC').bind(ev.id),
    db.prepare('SELECT song_key AS key, title, artist, source, created_at FROM do_not_play WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id),
    db.prepare('SELECT kind, value, label, source, n, keys, created_at FROM dnp_rules WHERE event_id = ? ORDER BY created_at DESC').bind(ev.id),
    db.prepare(`SELECT song_key AS key, title, artist, updated_at AS at FROM requests WHERE event_id = ? AND status IN ('played', 'playing') ORDER BY updated_at ASC`).bind(ev.id),
  ]);
  const plan = readPlan(ev);
  const blockOf = blockedBy(dnp.results, rules.results);
  const rulesOut = rules.results.map(({ keys, ...r }) => r); // the song keys stay on the server
  // A list song counts as played when the DJ ticked it, or when it went through the queue as a request.
  const reqAt = new Map(played.results.map((r) => [r.key, r.at]));
  const items = must.results.map((m) => ({ ...m, played_at: m.played_at || reqAt.get(m.key) || 0, blocked: blockOf(m) }));
  return { must: items.filter((m) => m.list !== 'nice'), nice: items.filter((m) => m.list === 'nice'), dnp: dnp.results, rules: rulesOut, played: played.results,
    rules_rev: Number(ev.rules_rev || 0), moments: momentList(plan).map((m) => ({ ...m, blocked: m.title ? blockOf(m) : null })), other: plan.other, intros: plan.intros, custom_max: PLAN_LIMITS.custom,
    guest_requests: guestMode(ev), guest_requests_by: ev.guest_requests_by || '', clean: !!ev.clean_only, plan_lock: ev.plan_lock || '', locked: planLocked(ev) };
}
// Couple view: event basics + their lists. No guest requests, guest names or notes, or DJ data.
async function planBody(env, ev) {
  const { played, ...d } = await planData(env, ev);
  const lim = mustLimit(ev);
  return { event: { name: ev.name, display_name: ev.display_name || '', date: ev.event_date, color: ev.theme_color, status: ev.status }, ...d, night: nightList(ev, played, d),
    limits: { items: PLAN_MAX_ITEMS, must: lim, must_used: d.must.length, custom: PLAN_LIMITS.custom, intros: PLAN_LIMITS.intros } };
}
async function planGet(env, ev) {
  return json(await planBody(env, ev), 200, { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
}
// From the event day on, the couple sees what was played (a keepsake): songs that went through the queue plus
// list songs the DJ ticked, in play order. Titles only: no votes, guest names or notes. null before the day.
function nightList(ev, played, d) {
  if (ev.event_date > todayISO() && ev.status === 'active') return null;
  const list = new Map([...d.must, ...d.nice].map((m) => [m.key, m.list === 'nice' ? 'nice' : 'must']));
  const out = played.map((r) => ({ title: r.title, artist: r.artist, at: r.at, list: list.get(r.key) || '' }));
  const seen = new Set(played.map((r) => r.key));
  for (const m of [...d.must, ...d.nice]) if (m.played_at && !seen.has(m.key)) out.push({ title: m.title, artist: m.artist, at: m.played_at, list: list.get(m.key) });
  return out.sort((a, b) => a.at - b.at);
}
// A song for the couple's lists / moments: a library key, or typed title + artist. Typed songs that
// are really in the library (any version) become library items; the rest get 'f' + group key.
async function resolveItem(db, b) {
  const meta = await getMeta(db);
  if (b.key) {
    const song = await findSong(db, meta, String(b.key));
    if (!song) return { error: json({ error: 'Song not found in the library' }, 404) };
    return { item: { key: song.key, title: song.title, artist: song.artist, in_library: 1 }, vs: song.vs };
  }
  const title = cleanNote(b.title || '').slice(0, 120), artist = cleanNote(b.artist || '').slice(0, 120);
  if (!title) return { error: json({ error: 'Song title is required' }, 400) };
  const lib = await findSong(db, meta, groupKey(title, artist));
  return lib ? { item: { key: lib.key, title: lib.title, artist: lib.artist, in_library: 1 }, vs: lib.vs } : { item: { key: 'f' + groupKey(title, artist), title, artist, in_library: 0 }, vs: [{ title, artist }] };
}
async function planMust(request, env, ev) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const db = env.DB;
  if (b.remove) {
    const k = String(b.itemKey || '');
    if (!ITEM_RE.test(k)) return json({ error: 'Bad item' }, 400);
    await db.batch([db.prepare('DELETE FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, k), bumpRev(db, ev.id)]);
    return planGet(env, ev);
  }
  const list = b.list === 'nice' ? 'nice' : 'must';
  const listName = list === 'nice' ? 'Nice to Play' : 'Must Play';
  const note = cleanNote(b.note || '').slice(0, 80);
  const r = await resolveItem(db, b);
  if (r.error) return r.error;
  const item = r.item;
  const [cnt, blocked, have, rules] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM must_play WHERE event_id = ? AND list = ?`).bind(ev.id, list),
    db.prepare('SELECT 1 FROM do_not_play WHERE event_id = ? AND song_key = ?').bind(ev.id, item.key),
    db.prepare('SELECT list FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, item.key),
    db.prepare('SELECT kind, value, label FROM dnp_rules WHERE event_id = ?').bind(ev.id),
  ]);
  const n = cnt.results[0].n, lim = mustLimit(ev);
  const cur = have.results[0];
  // Editing the note on a song already on the list is always allowed; adding (or moving a song from
  // Nice to Play into Must Play) counts toward the limit. Nice to Play has no couple limit.
  if (!cur || cur.list !== list) {
    if (list === 'must' && lim && n >= lim) return json({ error: `Your Must Play list is full (${lim} songs). Remove one to add another.`, limit: lim }, 409);
    if (n >= PLAN_MAX_ITEMS) return json({ error: `Up to ${PLAN_MAX_ITEMS} ${listName} songs` }, 400);
  }
  if (blocked.results.length) return json({ error: 'That song is on the Do Not Play list. Remove it there first.' }, 409);
  const rule = ruleFor(rules.results, r.vs); // typed songs too: an artist rule matches them by the artist typed
  if (rule) return json({ error: `That song is blocked by the Do Not Play rule “${ruleLabel(rule)}”. Remove the rule first.` }, 409);
  await db.batch([
    db.prepare(`INSERT INTO must_play (event_id, item_key, title, artist, in_library, note, source, created_at, list) VALUES (?, ?, ?, ?, ?, ?, 'couple', ?, ?)
                    ON CONFLICT(event_id, item_key) DO UPDATE SET note = excluded.note, list = excluded.list`)
      .bind(ev.id, item.key, item.title, item.artist, item.in_library, note, Date.now(), list),
    bumpRev(db, ev.id),
  ]);
  return planGet(env, ev);
}
async function planDnp(request, env, ev) {
  const b = await readJSON(request);
  if (b && b.rule) {
    const r = await ruleChange(request, env, ev, b, 'couple');
    if (r) return r;
    return planGet(env, await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(ev.id).first());
  }
  const key = b && String(b.key || '');
  if (!key || !KEY_RE.test(key)) return json({ error: 'Bad song' }, 400);
  const db = env.DB;
  if (b.remove) {
    // Couples can only remove what they added; the DJ's own blocks stay.
    await db.batch([db.prepare(`DELETE FROM do_not_play WHERE event_id = ? AND song_key = ? AND source = 'couple'`).bind(ev.id, key), bumpRev(db, ev.id)]);
  } else {
    const song = await findSong(db, await getMeta(db), key);
    if (!song) return json({ error: 'Song not found in the library' }, 404);
    const [cnt, must] = await db.batch([
      db.prepare(`SELECT COUNT(*) AS n FROM do_not_play WHERE event_id = ? AND source = 'couple'`).bind(ev.id),
      db.prepare('SELECT list FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, key),
    ]);
    if (cnt.results[0].n >= PLAN_MAX_ITEMS) return json({ error: `Up to ${PLAN_MAX_ITEMS} Do Not Play songs` }, 400);
    if (must.results.length) return json({ error: `That song is on your ${must.results[0].list === 'nice' ? 'Nice to Play' : 'Must Play'} list. Remove it there first.` }, 409);
    await addDnp(db, ev, song, 'couple');
  }
  await purgeEvent(request.url, ev.slug);
  return planGet(env, ev);
}
async function savePlan(env, ev, plan) {
  const r = await env.DB.prepare('UPDATE events SET plan_notes = ?, updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING *')
    .bind(planJSON(plan), Date.now(), ev.id).first();
  return planGet(env, r);
}
// "Anything else" box (the old six boxes are now moments).
async function planNotes(request, env, ev) {
  const b = await readJSON(request);
  if (!b || typeof b.notes !== 'object' || !b.notes) return json({ error: 'Bad notes' }, 400);
  const plan = readPlan(ev);
  if (typeof b.notes.other === 'string') plan.other = clean(b.notes.other).replace(/[<>]/g, '').slice(0, 1000);
  return savePlan(env, ev, plan);
}
// One special moment: { id, song?: {key} | {title, artist} | null, note?, choice?, time? ("18:30" | ""), skip? }
async function planMoment(request, env, ev) {
  const b = await readJSON(request);
  const plan = readPlan(ev);
  if (!b || !momentIds(plan).has(String(b.id))) return json({ error: 'Bad moment' }, 400);
  const m = { ...EMPTY_MOMENT, ...(plan.moments[b.id] || {}) };
  if (b.song === null) Object.assign(m, { title: '', artist: '', key: '', in_library: 0 });
  else if (b.song && typeof b.song === 'object') {
    const r = await resolveItem(env.DB, b.song);
    if (r.error) return r.error;
    Object.assign(m, { title: r.item.title, artist: r.item.artist, key: r.item.key, in_library: r.item.in_library });
  }
  if (typeof b.note === 'string') m.note = cleanNote(b.note).slice(0, MOMENT_NOTE_MAX);
  if (b.choice !== undefined) {
    if (!['', 'yes', 'no', 'more'].includes(b.choice) || b.id !== 'grand_march') return json({ error: 'Bad choice' }, 400);
    m.choice = b.choice;
  }
  if (b.time !== undefined) {
    const t = String(b.time || '');
    if (t && !TIME_RE.test(t)) return json({ error: 'Time must look like 18:30' }, 400);
    m.time = t;
  }
  if (b.skip !== undefined) m.skip = b.skip ? 1 : 0;
  if (!m.title && !m.note && !m.choice && !m.time && !m.skip) delete plan.moments[b.id]; else plan.moments[b.id] = m;
  return savePlan(env, ev, plan);
}
// The timeline itself: { order: [ids] } | { add: 'Dinner', after?: id } | { remove: 'c1' } | { rename: 'c1', label }.
async function planTimeline(request, env, ev) {
  const b = await readJSON(request);
  if (!b) return json({ error: 'Bad JSON' }, 400);
  const plan = readPlan(ev);
  const ids = momentIds(plan);
  const label = (v) => clean(v || '').replace(/[<>]/g, '').slice(0, PLAN_LIMITS.customLabel);
  if (Array.isArray(b.order)) {
    plan.order = [...new Set(b.order.map(String).filter((id) => ids.has(id)))];
  } else if (b.add !== undefined) {
    const l = label(b.add);
    if (!l) return json({ error: 'Name the timeline item, e.g. Dinner or Toasts' }, 400);
    if (plan.custom.length >= PLAN_LIMITS.custom) return json({ error: `Up to ${PLAN_LIMITS.custom} of your own timeline items` }, 400);
    let n = 1; while (ids.has('c' + n)) n++;
    const id = 'c' + n;
    const order = timeline(plan).map((m) => m.id);
    const at = b.after ? order.indexOf(String(b.after)) : -1;
    order.splice(at >= 0 ? at + 1 : order.length, 0, id);
    plan.custom.push({ id, label: l }); plan.order = order;
  } else if (b.remove !== undefined) {
    const id = String(b.remove);
    if (!plan.custom.some((c) => c.id === id)) return json({ error: 'Only your own timeline items can be removed. Tick "Not doing this" instead.' }, 400);
    plan.custom = plan.custom.filter((c) => c.id !== id); delete plan.moments[id]; plan.order = plan.order.filter((x) => x !== id);
  } else if (b.rename !== undefined) {
    const c = plan.custom.find((x) => x.id === String(b.rename)), l = label(b.label);
    if (!c) return json({ error: 'Only your own timeline items can be renamed' }, 400);
    if (!l) return json({ error: 'Name the timeline item' }, 400);
    c.label = l;
  } else return json({ error: 'Bad timeline change' }, 400);
  return savePlan(env, ev, plan);
}
// Introductions, in the order the DJ announces them: { intros: [{ who, role, say }] } replaces the list.
async function planIntros(request, env, ev) {
  const b = await readJSON(request);
  if (!b || !Array.isArray(b.intros)) return json({ error: 'Bad introductions' }, 400);
  if (b.intros.length > PLAN_LIMITS.intros) return json({ error: `Up to ${PLAN_LIMITS.intros} introductions` }, 400);
  const plan = readPlan(ev);
  plan.intros = b.intros.map(cleanIntro).filter((x) => x.who);
  return savePlan(env, ev, plan);
}
// { guest_requests?: free | discretion | off, clean?: boolean }
async function planSettings(request, env, ev) {
  const b = await readJSON(request);
  if (!b || (b.guest_requests === undefined && b.clean === undefined)) return json({ error: 'Pick one of the options' }, 400);
  if (b.guest_requests !== undefined && !GUEST_REQUESTS[b.guest_requests]) return json({ error: 'Pick one of the options' }, 400);
  const gr = b.guest_requests !== undefined ? b.guest_requests : guestMode(ev);
  const by = b.guest_requests !== undefined ? 'couple' : ev.guest_requests_by || '';
  const cleanOnly = b.clean !== undefined ? (b.clean ? 1 : 0) : ev.clean_only ? 1 : 0;
  const r = await env.DB.prepare(`UPDATE events SET guest_requests = ?, guest_requests_by = ?, clean_only = ?, updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING *`)
    .bind(gr, by, cleanOnly, Date.now(), ev.id).first();
  await purgeEvent(request.url, ev.slug);
  return planGet(env, r);
}
// ---------- what the couple changed (booth feed + the DJ's daily email) ----------
// Every successful couple write is diffed against the plan just before it, one plain line per change.
const songText = (x) => `${x.title}${x.artist ? ` — ${x.artist}` : ''}`;
const clock = (t) => { if (!TIME_RE.test(t || '')) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const short = (t, n = 100) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
function diffPlan(a, b) {
  const out = [];
  const LIST = { must: '⭐ Must Play', nice: '🙂 Nice to Play' };
  const items = (d) => new Map([...d.must.map((m) => [m.key, { ...m, list: 'must' }]), ...d.nice.map((m) => [m.key, { ...m, list: 'nice' }])]);
  const A = items(a), B = items(b);
  for (const [k, m] of B) {
    const o = A.get(k);
    if (!o) out.push(`Added to ${LIST[m.list]}: ${songText(m)}${m.note ? ` (📝 ${m.note})` : ''}`);
    else if (o.list !== m.list) out.push(`Moved to ${LIST[m.list]}: ${songText(m)}`);
    else if (o.note !== m.note) out.push(`Note on ${songText(m)}: ${m.note || '(removed)'}`);
  }
  for (const [k, m] of A) if (!B.has(k)) out.push(`Removed from ${LIST[m.list]}: ${songText(m)}`);
  const dk = (d) => new Map(d.dnp.map((x) => [x.key, x]));
  const DA = dk(a), DB = dk(b);
  for (const [k, x] of DB) if (!DA.has(k)) out.push(`🚫 Do Not Play: ${songText(x)}`);
  for (const [k, x] of DA) if (!DB.has(k)) out.push(`Removed from Do Not Play: ${songText(x)}`);
  const rk = (d) => new Map(d.rules.map((r) => [r.kind + ':' + r.value, r]));
  const RA = rk(a), RB = rk(b);
  for (const [k, r] of RB) if (!RA.has(k)) out.push(`🚫 Blocked ${ruleLabel(r)}`);
  for (const [k, r] of RA) if (!RB.has(k)) out.push(`Unblocked ${ruleLabel(r)}`);
  const MA = new Map(a.moments.map((m) => [m.id, m]));
  for (const m of b.moments) {
    const o = MA.get(m.id) || { ...EMPTY_MOMENT };
    const name = `💃 ${m.label}`;
    if (!MA.has(m.id) && m.custom) out.push(`Added to the timeline: ${m.label}`);
    if (o.title !== m.title || o.artist !== m.artist) out.push(m.title ? `${name}: ${songText(m)}` : `${name}: song cleared`);
    if (o.choice !== m.choice) out.push(`${name}: ${({ yes: 'Yes', no: 'No', more: 'Tell me more' })[m.choice] || 'answer cleared'}`);
    if (o.time !== m.time) out.push(`${name}: ${m.time ? `at ${clock(m.time)}` : 'time cleared'}`);
    if (o.skip !== m.skip) out.push(`${name}: ${m.skip ? 'not doing this' : 'back on the timeline'}`);
    if (o.note !== m.note) out.push(`${name} note: ${m.note ? short(m.note) : '(removed)'}`);
    if (MA.has(m.id) && o.label !== m.label) out.push(`Renamed “${o.label}” to “${m.label}”`);
  }
  const ids = new Set(b.moments.map((m) => m.id));
  for (const m of a.moments) if (!ids.has(m.id)) out.push(`Removed from the timeline: ${m.label}`);
  const order = (d) => d.moments.filter((m) => ids.has(m.id) && MA.has(m.id)).map((m) => m.id).join(',');
  if (order(a) !== order(b)) out.push('💃 Changed the order of the timeline');
  const intro = (x) => `${x.who}${x.role ? ` (${x.role})` : ''}${x.say ? ` — say “${x.say}”` : ''}`;
  const IA = (a.intros || []).map(intro), IB = (b.intros || []).map(intro);
  if (IA.join('\n') !== IB.join('\n')) {
    const added = IB.filter((x) => !IA.includes(x)), gone = IA.filter((x) => !IB.includes(x));
    for (const x of added.slice(0, 5)) out.push(`📣 Introduction: ${x}`);
    for (const x of gone.slice(0, 5)) out.push(`📣 Removed introduction: ${x}`);
    if (!added.length && !gone.length) out.push('📣 Changed the order of the introductions');
  }
  if ((a.other || '') !== (b.other || '')) out.push(`📝 Anything else: ${b.other ? short(b.other, 160) : '(cleared)'}`);
  if (a.guest_requests !== b.guest_requests) out.push(`🎤 Guest requests: ${GUEST_REQUESTS[b.guest_requests] || b.guest_requests}`);
  if (!!a.clean !== !!b.clean) out.push(`🧼 Clean only: ${b.clean ? 'on' : 'off'}`);
  return out;
}
const PLAN_LOG_MAX = 25; // lines per couple write (a big paste can't flood the feed)
async function logPlanChanges(env, ev, before, after) {
  const lines = diffPlan(before, after);
  if (!lines.length) return 0;
  const now = Date.now();
  const kept = lines.length > PLAN_LOG_MAX ? [...lines.slice(0, PLAN_LOG_MAX - 1), `…and ${lines.length - PLAN_LOG_MAX + 1} more changes`] : lines;
  await env.DB.batch([
    ...kept.map((line, i) => env.DB.prepare('INSERT INTO plan_changes (event_id, at, line) VALUES (?, ?, ?)').bind(ev.id, now + i, line.slice(0, 300))),
    env.DB.prepare('UPDATE events SET plan_edited_at = ? WHERE id = ?').bind(now, ev.id),
  ]);
  return kept.length;
}
async function planChanges(env, ev, limit = 60) {
  return (await env.DB.prepare('SELECT at, line FROM plan_changes WHERE event_id = ? ORDER BY at DESC LIMIT ?').bind(ev.id, limit).all()).results;
}

// ---------- song ideas for the couple: what's been played at the DJ's other events ----------
// Only songs played (or picked for a moment) at 2+ other events, so no single couple's choices show up.
const IDEA_MIN_EVENTS = 2;
const IDEA_MOMENTS = ['processional', 'honored_entrance', 'recessional', 'party_entrance', 'couple_entrance', 'first_dance', 'father_daughter', 'mother_son', 'anniversary', 'cake', 'last_song'];
async function planIdeas(env, ev) {
  const db = env.DB;
  const [songs, plans] = await db.batch([
    db.prepare(`SELECT key, title, artist, COUNT(DISTINCT event_id) AS n FROM (
        SELECT event_id, song_key AS key, title, artist FROM requests WHERE status IN ('played', 'playing') AND event_id <> ?1
        UNION ALL SELECT event_id, item_key AS key, title, artist FROM must_play WHERE played_at > 0 AND in_library = 1 AND event_id <> ?1)
      GROUP BY key HAVING n >= ?2 ORDER BY n DESC, title LIMIT 60`).bind(ev.id, IDEA_MIN_EVENTS),
    db.prepare(`SELECT id, plan_notes FROM events WHERE id <> ? AND plan_notes <> ''`).bind(ev.id),
  ]);
  const byMoment = {};
  for (const id of IDEA_MOMENTS) byMoment[id] = new Map();
  for (const e of plans.results) {
    const plan = readPlan(e);
    for (const id of IDEA_MOMENTS) {
      const m = plan.moments[id];
      if (!m || !m.title || m.skip) continue;
      const k = m.in_library && m.key ? m.key : 'f' + groupKey(m.title, m.artist);
      const cur = byMoment[id].get(k) || { key: m.in_library ? m.key : '', title: m.title, artist: m.artist, in_library: m.in_library, events: new Set() };
      cur.events.add(e.id); byMoment[id].set(k, cur);
    }
  }
  const moments = {};
  for (const [id, mp] of Object.entries(byMoment)) {
    const top = [...mp.values()].filter((x) => x.events.size >= IDEA_MIN_EVENTS).sort((x, y) => y.events.size - x.events.size).slice(0, 8)
      .map(({ events, ...x }) => ({ ...x, n: events.size }));
    if (top.length) moments[id] = top;
  }
  return json({ songs: songs.results, moments, min_events: IDEA_MIN_EVENTS });
}

async function djPlan(request, env, ev) {
  if (request.method === 'POST') {
    const b = await readJSON(request);
    const k = b && String(b.itemKey || '');
    if (!b || !(b.remove || typeof b.played === 'boolean') || !ITEM_RE.test(k)) return json({ error: 'Bad item' }, 400);
    const write = b.remove ? env.DB.prepare('DELETE FROM must_play WHERE event_id = ? AND item_key = ?').bind(ev.id, k)
      : env.DB.prepare('UPDATE must_play SET played_at = ? WHERE event_id = ? AND item_key = ?').bind(b.played ? Date.now() : 0, ev.id, k);
    await env.DB.batch([write, bumpRev(env.DB, ev.id)]);
  }
  return json({ ...(await planData(env, ev)), changes: await planChanges(env, ev), plan_edited_at: Number(ev.plan_edited_at || 0), plan_seen_at: Number(ev.plan_seen_at || 0) });
}
// Printable run sheet: moments in order, lists, rules and the guest requests setting, with DJ-only BPM/key.
async function runSheet(env, ev) {
  const d = await planData(env, ev);
  const keys = [...d.moments, ...d.must, ...d.nice].filter((x) => x.in_library && x.key).map((x) => x.key);
  const info = await libInfo(env.DB, [...new Set(keys)]);
  const withInfo = (x) => ({ ...x, info: (x.in_library && info.get(x.key)) || [] });
  return json({ event: djEvent(ev), moments: d.moments.map(withInfo), must: d.must.map(withInfo), nice: d.nice.map(withInfo), dnp: d.dnp, rules: d.rules,
    other: d.other, intros: d.intros, clean: d.clean, guest_requests: d.guest_requests, guest_requests_by: d.guest_requests_by, generated: Date.now() });
}

// ---------- playlists for DJ software (Couple tab → Export) ----------
// M3U8 needs each track's file location: the 6th info field, from a library upload with a Location / Path column
// (scripts/convert-library.mjs keeps relative_path). Relative locations are joined to the booth's "Music folder"
// setting (meta music_root). CSV and plain-text tracklists work without locations.
const EXPORT_LISTS = { moments: 'Moments', must: 'Must Play', nice: 'Nice to Play', all: 'Everything' };
const isAbsPath = (p) => /^([a-zA-Z]:[\\/]|\/|\\\\|~)/.test(p);
function joinPath(root, path) {
  if (!path || isAbsPath(path) || !root) return path;
  const win = root.includes('\\') && !root.includes('/');
  const sep = win ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + path.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep);
}
// The version to load for a song: a clean one on a clean night, then one whose file location is known,
// then the plainest title (pickVersion's rule).
function exportVersion(vs, cleanNight) {
  let pool = vs;
  if (cleanNight) { const c = pool.filter((v) => !isExplicitVersion(v.title)); if (c.length) pool = c; }
  const withPath = pool.filter((v) => pathOf(v.info));
  if (withPath.length) pool = withPath;
  const best = pickVersion(pool);
  return pool.find((v) => (v.base || baseTitle(v.title)) === best.title && v.artist === best.artist) || pool[0];
}
async function playlistItems(env, ev, list) {
  const d = await planData(env, ev);
  const rows = [];
  if (list === 'moments' || list === 'all') for (const m of d.moments) if (m.title && !m.skip) rows.push({ section: 'Moments', moment: m.label, time: m.time, ...m });
  if (list === 'must' || list === 'all') for (const m of d.must) rows.push({ section: 'Must Play', ...m });
  if (list === 'nice' || list === 'all') for (const m of d.nice) rows.push({ section: 'Nice to Play', ...m });
  const meta = await getMeta(env.DB);
  const t = libTable(meta);
  const keys = [...new Set(rows.filter((r) => r.in_library && r.key).map((r) => r.key))];
  const vs = new Map();
  if (t && libGrouped(meta) && keys.length) {
    const { results } = await env.DB.prepare(`SELECT gkey, title, artist, base${meta.library_info === '1' ? ', info' : ''} FROM ${t} WHERE gkey IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(keys)).all();
    for (const r of results) { if (!vs.has(r.gkey)) vs.set(r.gkey, []); vs.get(r.gkey).push(r); }
  }
  const root = meta.music_root || '';
  return { d, items: rows.map((r) => {
    const v = r.in_library && vs.get(r.key) ? exportVersion(vs.get(r.key), !!ev.clean_only) : null;
    const info = (v && v.info) || '';
    const f = info.split('|');
    return { ...r, file: v ? v.title : '', path: joinPath(root, pathOf(info)), seconds: secondsOf(info), bpm: f[0] || '', mkey: f[1] || '' };
  }) };
}
async function exportPlaylist(request, env, ev) {
  const q = new URL(request.url).searchParams;
  const list = EXPORT_LISTS[q.get('list')] ? q.get('list') : 'all';
  const format = ['m3u8', 'csv', 'txt'].includes(q.get('format')) ? q.get('format') : 'm3u8';
  const { items } = await playlistItems(env, ev, list);
  const name = `${ev.display_name || ev.name} - ${EXPORT_LISTS[list]}`;
  const base = `${ev.slug}-${list}`;
  const line = (x) => `${x.artist ? `${x.artist} - ` : ''}${x.title}`;
  let body, type, ext = format;
  if (format === 'm3u8') {
    const lines = ['#EXTM3U', `#PLAYLIST:${name}`];
    for (const x of items) {
      // a song the DJ blocked never loads into the DJ software, but stays listed so nothing is dropped silently
      if (x.blocked) lines.push(`# BLOCKED (${x.blocked.label}): ${line(x)}`);
      else if (x.path) lines.push(`#EXTINF:${x.seconds || -1},${line(x)}`, x.path);
      else lines.push(`# NOT FOUND (${x.in_library ? 'no file location in the library upload' : 'not in library'}): ${line(x)}`);
    }
    body = lines.join('\r\n') + '\r\n'; type = 'audio/x-mpegurl; charset=utf-8';
  } else if (format === 'csv') {
    const rows = [['Section', '#', 'Time', 'Moment', 'Title', 'Artist', 'Version', 'BPM', 'Key', 'Note', 'In library', 'File location', 'Blocked']];
    const n = {};
    for (const x of items) {
      n[x.section] = (n[x.section] || 0) + 1;
      rows.push([x.section, n[x.section], clock(x.time || ''), x.moment || '', x.title, x.artist, x.file, x.bpm, x.mkey, x.note || '', x.in_library ? 'yes' : 'no', x.path, x.blocked ? x.blocked.label : '']);
    }
    body = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'; type = 'text/csv; charset=utf-8';
  } else {
    const out = [name, ''];
    let sec = '';
    for (const x of items) {
      if (x.section !== sec) { if (sec) out.push(''); sec = x.section; out.push(sec.toUpperCase()); }
      out.push(`${x.moment ? `${x.time ? clock(x.time) + ' ' : ''}${x.moment}: ` : ''}${line(x)}${x.in_library ? '' : ' (not in library)'}${x.blocked ? ` (BLOCKED: ${x.blocked.label})` : ''}`);
    }
    body = out.join('\r\n') + '\r\n'; type = 'text/plain; charset=utf-8';
  }
  return new Response(body, { headers: { 'content-type': type, 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${base}.${ext}"`,
    'x-found': String(items.filter((x) => x.path && !x.blocked).length), 'x-total': String(items.length) } });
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
  const rows = [['Title', 'Artist', 'Votes', 'Requested by', 'Upvoted by', 'Status', 'Notes', 'First requested (Central)', 'Status changed (Central)']];
  for (const r of data.requests) {
    rows.push([r.title, r.artist, r.votes, r.by, r.voters.map((n) => n || '(no name)').join(', '), r.status,
      r.notes.map((n) => (n.name ? `${n.name}: ` : '') + n.note).join(' | '), fmtTime(r.created_at), r.status === 'queue' ? '' : fmtTime(r.updated_at)]);
  }
  const ASKED = { new: 'asked (not in library)', ok: 'will play (not in library)', played: 'played (not in library)', no: 'passed (not in library)' };
  for (const a of data.asks || []) {
    rows.push([a.title, a.artist, a.count, a.by, a.voters.map((n) => n || '(no name)').join(', '), ASKED[a.status] || a.status,
      a.notes.map((n) => (n.name ? `${n.name}: ` : '') + n.note).join(' | '), fmtTime(a.created_at), a.status === 'new' ? '' : fmtTime(a.updated_at)]);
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
  return { count: Number(m.library_count || 0), groups: Number(m.library_groups || 0), grouped: libGrouped(m) || !libTable(m),
    updated: Number(m.library_updated || 0), source: m.library_source || '', version: m.library_version, music_root: m.music_root || '',
    paths: Number(m.library_paths || 0), email: !!(env.EMAIL && env.MAIL_TO) };
}
async function libraryBegin(env) {
  const db = env.DB;
  const meta = await getMeta(db);
  const current = libTable(meta);
  // Drop abandoned uploads (never committed).
  const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'songs_[0-9]*'`).all();
  for (const r of results) if (r.name !== current && LIB_TABLE_RE.test(r.name)) await db.prepare(`DROP TABLE ${r.name}`).run();
  const table = `songs_${Date.now()}`;
  await db.prepare(LIB_CREATE(table)).run();
  return json({ ok: true, uploadId: table });
}
async function libraryChunk(request, env) {
  const b = await readJSON(request);
  if (!b || !LIB_TABLE_RE.test(String(b.uploadId)) || !Array.isArray(b.songs)) return json({ error: 'Bad chunk' }, 400);
  // The DJ booth sends 2,000 songs per chunk (~60 ms of CPU, fine on Workers Paid). A typical row is ~100
  // bytes of JSON, so a full chunk's single parameter is a few hundred KB, far under D1's 2 MB value limit.
  if (b.songs.length > LIB_CHUNK_MAX) return json({ error: `Max ${LIB_CHUNK_MAX} songs per chunk` }, 413);
  const exists = await env.DB.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).bind(b.uploadId).first();
  if (!exists) return json({ error: 'Upload not found — start again' }, 404);
  const rows = [];
  for (const s of b.songs) {
    const title = clean(Array.isArray(s) ? s[0] : s.title).slice(0, 300);
    const artist = clean(Array.isArray(s) ? s[1] : s.artist).slice(0, 300);
    if (!title) continue;
    rows.push(libRow(title, artist, cleanInfo(Array.isArray(s) ? s[2] : s.info))); // keys computed server-side
  }
  const r = await insertLibRows(env.DB, b.uploadId, rows);
  return json({ ok: true, received: b.songs.length, inserted: r.meta.changes, rowsWritten: r.meta.rows_written });
}
// One statement per chunk: the rows travel as a single JSON parameter (D1 allows 100 bound params/statement).
function insertLibRows(db, table, rows) {
  return db.prepare(`INSERT OR IGNORE INTO ${table} (gkey, key, title, artist, base, info)
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]'), coalesce(json_extract(value, '$[5]'), '') FROM json_each(?)`)
    .bind(JSON.stringify(rows)).run();
}
async function switchLibrary(db, table, source) {
  const meta = await getMeta(db);
  const old = libTable(meta);
  const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
  const { g } = await db.prepare(`SELECT COUNT(DISTINCT gkey) AS g FROM ${table}`).first();
  // Tracks with a file location (6th info field), for the booth's "playlist exports can find N files" line.
  const { lp } = await db.prepare(`SELECT COUNT(*) AS lp FROM ${table} WHERE info LIKE '%|%|%|%|%|_%'`).first().catch(() => ({ lp: 0 }));
  const now = Date.now();
  await setMeta(db, { library_table: table, library_version: String(now), library_count: String(n), library_groups: String(g),
    library_updated: String(now), library_source: source, library_schema: '2', library_info: '1', library_paths: String(lp || 0) });
  if (old && old !== table) await db.prepare(`DROP TABLE IF EXISTS ${old}`).run();
  return { count: n, groups: g, updated: now, version: String(now) };
}
// Move requests / votes / Do Not Play / Must Play rows onto group keys. Idempotent: rows already on
// their group key are untouched, and versions that collapse into one song are merged (votes are
// recounted; a phone that voted for two versions keeps one vote).
async function regroupEventData(db) {
  const [reqs, dnps, musts] = await db.batch([
    db.prepare(`SELECT DISTINCT song_key AS k, title, artist FROM requests`),
    db.prepare(`SELECT DISTINCT song_key AS k, title, artist FROM do_not_play`),
    db.prepare(`SELECT DISTINCT item_key AS k, title, artist, in_library FROM must_play`),
  ]);
  const map = (rows) => {
    const m = new Map();
    for (const r of rows.results) {
      const g = (r.in_library === 0 ? 'f' : '') + groupKey(r.title, r.artist); // free-text items keep their 'f' prefix
      if (g !== r.k) m.set(r.k, [r.k, g]);
    }
    return [...m.values()];
  };
  const R = map(reqs), D = map(dnps), M = map(musts);
  const stmts = [];
  if (R.length) {
    const j = JSON.stringify(R);
    stmts.push(
      db.prepare(`INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at)
        SELECT r.event_id, json_extract(j.value, '$[1]'), r.title, r.artist, r.status, r.votes, r.created_at, r.updated_at
        FROM requests r JOIN json_each(?1) j ON r.song_key = json_extract(j.value, '$[0]') WHERE true
        ON CONFLICT(event_id, song_key) DO UPDATE SET created_at = min(requests.created_at, excluded.created_at), votes = requests.votes + excluded.votes`).bind(j),
      db.prepare(`INSERT OR IGNORE INTO votes (event_id, song_key, device, ip, note, created_at, name)
        SELECT v.event_id, json_extract(j.value, '$[1]'), v.device, v.ip, v.note, v.created_at, v.name
        FROM votes v JOIN json_each(?1) j ON v.song_key = json_extract(j.value, '$[0]')`).bind(j),
      db.prepare(`DELETE FROM votes WHERE song_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`).bind(j),
      db.prepare(`DELETE FROM requests WHERE song_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`).bind(j),
      // Recounted from votes (a phone that voted for two versions keeps one vote), except in an event whose votes the
      // daily cron deleted a year after it was archived: there the counts carried over above are all there is.
      db.prepare(`UPDATE requests SET votes = (SELECT COUNT(*) FROM votes v WHERE v.event_id = requests.event_id AND v.song_key = requests.song_key)
        WHERE song_key IN (SELECT json_extract(value, '$[1]') FROM json_each(?1)) AND EXISTS (SELECT 1 FROM votes v WHERE v.event_id = requests.event_id)`).bind(j));
  }
  if (D.length) {
    const j = JSON.stringify(D);
    stmts.push(
      db.prepare(`INSERT OR IGNORE INTO do_not_play (event_id, song_key, title, artist, created_at, source)
        SELECT d.event_id, json_extract(j.value, '$[1]'), d.title, d.artist, d.created_at, d.source
        FROM do_not_play d JOIN json_each(?1) j ON d.song_key = json_extract(j.value, '$[0]')`).bind(j),
      db.prepare(`DELETE FROM do_not_play WHERE song_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`).bind(j));
  }
  if (M.length) {
    const j = JSON.stringify(M);
    stmts.push(
      db.prepare(`INSERT OR IGNORE INTO must_play (event_id, item_key, title, artist, in_library, note, source, created_at, list, played_at)
        SELECT m.event_id, json_extract(j.value, '$[1]'), m.title, m.artist, m.in_library, m.note, m.source, m.created_at, m.list, m.played_at
        FROM must_play m JOIN json_each(?1) j ON m.item_key = json_extract(j.value, '$[0]')`).bind(j),
      db.prepare(`DELETE FROM must_play WHERE item_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`).bind(j));
  }
  if (stmts.length) await db.batch(stmts); // one transaction
  return { requests: R.length, dnp: D.length, must: M.length };
}
// Songs the couple typed in ("not in library yet", key 'f' + group key) that the library now has become
// library items, so they get BPM/key and lose the tag, and a later note edit (sent as title + artist,
// which resolves to the library key) updates the song instead of adding a second copy. Lists + moments.
async function promoteTypedSongs(db) {
  const meta = await getMeta(db);
  const t = libTable(meta);
  if (!t || !libGrouped(meta)) return 0;
  const [musts, evs] = await db.batch([
    db.prepare('SELECT DISTINCT item_key AS k, title, artist FROM must_play WHERE in_library = 0'),
    db.prepare(`SELECT id, plan_notes FROM events WHERE plan_notes LIKE '%"in_library":0%'`),
  ]);
  const plans = evs.results.map((e) => ({ id: e.id, plan: readPlan(e) }));
  const want = new Set(musts.results.map((r) => groupKey(r.title, r.artist)));
  for (const { plan } of plans) for (const m of Object.values(plan.moments)) if (m.title && !m.in_library) want.add(groupKey(m.title, m.artist));
  if (!want.size) return 0;
  const have = new Set((await db.prepare(`SELECT DISTINCT gkey FROM ${t} WHERE gkey IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...want])).all()).results.map((r) => r.gkey));
  if (!have.size) return 0;
  const stmts = [];
  const M = musts.results.map((r) => [r.k, groupKey(r.title, r.artist)]).filter(([, g]) => have.has(g));
  if (M.length) {
    const j = JSON.stringify(M);
    // Already on a list under its library key: the typed copy is dropped.
    stmts.push(
      db.prepare(`INSERT OR IGNORE INTO must_play (event_id, item_key, title, artist, in_library, note, source, created_at, list, played_at)
        SELECT m.event_id, json_extract(j.value, '$[1]'), m.title, m.artist, 1, m.note, m.source, m.created_at, m.list, m.played_at
        FROM must_play m JOIN json_each(?1) j ON m.item_key = json_extract(j.value, '$[0]')`).bind(j),
      db.prepare(`DELETE FROM must_play WHERE item_key IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`).bind(j));
  }
  let n = M.length;
  for (const { id, plan } of plans) {
    let changed = false;
    for (const m of Object.values(plan.moments)) {
      const g = m.title && !m.in_library ? groupKey(m.title, m.artist) : '';
      if (g && have.has(g)) { Object.assign(m, { key: g, in_library: 1 }); changed = true; n++; }
    }
    if (changed) stmts.push(db.prepare('UPDATE events SET plan_notes = ? WHERE id = ?').bind(planJSON(plan), id));
  }
  if (stmts.length) await db.batch(stmts);
  return n;
}
// One-time upgrade (and safe re-run): copy a pre-grouping library table into a schema-2 table with
// group keys, switch to it, and move event data onto group keys. Costs one row write per song.
async function libraryRegroup(env) {
  const db = env.DB;
  const meta = await getMeta(db);
  const t = libTable(meta);
  let lib = null;
  if (t && !libGrouped(meta)) {
    const rows = (await db.prepare(`SELECT title, artist FROM ${t}`).all()).results;
    // In-place conversion runs in one request; very large old libraries should be re-uploaded instead.
    if (rows.length > REGROUP_INPLACE_MAX) return json({ error: `Your library has ${rows.length.toLocaleString()} songs. Re-upload it in the Library tab to group versions (same file is fine).` }, 409);
    const table = `songs_${Date.now()}`;
    await db.prepare(LIB_CREATE(table)).run();
    const out = rows.map((r) => libRow(r.title, r.artist));
    for (let i = 0; i < out.length; i += 1000) await insertLibRows(db, table, out.slice(i, i + 1000));
    lib = await switchLibrary(db, table, meta.library_source || 'upload');
  }
  const moved = await regroupEventData(db);
  moved.typed = await promoteTypedSongs(db);
  await bumpAllRevs(db).run();
  return json({ ok: true, converted: !!lib, library: lib || await libraryStatus(env), moved });
}
async function versionsFor(env, gkey) {
  const db = env.DB;
  const vs = await groupVersions(db, await getMeta(db), gkey);
  return json({ key: gkey, versions: vs.map((v) => ({ title: v.title, artist: v.artist })) });
}
async function libraryCommit(request, env) {
  const b = await readJSON(request);
  if (!b || !LIB_TABLE_RE.test(String(b.uploadId))) return json({ error: 'Bad upload id' }, 400);
  const db = env.DB;
  const exists = await db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).bind(b.uploadId).first();
  if (!exists) return json({ error: 'Upload not found' }, 404);
  const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM ${b.uploadId}`).first();
  if (!n) return json({ error: 'No songs were uploaded' }, 400);
  const source = clean(b.source || 'upload').slice(0, 40) || 'upload';
  const lib = await switchLibrary(db, b.uploadId, source);
  await db.prepare('DROP TABLE IF EXISTS songs').run(); // v1 legacy table
  const moved = await regroupEventData(db);
  moved.typed = await promoteTypedSongs(db);
  const rules = await refreshRuleKeys(env, request.url);
  await bumpAllRevs(db).run(); // track info, grouped keys and rule matches may all have changed
  return json({ ok: true, ...lib, source, moved, rules });
}

// ---------- pages ----------
// Every page: scripts only from this site (no inline script, so injected markup can't run code), no framing
// (stops clickjacking of the DJ booth and planning page), HTTPS only. Inline styles are used throughout.
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
const PAGE_HEADERS = { 'content-security-policy': CSP, 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=31536000',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()', 'referrer-policy': 'strict-origin-when-cross-origin' };
const binCache = new Map();
function assetBody(name, a) {
  if (!a.b64) return a.body;
  if (!binCache.has(name)) binCache.set(name, Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0)));
  return binCache.get(name);
}
function serveAsset(name, extraHeaders = {}) {
  if (!Object.hasOwn(ASSETS, name)) return null; // not ASSETS[name]: "/constructor" or "/__proto__" would hit Object.prototype
  const a = ASSETS[name];
  const cc = name.endsWith('.html') || name.endsWith('sw.js') || name.endsWith('.webmanifest') ? 'no-cache' : name.startsWith('icons/') ? 'public, max-age=86400' : 'public, max-age=300';
  const sec = name.endsWith('.html') ? PAGE_HEADERS : {};
  return new Response(assetBody(name, a), { headers: { 'content-type': a.type, 'cache-control': cc, 'x-content-type-options': 'nosniff', ...sec, ...extraHeaders } });
}
const NO_EVENT_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Song Requests</title><link rel="stylesheet" href="/app.css"></head>
<body><div class="wrap"><header class="hero"><div class="ball">🪩</div><h1>Song Requests</h1><p class="sub">There's no event running right now.<br>If you're at a party, scan the QR code on your table to request songs.</p></header></div></body></html>`;

// All routes. Called as `return await route(...)` from fetch, so a failing async route lands in fetch's catch
// (a bare `return promise` inside try/catch would skip it and send Cloudflare's raw exception page).
async function route(request, env, ctx, url, p, m) {
    // ----- public pages -----
    if (m === 'GET' || m === 'HEAD') {
      if (p === '/') {
        const ev = await activeEvent(env.DB);
        if (ev) return Response.redirect(new URL(`/e/${ev.slug}`, url).toString(), 302);
        return new Response(NO_EVENT_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...PAGE_HEADERS } });
      }
      let mm;
      if ((mm = p.match(/^\/e\/([a-z0-9-]+)$/))) return serveAsset('index.html');
      if ((mm = p.match(/^\/e\/([a-z0-9-]+)\/card$/))) return serveAsset('card.html');
      if ((mm = p.match(/^\/e\/([a-z0-9-]+)\/screen$/))) return serveAsset('screen.html');
      if ((mm = p.match(/^\/p\/([a-f0-9]{32})$/))) return serveAsset('plan.html', { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
      if (p === '/card') return serveAsset('card.html');
      if (p === '/dj') return serveAsset('dj.html', { 'x-robots-tag': 'noindex' });
      if (p === '/dj/run') return serveAsset('run.html', { 'x-robots-tag': 'noindex' });
    }

    // ----- public API -----
    if (p === '/api/library' && m === 'GET') return library(request, env, ctx);
    if (p === '/api/active' && m === 'GET') {
      const ev = await activeEvent(env.DB);
      return ev ? json({ event: publicEvent(ev) }) : json({ error: 'No active event' }, 404);
    }
    let mm;
    if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)$/)) && m === 'GET') return guestEvent(request, env, ctx, mm[1]);
    if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)\/vote$/)) && m === 'POST') return vote(request, env, ctx, mm[1]);
    if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)\/blocked$/)) && m === 'GET') return guestBlocked(request, env, ctx, mm[1]);
    if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)\/live$/)) && m === 'GET') return liveConnect(request, env, url, mm[1]);
    if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)\/ask$/)) && m === 'POST') return guestAsk(request, env, ctx, mm[1]);
    if ((mm = p.match(/^\/api\/e\/([a-z0-9-]+)\/asks$/)) && m === 'GET') return guestAsks(request, env, mm[1]);
    if (p === '/api/explicit' && m === 'GET') return explicitKeys(request, env, ctx);
    if ((mm = p.match(/^\/api\/plan\/([^/]+)(\/[a-z]+)?$/))) {
      if (!PLAN_RE.test(mm[1])) return json({ error: 'This planning link is not valid.' }, 404);
      const ev = await env.DB.prepare('SELECT * FROM events WHERE plan_token = ?').bind(mm[1]).first();
      if (!ev) return json({ error: 'This planning link is not valid (it may have been replaced by your DJ).' }, 404);
      const sub = mm[2] || '';
      if (sub === '' && m === 'GET') {
        // "Couple last opened" for the booth, written at most every 10 minutes (no rev bump: nothing guests see).
        const now = Date.now();
        if (now - Number(ev.plan_seen_at || 0) > 600_000) ctx.waitUntil(env.DB.prepare('UPDATE events SET plan_seen_at = ? WHERE id = ?').bind(now, ev.id).run().catch(() => {}));
        return planGet(env, ev);
      }
      if (sub === '/rules' && m === 'GET') return rulesWithKeys(env, ev);
      if (sub === '/genres' && m === 'GET') return json(await genresPayload(env, request.url));
      if (sub === '/ideas' && m === 'GET') return planIdeas(env, ev);
      if (m === 'POST' && ev.status !== 'active') return json({ error: 'This event is archived, so the lists are read-only.' }, 410);
      if (m === 'POST' && planLocked(ev)) return json({ error: `Planning closed on ${fmtDay(ev.plan_lock)}. Ask your DJ for any last changes.`, locked: true }, 423);
      const write = m !== 'POST' ? null
        : sub === '/must' ? planMust : sub === '/dnp' ? planDnp : sub === '/notes' ? planNotes : sub === '/moment' ? planMoment : sub === '/settings' ? planSettings
        : sub === '/timeline' ? planTimeline : sub === '/intros' ? planIntros : null;
      if (!write) return json({ error: 'Not found' }, 404);
      const before = await planBody(env, ev);
      const res = await write(request, env, ev);
      if (res.status < 300) {
        try { await logPlanChanges(env, ev, before, await res.clone().json()); } catch (err) { console.error('plan log', err); }
        notifyLive(env, ctx, ev.id);
      }
      return res;
    }

    // ----- DJ API -----
    if (p === '/api/dj/login' && m === 'POST') {
      if (!env.DJ_PASSWORD) return json({ error: 'DJ password is not configured on the server.' }, 503);
      if (env.LOGIN_LIMIT) {
        // A limiter that fails lets the login through rather than locking the DJ out (the password check still runs).
        let success = true;
        try { ({ success } = await env.LOGIN_LIMIT.limit({ key: ipNet(request.headers.get('cf-connecting-ip')) || 'unknown' })); } catch (err) { console.error('login limit', err); }
        if (success === false) return json({ error: 'Too many login attempts. Wait a minute and try again.' }, 429, { 'retry-after': '60' });
      }
      const body = (await readJSON(request)) || {};
      const ok = safeEqual(await hmacHex('cmp', String(body.password || '')), await hmacHex('cmp', env.DJ_PASSWORD));
      if (!ok) return json({ error: 'Wrong password' }, 401);
      return json({ token: await djToken(env, await djEpoch(env)) });
    }
    if (p.startsWith('/api/dj/')) {
      const auth = await requireDJ(request, env);
      if (auth.denied) return auth.denied;
      const res = await djApi(request, env, ctx, p, m);
      if (auth.renew && res.status < 400) res.headers.set('x-dj-token', auth.renew);
      return res;
    }
    if (p.startsWith('/api/')) return json({ error: 'Not found' }, 404);

    if (m === 'GET' || m === 'HEAD') {
      const res = serveAsset(p.replace(/^\//, ''));
      if (res && !p.endsWith('.html')) return res;
    }
    return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const m = request.method;
    try {
      return await route(request, env, ctx, url, p, m);
    } catch (err) {
      console.error(err);
      await recordError(env, `${m} ${p}`, err); // never throws
      return json({ error: 'Server error' }, 500);
    }
  },
  // Daily cron (wrangler.toml [triggers]): close events that are over, and drop guest data that's no longer needed.
  async scheduled(controller, env, ctx) {
    const now = Number(controller && controller.scheduledTime) || Date.now();
    ctx.waitUntil(autoArchive(env, now).then(() => forgetGuests(env, now)).catch((err) => { console.error(err); return recordError(env, 'daily cron', err); })
      .then(() => planDigest(env)).catch((err) => { console.error(err); return recordError(env, 'planning email', err); }));
  },
};

// Events dated 2+ days ago are archived, so an old table card's QR code stops taking requests. An event
// the DJ restored or edited in the last 2 days is left alone (restoring an old event keeps it open).
// Votes of events archived over a year ago (VOTE_KEEP_DAYS) are deleted: one row per phone per song is the bulk of
// the database, and an old event's requests keep their vote counts. One batch, so one transaction.
async function autoArchive(env, now = Date.now()) {
  const db = env.DB;
  const [archived, , dropped] = await db.batch([
    db.prepare(`UPDATE events SET status = 'archived', archived_at = ?3, rev = rev + 1 WHERE status = 'active' AND event_date < ?1 AND updated_at < ?2`)
      .bind(todayISO(-2, now), now - 2 * 86400000, now),
    // a wrap-up can't be undone once its event is archived: forget it
    db.prepare(`DELETE FROM meta WHERE key LIKE 'wrap:%' AND CAST(substr(key, 6) AS INTEGER) IN (SELECT id FROM events WHERE status = 'archived')`),
    db.prepare(`DELETE FROM votes WHERE event_id IN (SELECT id FROM events WHERE status = 'archived' AND archived_at > 0 AND archived_at < ?)`)
      .bind(now - VOTE_KEEP_DAYS * 86400000),
  ]);
  if (archived.meta.changes) console.log(`auto-archived ${archived.meta.changes} event(s)`);
  if (dropped.meta.changes) console.log(`retention: deleted ${dropped.meta.changes} vote(s) of events archived over a year ago`);
}

// Server errors are counted in meta (err_count, err_first_at, err_last_at, err_last) and shown to the DJ in the
// booth until dismissed, so a broken night doesn't go unnoticed. Errors Cloudflare stops before the Worker's
// code (e.g. a limit exceeded) aren't counted here; Workers Logs has those.
async function recordError(env, where, err) {
  try {
    const now = String(Date.now());
    const msg = `${where}: ${String((err && err.message) || err)}`.replace(/[\u0000-\u001f]/g, ' ').slice(0, 300);
    const db = env.DB;
    await db.batch([
      db.prepare(`INSERT INTO meta (key, value) VALUES ('err_count', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`),
      db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('err_first_at', ?)`).bind(now),
      db.prepare(`INSERT INTO meta (key, value) VALUES ('err_last_at', ?1), ('err_last', ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(now, msg),
    ]);
  } catch {} // the database itself may be what failed
}
async function serverErrors(env) {
  const { results } = await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN ('err_count', 'err_first_at', 'err_last_at', 'err_last')`).all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  return m.err_count ? { count: Number(m.err_count), first_at: Number(m.err_first_at || 0), last_at: Number(m.err_last_at || 0), last: m.err_last || '' } : null;
}

// ---------- daily planning email to the DJ ----------
// Once a day (with the cron): what each couple changed since the last email, plus deadline reminders 7, 3 and 1
// days before the planning deadline, on the last day, and the day after it closes. Sent from MAIL_FROM to
// MAIL_TO through Email Routing (the EMAIL send_email binding in wrangler.toml); skipped when either is missing.
const REMIND_DAYS = { 7: 'closes in 7 days', 3: 'closes in 3 days', 1: 'closes tomorrow', 0: 'closes today (last day)', '-1': 'closed yesterday' };
async function sendMail(env, subject, text, html) {
  await env.EMAIL.send({ to: env.MAIL_TO, from: { email: env.MAIL_FROM || 'djbooth@loonharbor.com', name: 'DJ Booth' }, subject, text, html });
}
const ctStamp = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
function digestMail(env, sections) {
  const booth = `${env.APP_URL || ''}/dj`;
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const names = sections.map((x) => x.ev.display_name || x.ev.name);
  const subject = sections.length === 1 ? `Planning: ${names[0]}${sections[0].changes.length ? ` (${sections[0].changes.length} change${sections[0].changes.length === 1 ? '' : 's'})` : ''}` : `Planning updates: ${names.join(', ')}`;
  const text = [], html = [];
  for (const { ev, changes, reminder } of sections) {
    const head = `${ev.display_name || ev.name} · ${fmtDay(ev.event_date)}`;
    text.push(head, '='.repeat(head.length));
    html.push(`<h2 style="margin:18px 0 4px;font-size:18px">${esc(head)}</h2>`);
    if (reminder) { text.push(`⏰ Planning ${reminder} (${fmtDay(ev.plan_lock)}).`); html.push(`<p style="margin:4px 0;font-weight:700">⏰ Planning ${esc(reminder)} (${esc(fmtDay(ev.plan_lock))}).</p>`); }
    if (changes.length) {
      text.push(...changes.map((c) => `- ${c.line}  (${ctStamp(c.at)})`));
      html.push(`<ul style="margin:6px 0;padding-left:20px">${changes.map((c) => `<li>${esc(c.line)} <span style="color:#777;font-size:12px">${esc(ctStamp(c.at))}</span></li>`).join('')}</ul>`);
    }
    if (changes.length >= 80) { text.push('…more in the DJ booth.'); html.push('<p>…more in the DJ booth.</p>'); }
    text.push('');
  }
  text.push(`DJ booth: ${booth}`);
  html.push(`<p style="margin-top:18px"><a href="${esc(booth)}">Open the DJ booth</a> (Couple tab)</p>`);
  return { subject, text: text.join('\n'), html: `<div style="font:15px/1.5 system-ui,-apple-system,sans-serif;color:#16121f">${html.join('')}</div>` };
}
async function planDigest(env, { force = false } = {}) {
  if (!env.EMAIL || !env.MAIL_TO) return { sent: false, why: 'email not set up' };
  const db = env.DB;
  const today = todayISO();
  if (!force && (await getMeta(db)).digest_day === today) return { sent: false, why: 'already sent today' };
  const { results: evs } = await db.prepare(`SELECT * FROM events WHERE status = 'active' AND (plan_edited_at > plan_mailed_at OR (plan_lock >= ? AND plan_lock <= ?)) ORDER BY event_date`)
    .bind(todayISO(-1), todayISO(7)).all();
  const sections = [];
  for (const ev of evs) {
    const changes = ev.plan_edited_at > ev.plan_mailed_at
      ? (await db.prepare('SELECT at, line FROM plan_changes WHERE event_id = ? AND at > ? ORDER BY at ASC LIMIT 80').bind(ev.id, ev.plan_mailed_at).all()).results : [];
    const days = ev.plan_lock ? Math.round((Date.parse(ev.plan_lock + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : null;
    const reminder = days !== null ? REMIND_DAYS[days] || '' : '';
    if (changes.length || reminder) sections.push({ ev, changes, reminder });
  }
  if (!sections.length) return { sent: false, why: 'nothing new' };
  const m = digestMail(env, sections);
  await sendMail(env, m.subject, m.text, m.html);
  await db.batch([
    ...sections.filter((x) => x.changes.length).map((x) => db.prepare('UPDATE events SET plan_mailed_at = ? WHERE id = ?').bind(Number(x.ev.plan_edited_at), x.ev.id)),
    db.prepare(`INSERT INTO meta (key, value) VALUES ('digest_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(today),
  ]);
  return { sent: true, events: sections.length };
}

// Guest data retention. IP addresses only serve the spam limits (10-minute window), so they're cleared after
// IP_KEEP_DAYS. Guest names and notes are cleared GUEST_KEEP_DAYS after the event date; the requests, vote
// counts and played history stay. The phone's random device id is kept (it isn't personal, and it stops a
// phone voting twice).
const IP_KEEP_DAYS = 30;
const GUEST_KEEP_DAYS = 365;
async function forgetGuests(env, now = Date.now()) {
  const db = env.DB;
  const ipCut = now - IP_KEEP_DAYS * 86400000, old = todayISO(-GUEST_KEEP_DAYS, now);
  const oldEvents = 'event_id IN (SELECT id FROM events WHERE event_date < ?)';
  // The same rules for votes, for songs asked for that aren't in the library (song_asks) and for the blocked list.
  const [ips, askIps, names, askNames, blockedNames] = await db.batch([
    db.prepare(`UPDATE votes SET ip = '' WHERE ip <> '' AND created_at < ?`).bind(ipCut),
    db.prepare(`UPDATE song_asks SET ip = '' WHERE ip <> '' AND created_at < ?`).bind(ipCut),
    db.prepare(`UPDATE votes SET name = '', note = '' WHERE (name <> '' OR note <> '') AND ${oldEvents}`).bind(old),
    db.prepare(`UPDATE song_asks SET name = '', note = '' WHERE (name <> '' OR note <> '') AND ${oldEvents}`).bind(old),
    db.prepare(`UPDATE blocked_devices SET name = '' WHERE name <> '' AND ${oldEvents}`).bind(old),
  ]);
  const nIps = ips.meta.changes + askIps.meta.changes, nNames = names.meta.changes + askNames.meta.changes + blockedNames.meta.changes;
  if (nIps || nNames) console.log(`retention: cleared ${nIps} IP(s), ${nNames} guest name/note row(s)`);
}

async function djApi(request, env, ctx, p, m) {
  let mm;
  if (p === '/api/dj/logout-all' && m === 'POST') {
    await setMeta(env.DB, { dj_epoch: Date.now() });
    return json({ ok: true });
  }
  if (p === '/api/dj/events' && m === 'GET') return json({ ...(await djEvents(env)), errors: await serverErrors(env) });
  if (p === '/api/dj/errors/clear' && m === 'POST') {
    await env.DB.prepare(`DELETE FROM meta WHERE key IN ('err_count', 'err_first_at', 'err_last_at', 'err_last')`).run();
    return json({ ok: true });
  }
  if (p === '/api/dj/events' && m === 'POST') return createEvent(request, env);
  if (p === '/api/dj/library' && m === 'GET') return json(await libraryStatus(env));
  if (p === '/api/dj/email-test' && m === 'POST') {
    if (!env.EMAIL || !env.MAIL_TO) return json({ error: 'Email is not set up (EMAIL binding and MAIL_TO in wrangler.toml).' }, 501);
    // Sends whatever the next daily email would say right now (without marking it sent), or a short test note.
    const db = env.DB;
    const { results: evs } = await db.prepare(`SELECT * FROM events WHERE status = 'active' AND plan_edited_at > plan_mailed_at ORDER BY event_date`).all();
    const sections = [];
    for (const ev of evs) sections.push({ ev, reminder: '', changes: (await db.prepare('SELECT at, line FROM plan_changes WHERE event_id = ? AND at > ? ORDER BY at ASC LIMIT 80').bind(ev.id, ev.plan_mailed_at).all()).results });
    const mail = sections.length ? digestMail(env, sections) : { subject: 'DJ Booth test email', text: `Planning emails work. Nothing new from couples since the last daily email.\n\n${env.APP_URL || ''}/dj`, html: `<p>Planning emails work. Nothing new from couples since the last daily email.</p><p><a href="${env.APP_URL || ''}/dj">Open the DJ booth</a></p>` };
    try { await sendMail(env, '[Test] ' + mail.subject, mail.text, mail.html); } catch (err) { console.error('email test', err); return json({ error: `Email failed: ${err.message}` }, 502); }
    return json({ ok: true, to: env.MAIL_TO, events: sections.length });
  }
  if (p === '/api/dj/settings' && m === 'GET') {
    const meta = await getMeta(env.DB);
    return json({ music_root: meta.music_root || '', plan_defaults: readDefaults(meta), moments: MOMENTS.map((x) => ({ id: x.id, label: x.label })) });
  }
  if (p === '/api/dj/settings' && m === 'POST') {
    // music_root: folder that relative file locations are joined to in playlist exports, e.g. /Users/me/Music or D:\\Music.
    // plan_defaults: { hidden: [moment ids], custom: [labels] } for new events' timelines.
    const b = await readJSON(request);
    if (!b || (typeof b.music_root !== 'string' && !b.plan_defaults)) return json({ error: 'Bad settings' }, 400);
    const out = {};
    if (typeof b.music_root === 'string') out.music_root = b.music_root.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 300);
    if (b.plan_defaults && typeof b.plan_defaults === 'object') {
      const d = readDefaults({ plan_defaults: JSON.stringify(b.plan_defaults) });
      out.plan_defaults = JSON.stringify(d);
    }
    await setMeta(env.DB, out);
    const meta = await getMeta(env.DB);
    return json({ ok: true, music_root: meta.music_root || '', plan_defaults: readDefaults(meta) });
  }
  if (p === '/api/dj/library/begin' && m === 'POST') return libraryBegin(env);
  if (p === '/api/dj/library/chunk' && m === 'POST') return libraryChunk(request, env);
  if ((p === '/api/dj/library/commit' || p === '/api/dj/library/regroup') && m === 'POST') {
    const res = p.endsWith('/commit') ? await libraryCommit(request, env) : await libraryRegroup(env);
    if (res.status < 300) notifyAllLive(env, ctx);
    return res;
  }
  if (p === '/api/dj/genres' && m === 'GET') return json(await genresPayload(env, request.url));
  const vm = p.match(/^\/api\/dj\/versions\/([0-9a-z]{1,13})$/);
  if (vm && m === 'GET') return versionsFor(env, vm[1]);
  if ((mm = p.match(/^\/api\/dj\/events\/(\d+)(\/[a-z.-]+)?$/))) {
    const ev = await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(Number(mm[1])).first();
    if (!ev) return json({ error: 'Event not found' }, 404);
    const sub = mm[2] || '';
    if (m !== 'GET' && m !== 'HEAD') {
      // Every DJ write to an event (edit, actions, added requests, Do Not Play, plan, plan link) nudges its live sockets.
      const res = await djEventWrite(request, env, ev, sub, m);
      if (res.status < 300) notifyLive(env, ctx, ev.id);
      return res;
    }
    if (sub === '/requests' && m === 'GET') {
      // DJ booth poll: ?rev=<last seen>. The event row was just read (one cheap query), so an
      // unchanged event costs no further reads.
      const since = sinceRev(request.url);
      if (since !== null && Number(ev.rev || 0) === since) return unchanged(since);
      return json(await djRequests(env, ev));
    }
    if (sub === '/dnp' && m === 'GET') return dnpList(env, ev);
    if (sub === '/export.csv' && m === 'GET') return exportCSV(env, ev);
    if (sub === '/plan' && m === 'GET') return djPlan(request, env, ev);
    if (sub === '/rules' && m === 'GET') return rulesWithKeys(env, ev);
    if (sub === '/runsheet' && m === 'GET') return runSheet(env, ev);
    if (sub === '/recap' && m === 'GET') return djRecap(env, ev);
    if (sub === '/playlist' && m === 'GET') return exportPlaylist(request, env, ev);
  }
  return json({ error: 'Not found' }, 404);
}
async function djEventWrite(request, env, ev, sub, m) {
  if (sub === '' && m === 'PATCH') return updateEvent(request, env, ev);
  if (m !== 'POST') return json({ error: 'Not found' }, 404);
  if (sub === '/action') return djAction(request, env, ev);
  if (sub === '/request') return djAddRequest(request, env, ev);
  if (sub === '/dnp') return dnpChange(request, env, ev);
  if (sub === '/plan-token') return regenPlanToken(request, env, ev);
  if (sub === '/plan') return djPlan(request, env, ev);
  if (sub === '/ask') return djAskAction(request, env, ev);
  if (sub === '/block') return djBlock(request, env, ev);
  if (sub === '/wrap') return djWrap(request, env, ev);
  return json({ error: 'Not found' }, 404);
}

// ---------- Durable Object: one per event, fans "changed" nudges out to that event's WebSockets ----------
// Uses the WebSocket Hibernation API: between nudges the object is evicted from memory while the sockets
// stay open, so an idle party costs (almost) nothing. Client pings ("ping" -> "pong") are answered by the
// runtime itself without waking the object. Declared in wrangler.toml ([[durable_objects.bindings]] LIVE +
// [[migrations]] new_sqlite_classes); it stores nothing.
export class EventLive {
  constructor(state) {
    this.state = state;
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch {}
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/notify' && request.method === 'POST') {
      const rev = Number(url.searchParams.get('rev'));
      const msg = JSON.stringify({ t: 'changed', rev: Number.isFinite(rev) ? rev : undefined, at: Date.now() });
      let sent = 0;
      for (const ws of this.state.getWebSockets()) { try { ws.send(msg); sent++; } catch {} }
      return new Response(JSON.stringify({ sent }), { headers: { 'content-type': 'application/json' } });
    }
    if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('Expected a WebSocket upgrade', { status: 426 });
    if (this.state.getWebSockets().length >= LIVE_MAX_SOCKETS) return new Response('Too many live connections', { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  // Clients only ever send "ping" (auto-answered above); anything else is ignored.
  webSocketMessage(ws, message) { if (message === 'ping') { try { ws.send('pong'); } catch {} } }
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye'); } catch {} }
  webSocketError(ws) { try { ws.close(1011, 'error'); } catch {} }
}
