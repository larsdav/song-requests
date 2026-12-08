// Limits that stop a script filling the database mid-event: the per-network limit on guest writes (GUEST_LIMIT,
// a whole IPv6 /64 counts once, checked before any database work), the per-event ceilings on votes, new songs and
// asks, and the daily cron deleting the votes of events archived over a year ago.
// Runs the real Worker in Miniflare with a real (local) rate limiting binding and an in-memory D1 from schema.sql.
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
const DAY = 86400000;
const NET_LIMIT = 5; // GUEST_LIMIT here; wrangler.toml has the real figure
const SONGS = Array.from({ length: 12 }, (_, i) => [`Cap Song ${'ABCDEFGHIJKL'[i]}`, `Cap Artist ${'ABCDEFGHIJKL'[i]}`]);
const gk = (i) => groupKey(SONGS[i % SONGS.length][0], SONGS[i % SONGS.length][1]);
let mf, db, auth, devN = 0, ipN = 0;
const newDev = () => `vl-device-${String(++devN).padStart(10, '0')}`;
const newIp4 = () => { ++ipN; return `10.9.${ipN >> 8}.${ipN & 255}`; }; // a fresh address for tests that aren't about the network limit

async function req(path, { method = 'GET', body, dj = false, ip = newIp4() } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': ip };
  if (dj) headers.authorization = 'Bearer ' + auth;
  const r = await mf.dispatchFetch('http://sr.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, headers: r.headers };
}
const vote = (slug, song, ip, device = newDev()) => req(`/api/e/${slug}/vote`, { method: 'POST', body: { key: gk(song), device, name: 'Sarah' }, ip });
const ask = (slug, title, ip, device = newDev()) => req(`/api/e/${slug}/ask`, { method: 'POST', body: { title, artist: 'Nobody Known', device, name: 'Sarah' }, ip });
const count = async (sql, ...args) => (await db.prepare(sql).bind(...args).first()).n;

let out;
// A Worker with its own database and the test library; sets mf, db and auth (the tests run one at a time).
// A second worker, "burst", sends a batch of requests to the app at once from inside the runtime (requests sent
// from Node may queue on one connection, so they would never overlap).
const BURST_WORKER = `export default { async fetch(request, env) {
  const list = await request.json();
  const out = await Promise.all(list.map(async (r) => {
    const res = await env.APP.fetch('http://sr.test' + r.path, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': r.ip }, body: JSON.stringify(r.body) });
    return { status: res.status, j: await res.json().catch(() => null) };
  }));
  return Response.json(out);
} };`;
async function start(options) {
  mf = new Miniflare({ workers: [
    { name: 'app', modules: true, scriptPath: out, compatibilityDate: '2026-05-01', d1Databases: ['DB'], bindings: { DJ_PASSWORD: PW }, ...options },
    { name: 'burst', modules: true, script: BURST_WORKER, compatibilityDate: '2026-05-01', serviceBindings: { APP: 'app' } },
  ] });
  db = await mf.getD1Database('DB', 'app');
  const sql = readFileSync(join(root, 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  auth = (await req('/api/dj/login', { method: 'POST', body: { password: PW } })).j.token;
  const { j: b } = await req('/api/dj/library/begin', { method: 'POST', body: {}, dj: true });
  await req('/api/dj/library/chunk', { method: 'POST', body: { uploadId: b.uploadId, songs: SONGS }, dj: true });
  assert.equal((await req('/api/dj/library/commit', { method: 'POST', body: { uploadId: b.uploadId, source: 'test' }, dj: true })).status, 200);
  return { mf, db, auth };
}
before(async () => {
  execFileSync('node', [join(root, 'scripts/build.mjs')], { stdio: 'ignore' });
  out = join(root, '.wrangler/test-build/worker-vote-limits.mjs');
  await build({ entryPoints: [join(root, 'src/worker.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  await start({ ratelimits: { GUEST_LIMIT: { namespace_id: '9001', simple: { limit: NET_LIMIT, period: 60 } } } });
});
after(async () => { if (mf) await mf.dispose(); });

async function newEvent(name) {
  const r = await req('/api/dj/events', { method: 'POST', body: { name, date: '2099-06-01', guest_cap: 0 }, dj: true });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  return r.j.event;
}

test('rotating IPv6 addresses inside one /64 hits the network limit; another /64 does not', async () => {
  const ev = await newEvent('IPv6 Rotation');
  // a new phone id and a new address every time, all inside 2001:db8:aa:1::/64
  for (let i = 1; i <= NET_LIMIT; i++) assert.equal((await vote(ev.slug, i, `2001:db8:aa:1::${i}`)).status, 200, `vote ${i}`);
  for (const ip of ['2001:db8:aa:1:dead:beef:0:1', '2001:0DB8:00aa:0001:ffff:ffff:ffff:ffff']) {
    const r = await vote(ev.slug, 0, ip);
    assert.equal(r.status, 429, ip);
    assert.equal(r.j.limit, 'ip');
    assert.match(r.j.error, /Lots of requests right now/);
    assert.equal(r.headers.get('retry-after'), '10');
  }
  assert.equal((await vote(ev.slug, 0, '2001:db8:aa:2::1')).status, 200, 'the next /64 is another network');
  // asks are guest writes too, counted under the same limit
  assert.equal((await ask(ev.slug, 'Some Unknown Song', '2001:db8:aa:1::77')).status, 429);
});

test('IPv4 addresses still count one by one', async () => {
  const ev = await newEvent('IPv4');
  for (let i = 0; i < NET_LIMIT; i++) assert.equal((await vote(ev.slug, i, '198.51.100.40')).status, 200, `vote ${i + 1}`);
  assert.equal((await vote(ev.slug, 9, '198.51.100.40')).status, 429);
  assert.equal((await vote(ev.slug, 9, '198.51.100.41')).status, 200, 'the next address is not limited');
});

test('the network limit is checked before the database: a refused request writes nothing', async () => {
  const ev = await newEvent('Before DB');
  const ip = '2001:db8:cc:7::1';
  for (let i = 0; i < NET_LIMIT; i++) assert.equal((await vote(ev.slug, i, `2001:db8:cc:7::${i + 10}`)).status, 200);
  const before = [await count('SELECT COUNT(*) AS n FROM votes'), await count('SELECT COUNT(*) AS n FROM song_asks'), await count('SELECT COUNT(*) AS n FROM requests')];
  assert.equal((await vote(ev.slug, 11, ip)).status, 429);
  assert.equal((await ask(ev.slug, 'Never Stored Song', ip)).status, 429);
  // an event that doesn't exist answers 429, not 404: nothing was looked up
  assert.equal((await vote('no-such-event', 0, ip)).status, 429);
  assert.equal((await ask('no-such-event', 'Never Stored Song', ip)).status, 429);
  assert.deepEqual([await count('SELECT COUNT(*) AS n FROM votes'), await count('SELECT COUNT(*) AS n FROM song_asks'), await count('SELECT COUNT(*) AS n FROM requests')], before);
});

test('a GUEST_LIMIT (or LOGIN_LIMIT) that fails lets guests (and the DJ) through to the other checks', async () => {
  const main = { mf, db, auth };
  // bindings whose .limit() throws (here service bindings that have no such method and answer with an error)
  const down = async () => { throw new Error('limiter down'); };
  try {
    // inside the try, so a start that fails (the DJ can't sign in) still disposes its Miniflare and fails, not hangs
    await start({ serviceBindings: { GUEST_LIMIT: down, LOGIN_LIMIT: down } });
    assert.ok(auth, 'the DJ could still sign in');
    assert.equal((await req('/api/dj/login', { method: 'POST', body: { password: 'wrong' } })).status, 401, 'the password is still checked');
    const ev = await newEvent('Limiter Down');
    const phone = newDev();
    for (let i = 0; i < 8; i++) assert.equal((await vote(ev.slug, i, '198.51.100.40', phone)).status, 200, `vote ${i + 1}`);
    const r = await vote(ev.slug, 9, '198.51.100.40', phone);
    assert.equal(r.status, 429);
    assert.equal(r.j.limit, 'device', 'the database limit still applies');
    assert.equal((await ask(ev.slug, 'Some Unknown Song', '198.51.100.41')).status, 200);
  } finally {
    if (mf !== main.mf) await mf.dispose();
    ({ mf, db, auth } = main);
  }
});

// Fill an event's tables straight in SQL (as many rows as a script would need minutes of requests for).
async function fill(evId, { songs, votes }) {
  await db.prepare(`INSERT INTO votes (event_id, song_key, device, ip, note, created_at, name)
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?3 - 1)
    SELECT ?1, 'zz' || (i % ?2), 'fill-' || ?1 || '-' || i, '', '', 1, 'X' FROM n`).bind(evId, songs, votes).run();
  await db.prepare(`INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at)
    SELECT event_id, song_key, 'Filler', '', 'queue', COUNT(*), 1, 1 FROM votes WHERE event_id = ? AND song_key LIKE 'zz%' GROUP BY song_key`).bind(evId).run();
}

test('an event takes at most 2,000 different songs: past that, new songs are refused politely, upvotes still work', async () => {
  const ev = await newEvent('Songs Full');
  assert.equal((await vote(ev.slug, 0, newIp4())).status, 200);
  await fill(ev.id, { songs: 1999, votes: 1999 });
  assert.equal(await count('SELECT COUNT(*) AS n FROM requests WHERE event_id = ?', ev.id), 2000);
  const r = await vote(ev.slug, 1, newIp4());
  assert.equal(r.status, 409);
  assert.equal(r.j.limit, 'event');
  assert.match(r.j.error, /full/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM requests WHERE event_id = ?', ev.id), 2000, 'no new song was added');
  assert.equal((await vote(ev.slug, 0, newIp4())).status, 200, 'an upvote on a song already there is fine');
});

test('an event takes at most 20,000 votes: past that, votes are refused politely and nothing is written', async () => {
  const ev = await newEvent('Votes Full');
  assert.equal((await vote(ev.slug, 0, newIp4())).status, 200);
  await fill(ev.id, { songs: 10, votes: 19999 });
  assert.equal(await count('SELECT COUNT(*) AS n FROM votes WHERE event_id = ?', ev.id), 20000);
  for (const song of [0, 1]) { // an upvote and a new song
    const r = await vote(ev.slug, song, newIp4());
    assert.equal(r.status, 409, `song ${song}: ${JSON.stringify(r.j)}`);
    assert.equal(r.j.limit, 'event');
    assert.match(r.j.error, /Thanks/);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM votes WHERE event_id = ?', ev.id), 20000);
  assert.equal((await vote((await newEvent('Next Party')).slug, 0, newIp4())).status, 200, 'another event is unaffected');
});

test('an event takes at most 2,000 asks: past that, asks are refused politely', async () => {
  const ev = await newEvent('Asks Full');
  assert.equal((await ask(ev.slug, 'Asked Song Zero', newIp4())).status, 200);
  const key = (await db.prepare('SELECT ask_key FROM song_asks WHERE event_id = ?').bind(ev.id).first()).ask_key;
  // 1,999 more phones asking for 100 songs (well under the 300 different songs an event takes)
  await db.prepare(`INSERT INTO song_asks (event_id, ask_key, device, title, artist, status, created_at, updated_at)
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1998)
    SELECT ?1, CASE WHEN i % 100 = 0 THEN ?2 ELSE 'fzz' || (i % 100) END, 'askfill-' || i, 'Filler', '', 'new', 1, 1 FROM n`).bind(ev.id, key).run();
  assert.equal(await count('SELECT COUNT(*) AS n FROM song_asks WHERE event_id = ?', ev.id), 2000);
  const r = await ask(ev.slug, 'Asked Song Zero', newIp4()); // a song already asked for, from a new phone
  assert.equal(r.status, 409, JSON.stringify(r.j));
  assert.equal(r.j.limit, 'event');
  assert.equal(await count('SELECT COUNT(*) AS n FROM song_asks WHERE event_id = ?', ev.id), 2000);
});

// A burst of new requests at once against an event one short of a ceiling: the check inside the insert (same
// transaction) lets exactly one through, whatever the checks before it saw. A few bursts per test, each at its
// own event, so the requests overlapping is not left to one roll of the dice.
const ROUNDS = 3, BURST = 20;
// make(i) gives the i-th request as { path, body, ip }; all n go out together.
async function burst(make, n = BURST) {
  const r = await (await mf.getWorker('burst')).fetch('http://burst/', { method: 'POST', body: JSON.stringify(Array.from({ length: n }, (_, i) => make(i))) });
  return r.json();
}
const voteReq = (slug, song) => ({ path: `/api/e/${slug}/vote`, body: { key: gk(song), device: newDev(), name: 'Sarah' }, ip: newIp4() });
const stored = (rs) => rs.filter((r) => r.status === 200).length;

test('a burst of new songs at an event one short of 2,000 stores exactly one', async () => {
  for (let round = 0; round < ROUNDS; round++) {
    const ev = await newEvent(`Songs Burst ${round}`);
    await fill(ev.id, { songs: 1999, votes: 1999 });
    const rs = await burst((i) => voteReq(ev.slug, i + 1), 11); // 11 different songs not on the list yet
    assert.equal(stored(rs), 1, JSON.stringify(rs.map((r) => r.status)));
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.j.limit === 'event'));
    assert.equal(await count('SELECT COUNT(*) AS n FROM requests WHERE event_id = ?', ev.id), 2000);
  }
});

test('a burst of votes at an event one short of 20,000 stores exactly one', async () => {
  for (let round = 0; round < ROUNDS; round++) {
    const ev = await newEvent(`Votes Burst ${round}`);
    await fill(ev.id, { songs: 10, votes: 19999 });
    const rs = await burst((i) => voteReq(ev.slug, i % 11 + 1));
    assert.equal(stored(rs), 1, JSON.stringify(rs.map((r) => r.status)));
    assert.equal(await count('SELECT COUNT(*) AS n FROM votes WHERE event_id = ?', ev.id), 20000);
  }
});

test('a burst of asks at an event one short of 2,000 stores exactly one, and only it moves the change counter', async () => {
  for (let round = 0; round < ROUNDS; round++) {
    const ev = await newEvent(`Asks Burst ${round}`);
    await db.prepare(`INSERT INTO song_asks (event_id, ask_key, device, title, artist, status, created_at, updated_at)
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1998)
      SELECT ?1, 'fzz' || (i % 100), 'askburst-' || ?1 || '-' || i, 'Filler', '', 'new', 1, 1 FROM n`).bind(ev.id).run();
    const rev = async () => (await db.prepare('SELECT rev FROM events WHERE id = ?').bind(ev.id).first()).rev;
    const rev0 = await rev();
    const rs = await burst((i) => ({ path: `/api/e/${ev.slug}/ask`, body: { title: `Burst Song ${i}`, artist: 'Nobody Known', device: newDev(), name: 'Sarah' }, ip: newIp4() }));
    assert.equal(stored(rs), 1, JSON.stringify(rs.map((r) => r.status)));
    assert.equal(await count('SELECT COUNT(*) AS n FROM song_asks WHERE event_id = ?', ev.id), 2000);
    assert.equal(await rev(), rev0 + 1, 'refused asks leave the change counter alone');
  }
});

test('blocking a guest on an event whose votes the cron deleted keeps its requests and counts', async () => {
  const T = Date.now() + 10 * DAY;
  const ev = await newEvent('Old Party');
  for (let i = 0; i < 3; i++) assert.equal((await vote(ev.slug, 0, newIp4())).status, 200);
  assert.equal((await vote(ev.slug, 1, newIp4())).status, 200);
  assert.equal((await ask(ev.slug, 'Some Unknown Song', newIp4())).status, 200);
  await db.prepare("UPDATE events SET status = 'archived', archived_at = ?, event_date = '2030-01-01', updated_at = 1 WHERE id = ?").bind(T - 400 * DAY, ev.id).run();
  await (await mf.getWorker()).scheduled({ cron: '0 10 * * *', scheduledTime: new Date(T) });
  assert.equal(await count('SELECT COUNT(*) AS n FROM votes WHERE event_id = ?', ev.id), 0);
  const lists = async () => (await db.prepare('SELECT song_key, status, votes FROM requests WHERE event_id = ? ORDER BY song_key').bind(ev.id).all()).results.map((r) => ({ ...r }));
  const was = await lists();
  assert.deepEqual(was.map((r) => r.votes).sort(), [1, 3]);
  const key = (await db.prepare('SELECT ask_key FROM song_asks WHERE event_id = ?').bind(ev.id).first()).ask_key;
  assert.equal((await req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { key }, dj: true })).status, 200);
  assert.deepEqual(await lists(), was);
  // and a library regroup that moves its requests to new keys carries their counts over
  await db.prepare("UPDATE requests SET song_key = 'old' || song_key WHERE event_id = ?").bind(ev.id).run();
  assert.equal((await req('/api/dj/library/regroup', { method: 'POST', body: {}, dj: true })).status, 200);
  assert.deepEqual(await lists(), was);
});

test('blocking a guest on a live event still takes only their votes off', async () => {
  const ev = await newEvent('Live Block');
  const troll = newDev();
  assert.equal((await vote(ev.slug, 0, newIp4(), troll)).status, 200); // their own request
  assert.equal((await vote(ev.slug, 1, newIp4(), troll)).status, 200); // their own request, upvoted below
  assert.equal((await vote(ev.slug, 1, newIp4())).status, 200);
  assert.equal((await vote(ev.slug, 2, newIp4())).status, 200);        // someone else's
  assert.equal((await vote(ev.slug, 2, newIp4(), troll)).status, 200); // their upvote of it
  assert.equal((await req(`/api/dj/events/${ev.id}/block`, { method: 'POST', body: { key: gk(0) }, dj: true })).status, 200);
  const rows = (await db.prepare('SELECT song_key, votes FROM requests WHERE event_id = ?').bind(ev.id).all()).results;
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.song_key, r.votes])), { [gk(1)]: 1, [gk(2)]: 1 });
});

test('the daily cron deletes the votes of events archived over a year ago, and only those', async () => {
  const T = Date.now() + 10 * DAY; // the cron's run time, passed in
  const mk = async (name) => { const ev = await newEvent(name); assert.equal((await vote(ev.slug, 0, newIp4())).status, 200); return ev; };
  const longAgo = await mk('Archived 400 days'), lastYear = await mk('Archived 300 days'), active = await mk('Still active'), byHand = await mk('Archived by hand');
  await db.batch([
    db.prepare("UPDATE events SET status = 'archived', archived_at = ?, event_date = '2030-01-01', updated_at = 1 WHERE id = ?").bind(T - 400 * DAY, longAgo.id),
    db.prepare("UPDATE events SET status = 'archived', archived_at = ?, event_date = '2030-01-01', updated_at = 1 WHERE id = ?").bind(T - 300 * DAY, lastYear.id),
  ]);
  // archiving in the booth stamps archived_at; restoring clears it
  const patch = (ev, status) => req(`/api/dj/events/${ev.id}`, { method: 'PATCH', body: { status }, dj: true });
  assert.equal((await patch(byHand, 'archived')).status, 200);
  assert.ok(Math.abs((await db.prepare('SELECT archived_at FROM events WHERE id = ?').bind(byHand.id).first()).archived_at - Date.now()) < 60_000);
  assert.equal((await patch(active, 'archived')).status, 200);
  assert.equal((await patch(active, 'active')).status, 200);
  assert.equal((await db.prepare('SELECT archived_at FROM events WHERE id = ?').bind(active.id).first()).archived_at, 0);
  const votesOf = (ev) => count('SELECT COUNT(*) AS n FROM votes WHERE event_id = ?', ev.id);
  await (await mf.getWorker()).scheduled({ cron: '0 10 * * *', scheduledTime: new Date(T) });
  assert.equal(await votesOf(longAgo), 0);
  assert.equal(await votesOf(lastYear), 1);
  assert.equal(await votesOf(active), 1);
  assert.equal(await votesOf(byHand), 1, 'archived 10 days before the run, so kept');
  // the request and its count stay, so the event's history still reads right
  assert.equal((await db.prepare('SELECT votes FROM requests WHERE event_id = ?').bind(longAgo.id).first()).votes, 1);
  // the cron archives an event that is over and stamps it with its own run time
  const over = await mk('Over');
  await db.prepare('UPDATE events SET event_date = ?, updated_at = 1 WHERE id = ?').bind(new Date(T - 5 * DAY).toISOString().slice(0, 10), over.id).run();
  await (await mf.getWorker()).scheduled({ cron: '0 10 * * *', scheduledTime: new Date(T) });
  assert.deepEqual({ ...(await db.prepare('SELECT status, archived_at FROM events WHERE id = ?').bind(over.id).first()) }, { status: 'archived', archived_at: T });
  assert.equal(await votesOf(over), 1);
});
