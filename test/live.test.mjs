// Live updates: the EventLive Durable Object + /api/e/<slug>/live in the real Worker (Miniflare, local D1),
// and the browser-side reconnect / debounce logic in public/lib/live.js with a fake WebSocket and clock.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, Response as MfResponse } from 'miniflare';
import { groupKey } from '../public/lib/songs.js';
import { createLive, LIVE } from '../public/lib/live.js';

const root = new URL('..', import.meta.url).pathname;
const PW = 'test-password';
const BASE = 'http://sr.test';
let mf, auth, db;

const SONGS = [['Shout', 'The Isley Brothers'], ['September', 'Earth, Wind & Fire'], ['Uptown Funk', 'Mark Ronson']];
const gk = (i) => groupKey(SONGS[i][0], SONGS[i][1]);
const dev = (n) => `device-${String(n).padStart(12, '0')}`;

async function req(path, { method = 'GET', body, dj = false } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.' + Math.floor(Math.random() * 200) };
  if (dj) headers.authorization = 'Bearer ' + auth;
  const r = await mf.dispatchFetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j };
}
const vote = (slug, i, n, name = 'Sarah') => req(`/api/e/${slug}/vote`, { method: 'POST', body: { key: gk(i), device: dev(n), name } });

// Opens a live socket and collects the "changed" nudges it receives.
async function connect(slug, headers = {}) {
  const r = await mf.dispatchFetch(`${BASE}/api/e/${slug}/live`, { headers: { upgrade: 'websocket', ...headers } });
  if (!r.webSocket) return { status: r.status };
  const ws = r.webSocket; ws.accept();
  const got = [];
  ws.addEventListener('message', (e) => got.push(e.data));
  return { status: r.status, ws, got };
}
const settle = () => new Promise((r) => setTimeout(r, 150)); // nudges are sent from ctx.waitUntil, after the reply
const nudges = (c) => c.got.filter((m) => { try { return JSON.parse(m).t === 'changed'; } catch { return false; } }).length;

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-live.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW },
    durableObjects: { LIVE: { className: 'EventLive', useSQLite: true } } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  auth = (await req('/api/dj/login', { method: 'POST', body: { password: PW } })).j.token;
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS }, dj: true });
  const c = await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, dj: true });
  assert.equal(c.status, 200, JSON.stringify(c.j));
});
after(async () => { if (mf) await mf.dispose(); });

async function newEvent(name) {
  const r = await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01' }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j.event;
}

test('live endpoint: needs an upgrade, a known event and this site as Origin', async () => {
  const ev = await newEvent('Live Gate');
  assert.equal((await req(`/api/e/${ev.slug}/live`)).status, 426);
  assert.equal((await connect('no-such-event')).status, 404);
  assert.equal((await connect(ev.slug, { origin: 'https://evil.example' })).status, 403);
  const ok = await connect(ev.slug, { origin: BASE });
  assert.equal(ok.status, 101);
  ok.ws.send('ping'); await settle();
  assert.ok(ok.got.includes('pong'), 'ping is answered');
  ok.ws.close();
});

