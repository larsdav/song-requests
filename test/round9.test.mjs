// Round 9 (review fixes): guest data retention covers asks and the blocked list, guests can't use the booth's
// "dj-" device ids, asset names that are Object.prototype keys are 404s, and the optional SESSION_SECRET.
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
const SONGS = [['Shout', 'The Isley Brothers'], ['Hey Jude', 'The Beatles']];
const K = Object.fromEntries(SONGS.map(([t, a]) => [t, groupKey(t, a)]));
const DEV = 'device-aaaaaaaaaaaaaaaa';
let out;

async function start(bindings = {}) {
  const mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW, ...bindings } });
  const db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  let token = '';
  const req = async (path, { method = 'GET', body, dj = true, bearer } = {}) => {
    const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' };
    if (dj) headers.authorization = 'Bearer ' + (bearer || token);
    const r = await mf.dispatchFetch('http://sr.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    return { status: r.status, j, text, headers: r.headers };
  };
  token = (await req('/api/dj/login', { method: 'POST', body: { password: PW }, dj: false })).j.token;
  return { mf, db, req, token };
}
let a;
before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  out = join(root, '.wrangler/test-build/worker-round9.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  a = await start();
  const { j: b } = await a.req('/api/dj/library/begin', { method: 'POST', body: {} });
  await a.req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS } });
  await a.req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' } });
});
after(async () => { if (a) await a.mf.dispose(); });

test('asset names that are Object.prototype keys are not found', async () => {
  for (const p of ['/constructor', '/__proto__', '/toString', '/hasOwnProperty']) assert.equal((await a.req(p, { dj: false })).status, 404, p);
  assert.equal((await a.req('/app.css', { dj: false })).status, 200);
});

test("guests can't use the booth's dj- device ids (those can't be blocked)", async () => {
  const ev = (await a.req('/api/dj/events', { method: 'POST', body: { name: 'Prefix', date: '2099-06-01' } })).j.event;
  const fake = 'dj-aaaaaaaaaaaaaaaaaaaa';
  assert.equal((await a.req(`/api/e/${ev.slug}/vote`, { method: 'POST', dj: false, body: { key: K.Shout, device: fake, name: 'Sam' } })).status, 400);
  assert.equal((await a.req(`/api/e/${ev.slug}/ask`, { method: 'POST', dj: false, body: { device: fake, name: 'Sam', title: 'Some Unknown Song' } })).status, 400);
  assert.equal((await a.req(`/api/e/${ev.slug}/asks?device=${fake}`, { dj: false })).status, 400);
  // the booth's own hand-added requests still work
  assert.equal((await a.req(`/api/dj/events/${ev.id}/request`, { method: 'POST', body: { key: K.Shout, name: 'Table 4' } })).status, 200);
});

test('retention clears IPs, names and notes from asks and the blocked list too', async () => {
  const ev = (await a.req('/api/dj/events', { method: 'POST', body: { name: 'Old night', date: '2099-06-02' } })).j.event;
  const guest = (device, name) => ({ device, name });
  assert.equal((await a.req(`/api/e/${ev.slug}/vote`, { method: 'POST', dj: false, body: { key: K['Hey Jude'], ...guest(DEV, 'Sam'), note: 'for Grandma' } })).status, 200);
  assert.equal((await a.req(`/api/e/${ev.slug}/ask`, { method: 'POST', dj: false, body: { ...guest('device-bbbbbbbbbbbbbbbb', 'Ann'), title: 'Some Unknown Song', note: 'for my sister' } })).status, 200);
  assert.equal((await a.req(`/api/e/${ev.slug}/vote`, { method: 'POST', dj: false, body: { key: K.Shout, ...guest('device-cccccccccccccccc', 'Troll') } })).status, 200);
  assert.equal((await a.req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { key: K.Shout } })).status, 200);
  // a recent event: nothing is cleared yet
  const w = await a.mf.getWorker();
  await w.scheduled({ cron: '0 10 * * *' });
  const rows = async () => ({
    vote: await a.db.prepare('SELECT ip, name, note FROM votes WHERE event_id = ?').bind(ev.id).first(),
    ask: await a.db.prepare('SELECT ip, name, note FROM song_asks WHERE event_id = ?').bind(ev.id).first(),
    blocked: await a.db.prepare('SELECT name FROM blocked_devices WHERE event_id = ?').bind(ev.id).first(),
  });
  let r = await rows();
  assert.deepEqual(r.ask, { ip: '203.0.113.9', name: 'Ann', note: 'for my sister' });
  assert.equal(r.blocked.name, 'Troll');
  // two years on
  await a.db.batch([
    a.db.prepare("UPDATE events SET event_date = '2020-01-01', updated_at = 1 WHERE id = ?").bind(ev.id),
    a.db.prepare('UPDATE votes SET created_at = 1 WHERE event_id = ?').bind(ev.id),
    a.db.prepare('UPDATE song_asks SET created_at = 1 WHERE event_id = ?').bind(ev.id),
  ]);
  await w.scheduled({ cron: '0 10 * * *' });
  r = await rows();
  assert.deepEqual(r.vote, { ip: '', name: '', note: '' });
  assert.deepEqual(r.ask, { ip: '', name: '', note: '' });
  assert.equal(r.blocked.name, '');
  // the ask itself and the block stay
  assert.equal((await a.db.prepare('SELECT COUNT(*) AS n FROM song_asks WHERE event_id = ?').bind(ev.id).first()).n, 1);
});

