(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Random per-device id (no login, no names)
  let device = localStorage.getItem('sr_device');
  if (!device || !/^[A-Za-z0-9_-]{16,64}$/.test(device)) {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    device = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('sr_device', device);
  }

  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

  let songs = [];          // [{id,title,artist,nt,na}]
  let requests = [];       // current queue
  let reqById = new Map();
  let paused = false;

  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.className = 'toast' + (err ? ' err' : '')), 2600);
  }

  async function loadLibrary() {
    try {
      const r = await fetch('/api/library');
      const data = await r.json();
      songs = data.songs.map(([id, title, artist]) => ({ id, title, artist, nt: norm(title), na: norm(artist) }));
      $('sampleBanner').hidden = data.source !== 'sample';
      $('hint').textContent = `${songs.length.toLocaleString()} songs available`;
      render();
    } catch (e) { $('hint').textContent = 'Could not load the library. Pull down to refresh.'; }
  }

  function search(q) {
    const terms = norm(q).split(' ').filter(Boolean);
    if (!terms.length) return [];
    const out = [];
    for (const s of songs) {
      const hay = s.nt + ' ' + s.na;
      let ok = true;
      for (const t of terms) if (!hay.includes(t)) { ok = false; break; }
      if (!ok) continue;
      const nq = terms.join(' ');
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
    const sec = $('resultsSec');
    if (!q.trim()) { sec.hidden = true; return; }
    sec.hidden = false;
    const res = search(q);
    $('resultCount').textContent = res.length >= 40 ? '40+' : String(res.length);
    if (!res.length) {
      $('results').innerHTML = `<li class="empty">No match for “${esc(q)}”. The DJ can only play what's in the library — try another spelling or artist.</li>`;
      return;
    }
    $('results').innerHTML = res.map((s) => {
      const r = reqById.get(s.id);
      let btn;
      if (r && r.mine) btn = `<button class="btn done" disabled>Voted ✓</button>`;
      else if (r) btn = `<button class="btn" data-id="${s.id}">Upvote ▲ ${r.votes}</button>`;
      else btn = `<button class="btn" data-id="${s.id}" ${paused ? 'disabled' : ''}>Request</button>`;
      return `<li class="item"><div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}</div></div>${btn}</li>`;
    }).join('');
  }

  function renderRequests() {
    $('reqCount').textContent = String(requests.length);
    if (!requests.length) { $('requests').innerHTML = '<li class="empty">No requests yet — be the first!</li>'; return; }
    $('requests').innerHTML = requests.map((r, i) => `
      <li class="item"><span class="rank">${i + 1}</span>
        <div class="meta"><div class="t">${esc(r.title)}</div><div class="a">${esc(r.artist)}</div></div>
        <button class="vote ${r.mine ? 'mine' : ''}" data-id="${r.id}" ${r.mine ? 'disabled aria-label="You voted"' : 'aria-label="Upvote"'}>
          <span class="arrow">${r.mine ? '♥' : '▲'}</span><span class="n">${r.votes}</span></button>
      </li>`).join('');
  }

  function render() { renderResults(); renderRequests(); $('pausedBanner').hidden = !paused; }

  async function loadRequests() {
    try {
      const r = await fetch('/api/requests?device=' + encodeURIComponent(device));
      const data = await r.json();
      requests = data.requests; paused = data.paused;
      reqById = new Map(requests.map((x) => [x.id, x]));
      render();
    } catch {}
  }

  async function vote(id, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await fetch('/api/vote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ songId: id, device }) });
      const data = await r.json();
      if (r.ok) toast(data.created ? `🎉 Requested “${data.song.title}”` : `▲ Upvoted “${data.song.title}”`);
      else toast(data.error || 'Something went wrong', !data.duplicate);
    } catch { toast('Network hiccup — try again', true); }
    await loadRequests();
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    if (b && !b.disabled) vote(Number(b.dataset.id), b);
  });
  let deb;
  $('q').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(renderResults, 60); });

  loadLibrary();
  loadRequests();
  setInterval(() => { if (!document.hidden) loadRequests(); }, 8000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadRequests(); });
})();
