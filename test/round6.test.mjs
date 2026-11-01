// Round 6: the DJ adds requests by hand, ticks the couple's list songs as played, and the couple's planning
// link shows the night's played songs from the event day on.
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
let mf, db, token;
const SONGS = [['Dancing Queen', 'ABBA'], ['Shout', 'The Isley Brothers'], ['Mr. Brightside', 'The Killers'], ['Wagon Wheel', 'Darius Rucker']];
const K = SONGS.map(([t, a]) => groupKey(t, a));
const todayCT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

async function req(path, { method = 'GET', body, dj = true } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (dj) headers.authorization = 'Bearer ' + token;
  const r = await mf.dispatchFetch('http://sr.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, j: await r.json().catch(() => null) };
}
const newEvent = async (name, date = '2099-06-01') => (await req('/api/dj/events', { method: 'POST', body: { name, date } })).j.event;
const add = (ev, key, name) => req(`/api/dj/events/${ev.id}/request`, { method: 'POST', body: { key, name } });
const queue = async (ev) => (await req(`/api/dj/events/${ev.id}/requests`)).j.requests;
const rev = async (ev) => (await db.prepare('SELECT rev FROM events WHERE id = ?').bind(ev.id).first()).rev;

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-round6.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  token = (await req('/api/dj/login', { method: 'POST', body: { password: PW }, dj: false })).j.token;
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {} });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS } });
  await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' } });
});
after(async () => { if (mf) await mf.dispose(); });

test('DJ adds a request by hand: one vote under the guest name (or "DJ"), even while paused', async () => {
  const ev = await newEvent('Hand Added');
  await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { paused: true } });
  const r0 = await rev(ev);
  const a = await add(ev, K[0], 'Aunt May');
  assert.equal(a.status, 200, JSON.stringify(a.j));
  assert.equal(a.j.created, true);
  assert.equal(await rev(ev), r0 + 1);
  assert.equal((await add(ev, K[0], '')).j.created, false);
  const [r] = await queue(ev);
  assert.deepEqual([r.key, r.votes, r.by, r.voters], [K[0], 2, 'Aunt May', ['DJ']]);
  assert.equal((await req(`/api/dj/events/${ev.id}/request`, { method: 'POST', body: { key: K[0] }, dj: false })).status, 401);
});

test('hand-added requests respect Do Not Play, already-played songs and archived events', async () => {
  const ev = await newEvent('Hand Added Rules');
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { key: K[1] } });
  assert.equal((await add(ev, K[1])).status, 409);
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'artist', value: 'The Killers' } });
  const blocked = await add(ev, K[2]);
  assert.equal(blocked.status, 409);
  assert.match(blocked.j.error, /Artist: The Killers/);
  await add(ev, K[3]);
  await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K[3], action: 'played' } });
  assert.match((await add(ev, K[3])).j.error, /Already played/);
  assert.equal((await add(ev, 'zzzzzzzz')).status, 404);
  await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { status: 'archived' } });
  assert.equal((await add(ev, K[0])).status, 410);
});

test('list songs count as played when ticked or when their request is played', async () => {
  const ev = await newEvent('Ticks');
  const P = `/api/plan/${ev.plan_token}`;
  await req(`${P}/must`, { method: 'POST', body: { key: K[0], list: 'must' }, dj: false });
  await req(`${P}/must`, { method: 'POST', body: { key: K[1], list: 'must' }, dj: false });
  await req(`${P}/must`, { method: 'POST', body: { key: K[2], list: 'nice' }, dj: false });
  const plan = async () => (await req(`/api/dj/events/${ev.id}/plan`)).j;
  const played = (p) => Object.fromEntries([...p.must, ...p.nice].map((m) => [m.key, m.played_at > 0]));
  assert.deepEqual(played(await plan()), { [K[0]]: false, [K[1]]: false, [K[2]]: false });

  const r0 = await rev(ev);
  assert.equal((await req(`/api/dj/events/${ev.id}/plan`, { method: 'POST', body: { itemKey: K[0], played: true } })).status, 200);
  assert.equal(await rev(ev), r0 + 1);
  await add(ev, K[1]);
  await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K[1], action: 'playing' } });
  assert.deepEqual(played(await plan()), { [K[0]]: true, [K[1]]: true, [K[2]]: false });

  await req(`/api/dj/events/${ev.id}/plan`, { method: 'POST', body: { itemKey: K[0], played: false } });
  assert.equal(played(await plan())[K[0]], false);
  assert.equal((await req(`/api/dj/events/${ev.id}/plan`, { method: 'POST', body: { itemKey: K[0] } })).status, 400);
});

test("the couple sees the night's played songs from the event day on, in order, without guest details", async () => {
  const future = await newEvent('Not Yet');
  assert.equal((await req(`/api/plan/${future.plan_token}`, { dj: false })).j.night, null);

  const ev = await newEvent('Tonight', todayCT);
  const P = `/api/plan/${ev.plan_token}`;
  assert.deepEqual((await req(P, { dj: false })).j.night, []);
  await req(`${P}/must`, { method: 'POST', body: { key: K[0], list: 'must' }, dj: false });
  await req(`${P}/must`, { method: 'POST', body: { key: K[2], list: 'nice' }, dj: false });
  await req(`${P}/must`, { method: 'POST', body: { key: K[3], list: 'must' }, dj: false }); // never played
  await add(ev, K[1], 'Cousin Joe');
  await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K[1], action: 'played' } });
  await new Promise((r) => setTimeout(r, 5));
  await req(`/api/dj/events/${ev.id}/plan`, { method: 'POST', body: { itemKey: K[0], played: true } });
  await new Promise((r) => setTimeout(r, 5));
  await add(ev, K[2]);
  await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K[2], action: 'playing' } });

  const { night } = (await req(P, { dj: false })).j;
  assert.deepEqual(night.map((x) => [x.title, x.list]), [['Shout', ''], ['Dancing Queen', 'must'], ['Mr. Brightside', 'nice']]);
  assert.deepEqual(Object.keys(night[0]).sort(), ['artist', 'at', 'list', 'title']);
  assert.ok(!JSON.stringify(night).includes('Cousin Joe'));
});

test('an event with a one-letter name still gets a working guest link', async () => {
  const r = await req('/api/dj/events', { method: 'POST', body: { name: 'J', date: '2099-06-01' } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.event.slug, 'j-event');
  assert.equal((await req(`/api/e/${r.j.event.slug}`, { dj: false })).j.event.name, 'J');
});
