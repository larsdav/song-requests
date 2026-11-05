// Round 7 (planning): timeline times / order / own items, introductions, planning deadline, the couple's change
// log, guests asking for songs that aren't in the library, clean-only nights, song ideas from other events and
// playlist exports for DJ software. Runs the real Worker in Miniflare with an in-memory D1 from schema.sql.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { groupKey, isExplicitVersion, explicitOnly, makeInfo, pathOf, parseSongList } from '../public/lib/songs.js';

const root = new URL('..', import.meta.url).pathname;
const PW = 'test-password';
let mf, db, token;
const SONGS = [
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
const newEvent = async (name, extra = {}) => (await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01', guest_cap: 0, ...extra } })).j.event;
const plan = (ev, sub = '', body) => req(`/api/plan/${ev.plan_token}${sub}`, { method: body ? 'POST' : 'GET', body, dj: false });

before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  const out = join(root, '.wrangler/test-build/worker-round7.mjs');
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

test('explicit versions and file locations (songs.js)', () => {
  assert.equal(isExplicitVersion('Gold Digger (Dirty)'), true);
  assert.equal(isExplicitVersion('Hey Ya! (Intro - Dirty)'), true);
  assert.equal(isExplicitVersion('Dirty Diana'), false);
  assert.equal(isExplicitVersion('(I\'ve Had) The Time of My Life'), false);
  assert.equal(explicitOnly([{ title: 'A (Dirty)' }, { title: 'A (Explicit)' }]), true);
  assert.equal(explicitOnly([{ title: 'A (Dirty)' }, { title: 'A (Clean)' }]), false);
  assert.equal(makeInfo('120', 'Am', '', '', ''), '120|Am|||'); // unchanged without a location
  assert.equal(pathOf(makeInfo('', '', '', '', '', 'Music/a|b.mp3')), 'Music/ab.mp3');
  const p = parseSongList('Title,Artist,BPM,Location\nShout,Isley Brothers,120,/Music/Shout.mp3\n');
  assert.equal(pathOf(p.songs[0].info), '/Music/Shout.mp3');
});

test('timeline: times, not doing this, own items and order; change log lines', async () => {
  const ev = await newEvent('Timeline');
  let r = await plan(ev, '/moment', { id: 'first_dance', song: { key: K['Dancing Queen'] }, time: '19:15' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.j.moments.find((m) => m.id === 'first_dance').time, '19:15');
  assert.equal((await plan(ev, '/moment', { id: 'first_dance', time: '7pm' })).status, 400);
  r = await plan(ev, '/moment', { id: 'garter', skip: true });
  assert.equal(r.j.moments.find((m) => m.id === 'garter').skip, 1);
  r = await plan(ev, '/timeline', { add: 'Dinner', after: 'couple_entrance' });
  const ids = r.j.moments.map((m) => m.id);
  const dinner = r.j.moments.find((m) => m.label === 'Dinner');
  assert.ok(dinner && dinner.custom === 1);
  assert.equal(ids.indexOf(dinner.id), ids.indexOf('couple_entrance') + 1);
  r = await plan(ev, '/moment', { id: dinner.id, time: '18:30', note: 'Jazz, quiet' });
  assert.equal(r.status, 200);
  const order = r.j.moments.map((m) => m.id); order.reverse();
  r = await plan(ev, '/timeline', { order });
  assert.deepEqual(r.j.moments.map((m) => m.id), order);
  assert.equal((await plan(ev, '/timeline', { remove: 'first_dance' })).status, 400);
  r = await plan(ev, '/timeline', { remove: dinner.id });
  assert.ok(!r.j.moments.some((m) => m.id === dinner.id));
  const { j } = await req(`/api/dj/events/${ev.id}/plan`);
  const lines = j.changes.map((c) => c.line);
  assert.ok(lines.includes('💃 First dance: Dancing Queen — ABBA'), lines.join('\n'));
  assert.ok(lines.includes('💃 First dance: at 7:15 PM'));
  assert.ok(lines.includes('💃 Garter toss: not doing this'));
  assert.ok(lines.includes('Added to the timeline: Dinner'));
  assert.ok(lines.includes('💃 Changed the order of the timeline'));
  assert.ok(lines.includes('Removed from the timeline: Dinner'));
  assert.ok(j.plan_edited_at > 0);
  const run = (await req(`/api/dj/events/${ev.id}/runsheet`)).j;
  assert.equal(run.moments[0].id, order.find((id) => id !== dinner.id));
});

test('introductions list and list changes are logged', async () => {
  const ev = await newEvent('Intros');
  let r = await plan(ev, '/intros', { intros: [{ who: 'Siobhan Kelly & Jake Lee', role: 'Maid of honor & best man', say: 'shi-VAWN' }, { who: '', role: 'empty rows are dropped' }] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.j.intros, [{ who: 'Siobhan Kelly & Jake Lee', role: 'Maid of honor & best man', say: 'shi-VAWN' }]);
  assert.equal((await plan(ev, '/intros', { intros: Array.from({ length: 41 }, () => ({ who: 'x' })) })).status, 400);
  await plan(ev, '/must', { key: K.Shout, list: 'must' });
  await plan(ev, '/must', { key: K.Shout, list: 'nice' });
  const { j } = await req(`/api/dj/events/${ev.id}/plan`);
  const lines = j.changes.map((c) => c.line);
  assert.ok(lines.some((l) => l.startsWith('📣 Introduction: Siobhan Kelly & Jake Lee (Maid of honor & best man) — say “shi-VAWN”')), lines.join('\n'));
  assert.ok(lines.includes('Added to ⭐ Must Play: Shout — The Isley Brothers'));
  assert.ok(lines.includes('Moved to 🙂 Nice to Play: Shout — The Isley Brothers'));
  assert.deepEqual((await req(`/api/dj/events/${ev.id}/runsheet`)).j.intros.length, 1);
});

test('planning deadline: read-only the day after, DJ can still edit', async () => {
  const ev = await newEvent('Deadline', { plan_lock: '2020-01-01' });
  assert.equal(ev.plan_lock, '2020-01-01');
  assert.equal(ev.plan_locked, true);
  const g = await plan(ev);
  assert.equal(g.j.locked, true);
  const w = await plan(ev, '/must', { key: K.Shout });
  assert.equal(w.status, 423);
  assert.match(w.j.error, /Planning closed on/);
  const open = await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { plan_lock: '2099-01-01' } });
  assert.equal(open.j.event.plan_locked, false);
  assert.equal((await plan({ plan_token: ev.plan_token }, '/must', { key: K.Shout })).status, 200);
  assert.equal((await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { plan_lock: 'soon' } })).status, 400);
  // Opening the link records "last opened" for the booth (written after the response).
  await plan(ev);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok((await db.prepare('SELECT plan_seen_at FROM events WHERE id = ?').bind(ev.id).first()).plan_seen_at > 0);
});

