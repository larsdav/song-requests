// Round 8 (guest limits): songs waiting per phone, blocking a guest, friendly notes, wrapping up the night,
// the DJ's default timeline for new events and planning progress. Miniflare + in-memory D1 from schema.sql.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { groupKey, makeInfo, checkNote } from '../public/lib/songs.js';

const root = new URL('..', import.meta.url).pathname;
const PW = 'test-password';
let mf, db, token;
const SONGS = [
  ['September', 'Earth, Wind & Fire'], ['Hey Jude', 'The Beatles'],
  ['Dancing Queen', 'ABBA', makeInfo('100', '8A', '1976', 'Pop', '231', 'ABBA/Arrival/Dancing Queen.mp3')],
  ['Shout', 'The Isley Brothers', makeInfo('', '', '', '', '', '/Volumes/DJ/Shout.mp3')],
  ['Mr. Brightside', 'The Killers'],
  ['Gold Digger (Dirty)', 'Kanye West'], ['Gold Digger (Explicit)', 'Kanye West'],
  ['Hey Ya! (Clean)', 'OutKast'], ['Hey Ya! (Dirty)', 'OutKast', makeInfo('', '', '', '', '', 'OutKast/Hey Ya Dirty.mp3')],
];
const K = Object.fromEntries(SONGS.map(([t, a]) => [t, groupKey(t, a)]));
const DEV = 'device-aaaaaaaaaaaaaaaa';

async function req(path, { method = 'GET', body, dj = true, ip } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (dj) headers.authorization = 'Bearer ' + token;
  if (ip) headers['cf-connecting-ip'] = ip;
  const r = await mf.dispatchFetch('http://sr.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text, headers: r.headers };
}
const newEvent = async (name, extra = {}) => (await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01', ...extra } })).j.event;
const plan = (ev, sub = '', body) => req(`/api/plan/${ev.plan_token}${sub}`, { method: body ? 'POST' : 'GET', body, dj: false });

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-round8.mjs');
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


const vote = (ev, key, device = DEV, note = '') => req(`/api/e/${ev.slug}/vote`, { method: 'POST', body: { key, device, name: 'Sam', note }, dj: false });
const queue = async (ev) => (await req(`/api/dj/events/${ev.id}/requests`)).j;

test('notes: slurs, insults and links are refused; swearing and song titles are fine', async () => {
  assert.equal(checkNote('play something spicy!').note, 'play something spicy!');
  assert.ok(checkNote('you are a whore').error);
  assert.ok(checkNote('see www.spam.com').error);
  assert.equal(checkNote('Hell yeah, crank it').error, undefined);
  const ev = await newEvent('Notes', { guest_cap: 0 });
  const r = await vote(ev, K.Shout, DEV, 'for my retarded friend');
  assert.equal(r.status, 400);
  assert.equal(r.j.badNote, true);
  assert.equal((await vote(ev, K.Shout, DEV, 'For Grandma 💛')).status, 200);
  const a = await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: DEV, name: 'Sam', title: 'Song', note: 'visit bit.ly/x' }, dj: false });
  assert.equal(a.status, 400);
});

test('new events default to 3 songs waiting per phone; upvotes always work', async () => {
  const ev = await newEvent('Cap');
  assert.equal(ev.guest_cap, 3);
  for (const k of [K['Dancing Queen'], K.Shout, K['Mr. Brightside']]) assert.equal((await vote(ev, k)).status, 200);
  const r = await vote(ev, K.September);
  assert.equal(r.status, 409);
  assert.equal(r.j.limit, 'cap');
  // an ask counts too
  assert.equal((await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: DEV, name: 'Sam', title: 'Not Here' }, dj: false })).j.limit, 'cap');
  // upvoting someone else's song is fine
  const other = 'device-zzzzzzzzzzzzzzzz';
  await vote(ev, K['Hey Jude'], other);
  assert.equal((await vote(ev, K['Hey Jude'])).status, 200);
  // once one plays, there's room again
  await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K.Shout, action: 'played' } });
  assert.equal((await vote(ev, K.September)).status, 200);
  // the DJ can change or turn it off
  const e2 = (await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { guest_cap: 0 } })).j.event;
  assert.equal(e2.guest_cap, 0);
  assert.equal((await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { guest_cap: 99 } })).status, 400);
});

