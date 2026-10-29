// What a library upload does to existing event data: accented artist rules still find their songs, and songs
// the couple typed in ("not in library yet") become library items once the library has them.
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

async function req(path, { method = 'GET', body } = {}) {
  const r = await mf.dispatchFetch('http://sr.test' + path, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, j: await r.json().catch(() => null) };
}
async function upload(songs) {
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {} });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs } });
  assert.equal((await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' } })).status, 200);
}
const newEvent = async (name) => (await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01' } })).j.event;
const LIB = [['Halo', 'Beyoncé'], ['My Heart Will Go On', 'Céline Dion'], ['Feeling Good', 'Michael Bublé'], ['Thunderstruck', 'AC/DC'], ['September', 'Earth, Wind & Fire']];

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-library-refresh.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  mf = new Miniflare({ modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW } });
  db = await mf.getD1Database('DB');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  const r = await mf.dispatchFetch('http://sr.test/api/dj/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  token = (await r.json()).token;
  await upload(LIB);
});
after(async () => { if (mf) await mf.dispose(); });

test('artist rules find accented names, typed with or without the accent', async () => {
  for (const [typed, title] of [['Beyoncé', 'Halo'], ['Celine Dion', 'My Heart Will Go On'], ['Michael Bublé', 'Feeling Good'], ['AC/DC', 'Thunderstruck'], ['Earth, Wind & Fire', 'September']]) {
    const ev = await newEvent(`Accent ${typed}`);
    const r = await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'artist', value: typed } });
    assert.equal(r.status, 200, `${typed}: ${JSON.stringify(r.j)}`);
    const { j } = await req(`/api/dj/events/${ev.id}/rules`);
    const song = LIB.find(([t]) => t === title);
    assert.deepEqual(j.rules[0].keys, [groupKey(song[0], song[1])], typed);
  }
});

test('a typed-in song becomes a library item when an upload brings it in', async () => {
  const ev = await newEvent('Typed Later');
  const P = `/api/plan/${ev.plan_token}`;
  await req(`${P}/must`, { method: 'POST', body: { title: 'Brand New Song', artist: 'New Artist', note: 'dinner', list: 'must' } });
  await req(`${P}/must`, { method: 'POST', body: { title: 'Still Missing', artist: 'Nobody', list: 'nice' } });
  await req(`${P}/moment`, { method: 'POST', body: { id: 'first_dance', song: { title: 'Brand New Song', artist: 'New Artist' } } });
  assert.equal((await req(P)).j.must[0].in_library, 0);

  await upload([...LIB, ['Brand New Song', 'New Artist']]);
  const g = groupKey('Brand New Song', 'New Artist');
  const st = (await req(P)).j;
  assert.deepEqual(st.must.map((m) => [m.key, m.in_library, m.note]), [[g, 1, 'dinner']]);
  assert.deepEqual(st.nice.map((m) => m.in_library), [0]); // not in the library: unchanged
  const fd = st.moments.find((m) => m.id === 'first_dance');
  assert.deepEqual([fd.key, fd.in_library], [g, 1]);

  // Editing the note (the page sends title + artist for typed songs) updates the one item.
  const ed = await req(`${P}/must`, { method: 'POST', body: { title: 'Brand New Song', artist: 'New Artist', note: 'first song of dinner', list: 'must' } });
  assert.deepEqual(ed.j.must.map((m) => [m.key, m.note]), [[g, 'first song of dinner']]);
});