test('guests ask for a song that is not in the library; DJ answers; guest sees the answer', async () => {
  const ev = await newEvent('Asks');
  const ask = (body, ip = '10.0.0.1') => req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: DEV, name: 'Sam', ...body }, dj: false, ip });
  let r = await ask({ title: 'Mr Brightside', artist: 'The Killers' });
  assert.equal(r.status, 409);
  assert.equal(r.j.inLibrary, true);
  assert.equal(r.j.song.key, K['Mr. Brightside']);
  r = await ask({ title: 'September', artist: 'Earth, Wind & Fire', note: 'For Grandma' });
  assert.equal(r.status, 200, r.text);
  const key = r.j.ask.key;
  assert.equal((await ask({ title: 'September', artist: 'Earth, Wind & Fire' })).j.duplicate, true);
  assert.equal((await ask({ title: 'X', artist: '' })).status, 400);
  assert.equal((await ask({ title: 'Song', name: '' })).j.needName, true);
  const other = await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: 'device-bbbbbbbbbbbbbbbb', name: 'Lee', title: 'september', artist: 'earth, wind & fire' }, dj: false });
  assert.equal(other.status, 200);
  let q = (await req(`/api/dj/events/${ev.id}/requests`)).j;
  assert.equal(q.asks.length, 1);
  assert.deepEqual([q.asks[0].count, q.asks[0].by, q.asks[0].voters, q.asks[0].status], [2, 'Sam', ['Lee'], 'new']);
  assert.equal(q.asks[0].notes[0].note, 'For Grandma');
  assert.equal((await req(`/api/dj/events/${ev.id}/ask`, { method: 'POST', body: { key, action: 'ok' } })).status, 200);
  const mine = await req(`/api/e/${ev.slug}/asks?device=${DEV}`, { dj: false });
  assert.deepEqual(mine.j.asks.map((a) => [a.title, a.status]), [['September', 'ok']]);
  assert.equal(JSON.stringify(mine.j).includes('Sam'), false); // no names back to guests
  // Guest payload stays name-free too.
  assert.equal((await req(`/api/e/${ev.slug}`, { dj: false })).text.includes('Grandma'), false);
  // Artist rule blocks asks for that artist.
  await req(`/api/dj/events/${ev.id}/dnp`, { method: 'POST', body: { rule: 'artist', value: 'ABBA' } });
  assert.equal((await ask({ title: 'Waterloo', artist: 'ABBA' }, '10.0.0.2')).status, 403);
  // Device limit: 3 per 10 minutes.
  const dev2 = 'device-cccccccccccccccc';
  for (const t of ['One', 'Two', 'Three']) assert.equal((await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: dev2, name: 'Kim', title: t + ' song' }, dj: false })).status, 200);
  assert.equal((await req(`/api/e/${ev.slug}/ask`, { method: 'POST', body: { device: dev2, name: 'Kim', title: 'Four song' }, dj: false })).status, 429);
  // Paused events refuse asks.
  await req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { paused: true } });
  assert.equal((await ask({ title: 'Another one' }, '10.0.0.3')).status, 423);
  // CSV export lists asks.
  const csv = await req(`/api/dj/events/${ev.id}/export.csv`);
  assert.match(csv.text, /September,"Earth, Wind & Fire",2,Sam,Lee,will play \(not in library\),Sam: For Grandma/);
  assert.equal((await req(`/api/dj/events/${ev.id}/ask`, { method: 'POST', body: { key, action: 'remove' } })).status, 200);
  q = (await req(`/api/dj/events/${ev.id}/requests`)).j;
  assert.ok(!q.asks.some((a) => a.key === key));
});

