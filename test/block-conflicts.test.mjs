// The couple's songs and Do Not Play never conflict silently (issue #2): typed songs can't get past an artist block,
// a couple's artist block checks their typed songs too, and when the DJ blocks a song the couple asked for, the
// block wins but is marked on the couple's page, in the DJ booth's Couple tab and on the run sheet.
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
let mf, token;
const SONGS = [['Friends in Low Places', 'Garth Brooks'], ['Treasure', 'Bruno Mars'], ['Marry You', 'Bruno Mars'], ['Wagon Wheel', 'Darius Rucker'], ['Shout', 'The Isley Brothers'],
  ['Crazy Train', 'Ozzy Osbourne', '138|Am|1980|Heavy Metal|290']];
const K = SONGS.map(([t, a]) => groupKey(t, a));

async function req(path, { method = 'GET', body, dj = true } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (dj) headers.authorization = 'Bearer ' + token;
  const r = await mf.dispatchFetch('http://sr.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, j: await r.json().catch(() => null) };
}
const newEvent = async (name) => (await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01' } })).j.event;
const plan = (ev, sub = '', body) => req(`/api/plan/${ev.plan_token}${sub}`, body === undefined ? { dj: false } : { method: 'POST', body, dj: false });
const find = (list, title) => list.find((m) => m.title === title);

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-block-conflicts.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  const db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  token = (await req('/api/dj/login', { method: 'POST', body: { password: PW }, dj: false })).j.token;
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {} });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS } });
  await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' } });
});
after(async () => { if (mf) await mf.dispose(); });

test('a typed song by a blocked artist is refused on Must Play and Nice to Play, like a library song', async () => {
  const ev = await newEvent('Typed Blocked');
  assert.equal((await plan(ev, '/dnp', { rule: 'artist', value: 'Garth Brooks' })).status, 200);
  const lib = await plan(ev, '/must', { key: K[0], list: 'must' });
  assert.equal(lib.status, 409);
  for (const list of ['must', 'nice']) {
    const typed = await plan(ev, '/must', { title: 'The Dance (acoustic)', artist: 'Garth Brooks', list });
    assert.equal(typed.status, 409, `${list}: ${JSON.stringify(typed.j)}`);
    assert.equal(typed.j.error, lib.j.error);
  }
  // a featured credit or a leading "The" makes no difference; an unrelated typed song is fine
  assert.equal((await plan(ev, '/must', { title: 'Standing Outside the Fire', artist: 'Garth Brooks feat. Nobody', list: 'must' })).status, 409);
  assert.equal((await plan(ev, '/dnp', { rule: 'artist', value: 'Isley Brothers' })).status, 200);
  assert.equal((await plan(ev, '/must', { title: 'Twist and Shout (live)', artist: 'The Isley Brothers', list: 'nice' })).status, 409);
  assert.equal((await plan(ev, '/must', { title: 'Our Song (Live)', artist: 'The Probes', list: 'must' })).status, 200);
});

test("a couple's artist block is refused while a typed song by that artist is on their lists", async () => {
  const ev = await newEvent('Typed Then Rule');
  assert.equal((await plan(ev, '/must', { title: 'The Dance (acoustic)', artist: 'Garth Brooks', list: 'nice' })).status, 200);
  const r = await plan(ev, '/dnp', { rule: 'artist', value: 'Garth Brooks' });
  assert.equal(r.status, 409, JSON.stringify(r.j));
  assert.match(r.j.error, /The Dance \(acoustic\).*Nice to Play/);
});

