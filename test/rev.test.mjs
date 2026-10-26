// Lighter polling: events.rev change counter and the {unchanged:true, rev} replies.
// Runs the real Worker in Miniflare (workerd) with an in-memory local D1 created from schema.sql.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { groupKey } from '../public/lib/songs.js';

const root = new URL('..', import.meta.url).pathname;
const PW = 'test-password';
const BASE = 'http://sr.test';
let mf, db, auth;

const SONGS = [['Shout', 'The Isley Brothers'], ['September', 'Earth, Wind & Fire'], ['Uptown Funk', 'Mark Ronson'], ['Valerie', 'Amy Winehouse']];
const gk = (i) => groupKey(SONGS[i][0], SONGS[i][1]);
const dev = (n) => `device-${String(n).padStart(12, '0')}`;

async function req(path, { method = 'GET', body, dj = false } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.' + Math.floor(Math.random() * 200) };
  if (dj) headers.authorization = 'Bearer ' + auth;
  const r = await mf.dispatchFetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, headers: r.headers };
}
const rev = async (id) => (await db.prepare('SELECT rev FROM events WHERE id = ?').bind(id).first()).rev;
// The guest payload is edge-cached for 4 s and purged on writes; drop it so each check reads D1.
const dropCache = async (slug) => { const c = await mf.getCaches(); await c.default.delete(`${BASE}/__evcache/${slug}`); };

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker.mjs'); // gitignored; inside the project so workerd can load it
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  auth = (await req('/api/dj/login', { method: 'POST', body: { password: PW } })).j.token;
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS.map(([t, a]) => [t, a, '120|8A|1999|Pop|200']) }, dj: true });
  const c = await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, dj: true });
  assert.equal(c.status, 200, JSON.stringify(c.j));
});
after(async () => { if (mf) await mf.dispose(); });

async function newEvent(name) {
  const r = await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01' }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j.event;
}
const vote = (slug, i, n, name = 'Sarah') => req(`/api/e/${slug}/vote`, { method: 'POST', body: { key: gk(i), device: dev(n), name } });

test('new events start at rev 0; full payloads carry rev', async () => {
  const ev = await newEvent('Rev Zero');
  assert.equal(await rev(ev.id), 0);
  const dj = await req(`/api/dj/events/${ev.id}/requests`, { dj: true });
  assert.equal(dj.j.rev, 0); assert.ok(Array.isArray(dj.j.requests));
  const g = await req(`/api/e/${ev.slug}`);
  assert.equal(g.j.rev, 0); assert.ok(g.j.event && Array.isArray(g.j.requests));
});

test('DJ poll: same rev -> tiny unchanged reply; old rev -> full payload; no ?rev -> full (old clients)', async () => {
  const ev = await newEvent('DJ Poll');
  const same = await req(`/api/dj/events/${ev.id}/requests?rev=0`, { dj: true });
  assert.equal(same.status, 200);
  assert.equal(same.j.unchanged, true); assert.equal(same.j.rev, 0);
  assert.equal(same.j.requests, undefined, 'no queue in an unchanged reply');
  assert.equal((await vote(ev.slug, 0, 1)).status, 200);
  assert.equal(await rev(ev.id), 1);
  const stale = await req(`/api/dj/events/${ev.id}/requests?rev=0`, { dj: true });
  assert.equal(stale.j.unchanged, undefined);
  assert.equal(stale.j.rev, 1);
  assert.deepEqual(stale.j.requests.map((r) => r.key), [gk(0)], 'new request is in the full payload, so the DJ alert still fires');
  assert.equal(stale.j.requests[0].by, 'Sarah');
  const legacy = await req(`/api/dj/events/${ev.id}/requests`, { dj: true });
  assert.equal(legacy.j.unchanged, undefined); assert.equal(legacy.j.requests.length, 1);
  for (const bad of ['abc', '-1', '1.5', '']) {
    const r = await req(`/api/dj/events/${ev.id}/requests?rev=${bad}`, { dj: true });
    assert.ok(Array.isArray(r.j.requests), `malformed rev "${bad}" falls back to full`);
  }
  assert.equal((await req(`/api/dj/events/${ev.id}/requests?rev=1`)).status, 401, 'still needs DJ auth');
});

