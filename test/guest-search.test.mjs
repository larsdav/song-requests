// The guest search (rankSongs): apostrophes, accents and "&" don't matter, and the ranking puts the closest title
// first (issue #6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankSongs } from '../public/lib/songs.js';

const lib = () => [
  { title: "Don't Stop Me Now", artist: 'Queen' },
  { title: "Don't Stop Believin'", artist: 'Journey' },
  { title: "Ain't No Mountain High Enough", artist: 'Marvin Gaye & Tammi Terrell' },
  { title: 'Halo', artist: 'Beyoncé' },
  { title: 'September', artist: 'Earth, Wind & Fire' },
  { title: 'Shout', artist: 'The Isley Brothers' },
  { title: 'Twist and Shout', artist: 'The Beatles' },
  { title: 'Shout (Extended Party Mix With Extra Long Title)', artist: 'The Isley Brothers' },
  { title: 'Dixie Chicken', artist: 'Little Feat' },
  { title: 'Little Lies', artist: 'Fleetwood Mac' },
];
const titles = (q) => rankSongs(lib(), q).map((s) => s.title);

test('guests find a song with or without its apostrophes', () => {
  for (const q of ['dont stop believin', "don't stop believin", "Don't Stop Believin'", 'DONT STOP BELIEVIN', 'don’t stop believin']) {
    assert.deepEqual(titles(q), ["Don't Stop Believin'"], q);
  }
  assert.deepEqual(titles('aint no mountain'), ["Ain't No Mountain High Enough"]);
  assert.deepEqual(titles('dont stop'), ["Don't Stop Me Now", "Don't Stop Believin'"]); // shorter title first
});

test('words like "feat" are kept: "little feat" finds Little Feat, not every "little"', () => {
  assert.deepEqual(titles('little feat'), ['Dixie Chicken']);
  assert.deepEqual(titles('feat'), ['Dixie Chicken']);
});

test('accents and "&" match; an empty query finds nothing', () => {
  assert.deepEqual(titles('beyonce'), ['Halo']);
  assert.deepEqual(titles('earth wind and fire'), ['September']);
  assert.deepEqual(titles('marvin gaye & tammi'), ["Ain't No Mountain High Enough"]);
  assert.deepEqual(titles('   '), []);
});

test('ranking: exact title, then titles starting with the query, then the rest', () => {
  assert.deepEqual(titles('shout'), ['Shout', 'Shout (Extended Party Mix With Extra Long Title)', 'Twist and Shout']);
  assert.deepEqual(titles('isley'), ['Shout', 'Shout (Extended Party Mix With Extra Long Title)']);
});
