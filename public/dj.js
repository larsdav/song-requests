import { parseSongList, libSongs, GUEST_REQUESTS, searchText, rankSongs } from '/lib/songs.js';
import { createPoller, djInterval, DJ_POLL } from '/lib/poll.js';
import { createLive } from '/lib/live.js';
import { attachForm, markRequired, RULES, LIMITS, checkField, setFieldError, clearFieldError, NETWORK_ERROR } from '/lib/forms.js';
import { tryLogin } from '/lib/login.js';
import { tabFromHash, rememberTab } from '/lib/tabs.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CHUNK = 2000; // songs per upload request (server max 2500); ~60 ms of CPU each on Workers Paid

let token = localStorage.getItem('sr_dj_token') || '';
let tab = 'queue';
let events = [];
let eventId = Number(sessionStorage.getItem('sr_dj_event')) || null;
let data = { requests: [] };
let dnpItems = [];
let dnpRules = [], rulesRev = -1, ruleByKey = new Map(); // artist / genre rules; song key -> blocking rule
let genresLoaded = false;
const ruleText = (r) => `${{ artist: 'Artist', bucket: 'Genre group' }[r.kind] || 'Genre'}: ${r.label}`;
const genreOptions = ({ genres = [], buckets = [] }) => {
  const specific = genres.filter((g) => g.n >= 3 && /[a-z0-9]/i.test(g.genre));
  return (buckets.length ? `<optgroup label="Genre groups">${buckets.map((b) => `<option value="bucket:${esc(b.bucket)}">${esc(b.bucket)} (${b.n.toLocaleString()})</option>`).join('')}</optgroup>` : '')
    + (specific.length ? `<optgroup label="More specific genres">${specific.map((g) => `<option value="genre:${esc(g.genre)}">${esc(g.genre)} (${g.n.toLocaleString()})</option>`).join('')}</optgroup>` : '');
};
// "bucket:Hip-Hop & Rap" -> { rule: 'bucket', value: 'Hip-Hop & Rap' }
const genrePick = (v) => { const i = v.indexOf(':'); return { rule: v.slice(0, i) === 'bucket' ? 'bucket' : 'genre', value: v.slice(i + 1) }; };

// "Requested by Sarah +4": first requester, then upvoters (tap to list). Names are DJ-only.
function byLine(r, block) {
  if (!r.by && !(r.voters || []).some(Boolean)) return '';
  const others = (r.voters || []).map((n) => n || 'guest');
  const blk = block && r.by !== 'DJ' ? ` <button type="button" class="byx blk" data-block="${esc(r.key)}" data-name="${esc(r.by || 'this guest')}" title="Block this guest's phone for this event">🚫 Block</button>` : '';
  return `<div class="by">🙋 Requested by <b>${esc(r.by || 'a guest')}</b>${blk}${others.length ? ` <button type="button" class="byx" data-voters>+${others.length}</button><div class="voters" hidden>Upvoted by ${others.map(esc).join(', ')}</div>` : ''}</div>`;
}
const noteLine = (n) => `<div>💬 ${n.name ? `<b>${esc(n.name)}:</b> ` : ''}${esc(n.note)}</div>`;
function grText(ev) {
  const g = (ev && ev.guest_requests) || 'free';
  const by = ev && ev.guest_requests_by ? ` (set by ${ev.guest_requests_by === 'dj' ? 'you' : 'the couple'})` : '';
  return g === 'free' ? '' : g === 'off' ? ` · guest requests OFF${by}` : ` · guest requests at DJ's discretion${by}`;
}
let plan = null; // { eventId, must, dnp, notes }
let today = ''; // server's date (Central), from /api/dj/events
// Couple's list for a song key on the selected event: 'must' | 'nice' | undefined.
const listOf = (key) => { if (!plan || plan.eventId !== eventId) return undefined; const m = [...plan.must, ...plan.nice].find((x) => x.key === key); return m && (m.list === 'nice' ? 'nice' : 'must'); };
const listTag = (key) => ({ must: '<span class="tag must">⭐ Must Play</span>', nice: '<span class="tag nice">🙂 Nice to Play</span>' })[listOf(key)] || '';
// A list song is played when ticked, or when its request is (or was) playing.
const playedAt = (m) => m.played_at || (data.requests.find((r) => r.key === m.key && (r.status === 'played' || r.status === 'playing')) || {}).updated_at || 0;
// The event's day, or the night after (a reception runs past midnight).
const isEventDay = (ev) => { if (!ev || !today) return false; const y = new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10); return ev.date === today || ev.date === y; };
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
// Live updates (public/lib/live.js): a WebSocket for the current event pushes a nudge on every change and the
// booth refreshes within a fraction of a second. Polling (public/lib/poll.js) is then a 30 s safety net; without
// a socket it's 3 s for 5 min after any change or tap, then 6 s. Hidden tabs don't poll.
const liveSock = createLive({ onChange: () => poller.refresh(), onState: (on) => { if (!on) poller.reschedule(); }, debounce: [50, 300] });
const poller = createPoller({ run: () => refresh(), interval: djInterval, jitter: DJ_POLL.jitter, isLive: () => liveSock.connected });
let editingId = null;
let eventsLoaded = false;
let parsed = null;
const seen = new Map(); // eventId -> Set of request keys already seen
// events.rev of the queue data currently in `data` (and dnpItems / plan). Sent as ?rev= so an unchanged
// event costs a tiny reply. Tied to one event id so switching events always fetches in full.
let shown = { id: null, rev: null };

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
// A tap or key in the booth keeps fallback polling at the fast 3 s rate for the next 5 minutes.
document.addEventListener('pointerdown', () => poller.touch(), { capture: true, passive: true });
document.addEventListener('keydown', () => poller.touch(), { capture: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden && token && !$('mainView').hidden) poller.poke(); });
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
// "3h ago", "2 days ago" (couple activity)
const since = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  const d = Math.floor(s / 86400); return d === 1 ? 'yesterday' : `${d} days ago`;
};
const clock = (t) => { if (!/^\d{2}:\d{2}$/.test(t || '')) return ''; const [h, mi] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
function saveBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const fmtDate = (iso) => { const d = new Date(iso + 'T12:00:00'); return isNaN(d) ? iso : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };
const current = () => events.find((e) => e.id === eventId);

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(opts.headers || {}) } });
  if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
  const renewed = r.headers.get('x-dj-token'); // sessions last 30 days and renew while in use
  if (renewed) { token = renewed; localStorage.setItem('sr_dj_token', token); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}

