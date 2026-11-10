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
