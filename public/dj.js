import { parseSongList, libSongs } from '/lib/songs.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const CHUNK = 250; // ~7 ms CPU per chunk on the free plan's 10 ms budget (500 measured up to 15 ms)

let token = localStorage.getItem('sr_dj_token') || '';
let tab = 'queue';
let events = [];
let eventId = Number(sessionStorage.getItem('sr_dj_event')) || null;
let data = { requests: [] };
let dnpItems = [];
let plan = null; // { eventId, must, dnp, notes }
let library = null; // [{key,title,artist,v,nt,na}] one entry per song (version group)
let libByKey = new Map();
// "3 versions" chip: tap to list the files behind a grouped song.
// DJ-only "124 BPM · Am" line from the library's track facts ("bpm|key|year|genre|seconds" per version).
function trackInfo(info) {
  if (!info || !info.length) return '';
  const vs = info.map((s) => String(s).split('|'));
  const bpms = [...new Set(vs.map((v) => Number(v[0])).filter((n) => n > 0))].sort((a, b) => a - b);
  const keys = [...new Set(vs.map((v) => v[1]).filter(Boolean))];
  const parts = [];
  if (bpms.length) parts.push(`${bpms[0]}${bpms.length > 1 ? `–${bpms[bpms.length - 1]}` : ''} BPM`);
  if (keys.length) parts.push(keys.slice(0, 3).join('/'));
  const tip = vs.map((v) => [v[0] && `${v[0]} BPM`, v[1], v[2], v[3], v[4] && `${Math.floor(v[4] / 60)}:${String(v[4] % 60).padStart(2, '0')}`].filter(Boolean).join(' · ')).join('\n');
  return parts.length ? `<span class="tinfo" title="${esc(tip)}">${esc(parts.join(' · '))}</span>` : '';
}
function verChip(key) {
  const n = libByKey.get(key)?.v || 0;
  return n > 1 ? `<button type="button" class="vers" data-vers="${esc(key)}">${n} versions ▾</button><ul class="verlist" hidden></ul>` : '';
}
let timer;
let editingId = null;
let eventsLoaded = false;
let parsed = null;
const seen = new Map(); // eventId -> Set of request keys already seen

// ---------- prefs: theme + alerts ----------
const prefs = { theme: localStorage.getItem('sr_dj_theme') || 'dark', sound: localStorage.getItem('sr_dj_sound') !== 'off' };
function applyPrefs() {
  document.body.classList.toggle('light', prefs.theme === 'light');
  $('themeBtn').textContent = prefs.theme === 'light' ? '🌙' : '☀️';
  $('soundBtn').classList.toggle('off', !prefs.sound);
  $('soundBtn').textContent = prefs.sound ? '🔔' : '🔕';
  document.querySelector('meta[name=theme-color]').content = prefs.theme === 'light' ? '#f6f3fb' : '#140f24';
}
$('themeBtn').onclick = () => { prefs.theme = prefs.theme === 'light' ? 'dark' : 'light'; localStorage.setItem('sr_dj_theme', prefs.theme); applyPrefs(); };
$('soundBtn').onclick = () => { prefs.sound = !prefs.sound; localStorage.setItem('sr_dj_sound', prefs.sound ? 'on' : 'off'); applyPrefs(); if (prefs.sound) chime(); };
applyPrefs();

let audio = null;
function unlockAudio() {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
  } catch {}
  updateUnlockChip();
}
function updateUnlockChip() { $('unlockChip').hidden = !prefs.sound || (audio && audio.state === 'running'); }
document.addEventListener('pointerdown', unlockAudio, { capture: true });
document.addEventListener('keydown', unlockAudio, { capture: true });
function chime() {
  if (!prefs.sound) return;
  if (audio && audio.state === 'running') {
    const t = audio.currentTime;
    [[880, 0], [1320, 0.16]].forEach(([f, d]) => {
      const o = audio.createOscillator(); const g = audio.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.35, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.35);
      o.connect(g).connect(audio.destination); o.start(t + d); o.stop(t + d + 0.4);
    });
  }
  if (navigator.vibrate) { try { navigator.vibrate([180, 80, 180]); } catch {} }
}