test('blocking a guest removes their requests and asks and refuses new ones', async () => {
  const ev = await newEvent('Block', { guest_cap: 0 });
  const spam = 'device-ssssssssssssssss', fan = 'device-ffffffffffffffff';
  await vote(ev, K['Dancing Queen'], spam);
  await vote(ev, K.Shout, spam);
  await vote(ev, K.Shout, fan); // someone else upvoted this one
  await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: spam, name: 'Sam', title: 'Some Spam' }, dj: false });
  const b = await req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { key: K['Dancing Queen'] } });
  assert.equal(b.status, 200, b.text);
  assert.equal(b.j.name, 'Sam');
  const q = await queue(ev);
  assert.deepEqual(q.requests.map((r) => [r.key, r.votes]), [[K.Shout, 1]]);
  assert.equal(q.asks.length, 0);
  assert.equal(q.blocked.length, 1);
  const r = await vote(ev, K.September, spam);
  assert.equal(r.status, 403);
  assert.equal(r.j.blocked, true);
  assert.equal((await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: spam, name: 'Sam', title: 'More' }, dj: false })).status, 403);
  // hand-added requests can't be blocked
  await req(`/api/dj/events/${ev.id}/request`, { method: 'POST', body: { key: K['Mr. Brightside'] } });
  assert.equal((await req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { key: K['Mr. Brightside'] } })).status, 400);
  assert.equal((await req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { unblock: q.blocked[0].device } })).status, 200);
  assert.equal((await vote(ev, K.September, spam)).status, 200);
  assert.equal((await req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { key: K.Shout }, dj: false })).status, 401);
});

test('wrap up the night: pause, everything waiting becomes Not tonight, the song playing stays', async () => {
  const ev = await newEvent('Wrap', { guest_cap: 0 });
  const W = 'device-wwwwwwwwwwwwwwww'; // a fresh phone (the per-minute limit counts across events)
  for (const k of [K['Dancing Queen'], K.Shout, K['Mr. Brightside']]) assert.equal((await vote(ev, k, W)).status, 200);
  await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K.Shout, action: 'playing' } });
  await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: W, name: 'Sam', title: 'Never Here' }, dj: false });
  const w = await req(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: {} });
  assert.deepEqual([w.j.requests, w.j.asks], [2, 1]);
  const q = await queue(ev);
  assert.deepEqual(Object.fromEntries(q.requests.map((r) => [r.title, r.status])), { 'Dancing Queen': 'skipped', Shout: 'playing', 'Mr. Brightside': 'skipped' });
  assert.equal(q.asks[0].status, 'no');
  assert.equal(q.event.paused, true);
  const mine = await req(`/api/e/${ev.slug}/asks?device=${W}`, { dj: false });
  assert.equal(mine.j.asks[0].status, 'no');
});

test('default timeline for new events, and planning progress in the events list', async () => {
  const s = await req('/api/dj/settings', { method: 'POST', body: { plan_defaults: { hidden: ['garter', 'bouquet', 'nope'], custom: ['Dinner', ' Toasts ', ''] } } });
  assert.deepEqual(s.j.plan_defaults, { hidden: ['garter', 'bouquet'], custom: ['Dinner', 'Toasts'] });
  assert.deepEqual((await req('/api/dj/settings')).j.plan_defaults, s.j.plan_defaults);
  const ev = await newEvent('Defaults');
  const p = (await plan(ev)).j;
  assert.equal(p.moments.find((m) => m.id === 'garter').skip, 1);
  assert.deepEqual(p.moments.filter((m) => m.custom).map((m) => m.label), ['Dinner', 'Toasts']);
  await plan(ev, '/must', { key: K.Shout });
  await plan(ev, '/moment', { id: 'first_dance', song: { key: K['Dancing Queen'] } });
  await plan(ev, '/intros', { intros: [{ who: 'Jake' }] });
  const e = (await req('/api/dj/events')).j.events.find((x) => x.id === ev.id);
  assert.deepEqual(e.progress, { must: 1, nice: 0, dnp: 0, moments_done: 1, moments_total: p.moments.length - 2, intros: 1 });
  await req('/api/dj/settings', { method: 'POST', body: { plan_defaults: { hidden: [], custom: [] } } });
  assert.equal((await plan(await newEvent('No Defaults'))).j.moments.some((m) => m.custom), false);
});
