import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuestName, leadArtist, leadCredit, artistMatches, primaryArtist, parseSongList, makeInfo } from '../public/lib/songs.js';

test('guest name: swear words inside real names are allowed, real swears are not', () => {
  for (const n of ['Ashita', 'Siriporn', 'Pornthip', 'Cassandra', 'Dickens', 'Scunthorpe']) assert.equal(checkGuestName(n).name, n, n);
  for (const n of ['fuckface', 'bullshit', 'f u c k', 'Porn', 'Big Bitch']) assert.ok(checkGuestName(n).error, n);
});

test('artist rules keep band names with & , and / whole', () => {
  assert.equal(leadArtist('Earth, Wind & Fire'), 'earth wind and fire');
  assert.equal(leadArtist('Simon & Garfunkel'), 'simon and garfunkel');
  assert.equal(leadArtist('AC/DC'), leadArtist('ac dc'));
  assert.equal(leadArtist('The Weeknd feat. Daft Punk'), 'weeknd');
  assert.equal(leadArtist('Calvin Harris x Dua Lipa'), 'calvin harris');
  assert.equal(leadCredit('Earth, Wind & Fire (Remix)'), 'Earth, Wind & Fire');
  // New rule blocks the band, not artists that merely share its first word.
  const ewf = leadArtist('Earth, Wind & Fire');
  assert.ok(artistMatches(ewf, 'Earth, Wind & Fire'));
  assert.ok(artistMatches(ewf, 'Earth, Wind & Fire feat. The Emotions'));
  assert.ok(!artistMatches(ewf, 'Earth'));
  assert.ok(!artistMatches(leadArtist('Simon & Garfunkel'), 'Paul Simon'));
  // Old rules stored primaryArtist and still match what they matched before.
  assert.ok(artistMatches(primaryArtist('Usher'), 'Usher feat. Lil Jon & Ludacris'));
  assert.ok(!artistMatches('', 'Usher'));
});

test('table uploads keep BPM / key / year / genre / length as DJ info', () => {
  const csv = 'Title,Artist,BPM,Key,Year,Genre,Length\nSeptember,"Earth, Wind & Fire",125.97,8A,1978,Disco,3:35\nNo Info,Someone,,,,,\n';
  const { songs } = parseSongList(csv);
  assert.equal(songs.length, 2);
  assert.equal(songs[0].artist, 'Earth, Wind & Fire');
  assert.equal(songs[0].info, '126|8A|1978|Disco|215');
  assert.equal(songs[1].info, '');
  assert.equal(makeInfo('', '', '19xx', 'Pop|Rock', '215000'), '|||Pop/Rock|215'); // ms -> s, no pipes inside fields
});

test('convert-library JSON output parses with info', () => {
  const { songs, format } = parseSongList(JSON.stringify([['September', 'Earth, Wind & Fire', '126|8A|1978|Disco|215'], ['Hey Ya!', 'OutKast'], 'junk']));
  assert.equal(format, 'json');
  assert.deepEqual(songs.map((s) => [s.title, s.info]), [['September', '126|8A|1978|Disco|215'], ['Hey Ya!', '']]);
});
