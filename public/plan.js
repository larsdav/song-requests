import { libSongs } from '/lib/songs.js';

// Couple's planning page (/p/<token>): Must Play, Do Not Play and special-moment notes.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  const token = (location.pathname.match(/^\/p\/([a-f0-9]{32})$/) || [])[1];
  const API = '/api/plan/' + token;
  const FIELDS = ['first_dance', 'parent_dances', 'entrance', 'cake', 'last_dance', 'other'];
  let songs = [], st = null, readOnly = false, tab = 'must';

  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = 'toast'; toast._t = setTimeout(() => { t.textContent = ''; }, 300); }, 2400);
  }
  async function call(path, body) {
    const r = await fetch(API + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong'), { status: r.status });
    return j;
  }
  function apply(j) {
    st = j;
    const e = j.event;
    readOnly = e.status !== 'active';
    $('ro').hidden = !readOnly;
    $('eventName').textContent = e.display_name || e.name;
    document.title = `Music Planning · ${e.display_name || e.name}`;
    const d = new Date(e.date + 'T12:00:00');
    $('eventDate').textContent = isNaN(d) ? '' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    if (e.color) document.documentElement.style.setProperty('--gold', e.color);
    render();
  }
  // Must Play limit (0 = unlimited). Free-text songs count too; the server enforces it.
  const lim = () => (st.limits && st.limits.must) || 0;
  const full = () => lim() > 0 && st.must.length >= lim();
  const mustKeys = () => new Set(st.must.map((m) => m.key));
  const dnpKeys = () => new Set(st.dnp.map((m) => m.key));

  function render() {
    if (!st) return;
    const L = lim();
    $('nMust').textContent = L ? `(${st.must.length}/${L})` : `(${st.must.length})`; $('nDnp').textContent = `(${st.dnp.length})`;
    $('mustCount').textContent = L ? `${st.must.length} of ${L}` : String(st.must.length); $('dnpCount').textContent = String(st.dnp.length);
    $('mustCount').classList.toggle('full', full());
    $('mustFull').hidden = !full() || readOnly;
    $('mustFull').textContent = `Your Must Play list is full (${st.must.length} of ${L}). Remove a song to add another. You can still edit notes.`;
    $('mustLimitHint').textContent = L ? `Pick up to ${L} songs you'd love to hear. Your DJ handles the rest of the night.` : '';
    const dis = readOnly ? 'disabled' : '';
    $('mustList').innerHTML = st.must.length ? st.must.map((m) => `
      <li class="item" style="flex-wrap:wrap"><div class="meta" style="flex:1"><div class="t">⭐ ${esc(m.title)}${m.in_library ? '' : '<span class="tag">not in library yet</span>'}</div><div class="a">${esc(m.artist || '')}</div>
        <input class="noteIn" data-note="${esc(m.key)}" maxlength="80" placeholder="Moment or note (optional), e.g. First dance" value="${esc(m.note)}" ${dis}></div>
        <button class="btn ghost sm" data-rm-must="${esc(m.key)}" ${dis}>Remove</button></li>`).join('')
      : '<li class="empty">Nothing yet. Search above and tap ⭐ for songs you\'d love to hear.</li>';
    $('dnpList').innerHTML = st.dnp.length ? st.dnp.map((d) => `
      <li class="item"><div class="meta"><div class="t">🚫 ${esc(d.title)}${d.source === 'couple' ? '' : '<span class="tag">added by your DJ</span>'}</div><div class="a">${esc(d.artist)}</div></div>
        ${d.source === 'couple' ? `<button class="btn ghost sm" data-rm-dnp="${esc(d.key)}" ${dis}>Remove</button>` : ''}</li>`).join('')
      : '<li class="empty">Nothing blocked. Search above and tap 🚫 for songs to skip.</li>';
    for (const f of FIELDS) { const el = $('n_' + f); if (document.activeElement !== el) el.value = st.notes[f] || ''; el.disabled = readOnly; }
    $('notesSave').disabled = readOnly;
    document.querySelectorAll('#freeForm input, #freeForm button').forEach((x) => (x.disabled = readOnly || full()));
    renderResults();
  }
  function renderResults() {
    const q = norm($('q').value);
    if (!q || !st) { $('results').innerHTML = ''; return; }
    const terms = q.split(' ');
    const res = songs.filter((s) => terms.every((t) => s.h.includes(t))).slice(0, 25);
    const mk = mustKeys(), dk = dnpKeys(), dis = readOnly ? 'disabled' : '';
    $('results').innerHTML = res.length ? res.map((s) => {
      const acts = mk.has(s.key) ? '<span class="badge played">⭐ Must Play</span>'
        : dk.has(s.key) ? '<span class="badge skipped">🚫 Do Not Play</span>'
        : `<div class="seg"><button class="btn sm" data-must="${esc(s.key)}" ${dis || (full() ? 'disabled title="Must Play list is full"' : '')}>⭐ Must</button><button class="btn sm no" data-dnp="${esc(s.key)}" ${dis}>🚫 Don't</button></div>`;
      return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div>${acts}</li>`;
    }).join('') : `<li class="empty">No match in the library. You can add it under “Not in the library?”.</li>`;
  }
  function setTab(t) {
    tab = t;
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    $('t-must').hidden = t !== 'must'; $('t-dnp').hidden = t !== 'dnp'; $('t-notes').hidden = t !== 'notes';
    $('searchPanel').hidden = t === 'notes';
  }
  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => setTab(b.dataset.t)));

  async function act(fn, ok) {
    try { apply(await fn()); if (ok) toast(ok); } catch (e) { toast(e.message, true); }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.must) act(() => call('/must', { key: b.dataset.must }), '⭐ Added to Must Play');
    else if (b.dataset.dnp) act(() => call('/dnp', { key: b.dataset.dnp }), '🚫 Added to Do Not Play');
    else if (b.dataset.rmMust) act(() => call('/must', { itemKey: b.dataset.rmMust, remove: true }), 'Removed');
    else if (b.dataset.rmDnp) act(() => call('/dnp', { key: b.dataset.rmDnp, remove: true }), 'Removed');
  });
  document.addEventListener('change', (e) => {
    const k = e.target.dataset && e.target.dataset.note; if (!k) return;
    const m = st.must.find((x) => x.key === k); if (!m) return;
    const note = e.target.value.trim();
    const body = m.in_library ? { key: k, note } : { title: m.title, artist: m.artist, note };
    act(() => call('/must', body), 'Note saved');
  });
  $('freeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => { const j = await call('/must', { title: $('fTitle').value.trim(), artist: $('fArtist').value.trim(), note: $('fNote').value.trim() }); $('freeForm').reset(); return j; }, '⭐ Added to Must Play');
  });
  $('notesForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const notes = {}; for (const f of FIELDS) notes[f] = $('n_' + f).value.trim();
    act(async () => { const j = await call('/notes', { notes }); $('savedMsg').textContent = '✓ Saved'; setTimeout(() => ($('savedMsg').textContent = ''), 2500); return j; });
  });
  let deb; $('q').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(renderResults, 60); });

  (async () => {
    if (!token) { $('err').hidden = false; $('err').textContent = 'This planning link is not valid.'; $('eventName').textContent = ''; return; }
    try { apply(await call('')); $('main').hidden = false; }
    catch (e) { $('err').hidden = false; $('err').textContent = e.message; $('eventName').textContent = ''; return; }
    try {
      const j = await (await fetch('/api/library')).json();
      songs = libSongs(j); for (const s of songs) s.h = norm(s.title) + ' ' + norm(s.artist); // one entry per song (versions grouped)
      $('hint').textContent = `${songs.length.toLocaleString()} songs in the library`;
      renderResults();
    } catch { $('hint').textContent = 'Could not load the library. Refresh to try again.'; }
  })();
})();
