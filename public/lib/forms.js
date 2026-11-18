// Forms, the same way on every page (guest, DJ booth, couple's planning page): mark what is required, check the
// fields when Save is pressed, say what to fix under the field, and tell screen readers. The rules and messages
// (checkField, validateForm, LIMITS) need no DOM and are unit-tested; the rest touches the page.

// Limits the pages check before sending. They mirror the server (src/worker.js); test/forms.test.mjs fails if
// they drift. Change both together.
import { NAME_MAX, PLAN_LIMITS, checkNote } from './songs.js';
export const LIMITS = {
  name: NAME_MAX, note: 120, askTitleMin: 2, askTitleMax: 120, askArtistMax: 120, welcome: 140, momentNote: 400,
  eventName: 80, display: 80, mustMax: 150, guestCapMax: 20, ruleValue: 80, planTitle: 120, planArtist: 120, planNote: 80,
  notesOther: 1000, musicRoot: 300, defCustom: 400, ownLabel: PLAN_LIMITS.customLabel, introWho: PLAN_LIMITS.introWho,
  introRole: PLAN_LIMITS.introRole, introSay: PLAN_LIMITS.introSay,
  slug: /^[a-z0-9][a-z0-9-]{1,40}$/, hashtag: /^#[\p{L}\p{N}_]{1,40}$/u, time: /^([01]\d|2[0-3]):[0-5]\d$/, local: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/,
};

export const NETWORK_ERROR = 'Could not reach the server. Try again.';

const len = (s) => [...String(s ?? '')].length;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// One field against its rules; returns the message, or '' when it is fine. A present value is always checked;
// an empty optional one is never flagged. Rules (all optional):
//   required, empty (message for an empty required field), min, max (characters), whole (whole number only),
//   minNum, maxNum, pattern + patternMsg, check(value, allValues) -> message or '' (for rules that live elsewhere).
export function checkField(raw, rules = {}, values = {}) {
  const v = String(raw ?? '').trim();
  if (!v) return rules.required ? (rules.empty || 'Fill this in') : '';
  if (rules.whole || rules.minNum != null || rules.maxNum != null) {
    if (!/^-?\d+$/.test(v)) return 'Use a whole number, like 3';
    const n = Number(v);
    if (rules.minNum != null && rules.maxNum != null && (n < rules.minNum || n > rules.maxNum)) return `Use a number from ${rules.minNum} to ${rules.maxNum}`;
    if (rules.minNum != null && n < rules.minNum) return `Use a number of ${rules.minNum} or more`;
    if (rules.maxNum != null && n > rules.maxNum) return `Use a number of ${rules.maxNum} or less`;
  }
  if (rules.min != null && len(v) < rules.min) return rules.minMsg || `Use at least ${plural(rules.min, 'character')}`;
  if (rules.max != null && len(v) > rules.max) return `Keep it to ${plural(rules.max, 'character')} or fewer`;
  if (rules.pattern && !rules.pattern.test(v)) return rules.patternMsg || 'Check this value';
  if (rules.check) return rules.check(v, values) || '';
  return '';
}

// Every field of a form: { errors: {id: message}, first: id of the first bad field in `order` }.
export function validateForm(rulesById, values, order = Object.keys(rulesById)) {
  const errors = {};
  for (const id of order) { const m = checkField(values[id], rulesById[id], values); if (m) errors[id] = m; }
  return { errors, first: order.find((id) => errors[id]) || null };
}

// ---------- rules shared by the pages (the server's limits, in plain words) ----------
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + 'T00:00:00Z'));
const noteCheck = (v) => checkNote(v).error;
export const RULES = {
  // the DJ's event form (ids in dj.html)
  event: {
    evName: { required: true, empty: 'Enter the couple or event name', max: LIMITS.eventName },
    evDate: { required: true, empty: 'Pick the date of the event', check: (v) => (isDate(v) ? '' : 'Use a real date, like 2027-06-12') },
    evSlug: { check: (v) => (LIMITS.slug.test(v.toLowerCase()) ? '' : 'Use 2 to 41 lowercase letters, numbers or dashes, like rogers-wedding') },
    evDisplay: { max: LIMITS.display },
    evHashtag: { check: (v) => { let h = v.replace(/\s+/g, ''); if (!h.startsWith('#')) h = '#' + h; return LIMITS.hashtag.test(h) ? '' : 'Use letters, numbers or _ only (up to 40), like #RogersWedding'; } },
    evWelcome: { max: LIMITS.welcome },
    evMustLimit: { minNum: 0, maxNum: LIMITS.mustMax },
    evCap: { minNum: 0, maxNum: LIMITS.guestCapMax },
    evLock: { check: (v) => (isDate(v) ? '' : 'Use a real date, like 2027-06-05') },
    evOpen: { check: (v) => (LIMITS.local.test(v) ? '' : 'Pick a date and a time') },
    evClose: { check: (v, all) => (!LIMITS.local.test(v) ? 'Pick a date and a time' : all.evOpen && LIMITS.local.test(all.evOpen) && v <= all.evOpen ? 'Pick a time after the open time' : '') },
  },
  // blocking an artist or a genre (DJ booth and couple's page)
  artist: { required: true, empty: 'Type an artist name', max: LIMITS.ruleValue },
  genre: { required: true, empty: 'Pick a genre' },
  musicRoot: { max: LIMITS.musicRoot, check: (v) => (/[\u0000-\u001f\u007f]/.test(v) ? 'Remove the special characters from the folder path' : '') },
  defCustom: { max: LIMITS.defCustom },
  // the couple's page
  planSong: { required: true, empty: 'Enter the song title', max: LIMITS.planTitle, check: noteCheck },
  planArtist: { max: LIMITS.planArtist, check: noteCheck },
  planNote: { max: LIMITS.planNote, check: noteCheck },
  ownItem: { required: true, empty: 'Name the timeline item, like Dinner or Toasts', max: LIMITS.ownLabel },
  notesOther: { max: LIMITS.notesOther },
  momentNote: { max: LIMITS.momentNote, check: noteCheck },
  momentTime: { check: (v) => (LIMITS.time.test(v) ? '' : 'Use a time like 18:30') },
};