// ---------- helpers ----------
function toast(msg, err) {
  const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = 'toast'; toast._t = setTimeout(() => { t.textContent = ''; }, 300); }, 2400);
}
const ago = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago';
  return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const fmtDate = (iso) => { const d = new Date(iso + 'T12:00:00'); return isNaN(d) ? iso : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };
const current = () => events.find((e) => e.id === eventId);

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(opts.headers || {}) } });
  if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}

// ---------- auth ----------
function showLogin(msg) {
  clearInterval(timer); token = ''; localStorage.removeItem('sr_dj_token');
  $('mainView').hidden = true; $('loginView').hidden = false; $('loginErr').textContent = msg || '';
}
async function showMain() {
  $('loginView').hidden = true; $('mainView').hidden = false;
  try { await loadEvents(); } catch (e) { if (e.message === 'unauthorized') return; }
  refresh();
  ensureLibrary().then(() => { render(); renderMust(); }).catch(() => {}); // for version counts
  clearInterval(timer); timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  updateUnlockChip();
}
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/dj/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('pw').value }) });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.token) { token = j.token; localStorage.setItem('sr_dj_token', token); $('pw').value = ''; showMain(); }
  else $('loginErr').textContent = j.error || 'Login failed';
});
$('logout').onclick = () => showLogin();

// ---------- events ----------
async function loadEvents() {
  const j = await api('/api/dj/events');
  events = j.events; eventsLoaded = true;
  if (!events.find((e) => e.id === eventId)) eventId = j.defaultId;
  renderEventSel();
  renderEventList();
}
function renderEventSel() {
  const sel = $('eventSel');
  const active = events.filter((e) => e.status === 'active').sort((a, b) => a.date.localeCompare(b.date));
  const past = events.filter((e) => e.status !== 'active');
  sel.innerHTML = (active.length ? `<optgroup label="Events">${active.map((e) => `<option value="${e.id}">${esc(e.name)} · ${esc(fmtDate(e.date))}</option>`).join('')}</optgroup>` : '') +
    (past.length ? `<optgroup label="Archived">${past.map((e) => `<option value="${e.id}">${esc(e.name)} · ${esc(fmtDate(e.date))}</option>`).join('')}</optgroup>` : '');
  if (eventId) sel.value = String(eventId);
  const ev = current();
  if (ev) {
    $('guestLink').href = `/e/${ev.slug}`;
    $('cardLink').href = `/e/${ev.slug}/card`;
    $('screenLink').href = `/e/${ev.slug}/screen`;
    $('dnpEventName').textContent = ev.name;
    $('mustEventName').textContent = ev.name;
    $('mustPlanUrl').textContent = planUrl(ev);
  }
}
$('eventSel').onchange = (e) => { eventId = Number(e.target.value); sessionStorage.setItem('sr_dj_event', String(eventId)); renderEventSel(); data = { requests: [] }; plan = null; render(); refresh(); };
const planUrl = (ev) => (ev && ev.plan_token ? `${location.origin}/p/${ev.plan_token}` : '');
function windowText(ev) {
  if (!ev || ev.status !== 'active') return '';
  if (ev.paused) return ' · requests PAUSED';
  const now = Date.now();
  if (ev.open_ts && now < ev.open_ts) return ` · requests open at ${ev.open_label}`;
  if (ev.close_ts && now >= ev.close_ts) return ' · requests CLOSED (schedule)';
  if (ev.close_ts) return ` · requests close at ${ev.close_label}`;
  return '';
}

