import { libSongs, leadArtist, leadCredit, MOMENTS } from '/lib/songs.js';

// Couple's planning page (/p/<token>): Must Play, Nice to Play, Do Not Play (songs, artists, genres),
// special-moment song pickers, and whether guests can request songs.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  const token = (location.pathname.match(/^\/p\/([a-f0-9]{32})$/) || [])[1];
  const API = '/api/plan/' + token;
  let songs = [], st = null, readOnly = false, tab = 'must';
  let ruleRev = -1, ruleByKey = new Map(); // song key -> rule that blocks it
  let artists = null; // [[norm, display]] for artist suggestions
  let genresLoaded = false;

  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = 'toast'; toast._t = setTimeout(() => { t.textContent = ''; }, 300); }, 2600);
  }
  async function call(path, body) {
    const r = await fetch(API + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong'), { status: r.status });
    return j;
  }
  const ruleText = (r) => `${{ artist: 'Artist', bucket: 'Genre group' }[r.kind] || 'Genre'}: ${r.label}`;
  const genreOptions = ({ genres = [], buckets = [] }) => {
    const specific = genres.filter((g) => g.n >= 3 && /[a-z0-9]/i.test(g.genre));
    return (buckets.length ? `<optgroup label="Genre groups">${buckets.map((b) => `<option value="bucket:${esc(b.bucket)}">${esc(b.bucket)} (${b.n.toLocaleString()})</option>`).join('')}</optgroup>` : '')
      + (specific.length ? `<optgroup label="More specific genres">${specific.map((g) => `<option value="genre:${esc(g.genre)}">${esc(g.genre)} (${g.n.toLocaleString()})</option>`).join('')}</optgroup>` : '');
  };
  // "bucket:Hip-Hop & Rap" -> { rule: 'bucket', value: 'Hip-Hop & Rap' }
  const genrePick = (v) => { const i = v.indexOf(':'); return { rule: v.slice(0, i) === 'bucket' ? 'bucket' : 'genre', value: v.slice(i + 1) }; };

  async function loadRules() {
    if (!st || st.rules_rev === ruleRev) return;
    ruleRev = st.rules_rev;
    if (!st.rules.length) { ruleByKey = new Map(); return; }
    try {
      const j = await call('/rules');
      ruleByKey = new Map();
      for (const r of j.rules) for (const k of r.keys) if (!ruleByKey.has(k)) ruleByKey.set(k, r);
      renderResults();
    } catch {}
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
    loadRules();
  }
  // Must Play limit (0 = unlimited). Songs typed in count too; the server enforces it. Nice to Play has no limit.
  const lim = () => (st.limits && st.limits.must) || 0;
  const full = () => lim() > 0 && st.must.length >= lim();
  const listOf = () => new Map([...st.must.map((m) => [m.key, 'must']), ...st.nice.map((m) => [m.key, 'nice'])]);
  const dnpKeys = () => new Set(st.dnp.map((m) => m.key));
  const dis = () => (readOnly ? 'disabled' : '');

  function itemRow(m, list) {
    const icon = list === 'nice' ? '🙂' : '⭐';
    return `<li class="item" style="flex-wrap:wrap"><div class="meta" style="flex:1"><div class="t">${icon} ${esc(m.title)}${m.in_library ? '' : '<span class="tag">not in library yet</span>'}${m.source === 'dj' ? '<span class="tag">added by your DJ</span>' : ''}</div><div class="a">${esc(m.artist || '')}</div>
      <input class="noteIn" data-note="${esc(m.key)}" data-list="${list}" maxlength="80" placeholder="Note (optional), e.g. Play during dinner" value="${esc(m.note)}" ${dis()}></div>
      <button class="btn ghost sm" data-rm-item="${esc(m.key)}" ${dis()}>Remove</button></li>`;
  }
  function render() {
    if (!st) return;
    const L = lim();
    const nMom = st.moments.filter((m) => m.title || m.note || m.choice).length;
    $('nMust').textContent = L ? `(${st.must.length}/${L})` : `(${st.must.length})`;
    $('nNice').textContent = `(${st.nice.length})`;
    $('nDnp').textContent = `(${st.dnp.length + st.rules.length})`;
    $('nMom').textContent = `(${nMom}/${st.moments.length})`;
    $('mustCount').textContent = L ? `${st.must.length} of ${L}` : String(st.must.length);
    $('niceCount').textContent = String(st.nice.length);
    $('dnpCount').textContent = String(st.dnp.length); $('ruleCount').textContent = String(st.rules.length);
    $('mustCount').classList.toggle('full', full());
    $('mustFull').hidden = !full() || readOnly;
    $('mustFull').textContent = `Your Must Play list is full (${st.must.length} of ${L}). Remove a song to add another. You can still edit notes, or add songs to Nice to Play.`;
    $('mustLimitHint').textContent = L ? `Pick up to ${L} songs you'd love to hear. Your DJ handles the rest of the night.` : '';
    $('mustList').innerHTML = st.must.length ? st.must.map((m) => itemRow(m, 'must')).join('')
      : '<li class="empty">Nothing yet. Search above and tap ⭐ for songs you\'d love to hear.</li>';
    $('niceList').innerHTML = st.nice.length ? st.nice.map((m) => itemRow(m, 'nice')).join('')
      : '<li class="empty">Nothing yet. Search above and tap 🙂 for songs your DJ can play if they fit.</li>';
    $('dnpList').innerHTML = st.dnp.length ? st.dnp.map((d) => `
      <li class="item"><div class="meta"><div class="t">🚫 ${esc(d.title)}${d.source === 'couple' ? '' : '<span class="tag">added by your DJ</span>'}</div><div class="a">${esc(d.artist)}</div></div>
        ${d.source === 'couple' ? `<button class="btn ghost sm" data-rm-dnp="${esc(d.key)}" ${dis()}>Remove</button>` : ''}</li>`).join('')
      : '<li class="empty">Nothing blocked. Search above and tap 🚫 for songs to skip.</li>';
    $('ruleList').innerHTML = st.rules.length ? st.rules.map((r) => `<span class="rule">🚫 ${esc(ruleText(r))} <small>${r.n.toLocaleString()} song${r.n === 1 ? '' : 's'}${r.source === 'couple' ? '' : ' · by your DJ'}</small>${r.source === 'couple' ? `<button data-rm-rule="${esc(r.kind)}" data-value="${esc(r.value)}" ${dis()} aria-label="Remove ${esc(ruleText(r))}">Remove</button>` : ''}</span>`).join('')
      : '<p class="hint" style="text-align:left;margin:0">No artists or genres blocked.</p>';
    if (document.activeElement !== $('n_other')) $('n_other').value = st.other || '';
    $('n_other').disabled = readOnly; $('notesSave').disabled = readOnly;
    document.querySelectorAll('#freeForm input, #freeForm button, #artistForm input, #artistForm button, #genreForm select, #genreForm button, #grForm input').forEach((x) => (x.disabled = readOnly));
    if (tab === 'must' && full()) document.querySelectorAll('#freeForm input, #freeForm button').forEach((x) => (x.disabled = true));
    for (const r of document.querySelectorAll('#grForm input')) r.checked = r.value === st.guest_requests;
    $('grBy').textContent = st.guest_requests_by === 'dj' ? 'Your DJ last set this. You can still change it, or talk to your DJ.' : '';
    renderMoments();
    renderResults();
    renderNight();
  }
  // From the wedding day on: what was played (server sends night = null before the day).
  const ctTime = (ms) => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
  function renderNight() {
    const n = st.night;
    $('nightTab').hidden = !n;
    if (!n) return;
    $('nNight').textContent = n.length ? `(${n.length})` : '';
    $('nightEmpty').hidden = !!n.length; $('nightCopy').hidden = !n.length;
    $('nightList').innerHTML = n.map((x) => `<li class="item"><span class="rank">${esc(ctTime(x.at))}</span><div class="meta"><div class="t">${x.list === 'must' ? '⭐ ' : x.list === 'nice' ? '🙂 ' : ''}${esc(x.title)}</div><div class="a">${esc(x.artist || '')}</div></div></li>`).join('');
  }
  $('nightCopy').onclick = async () => {
    const text = st.night.map((x) => `${x.title}${x.artist ? ` - ${x.artist}` : ''}`).join('\n');
    try { await navigator.clipboard.writeText(text); toast(`📋 Copied ${st.night.length} songs`); } catch { toast('Copy failed. Select the list instead.', true); }
  };
  function renderResults() {
    const q = norm($('q').value);
    if (!q || !st) { $('results').innerHTML = ''; return; }
    const terms = q.split(' ');
    const res = songs.filter((s) => terms.every((t) => s.h.includes(t))).slice(0, 25);
    const lists = listOf(), dk = dnpKeys(), d = dis();
    $('results').innerHTML = res.length ? res.map((s) => {
      const on = lists.get(s.key), rule = ruleByKey.get(s.key);
      const acts = on === 'must' ? '<span class="badge played">⭐ Must Play</span>'
        : on === 'nice' ? '<span class="badge nice">🙂 Nice to Play</span>'
        : dk.has(s.key) ? '<span class="badge skipped">🚫 Do Not Play</span>'
        : rule ? `<span class="badge skipped" title="Blocked by a Do Not Play rule">🚫 Blocked · ${esc(ruleText(rule))}</span>`
        : `<div class="seg"><button class="btn sm" data-add="${esc(s.key)}" data-list="must" ${d || (full() ? 'disabled title="Must Play list is full"' : '')}>⭐ Must</button><button class="btn sm nice" data-add="${esc(s.key)}" data-list="nice" ${d}>🙂 Nice</button><button class="btn sm no" data-dnp="${esc(s.key)}" ${d}>🚫 Don't</button></div>`;
      return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div>${acts}</li>`;
    }).join('') : `<li class="empty">No match in the library. You can add it under “Not in the library?”.</li>`;
  }

  // ---- special moments ----
  function renderMoments() {
    const box = $('moments');
    if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && document.activeElement.type !== 'radio') return; // don't clobber typing
    const by = new Map(st.moments.map((m) => [m.id, m]));
    box.innerHTML = MOMENTS.map((M, i) => {
      const m = by.get(M.id) || {};
      const song = m.title ? `<div class="msong"><div class="meta"><div class="t">🎵 ${esc(m.title)}${m.in_library ? '' : '<span class="tag">not in library yet</span>'}</div><div class="a">${esc(m.artist || '')}</div></div>
          <button class="btn ghost sm" data-pick="${M.id}" ${dis()}>Change</button><button class="btn ghost sm" data-clear="${M.id}" ${dis()}>Clear</button></div>`
        : `<button class="btn ghost sm" data-pick="${M.id}" ${dis()}>🔎 Pick a song</button>`;
      const choice = M.choice ? `<div class="choice" role="radiogroup" aria-label="${esc(M.label)}">${[['yes', 'Yes'], ['no', 'No'], ['more', 'Tell me more']].map(([v, t]) =>
        `<label><input type="radio" name="ch_${M.id}" value="${v}" data-choice="${M.id}" ${m.choice === v ? 'checked' : ''} ${dis()}>${t}</label>`).join('')}</div>` : '';
      return `<div class="moment" data-m="${M.id}"><div class="mh"><span class="num">${i + 1}</span><b>${esc(M.label)}</b>${M.hint ? `<small>${esc(M.hint)}</small>` : ''}</div>
        ${choice}${M.choice ? '<div style="height:8px"></div>' : ''}${song}
        <input class="noteIn" data-mnote="${M.id}" maxlength="400" placeholder="Notes (optional), e.g. fade out at 2:30" value="${esc(m.note || '')}" ${dis()}></div>`;
    }).join('');
  }
  async function saveMoment(body, ok) { await act(() => call('/moment', body), ok); }

  // Picker sheet
  let pickFor = null;
  function openPick(id) {
    pickFor = id;
    const M = MOMENTS.find((x) => x.id === id);
    $('pickTitle').textContent = `Pick a song: ${M.label}`;
    $('pq').value = ''; $('pTitle').value = ''; $('pArtist').value = ''; $('pRes').innerHTML = '';
    $('pickSheet').classList.add('open'); $('pickSheet').setAttribute('aria-hidden', 'false');
    setTimeout(() => $('pq').focus(), 60);
  }
  function closePick() { pickFor = null; $('pickSheet').classList.remove('open'); $('pickSheet').setAttribute('aria-hidden', 'true'); }
  function renderPick() {
    const q = norm($('pq').value);
    if (!q) { $('pRes').innerHTML = ''; return; }
    const terms = q.split(' ');
    const res = songs.filter((s) => terms.every((t) => s.h.includes(t))).slice(0, 20);
    $('pRes').innerHTML = res.length ? res.map((s) => `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div><button class="btn sm" data-use="${esc(s.key)}">Use</button></li>`).join('')
      : '<li class="empty">No match. Type it in below.</li>';
  }
  $('pq').addEventListener('input', renderPick);
  $('pCancel').onclick = closePick;
  $('pickSheet').addEventListener('click', (e) => { if (e.target === $('pickSheet')) closePick(); });
  $('pUse').onclick = () => {
    const title = $('pTitle').value.trim();
    if (!title) { toast('Type the song title', true); $('pTitle').focus(); return; }
    const id = pickFor; closePick();
    saveMoment({ id, song: { title, artist: $('pArtist').value.trim() } }, '🎵 Saved');
  };
  $('pFree').addEventListener('submit', (e) => { e.preventDefault(); $('pUse').click(); });

  function setTab(t) {
    tab = t;
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    for (const x of ['must', 'nice', 'dnp', 'moments', 'guests', 'night']) $('t-' + x).hidden = t !== x;
    $('searchPanel').hidden = !['must', 'nice', 'dnp'].includes(t);
    $('freePanel').hidden = !['must', 'nice'].includes(t);
    $('freeAdd').textContent = t === 'nice' ? 'Add to Nice' : 'Add to Must';
    if (t === 'dnp') loadGenres();
    if (st) render();
  }
  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => setTab(b.dataset.t)));

  async function act(fn, ok) {
    try { apply(await fn()); if (ok) toast(ok); return true; } catch (e) { toast(e.message, true); return false; }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.add) act(() => call('/must', { key: b.dataset.add, list: b.dataset.list }), b.dataset.list === 'nice' ? '🙂 Added to Nice to Play' : '⭐ Added to Must Play');
    else if (b.dataset.dnp) act(() => call('/dnp', { key: b.dataset.dnp }), '🚫 Added to Do Not Play');
    else if (b.dataset.rmItem) act(() => call('/must', { itemKey: b.dataset.rmItem, remove: true }), 'Removed');
    else if (b.dataset.rmDnp) act(() => call('/dnp', { key: b.dataset.rmDnp, remove: true }), 'Removed');
    else if (b.dataset.rmRule) act(() => call('/dnp', { rule: b.dataset.rmRule, value: b.dataset.value, remove: true }), 'Removed');
    else if (b.dataset.pick) openPick(b.dataset.pick);
    else if (b.dataset.clear) saveMoment({ id: b.dataset.clear, song: null }, 'Cleared');
    else if (b.dataset.use) { const id = pickFor; closePick(); saveMoment({ id, song: { key: b.dataset.use } }, '🎵 Saved'); }
    else if (b.dataset.sugg) { $('aIn').value = b.dataset.sugg; $('aSugg').innerHTML = ''; }
  });
  document.addEventListener('change', (e) => {
    const t = e.target, ds = t.dataset || {};
    if (ds.note) {
      const list = ds.list, m = st[list].find((x) => x.key === ds.note); if (!m) return;
      const note = t.value.trim();
      act(() => call('/must', m.in_library ? { key: m.key, note, list } : { title: m.title, artist: m.artist, note, list }), 'Note saved');
    } else if (ds.mnote) {
      saveMoment({ id: ds.mnote, note: t.value.trim() }, 'Note saved');
    } else if (ds.choice) {
      saveMoment({ id: ds.choice, choice: t.value }, 'Saved');
    } else if (t.name === 'gr') {
      act(() => call('/settings', { guest_requests: t.value }), t.value === 'off' ? 'Guest requests turned off' : 'Saved');
    }
  });
  $('freeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const list = tab === 'nice' ? 'nice' : 'must';
    act(async () => { const j = await call('/must', { title: $('fTitle').value.trim(), artist: $('fArtist').value.trim(), note: $('fNote').value.trim(), list }); $('freeForm').reset(); return j; },
      list === 'nice' ? '🙂 Added to Nice to Play' : '⭐ Added to Must Play');
  });
  $('notesForm').addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => { const j = await call('/notes', { notes: { other: $('n_other').value.trim() } }); $('savedMsg').textContent = '✓ Saved'; setTimeout(() => ($('savedMsg').textContent = ''), 2500); return j; });
  });

  // ---- artist / genre rules ----
  $('artistForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = $('aIn').value.trim(); if (!v) { toast('Type an artist', true); return; }
    if (await act(() => call('/dnp', { rule: 'artist', value: v }), `🚫 Blocked ${v}`)) { $('aIn').value = ''; $('aSugg').innerHTML = ''; }
  });
  $('aIn').addEventListener('input', () => {
    const q = norm($('aIn').value);
    if (q.length < 2 || !songs.length) { $('aSugg').innerHTML = ''; return; }
    if (!artists) {
      const m = new Map();
      for (const s of songs) { const p = leadArtist(s.artist); if (p && !m.has(p)) m.set(p, leadCredit(s.artist)); } // "Earth, Wind & Fire" stays whole
      artists = [...m];
    }
    const hits = artists.filter(([n]) => n.startsWith(q) || n.includes(' ' + q)).slice(0, 6);
    $('aSugg').innerHTML = hits.map(([, d]) => `<li><button type="button" data-sugg="${esc(d)}">${esc(d)}</button></li>`).join('');
  });
  async function loadGenres() {
    if (genresLoaded) return; genresLoaded = true;
    try {
      const j = await call('/genres'); const { genres } = j;
      $('gSel').innerHTML = '<option value="">Choose a genre…</option>' + genreOptions(j);
      if (!genres.length) $('genreHint').textContent = "Your DJ's library doesn't have genre tags yet.";
    } catch { genresLoaded = false; $('gSel').innerHTML = '<option value="">Could not load genres</option>'; }
  }
  $('genreForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('gSel').value; if (!v) { toast('Choose a genre', true); return; }
    const pick = genrePick(v);
    act(() => call('/dnp', pick), `🚫 Blocked ${pick.value}`);
  });

  let deb; $('q').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(renderResults, 60); });

  (async () => {
    if (!token) { $('err').hidden = false; $('err').textContent = 'This planning link is not valid.'; $('eventName').textContent = ''; return; }
    try {
      apply(await call('')); $('main').hidden = false;
      const h = location.hash.slice(1);
      // After the party, open on what was played.
      setTab(['must', 'nice', 'dnp', 'moments', 'guests', 'night'].includes(h) && (h !== 'night' || st.night) ? h : st.night && st.night.length ? 'night' : 'must');
    }
    catch (e) { $('err').hidden = false; $('err').textContent = e.message; $('eventName').textContent = ''; return; }
    try {
      const j = await (await fetch('/api/library')).json();
      songs = libSongs(j); for (const s of songs) s.h = norm(s.title) + ' ' + norm(s.artist); // one entry per song (versions grouped)
      $('hint').textContent = `${songs.length.toLocaleString()} songs in the library`;
      renderResults();
    } catch { $('hint').textContent = 'Could not load the library. Refresh to try again.'; }
  })();
})();