test("when the DJ blocks what the couple asked for, the block is added and the song is marked everywhere", async () => {
  const ev = await newEvent('DJ Blocks');
  await plan(ev, '/must', { key: K[1], list: 'must' });                                               // Treasure, Bruno Mars
  await plan(ev, '/must', { key: K[3], list: 'nice' });                                               // Wagon Wheel
  await plan(ev, '/must', { title: 'Grenade (live)', artist: 'Bruno Mars', list: 'nice' });           // typed, same artist
  await plan(ev, '/must', { key: K[4], list: 'must' });                                               // Shout: stays clear
  await plan(ev, '/moment', { id: 'first_dance', song: { key: K[2] } });                              // Marry You, Bruno Mars
  assert.equal((await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'artist', value: 'Bruno Mars' } })).status, 200);
  assert.equal((await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { key: K[3] } })).status, 200);

  const c = (await plan(ev)).j;
  assert.ok(find(c.must, 'Treasure'), 'the song stays on the list: the DJ decides, nothing is removed');
  assert.deepEqual(find(c.must, 'Treasure').blocked, { by: 'dj', label: 'Artist: Bruno Mars' });
  assert.deepEqual(find(c.nice, 'Wagon Wheel').blocked, { by: 'dj', label: 'Do Not Play' });
  assert.deepEqual(find(c.nice, 'Grenade (live)').blocked, { by: 'dj', label: 'Artist: Bruno Mars' });
  assert.equal(find(c.must, 'Shout').blocked, null);
  assert.deepEqual(c.moments.find((m) => m.id === 'first_dance').blocked, { by: 'dj', label: 'Artist: Bruno Mars' });
  assert.ok(!JSON.stringify(c.rules).includes('"keys"'), "the couple's page doesn't get the rules' song keys");

  const booth = (await req(`/api/dj/events/${ev.id}/plan`)).j;
  assert.deepEqual(find(booth.must, 'Treasure').blocked, { by: 'dj', label: 'Artist: Bruno Mars' });
  assert.deepEqual(booth.moments.find((m) => m.id === 'first_dance').blocked, { by: 'dj', label: 'Artist: Bruno Mars' });
  const sheet = (await req(`/api/dj/events/${ev.id}/runsheet`)).j;
  assert.deepEqual(find(sheet.nice, 'Wagon Wheel').blocked, { by: 'dj', label: 'Do Not Play' });
  assert.deepEqual(sheet.moments.find((m) => m.id === 'first_dance').blocked, { by: 'dj', label: 'Artist: Bruno Mars' });

  // lifting the blocks clears the marks
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'artist', value: 'bruno mars', remove: true } });
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { key: K[3], remove: true } });
  const after = (await plan(ev)).j;
  assert.equal(find(after.must, 'Treasure').blocked, null);
  assert.equal(find(after.nice, 'Wagon Wheel').blocked, null);
  assert.equal(after.moments.find((m) => m.id === 'first_dance').blocked, null);
});

test('a DJ genre block marks a library song on the list; the exports say so instead of loading it', async () => {
  const ev = await newEvent('DJ Genre');
  await plan(ev, '/must', { key: K[5], list: 'must' });                                               // Crazy Train, Heavy Metal
  await plan(ev, '/must', { key: K[3], list: 'must' });                                               // Wagon Wheel: no genre
  assert.equal((await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'genre', value: 'Heavy Metal' } })).status, 200);
  const c = (await plan(ev)).j;
  assert.deepEqual(find(c.must, 'Crazy Train').blocked, { by: 'dj', label: 'Genre: Heavy Metal' });
  assert.equal(find(c.must, 'Wagon Wheel').blocked, null);
  const get = async (format) => (await mf.dispatchFetch(`http://sr.test/api/dj/events/${ev.id}/playlist?list=must&format=${format}`, { headers: { authorization: 'Bearer ' + token } })).text();
  const m3u = await get('m3u8');
  assert.match(m3u, /# BLOCKED \(Genre: Heavy Metal\): Ozzy Osbourne - Crazy Train/);
  assert.ok(!m3u.includes('#EXTINF:290,Ozzy Osbourne - Crazy Train'), 'a blocked song is not a playable entry');
  assert.match(await get('csv'), /Crazy Train,Ozzy Osbourne,.*,Genre: Heavy Metal\r\n/);
  assert.match(await get('txt'), /Ozzy Osbourne - Crazy Train \(BLOCKED: Genre: Heavy Metal\)/);
});

test('a moment song the couple picks while it is blocked is marked, not refused', async () => {
  const ev = await newEvent('Moment Blocked');
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { key: K[0] } });
  const r = await plan(ev, '/moment', { id: 'last_song', song: { key: K[0] } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.deepEqual(r.j.moments.find((m) => m.id === 'last_song').blocked, { by: 'dj', label: 'Do Not Play' });
});
