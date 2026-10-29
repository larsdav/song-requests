// DJ sessions (30-day tokens that renew while in use, "sign out all devices"), the daily auto-archive
// cron, and queued requests dropping out when a library upload brings them under a Do Not Play rule.
// Runs the real Worker in Miniflare (workerd) with an in-memory local D1 created from schema.sql.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { groupKey } from '../public/lib/songs.js';

const root = new URL('..', import.meta.url).pathname;
const PW = 'test-password';
const BASE = 'http://sr.test';
const DAY = 86400000;
let mf, db;

async function req(path, { method = 'GET', body, token } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' };
  if (token) headers.authorization = 'Bearer ' + token;
  const r = await mf.dispatchFetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, headers: r.headers };
}
const login = async () => (await req('/api/dj/login', { method: 'POST', body: { password: PW } })).j.token;
const epoch = async () => (await db.prepare(`SELECT value FROM meta WHERE key = 'dj_epoch'`).first())?.value ?? '0';
// A token the server would have issued `ageMs` ago (mirrors djToken in src/worker.js).
async function tokenIssued(ageMs) {
  const t = (Date.now() - ageMs).toString(36);
  return `v2.${t}.${createHmac('sha256', PW).update(`dj-session-v2|${await epoch()}|${t}`).digest('hex')}`;
}
async function upload(token, songs) {
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, token });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs }, token });
  assert.equal((await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, token })).status, 200);
}

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-session.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
});
after(async () => { if (mf) await mf.dispose(); });

test('a fresh token works and is not renewed; a tampered or old-format one is refused', async () => {
  const token = await login();
  assert.match(token, /^v2\./);
  const r = await req('/api/dj/events', { token });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-dj-token'), null);
  assert.equal((await req('/api/dj/events', { token: token.slice(0, -1) + (token.endsWith('0') ? '1' : '0') })).status, 401);
  assert.equal((await req('/api/dj/events', { token: 'a'.repeat(64) })).status, 401);
});

test('a token over a day old is renewed; one over 30 days old is refused', async () => {
  const r = await req('/api/dj/events', { token: await tokenIssued(2 * DAY) });
  assert.equal(r.status, 200);
  const renewed = r.headers.get('x-dj-token');
  assert.match(renewed, /^v2\./);
  assert.equal((await req('/api/dj/events', { token: renewed })).status, 200);
  assert.equal((await req('/api/dj/events', { token: await tokenIssued(31 * DAY) })).status, 401);
});

test('sign out all devices invalidates every token', async () => {
  const a = await login(); const b = await tokenIssued(5 * DAY);
  assert.equal((await req('/api/dj/logout-all', { method: 'POST', body: {}, token: a })).status, 200);
  assert.equal((await req('/api/dj/events', { token: a })).status, 401);
  assert.equal((await req('/api/dj/events', { token: b })).status, 401);
  assert.equal((await req('/api/dj/events', { token: await login() })).status, 200);
});

test('daily cron archives events dated 2+ days ago, unless the DJ touched them recently', async () => {
  const token = await login();
  const mk = async (name) => (await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01' }, token })).j.event.id;
  const old = await mk('Old Wedding'); const restored = await mk('Restored Wedding'); const future = await mk('Future Wedding');
  const past = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10);
  await db.prepare('UPDATE events SET event_date = ?, updated_at = ? WHERE id IN (?, ?)').bind(past, Date.now() - 10 * DAY, old, restored).run();
  await db.prepare('UPDATE events SET updated_at = ? WHERE id = ?').bind(Date.now(), restored).run();
  const w = await mf.getWorker();
  await w.scheduled({ cron: '0 10 * * *' });
  const status = async (id) => (await db.prepare('SELECT status FROM events WHERE id = ?').bind(id).first()).status;
  assert.equal(await status(old), 'archived');
  assert.equal(await status(restored), 'active');
  assert.equal(await status(future), 'active');
});

test('a library upload skips queued requests that a genre rule now covers, and bumps rev', async () => {
  const token = await login();
  const polka = ['Old Polka', 'Polka Band', '110|1A|1960|Polka|180'];
  await upload(token, [polka, ['Cron Song', 'Cron Artist'], ['Keep Song', 'Keep Artist']]);
  const ev = (await req('/api/dj/events', { method: 'POST', body: { name: 'Genre Later', date: '2099-07-01' }, token })).j.event;
  const k = groupKey('Cron Song', 'Cron Artist'); const keep = groupKey('Keep Song', 'Keep Artist');
  for (const key of [k, keep]) { const v = await req(`/api/e/${ev.slug}/vote`, { method: 'POST', body: { key, device: 'session-device-00001', name: 'Sarah' } }); assert.equal(v.status, 200, JSON.stringify(v.j)); }
  assert.equal((await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'genre', value: 'Polka' }, token })).status, 200);
  const rev = (await db.prepare('SELECT rev FROM events WHERE id = ?').bind(ev.id).first()).rev;
  await upload(token, [polka, ['Cron Song', 'Cron Artist', '120|8A|1999|Polka|200'], ['Keep Song', 'Keep Artist', '120|8A|1999|Pop|200']]);
  const st = async (key) => (await db.prepare('SELECT status FROM requests WHERE event_id = ? AND song_key = ?').bind(ev.id, key).first()).status;
  assert.equal(await st(k), 'skipped');
  assert.equal(await st(keep), 'queue');
  assert.ok((await db.prepare('SELECT rev FROM events WHERE id = ?').bind(ev.id).first()).rev > rev);
});