test('clean-only nights hide songs the library only has in explicit versions', async () => {
  const ev = await newEvent('Clean', { clean: true });
  assert.equal(ev.clean_only, true);
  const keys = (await req('/api/explicit', { dj: false })).j.keys;
  assert.deepEqual(keys, [K['Gold Digger (Dirty)']]); // Hey Ya! has a clean version
  assert.equal((await req(`/api/e/${ev.slug}`, { dj: false })).j.event.clean, true);
  const vote = (key) => req(`/api/e/${ev.slug}/vote`, { method: 'POST', body: { key, device: DEV, name: 'Sam' }, dj: false });
  const v = await vote(K['Gold Digger (Dirty)']);
  assert.equal(v.status, 403);
  assert.equal(v.j.clean, true);
  assert.equal((await vote(K['Hey Ya! (Clean)'])).status, 200);
  // The couple can switch it off from their page.
  const s = await plan(ev, '/settings', { clean: false });
  assert.equal(s.j.clean, false);
  assert.equal((await vote(K['Gold Digger (Dirty)'])).status, 200);
  const lines = (await req(`/api/dj/events/${ev.id}/plan`)).j.changes.map((c) => c.line);
  assert.ok(lines.includes('🧼 Clean only: off'));
});

test('song ideas only show songs from 2+ other events', async () => {
  const a = await newEvent('Ideas A'), b = await newEvent('Ideas B'), c = await newEvent('Ideas C');
  for (const ev of [a, b]) {
    await req(`/api/dj/events/${ev.id}/request`, { method: 'POST', body: { key: K.Shout } });
    await req(`/api/dj/events/${ev.id}/action`, { method: 'POST', body: { key: K.Shout, action: 'played' } });
    await plan(ev, '/moment', { id: 'first_dance', song: { title: 'At Last', artist: 'Etta James' } });
  }
  await req(`/api/dj/events/${a.id}/request`, { method: 'POST', body: { key: K['Mr. Brightside'] } });
  await req(`/api/dj/events/${a.id}/action`, { method: 'POST', body: { key: K['Mr. Brightside'], action: 'played' } });
  const { j } = await plan(c, '/ideas');
  assert.deepEqual(j.songs.map((s) => [s.title, s.n]), [['Shout', 2]]);
  assert.deepEqual(j.moments.first_dance.map((s) => [s.title, s.n]), [['At Last', 2]]);
  assert.equal((await plan(a, '/ideas')).j.songs.length, 0); // its own plays don't count
});

