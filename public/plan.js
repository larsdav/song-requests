import { libSongs, leadArtist, leadCredit, MOMENTS, searchText } from '/lib/songs.js';
import { attachForm, RULES, LIMITS, checkField, setFieldError, clearFieldError, NETWORK_ERROR } from '/lib/forms.js';
import { rememberTab } from '/lib/tabs.js';

// Couple's planning page (/p/<token>): Must Play, Nice to Play, Do Not Play (songs, artists, genres),
// special-moment song pickers, and whether guests can request songs.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = searchText; // search boxes: accents, "&" and apostrophes don't matter
  const token = (location.pathname.match(/^\/p\/([a-f0-9]{32})$/) || [])[1];
  const API = '/api/plan/' + token;
  let songs = [], st = null, readOnly = false, tab = 'must';
  let ruleRev = -1, ruleByKey = new Map(); // song key -> rule that blocks it
  let artists = null; // [[norm, display]] for artist suggestions
  let genresLoaded = false;
  let ideas = null; // songs played at 2+ of the DJ's other events, and popular picks per moment (/ideas)
  let intros = [], introsDirty = false; // introductions editor (saved as one list)
  const MOMENT_DEF = new Map(MOMENTS.map((m) => [m.id, m]));
  const fmtDay = (iso) => { const d = new Date(iso + 'T12:00:00'); return isNaN(d) ? iso : d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }); };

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
    readOnly = e.status !== 'active' || !!j.locked;
    $('ro').hidden = !readOnly;
    $('ro').textContent = e.status !== 'active' ? '🔒 This event is archived, so the lists are read-only now.'
      : `🔒 Planning closed on ${fmtDay(j.plan_lock)}. Your DJ has everything. Ask them for any last changes.`;
    $('lockNote').hidden = readOnly || !j.plan_lock;
    if (j.plan_lock) $('lockNote').textContent = `🗓️ Please finish planning by ${fmtDay(j.plan_lock)}. After that your DJ locks it in.`;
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

  // a list or moment song that a block also hits: the DJ's block wins, so say so plainly
  const blockTag = (m) => (m.blocked ? `<div class="blocked-note">⛔ ${m.blocked.by === 'dj' ? `Blocked by your DJ (${esc(m.blocked.label)}). Ask them if you'd still like it.` : `Also on your Do Not Play (${esc(m.blocked.label)})`}</div>` : '');
  function itemRow(m, list) {
    const icon = list === 'nice' ? '🙂' : '⭐';
    return `<li class="item" style="flex-wrap:wrap"><div class="meta" style="flex:1"><div class="t">${icon} ${esc(m.title)}${m.in_library ? '' : '<span class="tag">not in library yet</span>'}${m.source === 'dj' ? '<span class="tag">added by your DJ</span>' : ''}</div><div class="a">${esc(m.artist || '')}</div>${blockTag(m)}
      <input class="noteIn" data-note="${esc(m.key)}" data-list="${list}" maxlength="80" placeholder="Note (optional), e.g. Play during dinner" value="${esc(m.note)}" ${dis()}></div>
      <button class="btn ghost sm" data-rm-item="${esc(m.key)}" ${dis()}>Remove</button></li>`;
  }
  function render() {
    if (!st) return;
    const L = lim();
    const onDay = st.moments.filter((m) => !m.skip);
    const nMom = onDay.filter((m) => m.title || m.note || m.choice).length;
    $('nMust').textContent = L ? `(${st.must.length}/${L})` : `(${st.must.length})`;
    $('nNice').textContent = `(${st.nice.length})`;
    $('nDnp').textContent = `(${st.dnp.length + st.rules.length})`;
    $('nMom').textContent = `(${nMom}/${onDay.length})`;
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
    $('cleanIn').checked = !!st.clean; $('cleanIn').disabled = readOnly;
    renderMoments();
    renderIntros();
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
    if (!st) { $('results').innerHTML = ''; return; }
    if (!q) { $('results').innerHTML = ideasHtml(); return; }
    const terms = q.split(' ');
    const res = songs.filter((s) => terms.every((t) => s.h.includes(t))).slice(0, 25);
    $('results').innerHTML = res.length ? res.map(songRow).join('') : `<li class="empty">No match in the library. You can add it under “Not in the library?”.</li>`;
  }
  // "Popular at weddings your DJ has played", shown while the search box is empty (Must / Nice tabs).
  function ideasHtml() {
    if (!ideas || !ideas.songs.length || !['must', 'nice'].includes(tab)) return '';
    const lists = listOf(), dk = dnpKeys();
    const rows = ideas.songs.filter((s) => !lists.has(s.key) && !dk.has(s.key) && !ruleByKey.has(s.key)).slice(0, 12);
    if (!rows.length) return '';
    return `<li class="ideas-h">💡 <b>Popular at weddings your DJ has played</b><small>Played at ${ideas.min_events}+ other weddings. Tap ⭐ or 🙂 to add one.</small></li>` + rows.map(songRow).join('');
  }
  function songRow(s) {
    const lists = listOf(), dk = dnpKeys(), d = dis();
    const on = lists.get(s.key), rule = ruleByKey.get(s.key);
    const acts = on === 'must' ? '<span class="badge played">⭐ Must Play</span>'
      : on === 'nice' ? '<span class="badge nice">🙂 Nice to Play</span>'
      : dk.has(s.key) ? '<span class="badge skipped">🚫 Do Not Play</span>'
      : rule ? `<span class="badge skipped" title="Blocked by a Do Not Play rule">🚫 Blocked · ${esc(ruleText(rule))}</span>`
      : `<div class="seg"><button class="btn sm" data-add="${esc(s.key)}" data-list="must" ${d || (full() ? 'disabled title="Must Play list is full"' : '')}>⭐ Must</button><button class="btn sm nice" data-add="${esc(s.key)}" data-list="nice" ${d}>🙂 Nice</button><button class="btn sm no" data-dnp="${esc(s.key)}" ${d}>🚫 Don't</button></div>`;
    return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}${s.n ? ` <span class="tag">played at ${s.n} weddings</span>` : ''}</div></div>${acts}</li>`;
  }

  // ---- special moments ----
  // The couple's timeline: moments in their order, each with an optional time, "Not doing this", ↑ ↓, and their
  // own items (Dinner, Toasts…) mixed in. Skipped moments fold down to one line.
  function renderMoments() {
    const box = $('moments');
    const a = document.activeElement;
    if (box.contains(a) && a.tagName === 'INPUT' && a.type !== 'radio' && a.type !== 'checkbox') return; // don't clobber typing
    const list = st.moments;
    const nOwn = list.filter((m) => m.custom).length;
    box.innerHTML = list.map((m, i) => {
      const M = MOMENT_DEF.get(m.id) || {};
      const head = `<div class="mh"><span class="num">${i + 1}</span><b>${esc(m.label)}</b>${M.hint && !m.skip ? `<small>${esc(M.hint)}</small>` : ''}${m.custom ? '<span class="tag">your item</span>' : ''}
        <span class="mgrow"></span>
        <button class="btn ghost xs" type="button" data-mv="up" data-id="${m.id}" ${i === 0 || readOnly ? 'disabled' : ''} aria-label="Move ${esc(m.label)} up">↑</button>
        <button class="btn ghost xs" type="button" data-mv="down" data-id="${m.id}" ${i === list.length - 1 || readOnly ? 'disabled' : ''} aria-label="Move ${esc(m.label)} down">↓</button></div>`;
      const foot = `<div class="mfoot">${m.skip ? '' : `<label class="mtl">🕗 <input type="time" class="mtime" id="mtime_${m.id}" data-mtime="${m.id}" value="${esc(m.time || '')}" aria-label="Time for ${esc(m.label)}" ${dis()}></label>`}<label class="skipme"><input type="checkbox" id="mskip_${m.id}" data-mskip="${m.id}" ${m.skip ? 'checked' : ''} ${dis()}> Not doing this</label>
        ${m.custom ? `<button class="btn ghost sm" data-crename="${m.id}" ${dis()}>Rename</button><button class="btn ghost sm" data-cremove="${m.id}" ${dis()}>Remove</button>` : ''}</div>`;
      if (m.skip) return `<div class="moment skipped" data-m="${m.id}">${head}${foot}</div>`;
      const song = m.title ? `<div class="msong"><div class="meta"><div class="t">🎵 ${esc(m.title)}${m.in_library ? '' : '<span class="tag">not in library yet</span>'}</div><div class="a">${esc(m.artist || '')}</div>${blockTag(m)}</div>
          <button class="btn ghost sm" data-pick="${m.id}" ${dis()}>Change</button><button class="btn ghost sm" data-clear="${m.id}" ${dis()}>Clear</button></div>`
        : `<button class="btn ghost sm" data-pick="${m.id}" ${dis()}>🔎 Pick a song</button>`;
      const choice = M.choice ? `<div class="choice" id="choice_${m.id}" role="radiogroup" aria-label="${esc(m.label)}">${[['yes', 'Yes'], ['no', 'No'], ['more', 'Tell me more']].map(([v, t]) =>
        `<label><input type="radio" name="ch_${m.id}" value="${v}" data-choice="${m.id}" ${m.choice === v ? 'checked' : ''} ${dis()}>${t}</label>`).join('')}</div>` : '';
      return `<div class="moment" data-m="${m.id}">${head}
        ${choice}${M.choice ? '<div style="height:8px"></div>' : ''}${song}
        <input class="noteIn" id="mnote_${m.id}" data-mnote="${m.id}" maxlength="400" placeholder="${m.custom ? 'Notes (optional), e.g. soft jazz, nothing too loud' : 'Notes (optional), e.g. fade out at 2:30'}" value="${esc(m.note || '')}" ${dis()}>${foot}</div>`;
    }).join('');
    const full = nOwn >= ((st.limits && st.limits.custom) || 12);
    $('ownIn').disabled = readOnly || full; $('ownAdd').disabled = readOnly || full;
    $('ownHint').textContent = full ? `That's the most timeline items you can add (${nOwn}).` : '';
  }
  const moveIn = (arr, i, dir) => { const j = i + (dir === 'up' ? -1 : 1); if (j < 0 || j >= arr.length) return arr; const a = [...arr]; [a[i], a[j]] = [a[j], a[i]]; return a; };
  const ownForm = attachForm($('ownForm'), { ownIn: RULES.ownItem });
  $('ownForm').addEventListener('submit', (e) => {
    e.preventDefault(); if (!ownForm.validate()) return;
    const label = $('ownIn').value.trim();
    act(async () => { const j = await call('/timeline', { add: label }); $('ownIn').value = ''; return j; }, `Added “${label}” to the end. Use ↑ to move it.`,
      (err) => ownForm.fail(err, [[/./, 'ownIn']]));
  });

  // ---- introductions ----
  function renderIntros() {
    if (!introsDirty) intros = (st.intros || []).map((x) => ({ ...x }));
    $('nIntro').textContent = st.intros && st.intros.length ? `(${st.intros.length})` : '';
    const max = (st.limits && st.limits.intros) || 40;
    $('introSave').disabled = readOnly || !introsDirty;
    $('introAdd').disabled = readOnly || intros.length >= max;
    $('introDirty').hidden = !introsDirty;
    const box = $('introList');
    if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    box.innerHTML = intros.length ? intros.map((x, i) => `<li class="intro">
      <span class="num">${i + 1}</span>
      <div class="ifields">
        <input id="intro_${i}_who" data-if="who" data-i="${i}" maxlength="120" placeholder="Name(s), e.g. Jake Lee &amp; Emma Ruiz" value="${esc(x.who)}" aria-label="Names, row ${i + 1}" ${dis()}>
        <input id="intro_${i}_role" data-if="role" data-i="${i}" maxlength="60" placeholder="Role, e.g. Best man &amp; maid of honor" value="${esc(x.role)}" aria-label="Role, row ${i + 1}" ${dis()}>
        <input id="intro_${i}_say" data-if="say" data-i="${i}" maxlength="120" placeholder="How to say it, e.g. EM-uh roo-EEZ" value="${esc(x.say)}" aria-label="Pronunciation, row ${i + 1}" ${dis()}>
      </div>
      <div class="iacts"><button class="btn ghost xs" type="button" data-iv="up" data-i="${i}" ${i === 0 || readOnly ? 'disabled' : ''} aria-label="Move up">↑</button><button class="btn ghost xs" type="button" data-iv="down" data-i="${i}" ${i === intros.length - 1 || readOnly ? 'disabled' : ''} aria-label="Move down">↓</button><button class="btn ghost xs" type="button" data-iv="rm" data-i="${i}" ${dis()} aria-label="Remove row ${i + 1}">✕</button></div>
    </li>`).join('') : '<li class="empty">Nobody yet. Add the people your DJ will announce, in the order they walk in.</li>';
  }
  const markIntros = () => { $('introErr').textContent = ''; introsDirty = true; $('introSave').disabled = readOnly; $('introDirty').hidden = false; };
  $('introList').addEventListener('input', (e) => { const t = e.target; if (!t.dataset.if) return; intros[Number(t.dataset.i)][t.dataset.if] = t.value; markIntros(); });
  $('introAdd').onclick = () => {
    intros.push({ who: '', role: '', say: '' }); markIntros(); renderIntros();
    const ins = $('introList').querySelectorAll('input[data-if="who"]'); if (ins.length) ins[ins.length - 1].focus();
  };
  // A row with a role or pronunciation but no name would be dropped by the server: say so under the name.
  function checkIntros() {
    let first = null;
    intros.forEach((x, i) => {
      const bad = [['who', LIMITS.introWho], ['role', LIMITS.introRole], ['say', LIMITS.introSay]].map(([f, max]) => {
        const el = document.getElementById(`intro_${i}_${f}`); if (!el) return null;
        const msg = !x.who.trim() && (x.role.trim() || x.say.trim()) && f === 'who' ? 'Enter a name for this row, or remove it' : checkField(x[f], { max });
        setFieldError(el, msg); return msg ? el : null;
      }).find(Boolean);
      if (bad && !first) first = bad;
    });
    if (first) first.focus();
    return !first;
  }
  $('introSave').onclick = () => { if (!checkIntros()) return; saveIntros(); };
  const saveIntros = () => act(async () => { const j = await call('/intros', { intros: intros.map((x) => ({ who: x.who.trim(), role: x.role.trim(), say: x.say.trim() })) }); introsDirty = false; return j; }, '📣 Introductions saved',
    (err) => { $('introErr').textContent = err.name === 'TypeError' ? NETWORK_ERROR : err.message; });
  window.addEventListener('beforeunload', (e) => { if (introsDirty) { e.preventDefault(); e.returnValue = ''; } });
  // el = the control that changed, so a refusal shows under it
  async function saveMoment(body, ok, el) { await act(() => call('/moment', body), ok, el ? inlineFail(el) : undefined); }

  // Picker sheet
  let pickFor = null;
  const pickForm = attachForm($('pFree'), { pTitle: { ...RULES.planSong, empty: 'Type the song title' }, pArtist: RULES.planArtist });
  function openPick(id) {
    pickFor = id;
    const M = st.moments.find((x) => x.id === id) || MOMENT_DEF.get(id) || { label: 'this moment' };
    $('pickTitle').textContent = `Pick a song: ${M.label}`;
    $('pq').value = ''; $('pTitle').value = ''; $('pArtist').value = ''; pickForm.clear(); renderPick();
    $('pickSheet').classList.add('open'); $('pickSheet').setAttribute('aria-hidden', 'false');
    setTimeout(() => $('pq').focus(), 60);
  }
  function closePick() { pickFor = null; $('pickSheet').classList.remove('open'); $('pickSheet').setAttribute('aria-hidden', 'true'); }
  function renderPick() {
    const q = norm($('pq').value);
    if (!q) {
      const pop = (ideas && ideas.moments && ideas.moments[pickFor]) || [];
      $('pRes').innerHTML = pop.length ? `<li class="ideas-h">💡 <b>Popular picks</b><small>Chosen at ${ideas.min_events}+ other weddings</small></li>` + pop.map((s) => `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist || '')} <span class="tag">${s.n} weddings</span></div></div>${s.in_library && s.key
        ? `<button class="btn sm" data-use="${esc(s.key)}">Use</button>` : `<button class="btn sm" data-ut="${esc(s.title)}" data-ua="${esc(s.artist || '')}">Use</button>`}</li>`).join('') : '';
      return;
    }
    const terms = q.split(' ');
    const res = songs.filter((s) => terms.every((t) => s.h.includes(t))).slice(0, 20);
    $('pRes').innerHTML = res.length ? res.map((s) => `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div><button class="btn sm" data-use="${esc(s.key)}">Use</button></li>`).join('')
      : '<li class="empty">No match. Type it in below.</li>';
  }
  $('pq').addEventListener('input', renderPick);
  $('pCancel').onclick = closePick;
  $('pickSheet').addEventListener('click', (e) => { if (e.target === $('pickSheet')) closePick(); });
  $('pUse').onclick = () => {
    if (!pickForm.validate()) return;
    const title = $('pTitle').value.trim();
    const id = pickFor;
    // the sheet stays open until the save works, so a refusal (a song on Do Not Play, say) can be shown in it
    act(() => call('/moment', { id, song: { title, artist: $('pArtist').value.trim() } }), '🎵 Saved', (err) => pickForm.fail(err, [[/./, 'pTitle']]))
      .then((ok) => { if (ok && pickFor === id) closePick(); });
  };
  $('pFree').addEventListener('submit', (e) => { e.preventDefault(); $('pUse').click(); });

  function setTab(t) {
    tab = t;
    rememberTab(t); // in the address, so a refresh comes back here (read at startup below)
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    for (const x of ['must', 'nice', 'dnp', 'moments', 'intros', 'guests', 'night']) $('t-' + x).hidden = t !== x;
    $('searchPanel').hidden = !['must', 'nice', 'dnp'].includes(t);
    $('freePanel').hidden = !['must', 'nice'].includes(t);
    $('freeAdd').textContent = t === 'nice' ? 'Add to Nice' : 'Add to Must';
    if (t === 'dnp') loadGenres();
    if (st) render();
  }
  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => setTab(b.dataset.t)));

  // onFail(err) shows a refusal next to the form or field it belongs to; without it the reason is a toast.
  async function act(fn, ok, onFail) {
    try { apply(await fn()); if (ok) toast(ok); return true; }
    catch (e) { if (onFail) onFail(e); else toast(e.name === 'TypeError' ? NETWORK_ERROR : e.message, true); return false; }
  }
  // Inline controls (a moment's note or time, an introduction row) show their problem right under them.
  const inlineFail = (el) => (e) => { if (e.message !== 'unauthorized') setFieldError(el, e.name === 'TypeError' ? NETWORK_ERROR : e.message); };
  document.addEventListener('input', (e) => { if (e.target.closest && e.target.closest('#moments, #introList')) clearFieldError(e.target); });
  document.addEventListener('change', (e) => { if (e.target.closest && e.target.closest('#moments')) clearFieldError(e.target); }, true);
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
    else if (b.dataset.ut !== undefined) { const id = pickFor; closePick(); saveMoment({ id, song: { title: b.dataset.ut, artist: b.dataset.ua || '' } }, '🎵 Saved'); }
    else if (b.dataset.mv) {
      const ids = st.moments.map((m) => m.id), i = ids.indexOf(b.dataset.id);
      act(() => call('/timeline', { order: moveIn(ids, i, b.dataset.mv) }));
    } else if (b.dataset.cremove) {
      const m = st.moments.find((x) => x.id === b.dataset.cremove);
      if (m && confirm(`Remove “${m.label}” from your timeline?`)) act(() => call('/timeline', { remove: m.id }), 'Removed');
    } else if (b.dataset.crename) {
      const m = st.moments.find((x) => x.id === b.dataset.crename); if (!m) return;
      const label = (prompt('New name', m.label) || '').trim();
      if (label && label !== m.label) act(() => call('/timeline', { rename: m.id, label }), 'Renamed');
    } else if (b.dataset.iv) {
      const i = Number(b.dataset.i);
      intros = b.dataset.iv === 'rm' ? intros.filter((_, j) => j !== i) : moveIn(intros, i, b.dataset.iv);
      markIntros(); renderIntros();
    }
    else if (b.dataset.sugg) { $('aIn').value = b.dataset.sugg; $('aSugg').innerHTML = ''; }
  });
  document.addEventListener('change', (e) => {
    const t = e.target, ds = t.dataset || {};
    if (ds.note) {
      const list = ds.list, m = st[list].find((x) => x.key === ds.note); if (!m) return;
      const note = t.value.trim();
      act(() => call('/must', m.in_library ? { key: m.key, note, list } : { title: m.title, artist: m.artist, note, list }), 'Note saved');
    } else if (ds.mnote) {
      const bad = checkField(t.value, RULES.momentNote);
      if (bad) { setFieldError(t, bad); return; }
      saveMoment({ id: ds.mnote, note: t.value.trim() }, 'Note saved', t);
    } else if (ds.choice) {
      saveMoment({ id: ds.choice, choice: t.value }, 'Saved', document.getElementById('choice_' + ds.choice));
    } else if (ds.mtime) {
      const bad = checkField(t.value, RULES.momentTime);
      if (bad) { setFieldError(t, bad); return; }
      saveMoment({ id: ds.mtime, time: t.value }, t.value ? '🕗 Time saved' : 'Time cleared', t);
    } else if (ds.mskip) {
      saveMoment({ id: ds.mskip, skip: t.checked }, t.checked ? 'Skipped' : 'Back on the timeline', t);
    } else if (t.id === 'cleanIn') {
      $('cleanErr').textContent = '';
      act(() => call('/settings', { clean: t.checked }), t.checked ? '🧼 Clean only is on' : 'Clean only is off', (err) => { $('cleanErr').textContent = err.name === 'TypeError' ? NETWORK_ERROR : err.message; });
    } else if (t.name === 'gr') {
      grForm.clear();
      act(() => call('/settings', { guest_requests: t.value }), t.value === 'off' ? 'Guest requests turned off' : 'Saved', (err) => grForm.fail(err));
    }
  });
  const freeForm = attachForm($('freeForm'), { fTitle: RULES.planSong, fArtist: RULES.planArtist, fNote: RULES.planNote });
  const grForm = attachForm($('grForm'), {});
  $('freeForm').addEventListener('submit', (e) => {
    e.preventDefault(); if (!freeForm.validate()) return;
    const list = tab === 'nice' ? 'nice' : 'must';
    act(async () => { const j = await call('/must', { title: $('fTitle').value.trim(), artist: $('fArtist').value.trim(), note: $('fNote').value.trim(), list }); $('freeForm').reset(); return j; },
      list === 'nice' ? '🙂 Added to Nice to Play' : '⭐ Added to Must Play', (err) => freeForm.fail(err, [[/^Song title/, 'fTitle']]));
  });
  const notesForm = attachForm($('notesForm'), { n_other: RULES.notesOther });
  $('notesForm').addEventListener('submit', (e) => {
    e.preventDefault(); if (!notesForm.validate()) return;
    act(async () => { const j = await call('/notes', { notes: { other: $('n_other').value.trim() } }); $('savedMsg').textContent = '✓ Saved'; setTimeout(() => ($('savedMsg').textContent = ''), 2500); return j; }, undefined, (err) => notesForm.fail(err));
  });

  // ---- artist / genre rules ----
  const artistForm = attachForm($('artistForm'), { aIn: RULES.artist });
  const genreForm = attachForm($('genreForm'), { gSel: RULES.genre });
  // every refusal here is about the artist or genre that was picked, so it goes under that field
  $('artistForm').addEventListener('submit', async (e) => {
    e.preventDefault(); if (!artistForm.validate()) return;
    const v = $('aIn').value.trim();
    if (await act(() => call('/dnp', { rule: 'artist', value: v }), `🚫 Blocked ${v}`, (err) => artistForm.fail(err, [[/./, 'aIn']]))) { $('aIn').value = ''; $('aSugg').innerHTML = ''; }
  });
  $('aIn').addEventListener('input', () => {
    const q = norm($('aIn').value);
    if (q.length < 2 || !songs.length) { $('aSugg').innerHTML = ''; return; }
    if (!artists) {
      const m = new Map();
      for (const s of songs) { const p = leadArtist(s.artist); if (p && !m.has(p)) m.set(p, leadCredit(s.artist)); } // "Earth, Wind & Fire" stays whole
      artists = [...m].map(([n, d]) => [n, d, norm(d)]); // cleaned once, the same way as the query
    }
    const hits = artists.filter(([, , t]) => t.startsWith(q) || t.includes(' ' + q)).slice(0, 6);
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
    e.preventDefault(); if (!genreForm.validate()) return;
    const pick = genrePick($('gSel').value);
    act(() => call('/dnp', pick), `🚫 Blocked ${pick.value}`, (err) => genreForm.fail(err, [[/./, 'gSel']]));
  });

  let deb; $('q').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(renderResults, 60); });

  (async () => {
    if (!token) { $('err').hidden = false; $('err').textContent = 'This planning link is not valid.'; $('eventName').textContent = ''; return; }
    try {
      apply(await call('')); $('main').hidden = false;
      const h = location.hash.slice(1);
      // After the party, open on what was played.
      setTab(['must', 'nice', 'dnp', 'moments', 'intros', 'guests', 'night'].includes(h) && (h !== 'night' || st.night) ? h : st.night && st.night.length ? 'night' : 'must');
      call('/ideas').then((j) => { ideas = j; renderResults(); }).catch(() => {});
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
