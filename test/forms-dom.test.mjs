// The shared form helper on a page: required marks, field errors, aria attributes, clearing on edit, focus, and
// the DJ login refusing an empty password (issue #18). A tiny fake DOM stands in for the browser (no dependency).
import test from 'node:test';
import assert from 'node:assert/strict';

class El {
  constructor(tag, doc) { this.tag = tag; this.doc = doc; this.attrs = {}; this.children = []; this.parent = null; this.listeners = {}; this.textContent = ''; this.className = ''; this.value = ''; this.labels = []; this.required = false; }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = v; }
  setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); } dispatch(t) { (this.listeners[t] || []).forEach((f) => f({ target: this })); }
  append(...els) { for (const e of els) { e.parent = this; this.children.push(e); } }
  insertAdjacentElement(where, e) {
    const sib = this.parent.children, i = sib.indexOf(this);
    e.parent = this.parent; sib.splice(where === 'beforebegin' ? i : i + 1, 0, e); return e;
  }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  closest() { return null; }
  walk() { return this.children.flatMap((c) => [c, ...c.walk()]); }
  querySelector(sel) { const cls = sel.slice(1); return this.walk().find((e) => e.className.split(' ').includes(cls)) || null; }
  focus() { this.doc.active = this; }
}
function page() {
  const doc = { active: null, body: new El('body') };
  doc.body.doc = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.getElementById = (id) => doc.body.walk().find((e) => e.id === id) || null;
  globalThis.document = doc;
  const make = (tag, id, parent) => { const e = new El(tag, doc); if (id) e.id = id; parent.append(e); return e; };
  const form = make('form', 'f', doc.body);
  const label = make('label', '', form); label.attrs.for = 'title'; label.textContent = 'Song';
  const title = make('input', 'title', form); title.labels = [label];
  const artist = make('input', 'artist', form);
  const err = make('p', 'formerr', form);
  return { doc, form, label, title, artist, err };
}
const { attachForm, setFieldError, clearFieldError, NETWORK_ERROR } = await import('../public/lib/forms.js');
const fields = () => ({ title: { required: true, empty: 'Enter a title' }, artist: { max: 3 } });

test('required fields show * and the note before anything is pressed; optional ones do not', () => {
  const p = page(); attachForm(p.form, fields());
  assert.equal(p.form.getAttribute('novalidate'), '');
  assert.equal(p.title.getAttribute('aria-required'), 'true'); assert.equal(p.title.required, true);
  const star = p.label.querySelector('.req'); assert.equal(star.textContent, ' *'); assert.equal(star.getAttribute('aria-hidden'), 'true');
  assert.equal(p.label.querySelector('.sr').textContent, ' (required)');
  assert.equal(p.form.querySelector('.reqnote').textContent, '* required');
  assert.equal(p.artist.getAttribute('aria-required'), null);
});

test('validate() shows each problem with aria attributes and focuses the first bad field', () => {
  const p = page(); const f = attachForm(p.form, fields(), { formError: p.err });
  p.artist.value = 'abcdef';
  assert.equal(f.validate(), false);
  for (const [el, msg] of [[p.title, 'Enter a title'], [p.artist, 'Keep it to 3 characters or fewer']]) {
    assert.equal(el.getAttribute('aria-invalid'), 'true');
    const m = p.doc.getElementById(el.getAttribute('aria-describedby'));
    assert.equal(m.textContent, msg); assert.equal(m.getAttribute('role'), 'alert');
  }
  assert.equal(p.doc.active, p.title);
  p.title.value = 'Halo'; p.artist.value = 'ab';
  assert.equal(f.validate(), true);
  assert.equal(p.doc.body.walk().filter((e) => e.className === 'ferr').length, 0);
  assert.equal(p.title.getAttribute('aria-invalid'), null);
});

test('editing a field clears its message, outline attributes and the form-level line', () => {
  const p = page(); const f = attachForm(p.form, fields(), { formError: p.err });
  f.validate(); f.formError('Too many requests');
  p.title.dispatch('input');
  assert.equal(p.title.getAttribute('aria-invalid'), null); assert.equal(p.title.getAttribute('aria-describedby'), null);
  assert.equal(p.doc.getElementById('title-err'), null); assert.equal(p.err.textContent, '');
  f.validate(); p.title.dispatch('change');
  assert.equal(p.doc.getElementById('title-err'), null);
});

test('setFieldError keeps other describedby ids; a network failure says so', () => {
  const p = page(); p.title.setAttribute('aria-describedby', 'hint');
  setFieldError(p.title, 'Nope'); assert.equal(p.title.getAttribute('aria-describedby'), 'hint title-err');
  clearFieldError(p.title); assert.equal(p.title.getAttribute('aria-describedby'), 'hint');
  const f = attachForm(p.form, fields(), { formError: p.err }); f.network();
  assert.equal(p.err.textContent, NETWORK_ERROR);
});

test('the DJ login refuses an empty password without calling the API', async () => {
  const { tryLogin } = await import('../public/lib/login.js');
  const p = page(); p.doc.body.walk(); p.title.id = 'pw';
  const f = attachForm(p.form, { pw: { required: true, empty: 'Enter the password' } }, { formError: p.err });
  let calls = 0; const fetchFn = async () => { calls++; return { ok: false, json: async () => ({ error: 'Wrong password' }) }; };
  assert.equal(await tryLogin(f, '', fetchFn), ''); assert.equal(calls, 0);
  assert.equal(p.doc.getElementById('pw-err').textContent, 'Enter the password');
  p.title.value = 'x';
  assert.equal(await tryLogin(f, 'x', fetchFn), ''); assert.equal(calls, 1); assert.equal(p.err.textContent, 'Wrong password');
  assert.equal(await tryLogin(f, 'x', async () => { throw new Error('offline'); }), ''); assert.equal(p.err.textContent, NETWORK_ERROR);
  assert.equal(await tryLogin(f, 'x', async () => ({ ok: true, json: async () => ({ token: 'T' }) })), 'T');
});
