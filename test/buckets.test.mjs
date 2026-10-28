// Genre groups ("bucket" Do Not Play rules): the GENRE_BUCKETS table in public/lib/songs.js, and the
// rules end to end in the real Worker (Miniflare + in-memory local D1 from schema.sql).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { groupKey, normGenre, bucketOf, bucketValue, GENRE_BUCKETS, GENRE_UNBUCKETED } from '../public/lib/songs.js';

const root = new URL('..', import.meta.url).pathname;

// ---------- the table ----------
const libraryGenres = readFileSync(join(root, 'test/fixtures/library-genres.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));

test('20 genre groups with unique names', () => {
  assert.equal(GENRE_BUCKETS.length, 20);
  assert.equal(new Set(GENRE_BUCKETS.map((b) => bucketValue(b.name))).size, 20);
});
test('every genre tag in the library is in exactly one group or on the deliberate unbucketed list', () => {
  const unbucketed = new Set(GENRE_UNBUCKETED.map(normGenre));
  const missing = libraryGenres.filter((g) => normGenre(g) && !bucketOf(g) && !unbucketed.has(normGenre(g)));
  assert.deepEqual(missing, [], 'tags with no group: add them to GENRE_BUCKETS or GENRE_UNBUCKETED');
  const seen = new Map();
  for (const [where, list] of [...GENRE_BUCKETS.map((b) => [b.name, b.genres]), ['unbucketed', GENRE_UNBUCKETED]]) {
    for (const g of list) {
      const k = normGenre(g);
      assert.ok(k || where === 'unbucketed', `empty tag in ${where}`);
      assert.ok(!seen.has(k), `"${g}" is listed in both ${seen.get(k)} and ${where}`);
      seen.set(k, where);
    }
  }
});
test('judgement calls and lookups ignore case and punctuation', () => {
  const cases = { 'Broadway & Vocalists': 'Jazz, Swing & Standards', 'PROMO ONLY--Urban Radio': 'Hip-Hop & Rap', 'Rap/R&B': 'Hip-Hop & Rap',
    Disco: 'Dance & Electronic', "60's Rock/Pop": 'Oldies & Decades', "70's": 'Oldies & Decades', "80's": 'Oldies & Decades', "90's": 'Oldies & Decades',
    'Old School': 'Oldies & Decades', '2 Step': 'Country', 'Two Step (slow)': 'Country', 'Tush Push': 'Country', 'Double Two': 'Country',
    'Club; Tango': 'Latin', 'Punk Rock; Drum Solo': 'Alternative & Punk', 'hip hop / rap': 'Hip-Hop & Rap', 'r&b': 'R&B, Soul & Funk', 'Raices': 'Latin' };
  for (const [g, b] of Object.entries(cases)) assert.equal(bucketOf(g), b, g);
  for (const g of ['Slow', 'Ballad', 'Love Songs', 'Med. Slow', 'Other', 'Miscellaneous', 'Unclassifiable', 'Misc', 'default', 'Ballroom', 'Cha Cha', 'Waltz', 'Events', '', 'Some New Tag']) assert.equal(bucketOf(g), '', g);
});

// ---------- end to end ----------
const PW = 'test-password';
const BASE = 'http://sr.test';
let mf, db, auth;
const LIB1 = [['In Da Club', '50 Cent', 'Hip Hop/Rap'], ['Low', 'Flo Rida', 'PROMO ONLY--Urban Radio'], ['No Diggity', 'Blackstreet', 'Rap/R&B'],
  ['Shout', 'The Isley Brothers', 'Oldies'], ['Friends In Low Places', 'Garth Brooks', 'Country'], ['Tennessee Whiskey', 'Chris Stapleton', 'Contemporary Country'],
  ['Tush Push Song', 'Line Dance Crew', 'Tush Push'], ['Uptown Funk', 'Mark Ronson', 'Pop'], ['Perfect', 'Ed Sheeran', 'Slow']];
const gk = (t, a) => groupKey(t, a);
async function req(path, { method = 'GET', body, dj = false } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.' + Math.floor(Math.random() * 200) };
  if (dj) headers.authorization = 'Bearer ' + auth;
  const r = await mf.dispatchFetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j };
}
async function upload(songs) {
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: songs.map(([t, a, g]) => [t, a, `100|8A|2001|${g}|200`]) }, dj: true });
  const c = await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, dj: true });
  assert.equal(c.status, 200, JSON.stringify(c.j));
}
async function newEvent(name) {
  const r = await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01' }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j.event;
}
const blocked = async (slug) => new Set((await req(`/api/e/${slug}/blocked`)).j.keys);
const vote = (slug, t, a, n) => req(`/api/e/${slug}/vote`, { method: 'POST', body: { key: gk(t, a), device: `device-bucket-${String(n).padStart(6, '0')}`, name: 'Sarah' } });

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-buckets.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  auth = (await req('/api/dj/login', { method: 'POST', body: { password: PW } })).j.token;
  await upload(LIB1);
});
after(async () => { if (mf) await mf.dispose(); });

test('genre lists carry groups with song counts, plus the raw tags', async () => {
  const ev = await newEvent('Genre Lists');
  const token = (await db.prepare('SELECT plan_token FROM events WHERE id = ?').bind(ev.id).first()).plan_token;
  for (const path of ['/api/dj/genres', `/api/plan/${token}/genres`]) {
    const r = await req(path, { dj: path.startsWith('/api/dj') });
    assert.equal(r.status, 200);
    const hh = r.j.buckets.find((b) => b.bucket === 'Hip-Hop & Rap');
    assert.equal(hh.n, 3); assert.equal(hh.value, 'hip hop and rap');
    assert.deepEqual([...hh.genres].sort(), ['Hip Hop/Rap', 'PROMO ONLY--Urban Radio', 'Rap/R&B']);
    assert.equal(r.j.buckets.find((b) => b.bucket === 'Country').n, 3);
    assert.ok(!r.j.buckets.some((b) => b.genres.includes('Slow')), 'unbucketed tags are in no group');
    assert.ok(r.j.genres.some((g) => g.genre === 'Slow'), 'raw tags are still listed');
  }
});