test('a guest vote, DJ actions and couple edits nudge every socket of that event only', async () => {
  const ev = await newEvent('Live Party');
  const other = await newEvent('Other Party');
  const a = await connect(ev.slug), b = await connect(ev.slug), o = await connect(other.slug);
  assert.equal(a.status, 101);

  assert.equal((await vote(ev.slug, 0, 1)).status, 200);
  await settle();
  assert.equal(nudges(a), 1); assert.equal(nudges(b), 1); assert.equal(nudges(o), 0, 'another event is not nudged');

  // Rejected writes (duplicate vote, missing name) don't nudge.
  assert.equal((await vote(ev.slug, 0, 1)).status, 409);
  assert.equal((await vote(ev.slug, 1, 2, '')).status, 400);
  await settle();
  assert.equal(nudges(a), 1);

  // DJ: mark playing, edit the event.
  assert.equal((await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: gk(0), action: 'playing' }, dj: true })).status, 200);
  assert.equal((await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { paused: true }, dj: true })).status, 200);
  await settle();
  assert.equal(nudges(a), 3);
  // DJ reads don't nudge.
  await req(`/api/dj/events/${ev.id}/requests`, { dj: true });
  await req(`/api/dj/events/${ev.id}/plan`, { dj: true });
  await settle();
  assert.equal(nudges(a), 3);

  // Couple's planning page.
  const token = (await db.prepare('SELECT plan_token FROM events WHERE id = ?').bind(ev.id).first()).plan_token;
  const r = await req(`/api/plan/${token}/must`, { method: 'POST', body: { key: gk(2), list: 'must' } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  await settle();
  assert.equal(nudges(a), 4, 'couple edit nudges');
  for (const c of [a, b, o]) c.ws.close();
});

test('nudges carry the new rev, and ?min= skips an edge-cached copy older than it', async () => {
  const ev = await newEvent('Live Min');
  const sock = await connect(ev.slug);
  assert.equal((await vote(ev.slug, 0, 7)).status, 200);
  await settle();
  const msg = JSON.parse(sock.got.find((m) => m.includes('changed')));
  const rev = (await db.prepare('SELECT rev FROM events WHERE id = ?').bind(ev.id).first()).rev;
  assert.equal(msg.rev, rev, 'nudge carries the rev after the write');
  // Simulate the race: a guest read that cached the pre-write payload just after the write purged the cache.
  const caches = await mf.getCaches();
  const stale = JSON.stringify({ event: {}, rev: rev - 1, requests: [], dnp: [], done: [], playing: null });
  await caches.default.put(`${BASE}/__evcache/${ev.slug}`, new MfResponse(stale, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60', 'x-rev': String(rev - 1) } }));
  assert.equal((await req(`/api/e/${ev.slug}`)).j.rev, rev - 1, 'without ?min the cached copy is served (as before)');
  const fresh = await req(`/api/e/${ev.slug}?min=${rev}`);
  assert.equal(fresh.j.rev, rev, '?min=<rev> reads D1 instead'); assert.equal(fresh.j.requests.length, 1);
  // Big screen: ?rev=<old> with a stale cache at that same old rev must not answer "unchanged".
  await caches.default.put(`${BASE}/__evcache/${ev.slug}`, new MfResponse(stale, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60', 'x-rev': String(rev - 1) } }));
  const scr = await req(`/api/e/${ev.slug}?rev=${rev - 1}&min=${rev}`);
  assert.equal(scr.j.unchanged, undefined); assert.equal(scr.j.rev, rev);
  sock.ws.close();
});

test('a library upload nudges every active event', async () => {
  const e1 = await newEvent('Lib One'), e2 = await newEvent('Lib Two');
  const s1 = await connect(e1.slug), s2 = await connect(e2.slug);
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS }, dj: true });
  assert.equal((await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, dj: true })).status, 200);
  await settle();
  assert.equal(nudges(s1), 1); assert.equal(nudges(s2), 1);
  s1.ws.close(); s2.ws.close();
});

test('library chunks of 2,000 songs are accepted; over 2,500 is refused', async () => {
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  const songs = Array.from({ length: 2000 }, (_, i) => [`Song ${i}`, `Artist ${i % 97}`]);
  const r = await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.inserted, 2000);
  const big = await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: Array.from({ length: 2501 }, (_, i) => [`X ${i}`, 'Y']) }, dj: true });
  assert.equal(big.status, 413);
});