function renderEventList() {
  const list = [...events].sort((a, b) => (a.status === b.status ? b.date.localeCompare(a.date) : a.status === 'active' ? -1 : 1));
  $('eventList').innerHTML = list.length ? list.map((e) => `
    <li class="item">
      <div class="votes" style="font-size:20px">${e.queued}<small>queued</small></div>
      <div class="meta">
        <div class="t">${e.color ? `<span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${esc(e.color)};margin-right:6px"></span>` : ''}${esc(e.name)}${e.status === 'archived' ? '<span class="tag archived">archived</span>' : ''}${e.id === eventId ? '<span class="tag played">selected</span>' : ''}</div>
        <div class="a">${esc(fmtDate(e.date))} · ${e.total} request${e.total == 1 ? '' : 's'}</div>
        <div class="when"><code>/e/${esc(e.slug)}</code>${e.open_label || e.close_label ? ` · 🕗 ${e.open_label ? 'opens ' + esc(e.open_label) : ''}${e.open_label && e.close_label ? ', ' : ''}${e.close_label ? 'closes ' + esc(e.close_label) : ''}` : ''}</div>
      </div>
      <div class="acts">
        <button class="btn ghost" data-ev="open" data-id="${e.id}">Open</button>
        <button class="btn ghost" data-ev="edit" data-id="${e.id}">Edit</button>
        ${e.status === 'active' ? `<button class="btn danger" data-ev="archive" data-id="${e.id}">Archive</button>` : `<button class="btn ghost" data-ev="restore" data-id="${e.id}">Restore</button>`}
      </div>
    </li>`).join('') : '<li class="empty">No events yet. Create one above.</li>';
}
function resetEventForm() {
  editingId = null;
  $('eventForm').reset();
  $('evNoColor').checked = true; $('evColor').value = '#f5c66b';
  $('evMustLimit').value = '25'; $('evWelcomeN').textContent = '0/140';
  $('eventFormTitle').textContent = '➕ New event'; $('evSave').textContent = 'Create event'; $('evCancel').hidden = true;
  $('evHint').textContent = "Each event gets its own guest link, QR card, request list and Do Not Play list.";
  $('planBox').hidden = true;
}
$('evCancel').onclick = resetEventForm;
$('evWelcome').addEventListener('input', () => { $('evWelcomeN').textContent = `${$('evWelcome').value.length}/140`; });
$('eventForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { name: $('evName').value.trim(), date: $('evDate').value, color: $('evNoColor').checked ? '' : $('evColor').value, open: $('evOpen').value, close: $('evClose').value,
    display_name: $('evDisplay').value.trim(), welcome: $('evWelcome').value.trim(), hashtag: $('evHashtag').value.trim(), must_limit: $('evMustLimit').value === '' ? 25 : Number($('evMustLimit').value) };
  const slug = $('evSlug').value.trim().toLowerCase();
  if (slug || editingId) body.slug = slug || undefined;
  try {
    const j = editingId
      ? await api(`/api/dj/events/${editingId}`, { method: 'PATCH', body: JSON.stringify(body) })
      : await api('/api/dj/events', { method: 'POST', body: JSON.stringify(body) });
    toast(editingId ? 'Event saved' : `Event created: /e/${j.event.slug}`);
    if (!editingId) { eventId = j.event.id; sessionStorage.setItem('sr_dj_event', String(eventId)); }
    resetEventForm();
    await loadEvents(); refresh();
  } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
});
$('eventList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-ev]'); if (!b) return;
  const id = Number(b.dataset.id); const ev = events.find((x) => x.id === id); if (!ev) return;
  if (b.dataset.ev === 'open') { eventId = id; sessionStorage.setItem('sr_dj_event', String(id)); renderEventSel(); setTab('queue'); refresh(); return; }
  if (b.dataset.ev === 'edit') {
    editingId = id;
    $('evName').value = ev.name; $('evDate').value = ev.date; $('evSlug').value = ev.slug;
    $('evNoColor').checked = !ev.color; if (ev.color) $('evColor').value = ev.color;
    $('evOpen').value = ev.open_local || ''; $('evClose').value = ev.close_local || '';
    $('evDisplay').value = ev.display_name || ''; $('evWelcome').value = ev.welcome || ''; $('evHashtag').value = ev.hashtag || '';
    $('evMustLimit').value = String(ev.must_limit ?? 25); $('evWelcomeN').textContent = `${$('evWelcome').value.length}/140`;
    $('planBox').hidden = false; $('planUrl').textContent = planUrl(ev);
    $('eventFormTitle').textContent = `✏️ Edit “${ev.name}”`; $('evSave').textContent = 'Save changes'; $('evCancel').hidden = false;
    $('evHint').textContent = 'Changing the guest link name breaks QR cards you already printed for this event.';
    $('eventFormPanel').scrollIntoView({ behavior: 'smooth' });
    return;
  }
  const status = b.dataset.ev === 'archive' ? 'archived' : 'active';
  if (status === 'archived' && !confirm(`Archive “${ev.name}”? Guests won't be able to request anymore. You can restore it later.`)) return;
  try { await api(`/api/dj/events/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }); toast(status === 'archived' ? 'Archived' : 'Restored'); await loadEvents(); refresh(); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
});

// ---------- requests ----------
function render() {
  const ev = current();
  const queue = data.requests.filter((r) => r.status === 'queue');
  const nowRow = data.requests.find((r) => r.status === 'playing');
  const done = data.requests.filter((r) => r.status === 'played' || r.status === 'skipped').sort((a, b) => b.updated_at - a.updated_at);
  $('nQueue').textContent = `(${queue.length})`; $('nDone').textContent = `(${done.length})`; $('nDnp').textContent = `(${dnpItems.length})`;
  $('nMust').textContent = plan && plan.eventId === eventId ? `(${plan.must.length})` : '';
  $('nowPanel').hidden = !(tab === 'queue' && nowRow);
  if (nowRow) $('nowPanel').innerHTML = `<div class="item" style="background:none;border:0;padding:0">
      <div class="meta"><div class="lbl">▶ Now playing · guests &amp; big screen see this</div><div class="t" style="font-size:22px">${esc(nowRow.title)}</div><div class="a">${esc(nowRow.artist)} · ${nowRow.votes} vote${nowRow.votes == 1 ? '' : 's'}${trackInfo(nowRow.info)}</div>${verChip(nowRow.key)}
        ${nowRow.notes.length ? `<div class="notes">${nowRow.notes.map((n) => `<div>💬 ${esc(n.note)}</div>`).join('')}</div>` : ''}</div>
      <div class="acts"><button class="btn play" data-a="played" data-key="${esc(nowRow.key)}">✓ Done</button><button class="btn skip" data-a="undo" data-key="${esc(nowRow.key)}">↩ Back to queue</button></div></div>`;
  $('pause').checked = !!(ev && ev.paused);
  $('pause').disabled = !ev || ev.status !== 'active';
  if (tab !== 'queue' && tab !== 'done') return;
  const rows = tab === 'queue' ? queue : done;
  if (!ev) { $('list').innerHTML = '<li class="empty">No events yet — create one in the Events tab.</li>'; return; }
  if (!rows.length) { $('list').innerHTML = `<li class="empty">${tab === 'queue' ? (ev.status === 'archived' ? 'This event is archived.' : 'No requests in the queue yet.') : 'Nothing played or skipped yet.'}</li>`; return; }
  $('list').innerHTML = rows.map((r) => `
    <li class="item">
      <div class="votes">${r.votes}<small>vote${r.votes == 1 ? '' : 's'}</small></div>
      <div class="meta">
        <div class="t">${esc(r.title)}${r.status !== 'queue' ? `<span class="tag ${r.status}">${r.status}</span>` : ''}</div>
        <div class="a">${esc(r.artist)}${trackInfo(r.info)}</div>${verChip(r.key)}
        <div class="when">requested ${ago(r.created_at)}</div>
        ${r.notes.length ? `<div class="notes">${r.notes.map((n) => `<div>💬 ${esc(n.note)}</div>`).join('')}</div>` : ''}
      </div>
      <div class="acts">${r.status === 'queue'
        ? `<button class="btn now" data-a="playing" data-key="${esc(r.key)}">▶ Playing</button><button class="btn play" data-a="played" data-key="${esc(r.key)}">✓ Played</button><button class="btn skip" data-a="skip" data-key="${esc(r.key)}">Skip</button>`
        : `<button class="btn ghost" data-a="undo" data-key="${esc(r.key)}">↩ Undo</button>`}</div>
    </li>`).join('');
}

async function refresh() {
  const ev = current();
  try {
    if (!eventsLoaded) { await loadEvents(); return refresh(); }
    if (!ev) { render(); $('status').textContent = 'No events yet'; return; }
    const id = ev.id;
    const wantPlan = tab === 'must' || !plan || plan.eventId !== id;
    const [reqs, dnp, pl] = await Promise.all([api(`/api/dj/events/${id}/requests`), api(`/api/dj/events/${id}/dnp`), wantPlan ? api(`/api/dj/events/${id}/plan`) : null]);
    if (id !== eventId) return;
    data = reqs; dnpItems = dnp.items;
    if (pl) { plan = { eventId: id, ...pl }; renderMust(); }
    Object.assign(ev, reqs.event);
    // new-request alert
    const keys = new Set(reqs.requests.map((r) => r.key));
    const prev = seen.get(id);
    if (prev) { let fresh = 0; for (const k of keys) if (!prev.has(k)) fresh++; if (fresh) { chime(); toast(`🎵 ${fresh} new request${fresh > 1 ? 's' : ''}`); } }
    seen.set(id, keys);
    $('status').textContent = `Live · ${ev.name}${ev.status === 'archived' ? ' (archived)' : ''} · updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}${windowText(ev)}`;
    $('live').className = 'live';
    render(); renderDnp();
  } catch (e) { if (e.message !== 'unauthorized') { $('status').textContent = navigator.onLine === false ? 'Offline — will reconnect automatically…' : 'Connection lost, retrying…'; $('live').className = 'live off'; } }
}

document.getElementById('tab-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-a]'); if (!b) return;
  b.disabled = true;
  try { await api(`/api/dj/events/${eventId}/action`, { method: 'POST', body: JSON.stringify({ key: b.dataset.key, action: b.dataset.a }) }); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  refresh();
});
$('pause').onchange = async (e) => {
  try { await api(`/api/dj/events/${eventId}`, { method: 'PATCH', body: JSON.stringify({ paused: e.target.checked }) }); toast(e.target.checked ? 'Requests paused' : 'Requests open'); await loadEvents(); }
  catch (err) { toast(err.message, true); }
  refresh();
};
$('exportBtn').onclick = async () => {
  const ev = current(); if (!ev) return;
  try {
    const r = await fetch(`/api/dj/events/${ev.id}/export.csv`, { headers: { authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error('Export failed');
    const blob = await r.blob();
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `requests-${ev.slug}-${ev.date}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (err) { toast(err.message, true); }
};

// ---------- tabs ----------
function setTab(t) {
  tab = t;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $('tab-list').hidden = !(t === 'queue' || t === 'done');
  $('tab-dnp').hidden = t !== 'dnp';
  $('tab-must').hidden = t !== 'must';
  $('tab-events').hidden = t !== 'events';
  $('tab-library').hidden = t !== 'library';
  $('eventBar').hidden = !(t === 'queue' || t === 'done' || t === 'dnp' || t === 'must');
  if (t === 'must') { renderMust(); refresh(); }
  if (t === 'dnp') ensureLibrary().then(renderDnpResults);
  if (t === 'library') loadLibraryStatus();
  if (t === 'events') loadEvents();
  render();
}
document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

// ---------- do not play ----------
async function ensureLibrary(force) {
  if (library && !force) return library;
  const r = await fetch('/api/library', { cache: force ? 'no-cache' : 'default' });
  const j = await r.json();
  library = libSongs(j);
  for (const s of library) { s.nt = norm(s.title); s.na = norm(s.artist); }
  libByKey = new Map(library.map((s) => [s.key, s]));
  $('sampleBanner').hidden = j.source !== 'sample';
  return library;
}
function renderDnp() {
  $('nDnp').textContent = `(${dnpItems.length})`;
  $('dnpList').innerHTML = dnpItems.length ? dnpItems.map((d) => `
    <li class="item"><div class="meta"><div class="t">🚫 ${esc(d.title)}${d.source === 'couple' ? '<span class="tag couple">from couple</span>' : ''}</div><div class="a">${esc(d.artist)}</div></div>
      <div class="acts"><button class="btn ghost" data-dnp="remove" data-key="${esc(d.key)}">Remove</button></div></li>`).join('')
    : '<li class="empty">No blocked songs for this event.</li>';
  renderDnpResults();
}
function renderDnpResults() {
  const q = norm($('dnpQ').value);
  if (!q || !library) { $('dnpResults').innerHTML = ''; return; }
  const terms = q.split(' ');
  const blocked = new Set(dnpItems.map((d) => d.key));
  const res = library.filter((s) => terms.every((t) => (s.nt + ' ' + s.na).includes(t))).slice(0, 15);
  $('dnpResults').innerHTML = res.length ? res.map((s) => `
    <li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div>${verChip(s.key)}</div>
      <div class="acts">${blocked.has(s.key) ? '<button class="btn" disabled>Blocked</button>' : `<button class="btn danger" data-dnp="add" data-key="${esc(s.key)}">🚫 Block</button>`}</div></li>`).join('')
    : '<li class="empty">No match in the library.</li>';
}
$('dnpQ').addEventListener('input', () => { clearTimeout(renderDnpResults._t); renderDnpResults._t = setTimeout(renderDnpResults, 60); });
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-dnp]'); if (!b) return;
  b.disabled = true;
  try {
    const j = await api(`/api/dj/events/${eventId}/dnp`, { method: 'POST', body: JSON.stringify({ key: b.dataset.key, remove: b.dataset.dnp === 'remove' }) });
    dnpItems = j.items; renderDnp(); toast(b.dataset.dnp === 'remove' ? 'Removed from Do Not Play' : 'Added to Do Not Play');
    refresh();
  } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); b.disabled = false; }
});