test('SESSION_SECRET: tokens are signed with it, so a token from the password alone is refused', async () => {
  const b = await start({ SESSION_SECRET: 'a-long-random-signing-secret' });
  try {
    assert.equal((await b.req('/api/dj/events')).status, 200);
    assert.equal((await b.req('/api/dj/events', { bearer: a.token })).status, 401); // signed without the secret
    assert.equal((await a.req('/api/dj/events', { bearer: b.token })).status, 401);
  } finally { await b.mf.dispose(); }
});

test('wrap up the night can be undone as a whole; songs touched since stay as they are', async () => {
  const ev = (await a.req('/api/dj/events', { method: 'POST', body: { name: 'Wrap', date: '2099-06-03', guest_cap: 0 } })).j.event;
  const vote = (key, device) => a.req(`/api/e/${ev.slug}/vote`, { method: 'POST', dj: false, body: { key, device, name: 'Sam' } });
  const ask = (title, device) => a.req(`/api/e/${ev.slug}/ask`, { method: 'POST', dj: false, body: { device, name: 'Ann', title } });
  await vote(K.Shout, 'device-wwwwwwwwwwwwwww1'); await vote(K['Hey Jude'], 'device-wwwwwwwwwwwwwww2');
  const a1 = (await ask('Unknown One', 'device-wwwwwwwwwwwwwww3')).j.ask.key, a2 = (await ask('Unknown Two', 'device-wwwwwwwwwwwwwww4')).j.ask.key;
  await a.req(`/api/dj/events/${ev.id}/ask`, { method: 'POST', body: { key: a1, action: 'ok' } });
  const q = async () => (await a.req(`/api/dj/events/${ev.id}/requests`)).j;
  assert.equal((await q()).wrapped_at, 0);
  assert.equal((await a.req(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: { undo: true } })).status, 404, 'nothing to undo yet');
  const w = await a.req(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: {} });
  assert.deepEqual([w.j.requests, w.j.asks], [2, 2]);
  let d = await q();
  assert.ok(d.wrapped_at > 0); assert.equal(d.event.paused, true);
  assert.deepEqual(d.requests.map((r) => r.status), ['skipped', 'skipped']);
  // the DJ plays one after all: the undo leaves it alone
  await new Promise((r) => setTimeout(r, 5));
  await a.req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K.Shout, action: 'played' } });
  const u = await a.req(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: { undo: true } });
  assert.equal(u.status, 200); assert.deepEqual([u.j.requests, u.j.asks, u.j.paused], [1, 2, false]);
  d = await q();
  assert.equal(d.wrapped_at, 0); assert.equal(d.event.paused, false);
  assert.equal(d.requests.find((r) => r.key === K.Shout).status, 'played');
  assert.equal(d.requests.find((r) => r.key === K['Hey Jude']).status, 'queue');
  assert.equal(d.asks.find((x) => x.key === a1).status, 'ok', 'an ask already answered 👍 goes back to 👍');
  assert.equal(d.asks.find((x) => x.key === a2).status, 'new');
  assert.equal((await a.req(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: { undo: true } })).status, 404);
  // guests can request again
  assert.equal((await vote(K['Hey Jude'], 'device-wwwwwwwwwwwwwww5')).status, 200);
});

test('recap: the night in numbers', async () => {
  const ev = (await a.req('/api/dj/events', { method: 'POST', body: { name: 'Recap night', date: '2099-06-04', guest_cap: 0 } })).j.event;
  const empty = (await a.req(`/api/dj/events/${ev.id}/recap`)).j;
  assert.deepEqual([empty.guests, empty.votes, empty.songs.total, empty.top.length, empty.busiest], [0, 0, 0, 0, null]);
  const vote = (key, device) => a.req(`/api/e/${ev.slug}/vote`, { method: 'POST', dj: false, body: { key, device, name: 'Sam' } });
  for (const d of ['1', '2', '3']) await vote(K.Shout, 'device-rrrrrrrrrrrrrrr' + d);
  await vote(K['Hey Jude'], 'device-rrrrrrrrrrrrrrr1');
  await a.req(`/api/e/${ev.slug}/ask`, { method: 'POST', dj: false, body: { device: 'device-rrrrrrrrrrrrrrr4', name: 'Ann', title: 'Unknown Three' } });
  await a.req(`/api/dj/events/${ev.id}/request`, { method: 'POST', body: { key: K['Hey Jude'], name: 'Table 4' } });
  await a.req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K.Shout, action: 'played' } });
  await a.req(`/api/plan/${ev.plan_token}/must`, { method: 'POST', dj: false, body: { key: K.Shout } });
  const r = (await a.req(`/api/dj/events/${ev.id}/recap`)).j;
  assert.equal(r.guests, 4, 'three voters and one who only asked');
  assert.equal(r.votes, 4); assert.equal(r.hand_added, 1);
  assert.deepEqual(r.songs, { total: 2, played: 1, skipped: 0, waiting: 1 });
  assert.deepEqual(r.asks, { total: 1, played: 0, passed: 0 });
  assert.deepEqual(r.top.map((t) => [t.title, t.votes, t.status]), [['Shout', 3, 'played'], ['Hey Jude', 2, 'queue']]);
  assert.deepEqual(r.must, { total: 1, played: 1 }, 'a Must Play song that went through the queue counts as played');
  assert.equal(r.hours.reduce((n, h) => n + h.n, 0), 5); assert.ok(r.busiest.n >= 1);
  assert.ok(r.first_at > 0 && r.last_at >= r.first_at);
  assert.equal(JSON.stringify(r).includes('device-'), false, 'no phone ids in the recap');
  assert.equal((await a.req(`/api/dj/events/${ev.id}/recap`, { dj: false })).status, 401);
});
