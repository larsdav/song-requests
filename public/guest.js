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
  const votedKey = 'sr_voted_' + slug;
  const voted = new Set(JSON.parse(localStorage.getItem(votedKey) || '[]'));
  const markVoted = (k) => { voted.add(k); localStorage.setItem(votedKey, JSON.stringify([...voted])); };

  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

  let songs = [];
  let dnp = new Set();
  let requests = [];
  let reqByKey = new Map();
  let event = null;
  let pending = null;

  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = 'toast' + (err ? ' err' : ''); toast._t = setTimeout(() => { t.textContent = ''; }, 300); }, 2600);
  }
  const open = (id) => { $(id).classList.add('open'); $(id).setAttribute('aria-hidden', 'false'); };
  const close = (id) => { $(id).classList.remove('open'); $(id).setAttribute('aria-hidden', 'true'); };

  function applyEvent(e) {
    event = e;
    $('eventName').textContent = e.name;
    document.title = `Request a Song · ${e.name}`;
    const d = new Date(e.date + 'T12:00:00');
    $('eventDate').textContent = isNaN(d) ? '' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    if (e.color) document.documentElement.style.setProperty('--gold', e.color);
    const closed = e.status !== 'active';
    $('closed').hidden = !closed;
    if (closed) $('closed').innerHTML = '🌙 Requests for this event are closed. Thanks for dancing!';
    $('main').hidden = closed;
    $('pausedBanner').hidden = !e.paused || closed;
  }

  async function loadLibrary() {
    try {
      const r = await fetch('/api/library');
      const data = await r.json();
      songs = data.songs.map(([key, title, artist]) => ({ key, title, artist, nt: norm(title), na: norm(artist) }));
      $('sampleBanner').hidden = data.source !== 'sample';
      updateHint();
      render();
    } catch { $('hint').textContent = 'Could not load the library. Pull down to refresh.'; }
  }
  function updateHint() {
    if (!songs.length) return;
    const n = songs.filter((s) => !dnp.has(s.key)).length;
    $('hint').textContent = `${n.toLocaleString()} songs available`;
  }

  function search(q) {
    const terms = norm(q).split(' ').filter(Boolean);
    if (!terms.length) return [];
    const nq = terms.join(' ');
    const out = [];
    for (const s of songs) {
      if (dnp.has(s.key)) continue;
      const hay = s.nt + ' ' + s.na;
      let ok = true;
      for (const t of terms) if (!hay.includes(t)) { ok = false; break; }
      if (!ok) continue;
      let score = 0;
      if (s.nt === nq) score += 100;
      if (s.nt.startsWith(nq)) score += 50;
      if (s.na.startsWith(nq)) score += 30;
      if (s.nt.includes(nq)) score += 20;
      score -= s.nt.length / 100;
      out.push([score, s]);
    }
    out.sort((a, b) => b[0] - a[0]);
    return out.slice(0, 40).map((x) => x[1]);
  }

  function renderResults() {
    const q = $('q').value;
    if (!q.trim()) { $('resultsSec').hidden = true; return; }
    $('resultsSec').hidden = false;
    const res = search(q);
    $('resultCount').textContent = res.length >= 40 ? '40+' : String(res.length);
    if (!res.length) {
      $('results').innerHTML = `<li class="empty">No match for “${esc(q)}”. The DJ can only play what's in the library — try another spelling or artist.</li>`;
      return;
    }
    const paused = event && event.paused;
    $('results').innerHTML = res.map((s) => {
      const r = reqByKey.get(s.key);
      let btn;
      if (voted.has(s.key)) btn = `<button class="btn done" disabled>Voted ✓</button>`;
      else if (r) btn = `<button class="btn" data-key="${esc(s.key)}" data-sheet="1" ${paused ? 'disabled' : ''}>Upvote ▲ ${r.votes}</button>`;
      else btn = `<button class="btn" data-key="${esc(s.key)}" data-sheet="1" ${paused ? 'disabled' : ''}>Request</button>`;
      return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div>${btn}</li>`;
    }).join('');
  }

  function renderRequests() {
    $('reqCount').textContent = String(requests.length);
    if (!requests.length) { $('requests').innerHTML = '<li class="empty">No requests yet — be the first!</li>'; return; }
    $('requests').innerHTML = requests.map((r, i) => {
      const mine = voted.has(r.key);
      return `<li class="item"><span class="rank">${i + 1}</span>
        <div class="meta"><div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}</div></div>
        <button class="vote ${mine ? 'mine' : ''}" data-key="${esc(r.key)}" ${mine || (event && event.paused) ? 'disabled' : ''} aria-label="${mine ? 'You voted' : 'Upvote'}">
          <span class="arrow">${mine ? '♥' : '▲'}</span><span class="n">${r.votes}</span></button></li>`;
    }).join('');
  }
  function render() { renderResults(); renderRequests(); }

  async function loadEvent() {
    try {
      const r = await fetch('/api/e/' + slug);
      if (r.status === 404) { $('closed').hidden = false; $('closed').textContent = "Hmm, we couldn't find this event. Check the link on your table card."; $('main').hidden = true; return; }
      const data = await r.json();
      applyEvent(data.event);
      dnp = new Set(data.dnp);
      requests = data.requests;
      reqByKey = new Map(requests.map((x) => [x.key, x]));
      updateHint();
      render();
    } catch {}
  }

  function openRequestSheet(key) {
    const s = songs.find((x) => x.key === key) || reqByKey.get(key);
    if (!s) return;
    pending = key;
    const existing = reqByKey.get(key);
    $('sheetTitle').textContent = s.title;
    $('sheetArtist').textContent = s.artist + (existing ? ` · already has ${existing.votes} vote${existing.votes == 1 ? '' : 's'}` : '');
    $('sheetSend').textContent = existing ? 'Upvote ▲' : 'Request 🎶';
    $('note').value = ''; $('noteCount').textContent = '0';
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

  async function vote(key, note, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await fetch(`/api/e/${slug}/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, device, note: note || '' }) });
      const data = await r.json();
      if (r.ok) {
        markVoted(key);
        if (!maybeTip(data.song.title)) toast(data.created ? `🎉 Requested “${data.song.title}”` : `▲ Upvoted “${data.song.title}”`);
      } else {
        if (data.duplicate) markVoted(key);
        toast(data.error || 'Something went wrong', !data.duplicate);
      }
    } catch { toast('Network hiccup — try again', true); }
    await loadEvent();
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-key]');
    if (!b || b.disabled) return;
    if (b.dataset.sheet) openRequestSheet(b.dataset.key);
    else vote(b.dataset.key, '', b);
  });
  $('sheetCancel').onclick = () => close('reqSheet');
  $('reqSheet').addEventListener('click', (e) => { if (e.target.id === 'reqSheet') close('reqSheet'); });
  $('sheetSend').onclick = () => { const k = pending; close('reqSheet'); if (k) vote(k, $('note').value.trim()); };
  $('note').addEventListener('input', () => { $('noteCount').textContent = String($('note').value.length); });
  $('tipClose').onclick = () => close('tipSheet');
  $('tipLink').addEventListener('click', () => setTimeout(() => close('tipSheet'), 300));
  $('tipSheet').addEventListener('click', (e) => { if (e.target.id === 'tipSheet') close('tipSheet'); });
  let deb;
  $('q').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(renderResults, 60); });

  loadLibrary();
  loadEvent();
  setInterval(() => { if (!document.hidden) loadEvent(); }, 8000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadEvent(); });
})();
