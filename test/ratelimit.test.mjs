// Spam limits in vote(): 8 votes per device per minute, 150 per IP per minute per EVENT (a venue's guests
// share one WiFi address), and at most 30 votes from one IP on one song in 10 minutes.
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

const SONGS = Array.from({ length: 12 }, (_, i) => [`Rate Song ${'ABCDEFGHIJKL'[i]}`, `Rate Artist ${'ABCDEFGHIJKL'[i]}`]);
const gk = (i) => groupKey(SONGS[i % SONGS.length][0], SONGS[i % SONGS.length][1]);
let devN = 0;
const newDev = () => `rl-device-${String(++devN).padStart(10, '0')}`;

async function req(path, { method = 'GET', body, dj = false, ip = '198.51.100.1' } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': ip };
  if (dj) headers.authorization = 'Bearer ' + auth;
  const r = await mf.dispatchFetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, headers: r.headers };
}
const vote = (slug, song, device, ip) => req(`/api/e/${slug}/vote`, { method: 'POST', body: { key: gk(song), device, name: 'Sarah' }, ip });

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-ratelimit.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  auth = (await req('/api/dj/login', { method: 'POST', body: { password: PW } })).j.token;
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS.map(([t, a]) => [t, a, '120|8A|1999|Pop|200']) }, dj: true });
  assert.equal((await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, dj: true })).status, 200);
});
after(async () => { if (mf) await mf.dispose(); });

async function newEvent(name) {
  const r = await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01', guest_cap: 0 }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j.event;
}

test('60 phones on one venue WiFi address can all request', async () => {
  const ev = await newEvent('Shared WiFi');
  for (let i = 0; i < 60; i++) {
    const r = await vote(ev.slug, i, newDev(), '198.51.100.60');
    assert.equal(r.status, 200, `phone ${i + 1}: ${JSON.stringify(r.j)}`);
  }
});

test("a device's 9th vote in a minute is limited with the device message", async () => {
  const ev = await newEvent('Device Limit');
  const d = newDev();
  for (let i = 0; i < 8; i++) assert.equal((await vote(ev.slug, i, d, '198.51.100.9')).status, 200, `vote ${i + 1}`);
  const r = await vote(ev.slug, 8, d, '198.51.100.9');
  assert.equal(r.status, 429);
  assert.equal(r.j.limit, 'device');
  assert.match(r.j.error, /slow down/i);
});

test('151st vote from one IP in a minute is limited; another event on the same IP is not', async () => {
  const ev = await newEvent('IP Limit'), other = await newEvent('IP Limit Other');
  const ip = '198.51.100.151';
  // 150 votes spread over 12 songs (12-13 each, under the per-song guard), a new phone for every 5 votes.
  let d = newDev();
  for (let i = 0; i < 150; i++) {
    if (i % 5 === 0) d = newDev();
    const r = await vote(ev.slug, i, d, ip);
    assert.equal(r.status, 200, `vote ${i + 1}: ${JSON.stringify(r.j)}`);
  }
  const r = await vote(ev.slug, 3, newDev(), ip);
  assert.equal(r.status, 429);
  assert.equal(r.j.limit, 'ip');
  assert.match(r.j.error, /Lots of requests right now/);
  assert.equal(r.headers.get('retry-after'), '10');
  assert.equal((await vote(other.slug, 0, newDev(), ip)).status, 200, 'other event on the same address is unaffected');
  assert.equal((await vote(ev.slug, 3, newDev(), '198.51.100.152')).status, 200, 'other address at the same event is unaffected');
});

