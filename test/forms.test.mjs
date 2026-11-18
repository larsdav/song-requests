// The shared form helper (public/lib/forms.js): its rules and messages, and that the limits it mirrors equal the
// server's (issue #18).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkField, validateForm, LIMITS, RULES } from '../public/lib/forms.js';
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

test('the patterns and numbers for the event form equal the server constants', () => {
  const src = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  const lit = (name) => (src.match(new RegExp(`const ${name} = (/.*/[a-z]*);`)) || [])[1];
  for (const [name, mine] of [['SLUG_RE', LIMITS.slug], ['HASHTAG_RE', LIMITS.hashtag], ['TIME_RE', LIMITS.time], ['LOCAL_RE', LIMITS.local]]) assert.equal(String(mine), lit(name), name);
  const num = (name) => Number((src.match(new RegExp(`const ${name} = (\\d+)`)) || [])[1]);
  assert.equal(LIMITS.mustMax, num('PLAN_MAX_ITEMS'));
  assert.equal(LIMITS.guestCapMax, num('GUEST_CAP_MAX'));
  assert.match(src, new RegExp(`const name = clean\\(b\\.name\\)\\.slice\\(0, ${LIMITS.eventName}\\)`));
  assert.match(src, new RegExp(`display_name = clean\\(b\\.display_name\\)\\.slice\\(0, ${LIMITS.display}\\)`));
  assert.match(src, new RegExp(`let label = cleanNote\\(b\\.value \\|\\| ''\\)\\.slice\\(0, ${LIMITS.ruleValue}\\)`));
  assert.match(src, new RegExp(`plan\\.other = clean\\(b\\.notes\\.other\\)\\.replace\\(/\\[<>\\]/g, ''\\)\\.slice\\(0, ${LIMITS.notesOther}\\)`));
  assert.match(src, new RegExp(`const title = cleanNote\\(b\\.title \\|\\| ''\\)\\.slice\\(0, ${LIMITS.planTitle}\\), artist = cleanNote\\(b\\.artist \\|\\| ''\\)\\.slice\\(0, ${LIMITS.planArtist}\\)`));
  assert.equal(LIMITS.ownLabel, 40); // PLAN_LIMITS.customLabel, which the server uses itself
});

test('the event form catches what the server would refuse, in plain words', () => {
  const ok = { evName: 'Sam & Alex', evDate: '2027-06-12', evSlug: '', evDisplay: '', evHashtag: '', evWelcome: '', evMustLimit: '25', evCap: '3', evLock: '', evOpen: '', evClose: '' };
  assert.deepEqual(validateForm(RULES.event, ok).errors, {});
  const bad = { ...ok, evName: '', evDate: '2027-13-40', evSlug: 'Bad Slug!', evHashtag: '#no way!', evWelcome: 'x'.repeat(141), evMustLimit: '151', evCap: '2.5', evLock: 'soon', evOpen: '2027-06-12T18:00', evClose: '2027-06-12T17:00' };
  const { errors, first } = validateForm(RULES.event, bad);
  assert.equal(first, 'evName');
  assert.equal(errors.evName, 'Enter the couple or event name');
  assert.equal(errors.evDate, 'Use a real date, like 2027-06-12');
  assert.match(errors.evSlug, /lowercase/);
  assert.match(errors.evHashtag, /#RogersWedding/);
  assert.match(errors.evWelcome, /140/);
  assert.equal(errors.evMustLimit, 'Use a number from 0 to 150');
  assert.equal(errors.evCap, 'Use a whole number, like 3');
  assert.equal(errors.evLock, 'Use a real date, like 2027-06-05');
  assert.equal(errors.evClose, 'Pick a time after the open time');
  assert.equal(validateForm(RULES.event, { ...ok, evHashtag: 'RogersWedding' }).errors.evHashtag, undefined); // the server adds the #
  assert.equal(validateForm(RULES.event, { ...ok, evCap: '0', evMustLimit: '0', evSlug: 'ab' }).first, null);
});

test('blocking, typed songs, timeline items, times and the music folder', () => {
  assert.equal(checkField('', RULES.artist), 'Type an artist name');
  assert.equal(checkField('', RULES.genre), 'Pick a genre');
  assert.equal(checkField('x'.repeat(81), RULES.artist), 'Keep it to 80 characters or fewer');
  assert.equal(checkField('', RULES.planSong), 'Enter the song title');
  assert.equal(checkField('', RULES.ownItem), 'Name the timeline item, like Dinner or Toasts');
  assert.equal(checkField('25:00', RULES.momentTime), 'Use a time like 18:30');
  assert.equal(checkField('18:30', RULES.momentTime), '');
  assert.equal(checkField('/Users/a\u0007b', RULES.musicRoot), 'Remove the special characters from the folder path');
  assert.equal(checkField('', RULES.musicRoot), ''); // empty clears the folder
  // the server only trims these on the couple's page, so the page must not refuse more than it does
  for (const r of [RULES.planSong, RULES.planArtist, RULES.planNote, RULES.momentNote]) assert.equal(checkField('see www.x.com', r), '');
});

// Every form in the three pages goes through the helper (issue #18): no form keeps its own variant.
test('every form on the guest, DJ and planning pages is wired through attachForm', () => {
  const read = (f) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
  const pages = { 'index.html': 'guest.js', 'dj.html': 'dj.js', 'plan.html': 'plan.js' };
  for (const [html, js] of Object.entries(pages)) {
    const src = read(js);
    for (const id of [...read(html).matchAll(/<form[^>]*\bid="(\w+)"/g)].map((m) => m[1])) {
      assert.match(src, new RegExp(`attachForm\\(\\$\\('${id}'\\)`), `${html}: #${id} uses attachForm`);
    }
    assert.doesNotMatch(read(html), /<form[^>]*\brequired\b|<input[^>]*\brequired\b/, `${html}: required marks come from the helper`);
  }
});