// ---------- the page part ----------
const errId = (el) => `${el.id}-err`;
const tokens = (s) => String(s || '').split(/\s+/).filter(Boolean);

// A visible "*" after the label (hidden from screen readers, who get "(required)" instead), and required /
// aria-required on the field. Also fine to call for a field whose label is not inside the form.
export function markRequired(input) {
  input.required = true; input.setAttribute('aria-required', 'true');
  const label = input.labels && input.labels[0];
  if (!label || label.querySelector('.req')) return;
  const star = document.createElement('span'); star.className = 'req'; star.setAttribute('aria-hidden', 'true'); star.textContent = ' *';
  const sr = document.createElement('span'); sr.className = 'sr'; sr.textContent = ' (required)';
  label.append(star, sr);
}

// Show a message under a field: red outline, aria-invalid, aria-describedby pointing at a role="alert" line.
export function setFieldError(input, msg) {
  if (!msg) return clearFieldError(input);
  let el = document.getElementById(errId(input));
  if (!el) {
    el = document.createElement('p'); el.id = errId(input); el.className = 'ferr'; el.setAttribute('role', 'alert');
    const anchor = input.closest('[data-ferr-after]') || input;
    anchor.insertAdjacentElement('afterend', el);
  }
  el.textContent = msg;
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', [...new Set([...tokens(input.getAttribute('aria-describedby')), el.id])].join(' '));
}
export function clearFieldError(input) {
  const el = document.getElementById(errId(input));
  if (el) el.remove();
  input.removeAttribute('aria-invalid');
  const rest = tokens(input.getAttribute('aria-describedby')).filter((t) => t !== errId(input));
  if (rest.length) input.setAttribute('aria-describedby', rest.join(' ')); else input.removeAttribute('aria-describedby');
}

// A line for what the server said about the whole form (an element with class "formerr", role="alert").
export function setFormError(el, msg) { el.textContent = msg || ''; }

// Wire a form: fields = { inputId: rules }, in the order they appear. The form gets novalidate, a "* required"
// note when anything is required, required marks, and errors that clear when the field is edited.
//   const f = attachForm(form, fields, { formError: el, note: true });
//   f.validate()   -> true if fine; otherwise shows every message, focuses the first bad field, returns false
//   f.fieldError(id, msg) / f.formError(msg) / f.network() / f.clear()
// A form-level error line (class "formerr") is added at the end of the form unless one is passed; it is for what
// the server said about the whole form. f.fail(err, routes) sorts a thrown error: a network failure, a server
// reason that names one field (routes = [[/^Hashtag/, 'evHashtag'], ...]), or the form-level line.
export function attachForm(form, fields, { formError, note = true } = {}) {
  const ids = Object.keys(fields);
  if (formError === undefined) {
    formError = document.createElement('p'); formError.className = 'formerr'; formError.setAttribute('role', 'alert');
    form.append(formError);
  }
  const input = (id) => document.getElementById(id);
  form.setAttribute('novalidate', '');
  let any = false;
  for (const id of ids) if (fields[id].required) { markRequired(input(id)); any = true; }
  if (any && note && !form.querySelector('.reqnote')) {
    const p = document.createElement('p'); p.className = 'reqnote'; p.textContent = '* required';
    const first = input(ids.find((id) => fields[id].required));
    ((first.labels && first.labels[0]) || first).insertAdjacentElement('beforebegin', p); // above the first required label
  }
  const clearAll = () => { ids.forEach((id) => clearFieldError(input(id))); if (formError) setFormError(formError, ''); };
  for (const id of ids) {
    const el = input(id);
    const clear = () => { clearFieldError(el); if (formError) setFormError(formError, ''); };
    el.addEventListener('input', clear); el.addEventListener('change', clear);
  }
  return {
    validate() {
      const { errors, first } = validateForm(fields, Object.fromEntries(ids.map((id) => [id, input(id).value])), ids);
      for (const id of ids) setFieldError(input(id), errors[id] || '');
      if (formError) setFormError(formError, '');
      if (first) input(first).focus();
      return !first;
    },
    fieldError(id, msg) { setFieldError(input(id), msg); input(id).focus(); },
    formError(msg) { if (formError) setFormError(formError, msg); },
    network() { if (formError) setFormError(formError, NETWORK_ERROR); },
    fail(err, routes = []) {
      const msg = (err && err.message) || '';
      if (msg === 'unauthorized') return;
      if (!err || err.name === 'TypeError') return this.network();
      const hit = routes.find(([re]) => re.test(msg));
      if (hit) this.fieldError(hit[1], msg); else this.formError(msg || 'Something went wrong. Try again.');
    },
    clear: clearAll,
  };
}
