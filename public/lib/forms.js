// Forms, the same way on every page (guest, DJ booth, couple's planning page): mark what is required, check the
// fields when Save is pressed, say what to fix under the field, and tell screen readers. The rules and messages
// (checkField, validateForm, LIMITS) need no DOM and are unit-tested; the rest touches the page.

// Limits the pages check before sending. They mirror the server (src/worker.js); test/forms.test.mjs fails if
// they drift. Change both together.
import { NAME_MAX } from './songs.js';
export const LIMITS = { name: NAME_MAX, note: 120, askTitleMin: 2, askTitleMax: 120, askArtistMax: 120, welcome: 140, momentNote: 400 };

export const NETWORK_ERROR = 'Could not reach the server. Try again.';

const len = (s) => [...String(s ?? '')].length;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// One field against its rules; returns the message, or '' when it is fine. A present value is always checked;
// an empty optional one is never flagged. Rules (all optional):
//   required, empty (message for an empty required field), min, max (characters), whole (whole number only),
//   minNum, maxNum, pattern + patternMsg, check(value) -> message or '' (for rules that live elsewhere).
export function checkField(raw, rules = {}) {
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
  if (rules.check) return rules.check(v) || '';
  return '';
}

// Every field of a form: { errors: {id: message}, first: id of the first bad field in `order` }.
export function validateForm(rulesById, values, order = Object.keys(rulesById)) {
  const errors = {};
  for (const id of order) { const m = checkField(values[id], rulesById[id]); if (m) errors[id] = m; }
  return { errors, first: order.find((id) => errors[id]) || null };
}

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
export function attachForm(form, fields, { formError = null, note = true } = {}) {
  const ids = Object.keys(fields);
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
    clear: clearAll,
  };
}
