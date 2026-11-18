import { libSongs, checkGuestName, checkNote, searchText, rankSongs } from '/lib/songs.js';
import { attachForm, checkField, NETWORK_ERROR, setFieldError, clearFieldError, LIMITS } from '/lib/forms.js';
import { createPoller, guestInterval, GUEST_POLL } from '/lib/poll.js';
import { createLive } from '/lib/live.js';

(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const slug = (location.pathname.match(/^\/e\/([a-z0-9-]+)/) || [])[1];
  if (!slug) { location.replace('/'); return; }
  const TIP_EVERY_MS = 5 * 60 * 1000;

  let device = localStorage.getItem('sr_device');
  if (!device || !/^[A-Za-z0-9_-]{16,64}$/.test(device)) {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    device = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('sr_device', device);
  }
  // Guest first name, required before searching or requesting; remembered per event on this phone.
  const nameKey = 'sr_name_' + slug;
  let guestName = (checkGuestName(localStorage.getItem(nameKey) || '').name) || '';
  let blocked = new Set(); // keys hidden by the event's artist / genre Do Not Play rules
  let blockedRev = 0;
  let explicit = new Set(), explicitLoaded = false; // clean-only nights: songs the DJ only has in explicit versions
  // Songs this phone asked for that aren't in the library, with the DJ's answer (from /api/e/<slug>/asks).
  const askedKey = 'sr_asked_' + slug;
  let myAsks = [];
  const votedKey = 'sr_voted_' + slug;
  const voted = new Set(JSON.parse(localStorage.getItem(votedKey) || '[]'));
  const markVoted = (k) => { voted.add(k); localStorage.setItem(votedKey, JSON.stringify([...voted])); };


  let songs = [];
  let lastRes = []; // songs in the current results (request sheet looks here first)
  let dnp = new Set();
  let requests = [];
  let reqByKey = new Map();
  let event = null;
  let pending = null;
  let playing = null;
  let doneByKey = new Map(); // key -> {status, title, artist}
  let skew = 0;              // server clock - device clock
  let winTimer = null;
  // key -> last status we told this guest about. localStorage (not per tab), so a guest who closed the tab and
  // comes back still hears that their song played while they were away.
  const seenKey = 'sr_seen_' + slug;
  const seen = (() => { try { return JSON.parse(localStorage.getItem(seenKey) || sessionStorage.getItem(seenKey) || '{}'); } catch { return {}; } })();
  let alertKey = null; // song shown in the full-screen "your song is playing" alert, while it's open
  let pageTitle = document.title;

  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = 'toast' + (err ? ' err' : ''); toast._t = setTimeout(() => { t.textContent = ''; }, 300); }, 2600);
  }
  const open = (id) => { $(id).classList.add('open'); $(id).setAttribute('aria-hidden', 'false'); };
  const close = (id) => { $(id).classList.remove('open'); $(id).setAttribute('aria-hidden', 'true'); };

  function applyEvent(e) {
    event = e;
    const shown = e.display_name || e.name;
    $('eventName').textContent = shown; // all event text via textContent (never HTML)
    pageTitle = `Request a Song · ${shown}`;
    if (!alertKey) document.title = pageTitle;
    $('welcome').textContent = e.welcome || '';
    $('welcome').hidden = !e.welcome;
    $('hashtag').textContent = e.hashtag ? `📸 ${e.hashtag}` : '';
    $('hashtag').hidden = !e.hashtag;
    const d = new Date(e.date + 'T12:00:00');
    $('eventDate').textContent = isNaN(d) ? '' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    if (e.color) document.documentElement.style.setProperty('--gold', e.color);
    const closed = e.status !== 'active' || e.requests_off;
    $('closed').hidden = !closed;
    if (e.status !== 'active') $('closed').innerHTML = '🌙 Requests for this event are closed. Thanks for dancing!';
    else if (e.requests_off) $('closed').innerHTML = "🎶 <b>No song requests tonight.</b><br>The couple has asked the DJ to handle the music. Sit back and enjoy the party!";
    gate(closed);
    $('pausedBanner').hidden = !e.paused || closed;
    const w = windowState();
    const wb = $('windowBanner');
    wb.hidden = closed || w === 'open' || w === 'paused';
    if (w === 'before') wb.innerHTML = `⏰ <b>Requests open at ${esc(e.open_label)}.</b> Browse the library now and come back then!`;
    if (w === 'after') wb.innerHTML = '🌙 <b>Requests are closed.</b> Thanks for dancing with us!';
    // Flip the page when the window opens or closes, without waiting for the next poll.
    clearTimeout(winTimer);
    const now = Date.now() + skew;
    const next = [e.open_ts, e.close_ts].filter((t) => t && t > now).sort((a, b) => a - b)[0];
    if (next && next - now < 6 * 3600e3) winTimer = setTimeout(() => { applyEvent(event); render(); }, next - now + 500);
  }
  // 'paused' | 'before' | 'after' | 'open' (same rules the server enforces)
  function windowState() {
    if (!event) return 'open';
    if (event.paused) return 'paused';
    const now = Date.now() + skew;
    if (event.open_ts && now < event.open_ts) return 'before';
    if (event.close_ts && now >= event.close_ts) return 'after';
    return 'open';
  }
  const canRequest = () => windowState() === 'open';
  // Show the name page, the main page, or neither (event closed / requests off).
  function gate(closed) {
    const need = !closed && !guestName;
    $('nameGate').hidden = !need;
    $('main').hidden = closed || need;
    $('who').hidden = closed || !guestName;
    $('whoName').textContent = guestName;
  }
  // Forms use the shared helper (/lib/forms.js): the same rules as the server, checked before anything is sent.
  const noteRule = { max: LIMITS.note, check: (v) => checkNote(v).error };
  const nameForm = attachForm($('nameGate'), {
    guestName: { required: true, empty: 'Please enter your first name.', check: (v) => checkGuestName(v).error },
  });
  function askName(why) {
    $('guestName').value = guestName; nameForm.clear();
    guestName = ''; gate(false);
    setTimeout(() => { if (why) nameForm.fieldError('guestName', why); else $('guestName').focus(); }, 50);
  }
  $('nameGate').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!nameForm.validate()) return;
    const r = checkGuestName($('guestName').value);
    guestName = r.name; localStorage.setItem(nameKey, guestName);
    gate(!!(event && (event.status !== 'active' || event.requests_off)));
    toast(`Hi ${guestName}! Search for a song 🎶`);
  });
  $('changeName').onclick = askName;
  const isBlocked = (k) => dnp.has(k) || blocked.has(k) || (!!event && event.clean && explicit.has(k));
  async function loadExplicit() {
    if (explicitLoaded) return; explicitLoaded = true;
    try { const j = await (await fetch('/api/explicit')).json(); explicit = new Set(j.keys || []); updateHint(); renderResults(); } catch { explicitLoaded = false; }
  }
  async function loadAsks() {
    if (!localStorage.getItem(askedKey)) return;
    try { const j = await (await fetch(`/api/e/${slug}/asks?device=${device}`)).json(); myAsks = j.asks || []; } catch {}
  }
  async function loadBlocked(rev) {
    if (rev === blockedRev) return;
    try {
      const j = await (await fetch(`/api/e/${slug}/blocked?r=${rev}`)).json();
      blocked = new Set(j.keys || []); blockedRev = rev; updateHint(); renderResults();
    } catch {}
  }
  function statusOf(key) {
    if (playing && playing.key === key) return 'playing';
    if (reqByKey.has(key)) return 'queue';
    const d = doneByKey.get(key);
    return d ? d.status : null;
  }

  async function loadLibrary() {
    try {
      const r = await fetch('/api/library');
      const data = await r.json();
      songs = libSongs(data);
      for (const s of songs) { s.nt = searchText(s.title); s.na = searchText(s.artist); } // apostrophes, accents and "&" don't matter
      $('sampleBanner').hidden = data.source !== 'sample';
      updateHint();
      render();
    } catch { $('hint').textContent = 'Could not load the library. Pull down to refresh.'; }
  }
  function updateHint() {
    if (!songs.length) return;
    const n = Math.max(0, songs.length - dnp.size - blocked.size - (event && event.clean ? explicit.size : 0)); // (no per-song key work: keys are computed lazily)
    $('hint').textContent = `${n.toLocaleString()} songs available`;
  }

  function search(q) {
    const out = rankSongs(songs, q);
    // Do Not Play is checked only for the best matches, so a short query doesn't hash every song.
    const res = [];
    for (const s of out) { if (!isBlocked(s.key)) res.push(s); if (res.length === 40) break; }
    return res;
  }

  function renderResults() {
    const q = $('q').value;
    if (!q.trim()) { $('resultsSec').hidden = true; return; }
    $('resultsSec').hidden = false;
    const res = search(q);
    lastRes = res;
    $('resultCount').textContent = res.length >= 40 ? '40+' : String(res.length);
    const paused = !canRequest();
    const askRow = `<li class="item askrow"><div class="meta"><div class="t">Can't find your song?</div><div class="a">Ask the DJ anyway. They'll see it and try to track it down.</div></div><button class="btn ghost" data-ask="1" ${paused ? 'disabled' : ''}>🙋 Ask the DJ</button></li>`;
    if (!res.length) {
      $('results').innerHTML = `<li class="empty">No match for “${esc(q)}” in the DJ's library. Try another spelling or artist, or ask the DJ for it.</li>${askRow}`;
      return;
    }
    $('results').innerHTML = res.map((s) => {
      const r = reqByKey.get(s.key);
      const st = statusOf(s.key);
      let btn;
      if (st === 'playing') btn = `<span class="badge playing">Now playing</span>`;
      else if (st === 'played') btn = `<span class="badge played">Played ✓</span>`;
      else if (st === 'skipped') btn = `<span class="badge skipped">Not tonight</span>`;
      else if (voted.has(s.key)) btn = `<button class="btn done" disabled>Voted ✓</button>`;
      else if (r) btn = `<button class="btn" data-key="${esc(s.key)}" data-sheet="1" ${paused ? 'disabled' : ''}>Upvote ▲ ${r.votes}</button>`;
      else btn = `<button class="btn" data-key="${esc(s.key)}" data-sheet="1" ${paused ? 'disabled' : ''}>Request</button>`;
      return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div>${btn}</li>`;
    }).join('') + askRow;
  }

  function renderRequests() {
    $('reqCount').textContent = String(requests.length);
    if (!requests.length) { $('requests').innerHTML = '<li class="empty">No requests yet — be the first!</li>'; return; }
    $('requests').innerHTML = requests.map((r, i) => {
      const mine = voted.has(r.key);
      return `<li class="item"><span class="rank">${i + 1}</span>
        <div class="meta"><div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}</div></div>
        <button class="vote ${mine ? 'mine' : ''}" data-key="${esc(r.key)}" ${mine || !canRequest() ? 'disabled' : ''} aria-label="${mine ? 'You voted' : 'Upvote'}">
          <span class="arrow">${mine ? '♥' : '▲'}</span><span class="n">${r.votes}</span></button></li>`;
    }).join('');
  }
  function renderNow() {
    $('nowCard').hidden = !playing;
    if (playing) { $('nowTitle').textContent = playing.title; $('nowArtist').textContent = playing.artist; }
  }
  const BADGE = { queue: 'Queued', playing: 'Now playing 🎶', played: 'Played ✓', skipped: 'Not tonight' };
  function renderMine() {
    const items = [];
    for (const k of voted) {
      const st = statusOf(k);
      if (!st) continue;
      const src = (playing && playing.key === k && playing) || reqByKey.get(k) || doneByKey.get(k);
      const order = { playing: 0, queue: 1, played: 2, skipped: 3 }[st];
      const rank = st === 'queue' ? requests.findIndex((r) => r.key === k) + 1 : 0;
      items.push({ k, st, order, rank, title: src.title, artist: src.artist });
    }
    const ASKED = { new: 'Asked the DJ 🙋', ok: "DJ's on it 👍", played: 'Played ✓', no: 'Not tonight' };
    for (const a of myAsks) items.push({ k: a.key, st: a.status === 'played' ? 'played' : a.status === 'no' ? 'skipped' : 'asked', ask: ASKED[a.status] || ASKED.new,
      order: { ok: 1.5, new: 1.6, played: 2, no: 3 }[a.status] ?? 1.6, rank: 0, title: a.title, artist: a.artist });
    items.sort((a, b) => a.order - b.order || a.rank - b.rank);
    $('mineSec').hidden = !items.length;
    $('mineCount').textContent = String(items.length);
    $('mineHint').hidden = !items.some((x) => x.st === 'queue');
    const cap = (event && event.guest_cap) || 0;
    $('capHint').hidden = !cap || !items.some((x) => x.st === 'queue' || x.st === 'asked');
    $('capHint').textContent = `🎟️ You can have ${cap} song${cap === 1 ? '' : 's'} of your own waiting at a time. Upvotes don't count, so vote away!`;
    $('mine').innerHTML = items.map((x) => `<li class="item" data-status="${x.st}"><div class="meta"><div class="t">${esc(x.title)}</div><div class="a">${esc(x.artist)}</div></div>
      <span class="badge ${x.st}">${x.ask || (x.st === 'queue' ? `Queued · #${x.rank}` : BADGE[x.st])}</span></li>`).join('');
    // One of this guest's songs started playing: full-screen alert + fanfare + buzz (once per song). A song
    // that went from queued to played while the page was closed or asleep gets a gentler "you missed it".
    let missed = null;
    for (const x of items) {
      if (x.ask) continue; // asked-for songs have no "now playing" moment
      if (x.st === 'playing' && seen[x.k] !== 'playing') showPlaying(x);
      else if (x.st === 'played' && seen[x.k] === 'queue' && x.k !== alertKey) missed = x;
      seen[x.k] = x.st;
    }
    if (missed) toast(`🎶 “${missed.title}” played while you were away!`);
    if (alertKey && statusOf(alertKey) !== 'playing') $('paLabel').textContent = '🎉 Your song just played!';
    try { localStorage.setItem(seenKey, JSON.stringify(seen)); } catch {}
  }

  // ---------- "your song is playing" alert ----------
  // Stays up until tapped. The chime needs audio unlocked by an earlier tap (browser autoplay rules); guests
  // always tap to request, so it's ready by the time their song comes up. iPhones on silent stay silent and
  // can't vibrate from a web page; the screen alert still shows.
  let audioCtx = null;
  function unlockAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!audioCtx && AC) audioCtx = new AC();
      if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    } catch {}
  }
  document.addEventListener('pointerdown', unlockAudio, { passive: true, capture: true });
  function fanfare() {
    if (!audioCtx) return;
    try {
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const t = audioCtx.currentTime + 0.05;
      // C-E-G-high C, the last note held.
      [[523.25, 0, 0.18], [659.25, 0.15, 0.18], [783.99, 0.3, 0.18], [1046.5, 0.45, 0.7]].forEach(([f, d, len]) => {
        const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
        o.type = 'triangle'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.4, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + len);
        o.connect(g).connect(audioCtx.destination); o.start(t + d); o.stop(t + d + len + 0.05);
      });
    } catch {}
  }
  function showPlaying(x) {
    alertKey = x.k;
    $('paLabel').textContent = 'Your song is playing!';
    $('paTitle').textContent = x.title;
    $('paArtist').textContent = x.artist;
    close('reqSheet'); close('tipSheet');
    open('playAlert');
    document.title = '🎶 Your song is playing!';
    fanfare();
    if (navigator.vibrate) { try { navigator.vibrate([250, 120, 250, 120, 500]); } catch {} }
    setTimeout(() => $('paOk').focus(), 60);
  }
  function hidePlaying() { close('playAlert'); alertKey = null; document.title = pageTitle; }
  $('paOk').onclick = hidePlaying;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && alertKey) hidePlaying(); });
  function render() { renderNow(); renderResults(); renderMine(); renderRequests(); }

  // Resolves { ok: false } on a network error, 429 or 5xx so the poller backs off (15 -> 30 -> 60 -> 120 s).
  async function loadEvent() {
    try {
      const r = await fetch('/api/e/' + slug + (live.rev ? '?min=' + live.rev : ''));
      if (r.status === 404) { $('closed').hidden = false; $('closed').textContent = "Hmm, we couldn't find this event. Check the link on your table card."; $('main').hidden = true; return {}; }
      if (!r.ok) return { ok: false };
      const data = await r.json();
      if (data.now) skew = data.now - Date.now();
      playing = data.playing || null;
      doneByKey = new Map((data.done || []).map(([key, status, title, artist]) => [key, { status, title, artist }]));
      applyEvent(data.event);
      dnp = new Set(data.dnp);
      if (data.event.rules_rev) loadBlocked(data.event.rules_rev); else if (blocked.size) { blocked = new Set(); blockedRev = 0; }
      if (data.event.clean) loadExplicit();
      await loadAsks();
      requests = data.requests;
      reqByKey = new Map(requests.map((x) => [x.key, x]));
      updateHint();
      render();
      return {};
    } catch { return { ok: false }; }
  }

  function openRequestSheet(key) {
    const s = lastRes.find((x) => x.key === key) || reqByKey.get(key) || songs.find((x) => x.key === key);
    if (!s) return;
    pending = key;
    const existing = reqByKey.get(key);
    $('sheetTitle').textContent = s.title;
    $('sheetArtist').textContent = s.artist + (existing ? ` · already has ${existing.votes} vote${existing.votes == 1 ? '' : 's'}` : '');
    $('sheetSend').textContent = existing ? 'Upvote ▲' : 'Request 🎶';
    $('note').value = ''; $('noteCount').textContent = '0'; clearFieldError($('note'));
    open('reqSheet');
    setTimeout(() => $('note').focus({ preventScroll: true }), 250);
  }

  function maybeTip(title) {
    const last = Number(localStorage.getItem('sr_tip_shown') || 0);
    if (Date.now() - last < TIP_EVERY_MS) return false;
    localStorage.setItem('sr_tip_shown', String(Date.now()));
    $('tipTitle').textContent = `“${title}” is on the list!`;
    open('tipSheet');
    return true;
  }

  // retried = this is the one automatic retry after a busy-WiFi (per-IP) 429.
  async function vote(key, note, btn, retried, fromSheet) {
    if (btn) btn.disabled = true;
    try {
      const r = await fetch(`/api/e/${slug}/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, device, note: note || '', name: guestName }) });
      const data = await r.json();
      if (r.status === 429 && data.limit === 'ip' && !retried) {
        // Busy venue WiFi: try once more by itself after ~10 s (8-12 s so phones don't retry in lockstep).
        toast(`${data.error} We'll retry for you.`, true);
        setTimeout(() => vote(key, note, null, true, fromSheet), 8000 + Math.random() * 4000);
        return;
      }
      if (r.ok) {
        markVoted(key);
        if (!maybeTip(data.song.title)) toast(data.created ? `🎉 Requested “${data.song.title}”` : `▲ Upvoted “${data.song.title}”`);
      } else if (data.needName) {
        askName(data.error);
      } else if (data.badNote) {
        // Note refused: reopen the sheet with what they typed so they can fix it.
        openRequestSheet(key); $('note').value = note || ''; $('noteCount').textContent = String(($('note').value).length);
        setFieldError($('note'), data.error);
      } else {
        if (data.duplicate) markVoted(key);
        toast(data.error || 'Something went wrong', !data.duplicate);
      }
    } catch {
      if (fromSheet) { openRequestSheet(key); $('note').value = note || ''; $('noteCount').textContent = String($('note').value.length); setFieldError($('note'), NETWORK_ERROR); }
      else toast(NETWORK_ERROR, true);
    }
    await poller.poke(); // immediate refresh after a vote, as before
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-key]');
    if (!b || b.disabled) return;
    if (b.dataset.sheet) openRequestSheet(b.dataset.key);
    else vote(b.dataset.key, '', b);
  });
  // ---------- ask for a song that isn't in the library ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-ask]');
    if (!b || b.disabled) return;
    const q = $('q').value.trim();
    // "title by artist" / "artist - title" are common; leave splitting to the guest, prefill the title.
    $('askTitle').value = q.slice(0, 120); $('askArtist').value = ''; $('askNote').value = ''; askForm.clear();
    open('askSheet');
    setTimeout(() => $('askArtist').focus({ preventScroll: true }), 250);
  });
  const askForm = attachForm($('askForm'), {
    askTitle: { required: true, empty: 'Type the song title', min: LIMITS.askTitleMin, minMsg: 'Type the song title', max: LIMITS.askTitleMax, check: (v) => checkNote(v).error },
    askArtist: { max: LIMITS.askArtistMax, check: (v) => checkNote(v).error },
    askNote: noteRule,
  }, { formError: $('askErr') });
  $('askCancel').onclick = () => close('askSheet');
  $('askSheet').addEventListener('click', (e) => { if (e.target.id === 'askSheet') close('askSheet'); });
  $('askForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!askForm.validate()) return;
    const title = $('askTitle').value.trim();
    $('askSend').disabled = true;
    try {
      const r = await fetch(`/api/e/${slug}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, artist: $('askArtist').value.trim(), note: $('askNote').value.trim(), device, name: guestName }) });
      const data = await r.json().catch(() => ({}));
      if (r.ok || data.duplicate) {
        close('askSheet'); localStorage.setItem(askedKey, '1');
        toast(data.duplicate ? data.error : `🙋 Sent “${title}” to the DJ`);
        await loadAsks(); renderMine();
      } else if (data.inLibrary && data.song) {
        close('askSheet'); toast(data.error);
        $('q').value = data.song.title; renderResults(); openRequestSheet(data.song.key);
      } else if (data.needName) { close('askSheet'); askName(data.error); }
      else if (data.badNote) {
        // the server's reason names no field: put it under the one whose text it refused
        const id = ['askTitle', 'askArtist', 'askNote'].find((i) => checkNote($(i).value).error === data.error);
        if (id) askForm.fieldError(id, data.error); else askForm.formError(data.error);
      }
      else askForm.formError(data.error || 'Something went wrong. Try again.');
    } catch { askForm.network(); }
    $('askSend').disabled = false;
  });
  $('sheetCancel').onclick = () => close('reqSheet');
  $('reqSheet').addEventListener('click', (e) => { if (e.target.id === 'reqSheet') close('reqSheet'); });
  $('sheetSend').onclick = () => {
    const bad = checkField($('note').value, noteRule);
    if (bad) { setFieldError($('note'), bad); $('note').focus(); return; }
    const k = pending; close('reqSheet'); if (k) vote(k, $('note').value.trim(), null, false, true);
  };
  $('note').addEventListener('input', () => { clearFieldError($('note')); $('noteCount').textContent = String($('note').value.length); });
  $('tipClose').onclick = () => close('tipSheet');
  $('tipLink').addEventListener('click', () => setTimeout(() => close('tipSheet'), 300));
  $('tipSheet').addEventListener('click', (e) => { if (e.target.id === 'tipSheet') close('tipSheet'); });
  $('hashtag').onclick = async () => {
    try { await navigator.clipboard.writeText(event.hashtag); toast(`Copied ${event.hashtag}. Tag your photos! 📸`); } catch { toast(event.hashtag); }
  };
  let deb;
  $('q').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(renderResults, 60); });

  // ---------- live updates (public/lib/live.js) + adaptive polling (public/lib/poll.js) ----------
  // The live socket nudges the page on every change (fetched after a random 0.25-1.5 s, so a room of phones
  // doesn't hit the server at once); polling is then a 2-minute safety net. Without a socket: 8 s for 2 min
  // after any interaction, then 15 s while one of this guest's songs is queued, otherwise 30 s (+/-20 %
  // jitter). After 20 min untouched it stops (socket too) and shows "Tap to refresh", except that a guest
  // with a song still queued stays live for the "your song is playing" alert. Errors back off
  // 15 -> 30 -> 60 -> 120 s. Hidden tabs don't poll and close the socket. Polls use the 4 s edge cache.
  const hasQueued = () => { for (const k of voted) if (reqByKey.has(k)) return true; return false; };
  let tapBar = null;
  function showTapRefresh(show) {
    if (show && !tapBar) {
      tapBar = document.createElement('button');
      tapBar.type = 'button'; tapBar.className = 'banner window'; tapBar.id = 'tapRefresh';
      tapBar.style.cssText = 'display:block;width:100%;font:inherit;text-align:center;cursor:pointer;color:inherit;background:var(--bg2);border:1px solid var(--gold)';
      tapBar.textContent = '💤 Paused to save battery. Tap to refresh';
      const wrap = document.querySelector('.wrap') || document.body;
      wrap.insertBefore(tapBar, $('main') || wrap.firstChild);
    }
    if (tapBar) tapBar.hidden = !show;
  }
  const live = createLive({ onChange: () => poller.refresh(), onState: (on) => { if (!on) poller.reschedule(); }, debounce: [250, 1500] });
  const poller = createPoller({
    run: loadEvent,
    interval: (ctx) => guestInterval(ctx, hasQueued()),
    backoff: GUEST_POLL.backoff, jitter: GUEST_POLL.jitter,
    isLive: () => live.connected,
    onStop: () => { showTapRefresh(true); live.stop(); },
    onResume: () => { showTapRefresh(false); live.start(); },
  });
  // Any tap, key or search typing counts as activity (and wakes a stopped page).
  const touch = () => poller.touch();
  document.addEventListener('pointerdown', touch, { passive: true, capture: true });
  document.addEventListener('keydown', touch, { capture: true });
  $('q').addEventListener('input', touch);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poller.poke(); });

  gate(false); // name page right away when this phone has no name yet
  loadLibrary();
  live.setSlug(slug);
  poller.start();
})();
