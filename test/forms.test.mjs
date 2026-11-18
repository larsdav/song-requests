// The shared form helper (public/lib/forms.js): its rules and messages, and that the limits it mirrors equal the
// server's (issue #18).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkField, validateForm, LIMITS } from '../public/lib/forms.js';
import { NAME_MAX, checkGuestName, checkNote } from '../public/lib/songs.js';

test('the limits the pages check equal the server constants', () => {
  const src = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  const num = (name) => Number((src.match(new RegExp(`const ${name} = (\\d+)`)) || [])[1]);
  assert.equal(LIMITS.note, num('NOTE_MAX'));
  assert.equal(LIMITS.welcome, num('WELCOME_MAX'));
  assert.equal(LIMITS.momentNote, num('MOMENT_NOTE_MAX'));
  assert.equal(LIMITS.name, NAME_MAX);
  // /ask: the title and artist are cut at these lengths, and a title under 2 characters is refused
  const ask = src.match(/title = cleanNote\(b\.title \|\| ''\)\.trim\(\)\.slice\(0, (\d+)\), artist = cleanNote\(b\.artist \|\| ''\)\.trim\(\)\.slice\(0, (\d+)\)/);
  assert.equal(LIMITS.askTitleMax, Number(ask[1]));
  assert.equal(LIMITS.askArtistMax, Number(ask[2]));
  assert.match(src, new RegExp(`title\\.length < ${LIMITS.askTitleMin}\\) return json\\(\\{ error: 'Type the song title'`));
});

test('an empty required field says what to do; an empty optional one is fine', () => {
  assert.equal(checkField('  ', { required: true, empty: 'Enter a title' }), 'Enter a title');
  assert.equal(checkField('', { max: 5 }), '');
  assert.equal(checkField(undefined, { required: true }), 'Fill this in');
});

test('a present value is checked even when the field is optional', () => {
  assert.equal(checkField('abcdef', { max: 5 }), 'Keep it to 5 characters or fewer');
  assert.equal(checkField('a', { min: 2 }), 'Use at least 2 characters');
  assert.equal(checkField('a', { min: 2, minMsg: 'Type the song title' }), 'Type the song title');
  assert.equal(checkField('Zz', { pattern: /^[a-z]+$/, patternMsg: 'Lowercase letters only' }), 'Lowercase letters only');
});

test('numbers are whole and in range', () => {
  const r = { minNum: 0, maxNum: 20 };
  assert.equal(checkField('3', r), '');
  assert.equal(checkField('0', r), '');
  assert.equal(checkField('12.5', r), 'Use a whole number, like 3');
  assert.equal(checkField('abc', r), 'Use a whole number, like 3');
  assert.equal(checkField('21', r), 'Use a number from 0 to 20');
  assert.equal(checkField('-1', r), 'Use a number from 0 to 20');
});

test('the guest name and note rules keep the messages the server gives', () => {
  const name = { required: true, empty: 'Please enter your first name.', check: (v) => checkGuestName(v).error };
  assert.equal(checkField('', name), 'Please enter your first name.');
  assert.equal(checkField('aaaa', name), 'Please enter your real first name.');
  assert.equal(checkField('Maria', name), '');
  const note = { max: LIMITS.note, check: (v) => checkNote(v).error };
  assert.equal(checkField('see www.example.com', note), 'Please leave links out of notes.');
  assert.equal(checkField('For Mom', note), '');
});

test('validateForm lists every problem and names the first field in page order', () => {
  const rules = { a: { required: true, empty: 'Enter a' }, b: { max: 2 }, c: { required: true, empty: 'Enter c' } };
  const r = validateForm(rules, { a: 'x', b: 'xyz', c: '' });
  assert.deepEqual(Object.keys(r.errors), ['b', 'c']);
  assert.equal(r.first, 'b');
  assert.equal(validateForm(rules, { a: 'x', b: '', c: 'y' }).first, null);
});