// ---------- auth ----------
function showLogin(msg) {
  poller.stop(); liveSock.stop(); token = ''; localStorage.removeItem('sr_dj_token');
  $('mainView').hidden = true; $('loginView').hidden = false; $('loginErr').textContent = msg || '';
}
async function showMain() {
  $('loginView').hidden = true; $('mainView').hidden = false;
  try { await loadEvents(); } catch (e) { if (e.message === 'unauthorized') return; }
  if (location.hash) setTab(tabFromHash(location.hash, TABS, 'queue')); // after a refresh, the tab you were on
  liveSock.start();
  poller.start(); // first refresh() now, then adaptive
  ensureLibrary().then(() => { render(); renderMust(); }).catch(() => {}); // for version counts
  updateUnlockChip();
}
const loginForm = attachForm($('loginForm'), { pw: { required: true, empty: 'Enter the password' } }, { formError: $('loginErr') });
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const t = await tryLogin(loginForm, $('pw').value); // an empty password is never sent
  if (t) { token = t; localStorage.setItem('sr_dj_token', token); $('pw').value = ''; showMain(); }
});
$('logout').onclick = () => showLogin();
$('logoutAll').onclick = async () => {
  if (!confirm('Sign out every device that has the DJ booth open (phones, laptops, this one)? Each will need the password again.')) return;
  try { await api('/api/dj/logout-all', { method: 'POST', body: '{}' }); showLogin('Signed out on all devices.'); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
};

// ---------- events ----------
async function loadEvents() {
  const j = await api('/api/dj/events');
  events = j.events; eventsLoaded = true; today = j.today || today;
  renderErrors(j.errors);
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
    setOpen($('planLink'), planUrl(ev)); setOpen($('mustPlanOpen'), planUrl(ev));
    $('runLink').href = `/dj/run?event=${ev.id}`;
  }
}
$('eventSel').onchange = (e) => { eventId = Number(e.target.value); sessionStorage.setItem('sr_dj_event', String(eventId)); renderEventSel(); data = { requests: [] }; plan = null; shown = { id: null, rev: null }; render(); refresh(); if (!$('recapPanel').hidden) loadRecap(); };
const planUrl = (ev) => (ev && ev.plan_token ? `${location.origin}/p/${ev.plan_token}` : '');
// An "open in new tab" link that hides itself when there's nowhere to go (e.g. no planning token yet).
function setOpen(a, url) { a.hidden = !url; if (url) a.href = url; else a.removeAttribute('href'); }
// Every page for one event, for the Events list rows.
const pageLinks = (e) => `<div class="qlinks">
  <a href="/e/${esc(e.slug)}" target="_blank" rel="noopener">📱 Guest</a>
  <a href="/e/${esc(e.slug)}/screen" target="_blank" rel="noopener">📺 Screen</a>
  <a href="/e/${esc(e.slug)}/card" target="_blank" rel="noopener">🖨️ Cards</a>
  ${e.plan_token ? `<a href="${esc(planUrl(e))}" target="_blank" rel="noopener">💍 Couple</a>` : ''}
  <a href="/dj/run?event=${e.id}" target="_blank" rel="noopener">🗒️ Run sheet</a></div>`;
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
        <div class="a">${esc(fmtDate(e.date))} · ${e.total} request${e.total == 1 ? '' : 's'}${e.clean_only ? ' · 🧼 clean' : ''}</div>
        ${e.progress ? `<div class="prog" title="Couple's planning so far">💍 ${e.plan_edited_at ? `edited ${esc(since(e.plan_edited_at))}` : e.plan_seen_at ? `opened ${esc(since(e.plan_seen_at))}, no changes` : 'not opened yet'}${e.plan_lock ? ` · ${e.plan_locked ? '🔒 planning closed' : `🗓️ closes ${esc(fmtDate(e.plan_lock))}`}` : ''} · ⭐ ${e.progress.must}${e.must_limit ? `/${e.must_limit}` : ''} Must · 🙂 ${e.progress.nice} Nice · 🚫 ${e.progress.dnp} · 💃 ${e.progress.moments_done}/${e.progress.moments_total} moments · 📣 ${e.progress.intros} intros</div>` : ''}
        <div class="when"><code>/e/${esc(e.slug)}</code>${e.open_label || e.close_label ? ` · 🕗 ${e.open_label ? 'opens ' + esc(e.open_label) : ''}${e.open_label && e.close_label ? ', ' : ''}${e.close_label ? 'closes ' + esc(e.close_label) : ''}` : ''}</div>
        ${pageLinks(e)}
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
  $('evMustLimit').value = '25'; $('evWelcomeN').textContent = '0/140'; $('evGr').value = 'free'; $('evGrBy').textContent = '';
  $('evLock').value = ''; $('evClean').checked = false; $('evCap').value = '3';
  $('eventFormTitle').textContent = '➕ New event'; $('evSave').textContent = 'Create event'; $('evCancel').hidden = true;
  $('evHint').textContent = "Each event gets its own guest link, QR card, request list and Do Not Play list.";
  $('planBox').hidden = true; eventForm.clear();
}
// Server reasons that are about one field go under it; anything else (a colour is picked, never typed) goes on the form line.
const EVENT_ROUTES = [[/^Name\b/, 'evName'], [/^Date\b/, 'evDate'], [/link name/i, 'evSlug'], [/^Hashtag/, 'evHashtag'], [/^Welcome line/, 'evWelcome'],
  [/^Must Play limit/, 'evMustLimit'], [/^Songs per guest/, 'evCap'], [/^Planning deadline/, 'evLock'], [/^Open time/, 'evOpen'], [/^Close time/, 'evClose']];