test('playlist exports: M3U8 with file locations, CSV and text tracklists', async () => {
  const ev = await newEvent('Export', { clean: true });
  await plan(ev, '/moment', { id: 'first_dance', song: { key: K['Dancing Queen'] }, time: '19:15' });
  await plan(ev, '/must', { key: K.Shout });
  await plan(ev, '/must', { key: K['Mr. Brightside'] });
  await plan(ev, '/must', { key: K['Hey Ya! (Clean)'] });
  await plan(ev, '/must', { title: 'Not Here', artist: 'Nobody' });
  await req('/api/dj/settings', { method: 'POST', body: { music_root: '/Users/dj/Music' } });
  const m = await req(`/api/dj/events/${ev.id}/playlist?list=all&format=m3u8`);
  assert.equal(m.status, 200);
  assert.match(m.headers.get('content-disposition'), /export-all\.m3u8/);
  const lines = m.text.split('\r\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.ok(lines.includes('#EXTINF:231,ABBA - Dancing Queen'));
  assert.ok(lines.includes('/Users/dj/Music/ABBA/Arrival/Dancing Queen.mp3'));
  assert.ok(lines.includes('/Volumes/DJ/Shout.mp3')); // absolute stays as is
  assert.ok(lines.some((l) => l.startsWith('# NOT FOUND (no file location in the library upload): The Killers - Mr. Brightside')));
  assert.ok(lines.some((l) => l.startsWith('# NOT FOUND (not in library): Nobody - Not Here')));
  // Clean night: Hey Ya! exports the clean version (which has no location), not the dirty file.
  assert.ok(!m.text.includes('Hey Ya Dirty'));
  assert.equal(m.headers.get('x-found'), '2');
  const csv = await req(`/api/dj/events/${ev.id}/playlist?list=moments&format=csv`);
  assert.match(csv.text, /Moments,1,7:15 PM,First dance,Dancing Queen,ABBA,Dancing Queen,100,8A,,yes,\/Users\/dj\/Music\/ABBA\/Arrival\/Dancing Queen\.mp3/);
  const txt = await req(`/api/dj/events/${ev.id}/playlist?list=must&format=txt`);
  assert.match(txt.text, /MUST PLAY\r\nThe Isley Brothers - Shout\r\n/);
  assert.equal((await req(`/api/dj/events/${ev.id}/playlist?list=all`, { dj: false })).status, 401);
  await req('/api/dj/settings', { method: 'POST', body: { music_root: 'D:\\Music' } });
  const w = await req(`/api/dj/events/${ev.id}/playlist?list=moments&format=m3u8`);
  assert.ok(w.text.includes('D:\\Music\\ABBA\\Arrival\\Dancing Queen.mp3'));
});

test('email test endpoint says when email is not set up', async () => {
  const r = await req('/api/dj/email-test', { method: 'POST', body: {} });
  assert.equal(r.status, 501);
  assert.equal((await req('/api/dj/library')).j.email, false);
});