test('big screen poll: unchanged from edge cache and from D1, full after a change, 404 for unknown events', async () => {
  const ev = await newEvent('Screen Poll');
  const first = await req(`/api/e/${ev.slug}`); // fills the edge cache
  assert.equal(first.j.rev, 0);
  const cached = await req(`/api/e/${ev.slug}?rev=0`);
  assert.equal(cached.j.unchanged, true); assert.equal(cached.j.rev, 0); assert.equal(typeof cached.j.now, 'number');
  await dropCache(ev.slug);
  const fromDb = await req(`/api/e/${ev.slug}?rev=0`);
  assert.equal(fromDb.j.unchanged, true);
  await vote(ev.slug, 1, 2);
  const after1 = await req(`/api/e/${ev.slug}?rev=0`);
  assert.equal(after1.j.unchanged, undefined); assert.equal(after1.j.rev, 1);
  assert.deepEqual(after1.j.requests.map((r) => r.key), [gk(1)]);
  assert.equal(JSON.stringify(after1.j).includes('Sarah'), false, 'public payload never carries guest names');
  // A screen that is ahead of a stale cached copy asks D1 instead of going backwards.
  const ahead = await req(`/api/e/${ev.slug}?rev=1`);
  assert.equal(ahead.j.unchanged, true);
  assert.equal((await req('/api/e/no-such-event?rev=3')).status, 404);
  assert.equal((await req('/api/e/no-such-event')).status, 404);
  // Guests (no ?rev) always get the full payload.
  const guest = await req(`/api/e/${ev.slug}`);
  assert.equal(guest.j.unchanged, undefined); assert.equal(guest.j.requests.length, 1);
});

