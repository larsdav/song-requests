// Search boxes (the couple's planning page): apostrophes, accents and "&" don't stop a song from being found, and
// song keys are unaffected (issue #4).
import test from 'node:test';
import assert from 'node:assert/strict';
import { searchText, norm, songKey } from '../public/lib/songs.js';

// the planning page's rule: every word of the query appears in "title artist"
const finds = (query, title, artist) => { const h = searchText(title) + ' ' + searchText(artist); return searchText(query).split(' ').every((t) => h.includes(t)); };

test('a search finds a song with or without its apostrophes', () => {
  for (const q of ['dont stop believin', "don't stop believin", "Don't Stop Believin'", 'DONT STOP', 'don’t stop']) assert.ok(finds(q, "Don't Stop Believin'", 'Journey'), q);
  assert.ok(finds('aint no mountain', "Ain't No Mountain High Enough", 'Marvin Gaye & Tammi Terrell'));
  assert.ok(finds('sweet child o mine', "Sweet Child O' Mine", "Guns N' Roses"));
  assert.ok(finds('guns n roses', "Sweet Child O' Mine", "Guns N' Roses"));
  assert.ok(finds('destinys child', 'Say My Name', "Destiny's Child"));
});

test('accents and "&" still match, and an unrelated query does not', () => {
  assert.ok(finds('beyonce halo', 'Halo', 'Beyoncé'));
  assert.ok(finds('earth wind and fire', 'September', 'Earth, Wind & Fire'));
  assert.ok(!finds('dont stop me now', "Don't Stop Believin'", 'Journey'));
});

test('song keys do not change: they keep using norm', () => {
  assert.equal(norm("Don't Stop Believin'"), 'don t stop believin');
  assert.equal(songKey("Don't Stop Believin'", 'Journey'), songKey('Don’t Stop Believin’'.replace(/’/g, "'"), 'Journey'));
});