const eventForm = attachForm($('eventForm'), RULES.event);
$('evCancel').onclick = resetEventForm;
$('evWelcome').addEventListener('input', () => { $('evWelcomeN').textContent = `${$('evWelcome').value.length}/140`; });
$('eventForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!eventForm.validate()) return;
  const body = { name: $('evName').value.trim(), date: $('evDate').value, color: $('evNoColor').checked ? '' : $('evColor').value, open: $('evOpen').value, close: $('evClose').value,
    display_name: $('evDisplay').value.trim(), welcome: $('evWelcome').value.trim(), hashtag: $('evHashtag').value.trim(), must_limit: $('evMustLimit').value === '' ? 25 : Number($('evMustLimit').value),
    plan_lock: $('evLock').value, clean: $('evClean').checked, guest_cap: $('evCap').value === '' ? 0 : Number($('evCap').value) };
  const ed = editingId && events.find((x) => x.id === editingId);
  if (ed ? (ed.guest_requests || 'free') !== $('evGr').value : $('evGr').value !== 'free') body.guest_requests = $('evGr').value; // only send a change (marks it as set by the DJ)
  const slug = $('evSlug').value.trim().toLowerCase();
  if (slug || editingId) body.slug = slug || undefined;
  if (today && body.date && body.date < today && (!ed || ed.date !== body.date)
    && !confirm(`${fmtDate(body.date)} is in the past. Events dated more than 2 days ago close automatically overnight (2 days after your last edit), so guests can't request. Save anyway?`)) return;
  try {
    const j = editingId
      ? await api(`/api/dj/events/${editingId}`, { method: 'PATCH', body: JSON.stringify(body) })
      : await api('/api/dj/events', { method: 'POST', body: JSON.stringify(body) });
    toast(editingId ? 'Event saved' : `Event created: /e/${j.event.slug}`);
    if (!editingId) { eventId = j.event.id; sessionStorage.setItem('sr_dj_event', String(eventId)); }
    resetEventForm();
    await loadEvents(); refresh();
  } catch (err) { eventForm.fail(err, EVENT_ROUTES); }
});
$('eventList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-ev]'); if (!b) return;
  const id = Number(b.dataset.id); const ev = events.find((x) => x.id === id); if (!ev) return;
  if (b.dataset.ev === 'open') { eventId = id; sessionStorage.setItem('sr_dj_event', String(id)); renderEventSel(); setTab('queue'); refresh(); return; }
  if (b.dataset.ev === 'edit') {
    editingId = id; eventForm.clear();
    $('evName').value = ev.name; $('evDate').value = ev.date; $('evSlug').value = ev.slug;
    $('evNoColor').checked = !ev.color; if (ev.color) $('evColor').value = ev.color;
    $('evOpen').value = ev.open_local || ''; $('evClose').value = ev.close_local || '';
    $('evDisplay').value = ev.display_name || ''; $('evWelcome').value = ev.welcome || ''; $('evHashtag').value = ev.hashtag || '';
    $('evGr').value = ev.guest_requests || 'free'; $('evGrBy').textContent = ev.guest_requests_by ? `Last set by ${ev.guest_requests_by === 'dj' ? 'you' : 'the couple'}` : '';
    $('evMustLimit').value = String(ev.must_limit ?? 25); $('evWelcomeN').textContent = `${$('evWelcome').value.length}/140`;
    $('evLock').value = ev.plan_lock || ''; $('evClean').checked = !!ev.clean_only; $('evCap').value = String(ev.guest_cap ?? 0);
    $('planBox').hidden = false; $('planUrl').textContent = planUrl(ev); setOpen($('planOpen'), planUrl(ev));
    $('eventFormTitle').textContent = `✏️ Edit “${ev.name}”`; $('evSave').textContent = 'Save changes'; $('evCancel').hidden = false;
    $('evHint').textContent = 'Changing the guest link name breaks QR cards you already printed for this event.';
    $('eventFormPanel').scrollIntoView({ behavior: 'smooth' });
    return;
  }
  const status = b.dataset.ev === 'archive' ? 'archived' : 'active';
  if (status === 'archived' && !confirm(`Archive “${ev.name}”? Guests won't be able to request anymore. You can restore it later.`)) return;
  try {
    await api(`/api/dj/events/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    const old = status === 'active' && today && ev.date < today;
    toast(status === 'archived' ? 'Archived' : old ? 'Restored. Its date has passed, so it closes again in 2 days unless you change the date.' : 'Restored');
    await loadEvents(); refresh();
  }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
});

// ---------- requests ----------
function render() {
  const ev = current();
  const queue = data.requests.filter((r) => r.status === 'queue');
  const nowRow = data.requests.find((r) => r.status === 'playing');
  const done = data.requests.filter((r) => r.status === 'played' || r.status === 'skipped').sort((a, b) => b.updated_at - a.updated_at);
  $('nQueue').textContent = `(${queue.length})`; $('nDone').textContent = `(${done.length})`; $('nDnp').textContent = `(${dnpItems.length + dnpRules.length})`;
  $('nMust').textContent = plan && plan.eventId === eventId ? `(${plan.must.length})` : '';
  $('nowPanel').hidden = !(tab === 'queue' && nowRow);
  if (nowRow) $('nowPanel').innerHTML = `<div class="item" style="background:none;border:0;padding:0">
      <div class="meta"><div class="lbl">▶ Now playing · guests &amp; big screen see this</div><div class="t" style="font-size:22px">${esc(nowRow.title)}${listTag(nowRow.key)}</div><div class="a">${esc(nowRow.artist)} · ${nowRow.votes} vote${nowRow.votes == 1 ? '' : 's'}${trackInfo(nowRow.info)}</div>${verChip(nowRow.key)}
        ${byLine(nowRow)}
        ${nowRow.notes.length ? `<div class="notes">${nowRow.notes.map(noteLine).join('')}</div>` : ''}</div>
      <div class="acts"><button class="btn play" data-a="played" data-key="${esc(nowRow.key)}">✓ Done</button><button class="btn skip" data-a="undo" data-key="${esc(nowRow.key)}">↩ Back to queue</button></div></div>`;
  const left = plan && plan.eventId === eventId ? plan.must.filter((m) => !playedAt(m)).length : 0;
  $('mustLeft').hidden = !(tab === 'queue' && ev && ev.status === 'active' && isEventDay(ev) && left);
  $('mustLeft').textContent = `⭐ ${left} Must Play song${left === 1 ? '' : 's'} not played yet · tap to see them`;
  $('addReq').hidden = !(tab === 'queue' && ev && ev.status === 'active');
  $('pause').checked = !!(ev && ev.paused);
  $('pause').disabled = !ev || ev.status !== 'active';
  renderAsks();
  const blocked = data.blocked || [];
  $('blockPanel').hidden = !(tab === 'done' && blocked.length);
  $('blockCnt').textContent = String(blocked.length);
  $('blockList').innerHTML = blocked.map((b) => `<span class="rulechip">🚫 ${esc(b.name || 'a guest')} <small>${esc(ago(b.created_at))}</small><button type="button" data-unblock="${esc(b.device)}" data-name="${esc(b.name || 'this guest')}">Unblock</button></span>`).join('');
  const waiting = queue.length + (data.asks || []).filter((a) => a.status === 'new' || a.status === 'ok').length;
  $('wrapBox').hidden = !(tab === 'queue' && ev && ev.status === 'active' && waiting);
  $('unwrapBox').hidden = !(tab === 'queue' && ev && ev.status === 'active' && data.wrapped_at);
  if (tab !== 'queue' && tab !== 'done') return;
  const rows = tab === 'queue' ? queue : done;
  if (!ev) { $('list').innerHTML = '<li class="empty">No events yet — create one in the Events tab.</li>'; return; }
  if (!rows.length) { $('list').innerHTML = `<li class="empty">${tab === 'queue' ? (ev.status === 'archived' ? 'This event is archived.' : 'No requests in the queue yet.') : 'Nothing played or skipped yet.'}</li>`; return; }
  $('list').innerHTML = rows.map((r) => `
    <li class="item">
      <div class="votes">${r.votes}<small>vote${r.votes == 1 ? '' : 's'}</small></div>
      <div class="meta">
        <div class="t">${esc(r.title)}${r.status !== 'queue' ? `<span class="tag ${r.status}">${r.status}</span>` : ''}${listTag(r.key)}</div>
        <div class="a">${esc(r.artist)}${trackInfo(r.info)}</div>${verChip(r.key)}
        ${byLine(r, r.status === 'queue')}<div class="when">requested ${ago(r.created_at)}</div>
        ${r.notes.length ? `<div class="notes">${r.notes.map(noteLine).join('')}</div>` : ''}
      </div>
      <div class="acts">${r.status === 'queue'
        ? `<button class="btn now" data-a="playing" data-key="${esc(r.key)}">▶ Playing</button><button class="btn play" data-a="played" data-key="${esc(r.key)}">✓ Played</button><button class="btn skip" data-a="skip" data-key="${esc(r.key)}">Skip</button>`
        : `<button class="btn ghost" data-a="undo" data-key="${esc(r.key)}">↩ Undo</button>`}</div>
    </li>`).join('');
}

// Songs guests asked for that aren't in the library: open ones in Queue, answered ones in Done.
const ASK_TAG = { new: ['asked', 'new'], ok: ['ok', 'will play'], played: ['played', 'played'], no: ['skipped', 'passed'] };
function renderAsks() {
  const asks = data.asks || [];
  const rows = tab === 'queue' ? asks.filter((a) => a.status === 'new' || a.status === 'ok') : tab === 'done' ? asks.filter((a) => a.status === 'played' || a.status === 'no').sort((a, b) => b.updated_at - a.updated_at) : [];
  $('askPanel').hidden = !rows.length;
  $('askCnt').textContent = String(rows.length);
  $('askList').innerHTML = rows.map((a) => {
    const [cls, label] = ASK_TAG[a.status] || ASK_TAG.new;
    const others = a.voters.map((n) => n || 'guest');
    const btns = a.status === 'new' ? [['ok', '👍 Will play', 'now'], ['played', '✓ Played', 'play'], ['no', '✕ Pass', 'skip']]
      : a.status === 'ok' ? [['played', '✓ Played', 'play'], ['no', '✕ Pass', 'skip'], ['new', '↩', 'ghost']]
      : [['ok', '↩ Undo', 'ghost'], ['remove', '🗑 Remove', 'ghost']];
    return `<li class="item"><div class="votes">${a.count}<small>ask${a.count === 1 ? '' : 's'}</small></div>
      <div class="meta"><div class="t">${esc(a.title)}<span class="tag ${cls}">${label}</span><span class="tag free">not in library</span></div><div class="a">${esc(a.artist || '— no artist given')}</div>
        <div class="by">🙋 Asked by <b>${esc(a.by || 'a guest')}</b>${a.status === 'new' || a.status === 'ok' ? ` <button type="button" class="byx blk" data-block="${esc(a.key)}" data-name="${esc(a.by || 'this guest')}">🚫 Block</button>` : ''}${others.length ? ` <button type="button" class="byx" data-voters>+${others.length}</button><div class="voters" hidden>Also asked: ${others.map(esc).join(', ')}</div>` : ''}</div>
        <div class="when">asked ${ago(a.created_at)}</div>${a.notes.length ? `<div class="notes">${a.notes.map(noteLine).join('')}</div>` : ''}</div>
      <div class="acts">${btns.map(([act, t, c]) => `<button class="btn ${c}" data-ask="${act}" data-key="${esc(a.key)}">${t}</button>`).join('')}</div></li>`;
  }).join('');
}
$('askList').addEventListener('click', async (e) => {
  const vx = e.target.closest('button[data-voters]');
  if (vx) { const l = vx.nextElementSibling; l.hidden = !l.hidden; return; }
  const b = e.target.closest('button[data-ask]'); if (!b) return;
  if (b.dataset.ask === 'remove' && !confirm('Remove this ask? Guests who asked stop seeing it on their phone.')) return;
  b.disabled = true;
  try { await api(`/api/dj/events/${eventId}/ask`, { method: 'POST', body: JSON.stringify({ key: b.dataset.key, action: b.dataset.ask }) }); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  refresh();
});

async function refresh() {
  const ev = current();
  try {
    if (!eventsLoaded) { await loadEvents(); return refresh(); }
    if (!ev) { render(); $('status').textContent = 'No events yet'; return {}; }
    liveSock.setSlug(ev.slug); // follows the event switcher; no-op while it's the same event
    const id = ev.id;
    const known = shown.id === id && shown.rev !== null ? shown.rev : null;
    if (known !== null) {
      // Cheap check first. Every write the booth shows (requests, votes, Do Not Play, rules, couple lists,
      // event settings) bumps events.rev, so "unchanged" means queue, Do Not Play and plan are all current.
      const chk = await api(`/api/dj/events/${id}/requests?rev=${known}`);
      if (id !== eventId) return;
      if (chk.unchanged) {
        if (!plan || plan.eventId !== id) { const pl = await api(`/api/dj/events/${id}/plan`); if (id !== eventId) return; plan = { eventId: id, ...pl }; renderMust(); }
        liveStatus(ev); render(); // refresh "requested 2m ago" and the status line; no new requests, so no alert
        return { changed: false };
      }
      // Changed: chk is the full queue payload; fetch the rest below without a second queue read.
      return applyFull(ev, id, chk);
    }
    return applyFull(ev, id, await api(`/api/dj/events/${id}/requests`));
  } catch (e) { if (e.message !== 'unauthorized') { $('status').textContent = navigator.onLine === false ? 'Offline — will reconnect automatically…' : 'Connection lost, retrying…'; $('live').className = 'live off'; } return { ok: false }; }
}
function liveStatus(ev) {
  $('status').textContent = `Live · ${ev.name}${ev.status === 'archived' ? ' (archived)' : ''} · updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}${windowText(ev)}${grText(ev)}`;
  $('live').className = 'live';
}
async function applyFull(ev, id, reqs) {
  try {
    if (id !== eventId) return;
    const wantPlan = tab === 'must' || !plan || plan.eventId !== id || isEventDay(ev); // on the night, keep Must Play ticks current
    const [dnp, pl] = await Promise.all([api(`/api/dj/events/${id}/dnp`), wantPlan ? api(`/api/dj/events/${id}/plan`) : null]);
    if (id !== eventId) return;
    data = reqs; dnpItems = dnp.items; dnpRules = dnp.rules || [];
    shown = { id, rev: typeof reqs.rev === 'number' ? reqs.rev : null }; // older Workers send no rev: always full
    if (dnp.rules_rev !== rulesRev) loadRuleKeys(id, dnp.rules_rev);
    if (pl) { plan = { eventId: id, ...pl }; renderMust(); }
    Object.assign(ev, reqs.event);
    // new-request alert
    const keys = new Set(reqs.requests.map((r) => r.key));
    for (const a of reqs.asks || []) keys.add('ask:' + a.key); // a guest asked for a song that isn't in the library
    const prev = seen.get(id);
    if (prev) { let fresh = 0; for (const k of keys) if (!prev.has(k)) fresh++; if (fresh) { chime(); toast(`🎵 ${fresh} new request${fresh > 1 ? 's' : ''}`); } }
    seen.set(id, keys);
    liveStatus(ev);
    render(); renderDnp();
    return { changed: true };
  } catch (e) { if (e.message !== 'unauthorized') { $('status').textContent = navigator.onLine === false ? 'Offline — will reconnect automatically…' : 'Connection lost, retrying…'; $('live').className = 'live off'; } return { ok: false }; }
}

// Block the guest who started a request or ask (their phone, for this event), or unblock from the Done tab.
document.getElementById('tab-list').addEventListener('click', async (e) => {
  const bl = e.target.closest('button[data-block],button[data-unblock]'); if (!bl) return;
  e.stopPropagation();
  const name = bl.dataset.name;
  const body = bl.dataset.block ? { key: bl.dataset.block } : { unblock: bl.dataset.unblock };
  if (bl.dataset.block && !confirm(`Block ${name}? Their requests, votes and asks for this event are removed, and their phone can't request again tonight. You can unblock them in the Done tab.`)) return;
  bl.disabled = true;
  try { const j = await api(`/api/dj/events/${eventId}/block`, { method: 'POST', body: JSON.stringify(body) }); toast(bl.dataset.block ? `🚫 Blocked ${j.name || name}` : `Unblocked ${name}`); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); bl.disabled = false; }
  refresh();
}, true);
$('wrapBtn').onclick = async () => {
  const ev = current(); if (!ev) return;
  const n = data.requests.filter((r) => r.status === 'queue').length + (data.asks || []).filter((a) => a.status === 'new' || a.status === 'ok').length;
  if (!confirm(`Wrap up “${ev.name}”? Requests are paused and the ${n} song${n === 1 ? '' : 's'} still waiting show “Not tonight” on guests' phones. The song playing now stays. You can Undo single songs in the Done tab and unpause anytime.`)) return;
  try { const j = await api(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: '{}' }); toast(`🌙 Wrapped up: ${j.requests + j.asks} song${j.requests + j.asks === 1 ? '' : 's'} marked Not tonight, requests paused`); await loadEvents(); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  refresh();
};
document.getElementById('tab-list').addEventListener('click', async (e) => {
  const vx = e.target.closest('button[data-voters]');
  if (vx) { const l = vx.nextElementSibling; l.hidden = !l.hidden; return; }
  const b = e.target.closest('button[data-a]'); if (!b) return;
  b.disabled = true;
  try { await api(`/api/dj/events/${eventId}/action`, { method: 'POST', body: JSON.stringify({ key: b.dataset.key, action: b.dataset.a }) }); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  refresh();
});
$('mustLeft').onclick = () => setTab('must');

// Server errors since the last dismiss (counted by the Worker; see recordError in src/worker.js).
function renderErrors(e) {
  $('errBanner').hidden = !e;
  if (!e) return;
  $('errHead').textContent = `⚠️ ${e.count} server error${e.count === 1 ? '' : 's'} (first ${ago(e.first_at)}, latest ${ago(e.last_at)}). Latest:`;
  $('errText').textContent = e.last;
}
$('errClear').onclick = async () => {
  try { await api('/api/dj/errors/clear', { method: 'POST', body: '{}' }); renderErrors(null); toast('Dismissed'); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
};

// ---------- DJ adds a request (a guest asked in person) ----------
function renderAddResults() {
  const q = $('addQ').value;
  if (!searchText(q) || !library) { $('addResults').innerHTML = ''; return; }
  const byKey = new Map(data.requests.map((r) => [r.key, r]));
  const res = rankSongs(library, q).slice(0, 8); // the guest search: apostrophes don't matter, closest title first
  $('addResults').innerHTML = res.length ? res.map((s) => {
    const r = byKey.get(s.key);
    const act = !r ? `<button class="btn" data-addreq="${esc(s.key)}">➕ Add</button>`
      : r.status === 'queue' ? `<button class="btn ghost" data-addreq="${esc(s.key)}">▲ +1 vote (${r.votes})</button>` : `<span class="tag ${esc(r.status)}">${esc(r.status)}</span>`;
    return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}${listTag(s.key)}</div><div class="a">${esc(s.artist)}</div></div><div class="acts">${act}</div></li>`;
  }).join('') : '<li class="empty">No match in the library.</li>';
}
// Not a <form>: the search box finds a song, the name is optional. A refusal shows under the search, not in a toast.
markRequired($('addQ')); // the song is found by searching, so there is nothing to check on submit
$('addName').addEventListener('input', () => { clearFieldError($('addName')); $('addErr').textContent = ''; });
$('addQ').addEventListener('input', () => { $('addErr').textContent = ''; clearTimeout(renderAddResults._t); renderAddResults._t = setTimeout(() => ensureLibrary().then(renderAddResults), 60); });
$('addResults').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-addreq]'); if (!b) return;
  const bad = checkField($('addName').value, { max: LIMITS.name });
  if (bad) { setFieldError($('addName'), bad); $('addName').focus(); return; }
  $('addErr').textContent = '';
  b.disabled = true;
  try {
    const j = await api(`/api/dj/events/${eventId}/request`, { method: 'POST', body: JSON.stringify({ key: b.dataset.addreq, name: $('addName').value.trim() }) });
    toast(j.created ? `➕ Added “${j.song.title}”` : `▲ Vote added to “${j.song.title}”`);
    $('addName').value = '';
    await refresh(); renderAddResults();
  } catch (err) {
    if (err.message !== 'unauthorized') $('addErr').textContent = err.name === 'TypeError' ? NETWORK_ERROR : err.message;
    b.disabled = false;
  }
});

$('unwrapBtn').onclick = async () => {
  const ev = current(); if (!ev) return;
  $('unwrapBtn').disabled = true;
  try {
    const j = await api(`/api/dj/events/${ev.id}/wrap`, { method: 'POST', body: JSON.stringify({ undo: true }) });
    const n = j.requests + j.asks;
    toast(`↩️ Wrap-up undone: ${n} song${n === 1 ? '' : 's'} back in the queue${j.paused ? ' (requests still paused, as before)' : ', requests open'}`);
    await loadEvents();
  } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  $('unwrapBtn').disabled = false;
  refresh();
};
// ---------- recap: the night in numbers ----------
const clockOf = (ms) => (ms ? new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }) : '');
function renderRecap(r) {
  const stat = (n, label) => `<div style="flex:1 1 110px;min-width:110px;border:1px solid var(--line);border-radius:12px;padding:10px 12px"><div style="font-size:26px;font-weight:800">${esc(String(n))}</div><div class="muted" style="font-size:13px">${esc(label)}</div></div>`;
  const max = Math.max(1, ...r.hours.map((h) => h.n));
  const DONE = { played: '✓ played', playing: '▶ playing', skipped: '✕ passed', queue: 'waiting' };
  $('recapName').textContent = `· ${r.event.name}`;
  if (!r.votes && !r.asks.total && !r.hand_added) { $('recapBody').innerHTML = '<p class="muted" style="margin:0">No requests yet. The numbers fill in as guests request songs.</p>'; return; }
  $('recapBody').innerHTML = `
    <div style="display:flex;flex-wrap:wrap;gap:8px">
      ${stat(r.guests, r.guests === 1 ? 'guest took part' : 'guests took part')}
      ${stat(r.votes, 'requests and upvotes')}
      ${stat(r.songs.total, 'different songs')}
      ${stat(`${r.songs.played}/${r.songs.total}`, 'requested songs played')}
      ${r.asks.total ? stat(`${r.asks.played}/${r.asks.total}`, 'asked-for songs found and played') : ''}
      ${r.must.total ? stat(`${r.must.played}/${r.must.total}`, 'Must Play songs played') : ''}
      ${r.nice.total ? stat(`${r.nice.played}/${r.nice.total}`, 'Nice to Play songs played') : ''}
    </div>
    <p class="muted" style="margin:10px 0 0">${r.first_at ? `First request ${esc(clockOf(r.first_at))}, last ${esc(clockOf(r.last_at))}.` : ''}${r.busiest ? ` Busiest hour: ${esc(r.busiest.label)} (${r.busiest.n}).` : ''}${r.hand_added ? ` ${r.hand_added} added by you at the booth.` : ''}${r.songs.waiting ? ` ${r.songs.waiting} still waiting.` : ''}${r.blocked ? ` ${r.blocked} guest${r.blocked === 1 ? '' : 's'} blocked.` : ''}</p>
    ${r.hours.length > 1 ? `<h4 style="margin:14px 0 6px">Requests by hour</h4>${r.hours.map((h) => `<div style="display:flex;align-items:center;gap:8px;margin:3px 0;font-size:14px"><span style="width:86px;flex:none" class="muted">${esc(h.label)}</span><span style="height:12px;border-radius:6px;background:var(--gold);width:${Math.max(2, Math.round((h.n / max) * 60))}%"></span><span>${h.n}</span></div>`).join('')}` : ''}
    ${r.top.length ? `<h4 style="margin:14px 0 6px">Most wanted</h4><ol style="margin:0;padding-left:22px">${r.top.map((t) => `<li style="margin:2px 0">${esc(t.title)}${t.artist ? ` <span class="muted">— ${esc(t.artist)}</span>` : ''} <span class="muted">· ${t.votes} vote${t.votes === 1 ? '' : 's'} · ${esc(DONE[t.status] || t.status)}</span></li>`).join('')}</ol>` : ''}`;
}
async function loadRecap() {
  const ev = current(); if (!ev) return;
  try { renderRecap(await api(`/api/dj/events/${ev.id}/recap`)); }
  catch (err) { if (err.message !== 'unauthorized') $('recapBody').textContent = err.message; }
}
$('recapBtn').onclick = () => {
  const open = $('recapPanel').hidden;
  $('recapPanel').hidden = !open;
  $('recapBtn').setAttribute('aria-expanded', String(open));
  if (open) { $('recapBody').innerHTML = '<p class="muted" style="margin:0">Counting…</p>'; loadRecap(); }
};
$('pause').onchange = async (e) => {
  try { await api(`/api/dj/events/${eventId}`, { method: 'PATCH', body: JSON.stringify({ paused: e.target.checked }) }); toast(e.target.checked ? 'Requests paused' : 'Requests open'); await loadEvents(); }
  catch (err) { toast(err.message, true); }
  refresh();
};
$('exportBtn').onclick = async () => {
  const ev = current(); if (!ev) return;
  try {
    const r = await fetch(`/api/dj/events/${ev.id}/export.csv`, { headers: { authorization: 'Bearer ' + token } });
    if (r.status === 401) { showLogin(); return; }
    if (!r.ok) throw new Error('Export failed');
    const renewed = r.headers.get('x-dj-token');
    if (renewed) { token = renewed; localStorage.setItem('sr_dj_token', token); }
    saveBlob(await r.blob(), `requests-${ev.slug}-${ev.date}.csv`);
  } catch (err) { toast(err.message, true); }
};
// Couple tab → Export: M3U8 playlists (need file locations), CSV and a text tracklist.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-exp]'); if (!b) return;
  const ev = current(); if (!ev) return;
  b.disabled = true;
  try {
    const r = await fetch(`/api/dj/events/${ev.id}/playlist?list=${encodeURIComponent(b.dataset.exp)}&format=${encodeURIComponent(b.dataset.fmt)}`, { headers: { authorization: 'Bearer ' + token } });
    if (r.status === 401) { showLogin(); return; }
    if (!r.ok) throw new Error('Export failed');
    const renewed = r.headers.get('x-dj-token');
    if (renewed) { token = renewed; localStorage.setItem('sr_dj_token', token); }
    const name = ((r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/) || [])[1] || `${ev.slug}.${b.dataset.fmt}`;
    const found = Number(r.headers.get('x-found') || 0), total = Number(r.headers.get('x-total') || 0);
    saveBlob(await r.blob(), name);
    if (!total) toast('Downloaded, but that list is empty so far', true);
    else if (b.dataset.fmt === 'm3u8') toast(found === total ? `⬇️ All ${total} songs have a file location` : `⬇️ ${found} of ${total} songs have a file location. The rest are listed as NOT FOUND.`, found < total);
    else toast(`⬇️ Downloaded ${total} songs`);
  } catch (err) { toast(err.message, true); }
  b.disabled = false;
});

// ---------- tabs ----------
const TABS = ['queue', 'done', 'must', 'dnp', 'events', 'library'];
function setTab(t) {
  tab = t;
  rememberTab(t); // in the address, so a refresh comes back here
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $('tab-list').hidden = !(t === 'queue' || t === 'done');
  $('tab-dnp').hidden = t !== 'dnp';
  $('tab-must').hidden = t !== 'must';
  $('tab-events').hidden = t !== 'events';
  $('tab-library').hidden = t !== 'library';
  $('eventBar').hidden = !(t === 'queue' || t === 'done' || t === 'dnp' || t === 'must');
  if (t === 'must') { renderMust(); refresh(); }
  if (t === 'dnp') { ensureLibrary().then(renderDnpResults); loadGenres(); }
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
  for (const s of library) { s.nt = searchText(s.title); s.na = searchText(s.artist); }
  libByKey = new Map(library.map((s) => [s.key, s]));
  $('sampleBanner').hidden = j.source !== 'sample';
  return library;
}
async function loadRuleKeys(id, rev) {
  if (!dnpRules.length) { ruleByKey = new Map(); rulesRev = rev; return; }
  try {
    const j = await api(`/api/dj/events/${id}/rules`);
    if (id !== eventId) return;
    ruleByKey = new Map();
    for (const r of j.rules) for (const k of r.keys) if (!ruleByKey.has(k)) ruleByKey.set(k, r);
    rulesRev = rev; renderDnpResults();
  } catch {}
}
async function loadGenres() {
  if (genresLoaded) return; genresLoaded = true;
  try {
    const j = await api('/api/dj/genres');
    $('djGenre').innerHTML = `<option value="">${j.genres.length ? 'Genre or genre group…' : 'No genre tags in the library'}</option>` + genreOptions(j);
  } catch { genresLoaded = false; }
}
async function ruleCall(body, ok, form, id) {
  try {
    const j = await api(`/api/dj/events/${eventId}/dnp`, { method: 'POST', body: JSON.stringify(body) });
    dnpItems = j.items; dnpRules = j.rules; renderDnp(); toast(ok); rulesRev = -1; refresh(); return true;
  } catch (err) { if (form) form.fail(err, [[/./, id]]); else if (err.message !== 'unauthorized') toast(err.message, true); return false; }
}
// Every refusal here is about the artist or the genre that was typed, so it goes under that field.
const artistForm = attachForm($('djArtistForm'), { djArtist: RULES.artist });
const genreForm = attachForm($('djGenreForm'), { djGenre: RULES.genre });
$('djArtistForm').addEventListener('submit', async (e) => {
  e.preventDefault(); if (!artistForm.validate()) return;
  const v = $('djArtist').value.trim();
  if (await ruleCall({ rule: 'artist', value: v }, `🚫 Blocked artist: ${v}`, artistForm, 'djArtist')) $('djArtist').value = '';
});
$('djGenreForm').addEventListener('submit', (e) => {
  e.preventDefault(); if (!genreForm.validate()) return;
  const pick = genrePick($('djGenre').value);
  ruleCall(pick, `🚫 Blocked ${pick.rule === 'bucket' ? 'genre group' : 'genre'}: ${pick.value}`, genreForm, 'djGenre');
});
$('ruleList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-rule]'); if (!b) return;
  ruleCall({ rule: b.dataset.rule, value: b.dataset.value, remove: true }, 'Rule removed');
});
function renderDnp() {
  $('nDnp').textContent = `(${dnpItems.length + dnpRules.length})`;
  $('ruleList').innerHTML = dnpRules.length ? dnpRules.map((r) => `<span class="rulechip">🚫 ${esc(ruleText(r))} <small>${r.n.toLocaleString()} song${r.n === 1 ? '' : 's'}${r.source === 'couple' ? ' · from couple' : ''}</small><button type="button" data-rule="${esc(r.kind)}" data-value="${esc(r.value)}">Remove</button></span>`).join('')
    : '<span class="muted">No artist or genre blocks.</span>';
  $('dnpList').innerHTML = dnpItems.length ? dnpItems.map((d) => `
    <li class="item"><div class="meta"><div class="t">🚫 ${esc(d.title)}${d.source === 'couple' ? '<span class="tag couple">from couple</span>' : ''}</div><div class="a">${esc(d.artist)}</div></div>
      <div class="acts"><button class="btn ghost" data-dnp="remove" data-key="${esc(d.key)}">Remove</button></div></li>`).join('')
    : '<li class="empty">No blocked songs for this event.</li>';
  renderDnpResults();
}
function renderDnpResults() {
  const q = $('dnpQ').value;
  if (!searchText(q) || !library) { $('dnpResults').innerHTML = ''; return; }
  const blocked = new Set(dnpItems.map((d) => d.key));
  const res = rankSongs(library, q).slice(0, 15);
  $('dnpResults').innerHTML = res.length ? res.map((s) => `
    <li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div>${verChip(s.key)}</div>
      ${ruleByKey.has(s.key) && !blocked.has(s.key) ? `<div class="when">🚫 Blocked by rule · ${esc(ruleText(ruleByKey.get(s.key)))}</div>` : ''}
      <div class="acts">${blocked.has(s.key) ? '<button class="btn" disabled>Blocked</button>' : `<button class="btn danger" data-dnp="add" data-key="${esc(s.key)}">🚫 Block</button>`}</div></li>`).join('')
    : '<li class="empty">No match in the library.</li>';
}
$('dnpQ').addEventListener('input', () => { clearTimeout(renderDnpResults._t); renderDnpResults._t = setTimeout(renderDnpResults, 60); });
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-dnp]'); if (!b) return;
  b.disabled = true;
  try {
    const j = await api(`/api/dj/events/${eventId}/dnp`, { method: 'POST', body: JSON.stringify({ key: b.dataset.key, remove: b.dataset.dnp === 'remove' }) });
    dnpItems = j.items; dnpRules = j.rules || dnpRules; renderDnp(); toast(b.dataset.dnp === 'remove' ? 'Removed from Do Not Play' : 'Added to Do Not Play');
    refresh();
  } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); b.disabled = false; }
});

// ---------- must play (couple's planning) ----------
// a couple's song that a block also hits: the block wins, but the DJ sees both
const blockTag = (m, where) => (m.blocked ? `<span class="blocked-note">⛔ Blocked (${esc(m.blocked.label)}${m.blocked.by === 'couple' ? ', the couple\'s' : ''}) and also ${where}</span>` : '');
function mustRow(m, icon) {
  const at = playedAt(m);
  return `<li class="item${at ? ' done-item' : ''}"><div class="meta"><div class="t">${icon} ${esc(m.title)}${at ? `<span class="tag played">✓ played ${esc(new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</span>` : ''}${m.in_library ? '' : '<span class="tag free">not in library</span>'}${m.source === 'couple' ? '<span class="tag couple">couple</span>' : ''}</div>
      <div class="a">${esc(m.artist || '—')}</div>${blockTag(m, m.list === 'nice' ? 'on Nice to Play' : 'on Must Play')}${m.in_library ? verChip(m.key) : ''}${m.note ? `<div class="notes"><div>📝 ${esc(m.note)}</div></div>` : ''}</div>
      <div class="acts">${m.played_at ? `<button class="btn ghost" data-must="unplay" data-key="${esc(m.key)}">↩ Not played</button>`
        : at ? '' : `<button class="btn play" data-must="played" data-key="${esc(m.key)}">✓ Played</button>`}<button class="btn ghost" data-must="remove" data-key="${esc(m.key)}">Remove</button></div></li>`;
}
function renderMust() {
  if (!plan || plan.eventId !== eventId) return;
  $('nMust').textContent = `(${plan.must.length})`;
  $('mustCnt').textContent = String(plan.must.length); $('niceCnt').textContent = String(plan.nice.length);
  const nPlayed = (xs) => xs.filter(playedAt).length;
  $('mustPlayed').textContent = plan.must.length ? `${nPlayed(plan.must)} played` : '';
  $('nicePlayed').textContent = plan.nice.length ? `${nPlayed(plan.nice)} played` : '';
  const g = plan.guest_requests || 'free';
  $('planGr').innerHTML = `🎤 Guest requests: <span class="grbadge ${g}">${esc(GUEST_REQUESTS[g])}</span>${plan.guest_requests_by ? ` <span class="muted">set by ${plan.guest_requests_by === 'dj' ? 'you' : 'the couple'} · change it in Events → Edit</span>` : ''}`;
  // Timeline in the couple's order, with times; their own items are marked, skipped moments fade out.
  $('planMoments').innerHTML = (plan.moments || []).map((m) => {
    const has = m.title || m.note || m.choice;
    const ch = m.choice ? ({ yes: 'Yes', no: 'No', more: 'Tell me more' })[m.choice] : '';
    if (m.skip) return `<div class="skip"><b>${esc(m.label)}</b>Not doing this</div>`;
    return `<div class="${has || m.time ? '' : 'empty'}">${m.time ? `<span class="tm">${esc(clock(m.time))}</span>` : ''}<b>${esc(m.label)}${m.custom ? ' · their item' : ''}</b>${ch ? `${esc(ch)}<br>` : ''}${m.title ? `🎵 ${esc(m.title)}${m.artist ? ` — ${esc(m.artist)}` : ''}${m.in_library ? '' : ' <span class="tag free">not in library</span>'}${blockTag(m, 'in a moment')}` : (has ? '' : '—')}${m.note ? `<div class="muted">📝 ${esc(m.note)}</div>` : ''}</div>`;
  }).join('');
  const intros = plan.intros || [];
  $('introPanel').hidden = !intros.length;
  $('introCnt').textContent = String(intros.length);
  $('planIntros').innerHTML = intros.map((x) => `<li><b>${esc(x.who)}</b>${x.role ? ` <span class="muted">· ${esc(x.role)}</span>` : ''}${x.say ? ` · say <span class="say">“${esc(x.say)}”</span>` : ''}</li>`).join('');
  const act = [plan.plan_seen_at ? `👀 Couple last opened their page <b>${esc(since(plan.plan_seen_at))}</b>` : "👀 The couple hasn't opened their page yet",
    plan.plan_edited_at ? `✏️ Last change <b>${esc(since(plan.plan_edited_at))}</b>` : '✏️ No changes yet'];
  if (plan.plan_lock) act.push(plan.locked ? `🔒 Planning closed ${esc(fmtDate(plan.plan_lock))}` : `🗓️ Planning closes <b>${esc(fmtDate(plan.plan_lock))}</b>`);
  else act.push('🗓️ No planning deadline (set one in Events → Edit)');
  if (plan.clean) act.push('🧼 Clean only');
  $('planActivity').innerHTML = act.map((x) => `<span>${x}</span>`).join('');
  const ch = plan.changes || [];
  $('nChanges').textContent = ch.length ? `(${ch.length >= 60 ? '60+' : ch.length})` : '';
  $('planChanges').innerHTML = ch.length ? ch.map((c) => `<li>${esc(c.line)}<small>${esc(since(c.at))}</small></li>`).join('') : '<li class="muted">Nothing yet. Changes show here (and in your daily email) as the couple plans.</li>';
  $('planNotes').innerHTML = plan.other ? `<div><b>Anything else</b>${esc(plan.other)}</div>` : '';
  $('mustList').innerHTML = plan.must.length ? plan.must.map((m) => mustRow(m, '⭐')).join('')
    : '<li class="empty">No Must Play songs yet. Share the planning link with the couple.</li>';
  $('niceList').innerHTML = plan.nice.length ? plan.nice.map((m) => mustRow(m, '🙂')).join('')
    : '<li class="empty">No Nice to Play songs yet.</li>';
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
    try { const j = await api(`/api/dj/events/${ev.id}/plan-token`, { method: 'POST', body: '{}' }); Object.assign(ev, j.event); $('planUrl').textContent = planUrl(ev); setOpen($('planOpen'), planUrl(ev)); renderEventSel(); renderEventList(); toast('New planning link made'); }
    catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
    return;
  }
  if (b.dataset.must) {
    b.disabled = true;
    const body = b.dataset.must === 'remove' ? { itemKey: b.dataset.key, remove: true } : { itemKey: b.dataset.key, played: b.dataset.must === 'played' };
    try { const j = await api(`/api/dj/events/${ev.id}/plan`, { method: 'POST', body: JSON.stringify(body) }); plan = { eventId: ev.id, ...j }; renderMust(); render(); toast({ remove: 'Removed', played: '✓ Marked played', unplay: 'Marked not played' }[b.dataset.must]); }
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
// Events tab → Default timeline for new events.
async function loadDefaults() {
  try {
    const j = await api('/api/dj/settings');
    const hidden = new Set(j.plan_defaults.hidden);
    $('defMoments').innerHTML = j.moments.map((m) => `<label><input type="checkbox" value="${esc(m.id)}" ${hidden.has(m.id) ? '' : 'checked'}> ${esc(m.label)}</label>`).join('');
    if (document.activeElement !== $('defCustom')) $('defCustom').value = j.plan_defaults.custom.join(', ');
  } catch {}
}
$('defaultsPanel').addEventListener('toggle', () => { if ($('defaultsPanel').open) loadDefaults(); });
const defaultsForm = attachForm($('defaultsForm'), { defCustom: RULES.defCustom });
$('defaultsForm').addEventListener('submit', async (e) => {
  e.preventDefault(); if (!defaultsForm.validate()) return; $('defSaved').textContent = '';
  const hidden = [...$('defMoments').querySelectorAll('input')].filter((x) => !x.checked).map((x) => x.value);
  const custom = $('defCustom').value.split(',').map((x) => x.trim()).filter(Boolean);
  try { const j = await api('/api/dj/settings', { method: 'POST', body: JSON.stringify({ plan_defaults: { hidden, custom } }) }); $('defCustom').value = j.plan_defaults.custom.join(', ');
    // the server trims and caps the list: say what it kept
    $('defSaved').textContent = j.plan_defaults.custom.length ? `Kept ${j.plan_defaults.custom.length} extra item${j.plan_defaults.custom.length === 1 ? '' : 's'}: ${j.plan_defaults.custom.join(', ')}` : 'No extra items kept.';
    toast('💃 Default timeline saved for new events'); }
  catch (err) { defaultsForm.fail(err); }
});
const rootForm = attachForm($('rootForm'), { musicRoot: RULES.musicRoot });
$('rootForm').addEventListener('submit', async (e) => {
  e.preventDefault(); if (!rootForm.validate()) return;
  try { const j = await api('/api/dj/settings', { method: 'POST', body: JSON.stringify({ music_root: $('musicRoot').value }) }); $('musicRoot').value = j.music_root; toast(j.music_root ? 'Music folder saved' : 'Music folder cleared'); }
  catch (err) { rootForm.fail(err, [[/folder|path/i, 'musicRoot']]); }
});
$('emailTest').onclick = async () => {
  $('emailTest').disabled = true;
  try { const j = await api('/api/dj/email-test', { method: 'POST', body: '{}' }); toast(`📧 Sent to ${j.to}${j.events ? ` (changes for ${j.events} event${j.events === 1 ? '' : 's'})` : ''}`); }
  catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
  $('emailTest').disabled = false;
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
    if (document.activeElement !== $('musicRoot')) $('musicRoot').value = s.music_root || '';
    $('libPaths').textContent = s.paths ? `✅ ${s.paths.toLocaleString()} of ${s.count.toLocaleString()} tracks in the current library have a file location.` : '⚠️ The current library has no file locations yet, so .m3u8 exports list every song as NOT FOUND. Re-upload with a Location column.';
    $('emailStatus').textContent = s.email ? '✅ Email is set up on the server (MAIL_TO in wrangler.toml).' : "⚠️ Email isn't set up on the server (the EMAIL binding and MAIL_TO in wrangler.toml).";
    $('emailTest').disabled = !s.email;
  } catch {}
}
async function parseSelected() {
  const f = $('libFile').files[0];
  parsed = null; clearFieldError($('libFile')); $('libErr').textContent = '';
  if (!f) { $('libPreview').textContent = ''; return; }
  const text = await f.text();
  parsed = parseSongList(text, { order: $('libOrder').value });
  const infoN = parsed.songs.filter((s) => s.info).length;
  const sample = parsed.songs.slice(0, 5).map((s) => `<li><b>${esc(s.title)}</b> — ${esc(s.artist)}</li>`).join('');
  $('libPreview').innerHTML = parsed.songs.length
    ? `<b>${parsed.songs.length.toLocaleString()}</b> unique tracks found in <b>${esc(f.name)}</b>, <b>${new Set(parsed.songs.map((x) => x.gkey)).size.toLocaleString()}</b> songs once versions are grouped (${parsed.total.toLocaleString()} rows, ${parsed.skipped.length} unreadable lines skipped)${infoN ? `, <b>${infoN.toLocaleString()}</b> with BPM/key/genre info` : ''}. Read as: <b>${esc(parsed.order)}</b>. Check that titles and artists aren't swapped:<ul>${sample}</ul>`
    : `No songs found in ${esc(f.name)}. Expected one “Artist - Title” per line or a CSV with Title and Artist columns.`;
}
$('libFile').onchange = parseSelected;
$('libOrder').onchange = parseSelected;
markRequired($('libFile'));
$('libUpload').onclick = async () => {
  const f = $('libFile').files[0];
  const bad = !f ? 'Choose the file to upload (.txt, .csv, .tsv or .json)' : !/\.(txt|csv|tsv|json)$/i.test(f.name) ? 'Use a .txt, .csv, .tsv or .json file'
    : !parsed ? 'Still reading the file. Try again in a moment.' : !parsed.songs.length ? 'No songs were found in this file. Expected one “Artist - Title” per line, or a CSV with Title and Artist columns.' : '';
  if (bad) { setFieldError($('libFile'), bad); $('libFile').focus(); return; }
  $('libErr').textContent = '';
  if (!confirm(`Replace the shared library with ${parsed.songs.length.toLocaleString()} songs?`)) return;
  const bar = $('libProgress'); const fill = bar.firstElementChild;
  bar.hidden = false; fill.style.width = '2%'; $('libUpload').disabled = true;
  try {
    const { uploadId } = await api('/api/dj/library/begin', { method: 'POST', body: '{}' });
    const songs = parsed.songs.map((s) => (s.info ? [s.title, s.artist, s.info] : [s.title, s.artist]));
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
  } catch (err) { if (err.message !== 'unauthorized') $('libErr').textContent = err.name === 'TypeError' ? NETWORK_ERROR : `Upload failed: ${err.message}`; }
  finally { setTimeout(() => { bar.hidden = true; fill.style.width = '0'; }, 1200); $('libUpload').disabled = false; }
};

ensureLibrary().catch(() => {});
if (token) showMain(); else showLogin();