test('every guest-, screen- or DJ-visible write bumps rev by exactly one', async () => {
  const ev = await newEvent('Bump Audit');
  const id = ev.id, s = ev.slug;
  let expected = 0;
  const step = async (label, fn, bump = 1) => {
    const r = await fn();
    assert.ok(r.status < 300, `${label}: HTTP ${r.status} ${JSON.stringify(r.j)}`);
    expected += bump;
    assert.equal(await rev(id), expected, label);
  };
  await step('new request', () => vote(s, 0, 10, 'Ann'));
  await step('upvote', () => vote(s, 0, 11, 'Ben'));
  await step('second song', () => vote(s, 2, 12, 'Cy'));
  await step('DJ ▶ playing', () => req(`/api/dj/events/${id}/action`, { method: 'POST', body: { key: gk(0), action: 'playing' }, dj: true }));
  await step('DJ played', () => req(`/api/dj/events/${id}/action`, { method: 'POST', body: { key: gk(0), action: 'played' }, dj: true }));
  await step('DJ undo', () => req(`/api/dj/events/${id}/action`, { method: 'POST', body: { key: gk(0), action: 'undo' }, dj: true }));
  await step('DJ skip', () => req(`/api/dj/events/${id}/action`, { method: 'POST', body: { key: gk(2), action: 'skip' }, dj: true }));
  await step('event edit (pause)', () => req(`/api/dj/events/${id}`, { method: 'PATCH', body: { paused: true }, dj: true }));
  await step('event edit (unpause + welcome)', () => req(`/api/dj/events/${id}`, { method: 'PATCH', body: { paused: false, welcome: 'Hi!' }, dj: true }));
  await step('DJ Do Not Play add', () => req(`/api/dj/events/${id}/dnp`, { method: 'POST', body: { key: gk(3) }, dj: true }));
  await step('DJ Do Not Play remove', () => req(`/api/dj/events/${id}/dnp`, { method: 'POST', body: { key: gk(3), remove: true }, dj: true }));
  await step('DJ artist rule add', () => req(`/api/dj/events/${id}/dnp`, { method: 'POST', body: { rule: 'artist', value: 'Amy Winehouse' }, dj: true }));
  await step('DJ artist rule remove', () => req(`/api/dj/events/${id}/dnp`, { method: 'POST', body: { rule: 'artist', value: 'amy winehouse', remove: true }, dj: true }));
  await step('plan link regenerated', () => req(`/api/dj/events/${id}/plan-token`, { method: 'POST', body: {}, dj: true }));
  const token = (await db.prepare('SELECT plan_token FROM events WHERE id = ?').bind(id).first()).plan_token;
  const P = `/api/plan/${token}`;
  await step('couple Must Play add', () => req(`${P}/must`, { method: 'POST', body: { key: gk(1) } }));
  await step('couple Must Play remove', () => req(`${P}/must`, { method: 'POST', body: { itemKey: gk(1), remove: true } }));
  await step('couple Nice to Play add', () => req(`${P}/must`, { method: 'POST', body: { key: gk(1), list: 'nice' } }));
  await step('DJ removes couple item', () => req(`/api/dj/events/${id}/plan`, { method: 'POST', body: { itemKey: gk(1), remove: true }, dj: true }));
  await step('couple Do Not Play add', () => req(`${P}/dnp`, { method: 'POST', body: { key: gk(3) } }));
  await step('couple Do Not Play remove', () => req(`${P}/dnp`, { method: 'POST', body: { key: gk(3), remove: true } }));
  await step('couple moment', () => req(`${P}/moment`, { method: 'POST', body: { id: 'first_dance', song: { key: gk(3) } } }));
  await step('couple notes', () => req(`${P}/notes`, { method: 'POST', body: { notes: { other: 'No line dances' } } }));
  await step('couple guest-requests setting', () => req(`${P}/settings`, { method: 'POST', body: { guest_requests: 'discretion' } }));
  // Reads never bump.
  for (const p of [`/api/e/${s}`, `/api/e/${s}?rev=1`, `/api/e/${s}/blocked`]) await step(`read ${p}`, () => req(p), 0);
  for (const p of ['requests', 'dnp', 'plan', 'rules', 'runsheet', 'export.csv']) await step(`DJ read ${p}`, () => req(`/api/dj/events/${id}/${p}`, { dj: true }), 0);
  await step(`couple read`, () => req(P), 0);
});

test('rejected writes do not bump rev', async () => {
  const ev = await newEvent('No Bump');
  await vote(ev.slug, 0, 20);
  const r0 = await rev(ev.id);
  assert.equal((await vote(ev.slug, 0, 20)).status, 409, 'duplicate vote');
  assert.equal((await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: gk(3), action: 'played' }, dj: true })).status, 404, 'action on a song nobody requested');
  assert.equal((await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { date: 'nope' }, dj: true })).status, 400, 'invalid edit');
  assert.equal(await rev(ev.id), r0);
});

test('a write to one event leaves other events unchanged; a library upload bumps every event', async () => {
  const a = await newEvent('Event A'), b = await newEvent('Event B');
  await vote(a.slug, 0, 30);
  assert.equal(await rev(a.id), 1); assert.equal(await rev(b.id), 0);
  assert.equal((await req(`/api/dj/events/${b.id}/requests?rev=0`, { dj: true })).j.unchanged, true);
  const { j: up } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: up.uploadId, songs: SONGS.map(([t, a2]) => [t, a2, '121|9A|1999|Pop|200']) }, dj: true });
  assert.equal((await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: up.uploadId, source: 'test' }, dj: true })).status, 200);
  assert.equal(await rev(a.id), 2); assert.equal(await rev(b.id), 1);
  const full = await req(`/api/dj/events/${a.id}/requests?rev=1`, { dj: true });
  assert.equal(full.j.unchanged, undefined); assert.deepEqual(full.j.requests[0].info, ['121|9A|1999|Pop|200'], 'DJ sees the new track info');
});