test('a bucket rule blocks every tag in the group (/blocked and the vote check), and only those', async () => {
  const ev = await newEvent('Bucket Rule');
  const r = await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'bucket', value: 'Hip-Hop & Rap' }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const rule = r.j.rules.find((x) => x.kind === 'bucket');
  assert.equal(rule.value, 'hip hop and rap'); assert.equal(rule.label, 'Hip-Hop & Rap'); assert.equal(rule.n, 3);
  const keys = await blocked(ev.slug);
  for (const [t, a] of LIB1.slice(0, 3)) assert.ok(keys.has(gk(t, a)), `${t} blocked`);
  assert.equal(keys.size, 3);
  // ruleFor (the server-side vote check) uses the group table, not the stored keys.
  const v = await vote(ev.slug, 'Low', 'Flo Rida', 1);
  assert.equal(v.status, 403, JSON.stringify(v.j));
  assert.equal((await vote(ev.slug, 'Shout', 'The Isley Brothers', 2)).status, 200);
  // Couple can't Must Play a song a group rule blocks; message names the group.
  const token = (await db.prepare('SELECT plan_token FROM events WHERE id = ?').bind(ev.id).first()).plan_token;
  const m = await req(`/api/plan/${token}/must`, { method: 'POST', body: { key: gk('In Da Club', '50 Cent') } });
  assert.equal(m.status, 409); assert.match(m.j.error, /Genre group: Hip-Hop & Rap/);
  // Duplicates, unknown groups, removal.
  assert.equal((await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'bucket', value: 'hip-hop & rap' }, dj: true })).status, 409);
  assert.equal((await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'bucket', value: 'Polka Metal' }, dj: true })).status, 400);
  const rm = await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'bucket', value: 'hip hop and rap', remove: true }, dj: true });
  assert.equal(rm.status, 200); assert.equal(rm.j.rules.length, 0);
  assert.equal((await blocked(ev.slug)).size, 0);
});

test('couples can add a bucket rule too', async () => {
  const ev = await newEvent('Couple Bucket');
  const token = (await db.prepare('SELECT plan_token FROM events WHERE id = ?').bind(ev.id).first()).plan_token;
  const r = await req(`/api/plan/${token}/dnp`, { method: 'POST', body: { rule: 'bucket', value: 'Country' } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const keys = await blocked(ev.slug);
  for (const t of ['Friends In Low Places', 'Tennessee Whiskey', 'Tush Push Song']) assert.ok(keys.has(gk(t, LIB1.find((s) => s[0] === t)[1])), t);
  assert.equal(keys.size, 3);
});

test('old genre rules behave exactly as before', async () => {
  const ev = await newEvent('Old Genre Rule');
  const r = await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'genre', value: 'Country' }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const rule = r.j.rules[0];
  assert.equal(rule.kind, 'genre'); assert.equal(rule.value, 'country'); assert.equal(rule.n, 2);
  const keys = await blocked(ev.slug);
  assert.ok(keys.has(gk('Friends In Low Places', 'Garth Brooks')) && keys.has(gk('Tennessee Whiskey', 'Chris Stapleton')));
  assert.ok(!keys.has(gk('Tush Push Song', 'Line Dance Crew')), 'word match only: "Tush Push" is in the Country group but not matched by a genre rule');
  assert.equal((await vote(ev.slug, 'Tush Push Song', 'Line Dance Crew', 3)).status, 200);
  assert.equal((await vote(ev.slug, 'Friends In Low Places', 'Garth Brooks', 4)).status, 403);
});

test('bucket and genre rules re-match after a library upload', async () => {
  const ev = await newEvent('Re-match');
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'bucket', value: 'Hip-Hop & Rap' }, dj: true });
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'genre', value: 'Country' }, dj: true });
  const before = (await req(`/api/dj/events/${ev.id}/rules`, { dj: true })).j.rules;
  assert.equal(before.find((x) => x.kind === 'bucket').n, 3);
  // New library: one hip-hop song dropped, two added under tags the old library didn't have.
  const LIB2 = [...LIB1.filter((s) => s[0] !== 'Low'), ['Gangsta Track', 'Some Rapper', 'Gangsta'], ['Old School Joint', 'Classic MC', 'Old School Hip Hop'],
    ['Wagon Wheel', 'Darius Rucker', 'General Country']];
  await upload(LIB2);
  const after = (await req(`/api/dj/events/${ev.id}/rules`, { dj: true })).j.rules;
  assert.equal(after.find((x) => x.kind === 'bucket').n, 4);
  assert.equal(after.find((x) => x.kind === 'genre').n, 3);
  const keys = await blocked(ev.slug);
  assert.ok(keys.has(gk('Gangsta Track', 'Some Rapper')) && keys.has(gk('Old School Joint', 'Classic MC')) && keys.has(gk('Wagon Wheel', 'Darius Rucker')));
  assert.ok(!keys.has(gk('Low', 'Flo Rida')));
  assert.equal((await vote(ev.slug, 'Gangsta Track', 'Some Rapper', 5)).status, 403);
  await upload(LIB1); // leave the shared library as the other tests expect
});