// ---------- public/lib/live.js ----------
function fakeEnv({ failOpen = false } = {}) {
  let t = 0, seq = 0; const timers = new Map(); const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; sockets.push(this); if (!failOpen) queueMicrotask(() => this.onopen && this.onopen()); else queueMicrotask(() => this.onclose && this.onclose()); }
    send(m) { this.sent.push(m); }
    close() { this.closed = true; }
    msg(data) { this.onmessage && this.onmessage({ data }); }
    drop() { this.onclose && this.onclose(); }
  }
  const env = {
    sockets, FakeWS, now: () => t,
    setTimeout: (f, ms) => { const id = ++seq; timers.set(id, { at: t + ms, f }); return id; },
    clearTimeout: (id) => timers.delete(id),
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await new Promise((r) => setImmediate(r));
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        timers.delete(next[0]); t = next[1].at; next[1].f();
      }
      t = end; await new Promise((r) => setImmediate(r));
    },
  };
  return env;
}

test('live.js: connects, debounces a burst of nudges into one refresh, reconnects after a drop', async () => {
  const env = fakeEnv(); let changes = 0; const states = [];
  const live = createLive({ onChange: () => changes++, onState: (v) => states.push(v), debounce: [100, 100], WebSocket: env.FakeWS,
    setTimeout: env.setTimeout, clearTimeout: env.clearTimeout, isHidden: () => false, random: () => 0.5, location: { protocol: 'https:', host: 'sr.test' }, noVisibility: true });
  live.setSlug('party');
  await env.advance(0);
  assert.equal(env.sockets[0].url, 'wss://sr.test/api/e/party/live');
  assert.equal(live.connected, true); assert.deepEqual(states, [true]);
  for (let i = 0; i < 5; i++) env.sockets[0].msg(JSON.stringify({ t: 'changed', rev: [7, 9, 8, 9, 6][i] }));
  await env.advance(100);
  assert.equal(changes, 1, 'one refresh per burst');
  assert.equal(live.rev, 9, 'highest announced rev, for ?min=');
  await env.advance(LIVE.ping);
  assert.ok(env.sockets[0].sent.includes('ping'), 'keep-alive ping');
  env.sockets[0].drop();
  assert.equal(live.connected, false);
  await env.advance(LIVE.retry[0] * 1.2);
  assert.equal(env.sockets.length, 2, 'reconnected');
  assert.equal(live.connected, true);
  await env.advance(100);
  assert.equal(changes, 2, 'a reconnect refreshes once (nudges may have been missed)');
  live.setSlug('other');
  assert.ok(env.sockets[1].closed, 'switching events closes the old socket');
  await env.advance(0);
  assert.equal(env.sockets[2].url, 'wss://sr.test/api/e/other/live');
  live.stop();
  assert.ok(env.sockets[2].closed); assert.equal(live.connected, false);
});

test('live.js: gives up after repeated failures when it never connected (live updates off), so polling takes over', async () => {
  const env = fakeEnv({ failOpen: true });
  const live = createLive({ onChange: () => {}, WebSocket: env.FakeWS, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout,
    isHidden: () => false, random: () => 0.5, location: { protocol: 'http:', host: 'sr.test' }, noVisibility: true });
  live.setSlug('party');
  await env.advance(5 * 60_000);
  assert.equal(env.sockets.length, LIVE.giveUp);
  assert.equal(live.gaveUp, true); assert.equal(live.connected, false);
});

test('live.js: closes while the tab is hidden and reopens when visible', async () => {
  const env = fakeEnv(); let hidden = false;
  const live = createLive({ onChange: () => {}, WebSocket: env.FakeWS, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout,
    isHidden: () => hidden, random: () => 0.5, location: { protocol: 'https:', host: 'sr.test' }, noVisibility: true });
  live.setSlug('party'); await env.advance(0);
  hidden = true; live.visibility();
  assert.ok(env.sockets[0].closed); assert.equal(live.connected, false);
  await env.advance(60_000);
  assert.equal(env.sockets.length, 1, 'no reconnects while hidden');
  hidden = false; live.visibility(); await env.advance(0);
  assert.equal(env.sockets.length, 2); assert.equal(live.connected, true);
});
