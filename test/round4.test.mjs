import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuestName, genreMatches, normGenre, genreOf, MOMENTS, primaryArtist } from '../public/lib/songs.js';

test('guest name: real first names pass, trimmed', () => {
  for (const n of ['Sarah', 'Mary Ann', 'José', 'Bo', "D'Andre", 'Anne-Marie', 'Dick', 'Zoë']) assert.equal(checkGuestName(n).name, n, n);
  assert.equal(checkGuestName('  Sarah   Jane ').name, 'Sarah Jane');
});
test('guest name: empty, junk, links and long names are rejected', () => {
  for (const n of ['', '   ', 'aaaa', '12345', '!!!', 'asdf', 'Anonymous', 'test', 'http://x.com', 'me@x.com', 'www.site', 'a'.repeat(31), 'fuckface'])
    assert.ok(checkGuestName(n).error, JSON.stringify(n));
});
test('genre rules match whole words in order', () => {
  assert.ok(genreMatches(normGenre('Country'), 'Contemporary Country'));
  assert.ok(genreMatches(normGenre('hip hop'), 'Hip Hop/Rap'));
  assert.ok(genreMatches(normGenre('Pop'), 'K-Pop'));
  assert.ok(!genreMatches(normGenre('rock'), 'Rockabilly'));
  assert.ok(!genreMatches(normGenre('rock'), ''));
  assert.equal(genreOf('124|Am|2019|Pop|215'), 'Pop');
  assert.equal(genreOf(''), '');
});
test('moments are in order with unique ids; artist rules use the primary artist', () => {
  assert.equal(MOMENTS.length, 16);
  assert.equal(new Set(MOMENTS.map((m) => m.id)).size, 16);
  assert.equal(MOMENTS[0].id, 'prelude'); assert.equal(MOMENTS[15].id, 'last_song');
  assert.equal(primaryArtist('Usher feat. Lil Jon & Ludacris'), primaryArtist('Usher'));
});