// ---------- must play (couple's planning) ----------
const NOTE_LABELS = { first_dance: 'First dance', parent_dances: 'Parent dances', entrance: 'Grand entrance', cake: 'Cake cutting', last_dance: 'Last dance', other: 'Anything else' };
function renderMust() {
  if (!plan || plan.eventId !== eventId) return;
  $('nMust').textContent = `(${plan.must.length})`;
  const notes = Object.entries(NOTE_LABELS).filter(([k]) => plan.notes[k]);
  $('planNotes').innerHTML = notes.length ? notes.map(([k, l]) => `<div><b>${l}</b>${esc(plan.notes[k])}</div>`).join('') : '<p class="muted" style="margin:0">No notes from the couple yet.</p>';
  const lib = libByKey;
  $('mustList').innerHTML = plan.must.length ? plan.must.map((m) => `
    <li class="item"><div class="meta"><div class="t">⭐ ${esc(m.title)}${m.in_library ? '' : '<span class="tag free">not in library</span>'}${m.source === 'couple' ? '<span class="tag couple">couple</span>' : ''}</div>
      <div class="a">${esc(m.artist || '—')}</div>${m.in_library ? verChip(m.key) : ''}${m.note ? `<div class="notes"><div>📝 ${esc(m.note)}</div></div>` : ''}</div>
      <div class="acts"><button class="btn ghost" data-must="remove" data-key="${esc(m.key)}">Remove</button></div></li>`).join('')
    : '<li class="empty">No Must Play songs yet. Share the planning link with the couple.</li>';
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok; }
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-plan],button[data-must]'); if (!b) return;
  const ev = editingId && b.closest('#planBox') ? events.find((x) => x.id === editingId) : current();
  if (!ev) return;
  if (b.dataset.plan === 'copy') { toast((await copyText(planUrl(ev))) ? 'Planning link copied' : 'Copy failed — select the link instead', false); return; }
  if (b.dataset.plan === 'regen') {
    if (!confirm(`Make a new planning link for “${ev.name}”? The old link will stop working.`)) return;
    try { const j = await api(`/api/dj/events/${ev.id}/plan-token`, { method: 'POST', body: '{}' }); Object.assign(ev, j.event); $('planUrl').textContent = planUrl(ev); renderEventSel(); toast('New planning link made'); }
    catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
    return;
  }
  if (b.dataset.must === 'remove') {
    b.disabled = true;
    try { const j = await api(`/api/dj/events/${ev.id}/plan`, { method: 'POST', body: JSON.stringify({ itemKey: b.dataset.key, remove: true }) }); plan = { eventId: ev.id, ...j }; renderMust(); toast('Removed from Must Play'); }
    catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); b.disabled = false; }
  }
});