test('the per-address limit counts a whole IPv6 /64 as one address (rotating addresses inside it does not help)', async () => {
  const ev = await newEvent('IPv6 Network');
  assert.equal((await vote(ev.slug, 0, newDev(), '2001:db8:5:6::1')).status, 200);
  const stored = (await db.prepare('SELECT ip FROM votes WHERE event_id = ?').bind(ev.id).first()).ip;
  assert.equal(stored, '2001:0db8:0005:0006::/64', 'stored as its network, not the address');
  // 149 more votes from that network in the last minute (each from its own address and phone)
  const t = Date.now();
  await db.batch(Array.from({ length: 149 }, (_, i) =>
    db.prepare('INSERT INTO votes (event_id, song_key, device, ip, note, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(ev.id, gk(i + 1), newDev(), stored, '', t - 1000 + i, 'X')));
  const r = await vote(ev.slug, 3, newDev(), '2001:db8:5:6:a:b:c:d');
  assert.equal(r.status, 429);
  assert.equal(r.j.limit, 'ip');
  assert.equal((await vote(ev.slug, 3, newDev(), '2001:db8:5:7::1')).status, 200, 'the next /64 is another network');
  assert.equal((await vote(ev.slug, 4, newDev(), '::ffff:198.51.100.99')).status, 200, 'an IPv4-mapped address counts as its IPv4 address');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM votes WHERE event_id = ? AND ip = '198.51.100.99'").bind(ev.id).first()).n, 1);
});

test('vote stuffing: at most 30 votes from one IP on one song in 10 minutes', async () => {
  const ev = await newEvent('Stuffing');
  const ip = '198.51.100.30';
  const t0 = Date.now() - 5 * 60_000; // 5 minutes ago: outside the 1-minute IP window, inside the 10-minute song window
  await db.batch(Array.from({ length: 30 }, (_, i) =>
    db.prepare('INSERT INTO votes (event_id, song_key, device, ip, note, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(ev.id, gk(0), newDev(), ip, '', t0 + i, 'X')));
  await db.prepare(`INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at) VALUES (?, ?, ?, ?, 'queue', 30, ?, ?)`).bind(ev.id, gk(0), SONGS[0][0], SONGS[0][1], t0, t0).run();
  const r = await vote(ev.slug, 0, newDev(), ip);
  assert.equal(r.status, 429);
  assert.equal(r.j.limit, 'song');
  assert.equal((await vote(ev.slug, 1, newDev(), ip)).status, 200, 'a different song from the same address is fine');
  assert.equal((await vote(ev.slug, 0, newDev(), '198.51.100.31')).status, 200, 'the same song from another address is fine');
});

test('the device and IP limits give different messages', async () => {
  const ev = await newEvent('Messages');
  const d = newDev();
  let dev429;
  for (let i = 0; i < 9; i++) dev429 = await vote(ev.slug, i, d, '198.51.100.200');
  assert.equal(dev429.status, 429);
  const t = Date.now();
  await db.batch(Array.from({ length: 150 }, (_, i) =>
    db.prepare('INSERT INTO votes (event_id, song_key, device, ip, note, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(ev.id, gk(i), newDev(), '198.51.100.201', '', t - 1000 + i, 'X')));
  const ip429 = await vote(ev.slug, 11, newDev(), '198.51.100.201');
  assert.equal(ip429.status, 429);
  assert.notEqual(dev429.j.limit, ip429.j.limit);
  assert.notEqual(dev429.j.error, ip429.j.error);
});

test('a burst of parallel votes cannot get past the device or song limits', async () => {
  const ev = await newEvent('Parallel Burst');
  // One phone fires 12 requests (one per song) at once: at most 8 may land, the rest are 429s.
  const d = newDev();
  const burst = await Promise.all(SONGS.map((_, i) => vote(ev.slug, i, d, '198.51.100.77')));
  const ok = burst.filter((r) => r.status === 200).length;
  assert.ok(burst.every((r) => r.status === 200 || (r.status === 429 && r.j.limit === 'device')), JSON.stringify(burst.map((r) => r.status)));
  const stored = (await db.prepare('SELECT COUNT(*) AS n FROM votes WHERE device = ?').bind(d).first()).n;
  assert.equal(stored, ok);
  assert.ok(stored <= 8, `${stored} votes stored for one device`);
  // 45 phones on one address pile onto one song at once: at most 30 votes count.
  const other = await newEvent('Parallel Stuffing');
  const stuff = await Promise.all(Array.from({ length: 45 }, () => vote(other.slug, 0, newDev(), '198.51.100.78')));
  const votes = (await db.prepare('SELECT votes FROM requests WHERE event_id = ? AND song_key = ?').bind(other.id, gk(0)).first()).votes;
  assert.equal(votes, stuff.filter((r) => r.status === 200).length);
  assert.ok(votes <= 30, `${votes} votes from one address on one song`);
  assert.ok(stuff.filter((r) => r.status === 429).every((r) => r.j.limit === 'song'));
});
