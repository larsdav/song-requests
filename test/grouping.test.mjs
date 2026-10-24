// Unit tests for version grouping (public/lib/songs.js). Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSongList, groupKey, baseTitle, primaryArtist, groupSongs, isVersionTag, songKey, libSongs } from '../public/lib/songs.js';

const text = readFileSync(new URL('./fixtures/dj-pool-sample.txt', import.meta.url), 'utf8');

// Expected groups come from the "# group:" comments in the fixture.
function expectedGroups() {
  const groups = []; let cur = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^# group: (.+?)(?: - .*)?$/);
    if (m) { cur = { name: m[1], lines: [] }; groups.push(cur); continue; }
    if (line.trim() && !line.startsWith('#')) cur.lines.push(line.trim());
  }
  return groups;
}

test('fixture parses as ~50 distinct versions', () => {
  const p = parseSongList(text, { order: 'artist-title' });
  assert.equal(p.skipped.length, 0);
  assert.ok(p.songs.length >= 50, `got ${p.songs.length}`);
  for (const s of p.songs) assert.equal(s.gkey, groupKey(s.title, s.artist));
});

test('every marked group collapses to one key, and different groups stay apart', () => {
  const groups = expectedGroups();
  const seen = new Map();
  for (const g of groups) {
    const keys = new Set(g.lines.map((l) => { const s = parseSongList(l, { order: 'artist-title' }).songs[0]; return s.gkey; }));
    assert.equal(keys.size, 1, `group "${g.name}" split into ${keys.size}: ${g.lines.join(' | ')}`);
    const k = [...keys][0];
    assert.ok(!seen.has(k), `group "${g.name}" merged with "${seen.get(k)}"`);
    seen.set(k, g.name);
  }
  const p = parseSongList(text, { order: 'artist-title' });
  assert.equal(groupSongs(p.songs).length, groups.length);
});

test('display title is the cleanest version, tags removed, casing kept', () => {
  const p = parseSongList(text, { order: 'artist-title' });
  const byTitle = new Map(groupSongs(p.songs).map((g) => [g.title + ' — ' + g.artist, g.versions]));
  assert.equal(byTitle.get('Uptown Funk — Mark Ronson feat. Bruno Mars'), 7);
  assert.equal(byTitle.get('Uptown Funk (Dave Audé Remix) — Mark Ronson feat. Bruno Mars'), 2);
  assert.equal(byTitle.get('Mr. Brightside — The Killers'), 5);
  assert.equal(byTitle.get("Love Story (Taylor's Version) — Taylor Swift"), 2);
  assert.equal(byTitle.get('Intro — The xx'), 2);
});

test('baseTitle rules', () => {
  const cases = [
    ['Song (Radio Edit)', 'Song'], ['Song - Extended Mix', 'Song'], ['Song (Clean)', 'Song'], ['Song (Dirty)', 'Song'],
    ['Song (Intro)', 'Song'], ['Song [Remastered 2011]', 'Song'], ['Song (feat. X)', 'Song'], ['Song feat. X', 'Song'],
    ['Song ft. X (Clean)', 'Song'], ['Song (Quick Hit)', 'Song'], ['Song (DJ Intro Clean)', 'Song'], ['Song (with Y)', 'Song'],
    ['Song {8A} [128 BPM]', 'Song'], ['Song (Intro - Dirty) 115 BPM', 'Song'], ['Song - 2011 Remaster', 'Song'],
    ['Song (Transition 128 to 100)', 'Song'], ['Song (Acapella)', 'Song'], ['Song (Clean) (Short Edit) [Explicit]', 'Song'],
    ['Song (David Guetta Remix)', 'Song (David Guetta Remix)'], ['Song (Remix)', 'Song (Remix)'], ['Song (Live)', 'Song (Live)'],
    ['Song (Acoustic)', 'Song (Acoustic)'], ["Song (Taylor's Version)", "Song (Taylor's Version)"], ['Song - Kaskade Club Mix', 'Song - Kaskade Club Mix'],
    ['Intro', 'Intro'], ['(Clean)', '(Clean)'], ['Radio', 'Radio'], ['Edit Me - Live at Wembley', 'Edit Me - Live at Wembley'],
  ];
  for (const [i, o] of cases) assert.equal(baseTitle(i), o, i);
});

test('primaryArtist rules', () => {
  const same = [['Pitbull feat. Ne-Yo', 'Pitbull, Ne-Yo', 'Pitbull & Ne-Yo', 'Pitbull x Ne-Yo', 'Pitbull ft Ne-Yo', 'Pitbull (feat. Ne-Yo)', 'Pitbull'],
    ['The Killers', 'Killers', 'THE KILLERS'], ['Beyoncé', 'Beyonce feat. JAY-Z'], ['Lil Nas X', 'Lil Nas X feat. Billy Ray Cyrus', 'Lil Nas X & Jack Harlow']];
  for (const g of same) assert.equal(new Set(g.map(primaryArtist)).size, 1, g.join(' | '));
  assert.equal(primaryArtist('Lil Nas X'), 'lil nas x');
  assert.notEqual(primaryArtist('Indila'), primaryArtist('Taylor Swift'));
});

test('isVersionTag', () => {
  for (const t of ['Radio Edit', 'Clean', 'DJ Intro Clean', 'feat. Someone Famous', 'Remastered 2011', '128 BPM', '8A', 'Quick Hit', 'Extended Mix']) assert.ok(isVersionTag(t), t);
  for (const t of ['Remix', 'Live', 'Acoustic', 'Alesso Remix', "Taylor's Version", 'Sped Up', '']) assert.ok(!isVersionTag(t), t);
});

test('group key is stable and idempotent on display titles', () => {
  const p = parseSongList(text, { order: 'artist-title' });
  for (const g of groupSongs(p.songs)) assert.equal(groupKey(g.title, g.artist), g.gkey, g.title);
  // A tag-free single-artist song keeps its old key, so most existing data needs no remap.
  assert.equal(groupKey('Shape of You', 'Ed Sheeran'), songKey('Shape of You', 'Ed Sheeran'));
});

test('libSongs: g3 rows recompute the same group key as the server', () => {
  const vs = [['Yeah! (feat. Lil Jon & Ludacris)', 'Usher'], ['Yeah! (Clean)', 'Usher feat. Lil Jon'], ['Yeah!', 'Usher']];
  const g = groupSongs(vs.map(([title, artist]) => ({ title, artist })));
  assert.equal(g.length, 1);
  const [s] = libSongs({ format: 'g3', songs: [[g[0].title, g[0].artist, 3]] });
  assert.equal(s.key, g[0].gkey);
  assert.equal(s.v, 3);
  const [old] = libSongs({ songs: [['abc', 'T', 'A', 2]] });
  assert.deepEqual([old.key, old.title, old.v], ['abc', 'T', 2]);
});