// ---------- install as app ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/dj-sw.js', { scope: '/dj' }).catch(() => {});

// ---------- library upload ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-vers]'); if (!b) return;
  const ul = b.nextElementSibling;
  if (!ul.hidden) { ul.hidden = true; return; }
  try {
    const j = await api(`/api/dj/versions/${encodeURIComponent(b.dataset.vers)}`);
    ul.innerHTML = j.versions.map((v) => `<li>${esc(v.title)} <span style="opacity:.7">· ${esc(v.artist)}</span></li>`).join('');
    ul.hidden = false;
  } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
});
$('regroupBtn').onclick = async () => {
  $('regroupBtn').disabled = true;
  try {
    const j = await api('/api/dj/library/regroup', { method: 'POST' });
    toast(`Grouped: ${j.library.groups.toLocaleString()} songs from ${j.library.count.toLocaleString()} versions`);
    library = null; await ensureLibrary(true); loadLibraryStatus(); refresh();
  } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  $('regroupBtn').disabled = false;
};
async function loadLibraryStatus() {
  try {
    const s = await api('/api/dj/library');
    const g = s.grouped && s.groups;
    $('libCount').textContent = (g ? s.groups : s.count).toLocaleString();
    $('libCountLbl').textContent = g && s.groups !== s.count ? `songs (${s.count.toLocaleString()} versions)` : 'songs';
    $('regroupBox').hidden = !!s.grouped;
    $('libUpdated').textContent = s.updated ? new Date(s.updated).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';
    $('libSource').textContent = s.source || '—';
  } catch {}
}
async function parseSelected() {
  const f = $('libFile').files[0];
  parsed = null; $('libUpload').disabled = true;
  if (!f) { $('libPreview').textContent = ''; return; }
  const text = await f.text();
  parsed = parseSongList(text, { order: $('libOrder').value });
  const sample = parsed.songs.slice(0, 5).map((s) => `<li><b>${esc(s.title)}</b> — ${esc(s.artist)}</li>`).join('');
  $('libPreview').innerHTML = parsed.songs.length
    ? `<b>${parsed.songs.length.toLocaleString()}</b> unique tracks found in <b>${esc(f.name)}</b>, <b>${new Set(parsed.songs.map((x) => x.gkey)).size.toLocaleString()}</b> songs once versions are grouped (${parsed.total.toLocaleString()} rows, ${parsed.skipped.length} unreadable lines skipped). Read as: <b>${esc(parsed.order)}</b>. Check that titles and artists aren't swapped:<ul>${sample}</ul>`
    : `No songs found in ${esc(f.name)}. Expected one “Artist - Title” per line or a CSV with Title and Artist columns.`;
  $('libUpload').disabled = !parsed.songs.length;
}
$('libFile').onchange = parseSelected;
$('libOrder').onchange = parseSelected;
$('libUpload').onclick = async () => {
  if (!parsed || !parsed.songs.length) return;
  if (!confirm(`Replace the shared library with ${parsed.songs.length.toLocaleString()} songs?`)) return;
  const bar = $('libProgress'); const fill = bar.firstElementChild;
  bar.hidden = false; fill.style.width = '2%'; $('libUpload').disabled = true;
  try {
    const { uploadId } = await api('/api/dj/library/begin', { method: 'POST', body: '{}' });
    const songs = parsed.songs.map((s) => [s.title, s.artist]);
    for (let i = 0; i < songs.length; i += CHUNK) {
      await api('/api/dj/library/chunk', { method: 'POST', body: JSON.stringify({ uploadId, songs: songs.slice(i, i + CHUNK) }) });
      fill.style.width = `${Math.round(((i + CHUNK) / songs.length) * 95)}%`;
    }
    const name = ($('libFile').files[0]?.name || 'upload').replace(/\.[^.]+$/, '');
    const c = await api('/api/dj/library/commit', { method: 'POST', body: JSON.stringify({ uploadId, source: name }) });
    fill.style.width = '100%';
    toast(`Library replaced: ${c.count.toLocaleString()} songs`);
    $('libFile').value = ''; parsed = null; $('libPreview').textContent = '';
    library = null; await ensureLibrary(true);
    loadLibraryStatus();
  } catch (err) { if (err.message !== 'unauthorized') toast('Upload failed: ' + err.message, true); }
  finally { setTimeout(() => { bar.hidden = true; fill.style.width = '0'; }, 1200); $('libUpload').disabled = !parsed; }
};

ensureLibrary().catch(() => {});
if (token) showMain(); else showLogin();
