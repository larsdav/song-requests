(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let token = localStorage.getItem('sr_dj_token') || '';
  let tab = 'queue';
  let data = { requests: [] };
  let timer;

  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.className = 'toast'), 2200);
  }
  const ago = (ms) => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago';
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };

  async function api(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(opts.headers || {}) } });
    if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'error');
    return j;
  }

  function showLogin(msg) {
    clearInterval(timer); token = ''; localStorage.removeItem('sr_dj_token');
    $('mainView').hidden = true; $('loginView').hidden = false; $('loginErr').textContent = msg || '';
  }
  function showMain() { $('loginView').hidden = true; $('mainView').hidden = false; refresh(); clearInterval(timer); timer = setInterval(refresh, 5000); }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await fetch('/api/dj/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('pw').value }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.token) { token = j.token; localStorage.setItem('sr_dj_token', token); $('pw').value = ''; showMain(); }
    else $('loginErr').textContent = j.error || 'Login failed';
  });
  $('logout').onclick = () => showLogin();

  function render() {
    const queue = data.requests.filter((r) => r.status === 'queue');
    const done = data.requests.filter((r) => r.status !== 'queue').sort((a, b) => b.updated_at - a.updated_at);
    $('nQueue').textContent = `(${queue.length})`; $('nDone').textContent = `(${done.length})`;
    $('tabQueue').className = tab === 'queue' ? 'on' : ''; $('tabDone').className = tab === 'done' ? 'on' : '';
    $('pause').checked = !!data.paused;
    $('sampleBanner').hidden = data.librarySource !== 'sample';
    const rows = tab === 'queue' ? queue : done;
    if (!rows.length) { $('list').innerHTML = `<li class="empty">${tab === 'queue' ? 'No requests in the queue yet.' : 'Nothing played or skipped yet.'}</li>`; return; }
    $('list').innerHTML = rows.map((r) => `
      <li class="item">
        <div class="votes">${r.votes}<small>vote${r.votes == 1 ? '' : 's'}</small></div>
        <div class="meta">
          <div class="t">${esc(r.title)}${r.status !== 'queue' ? `<span class="tag ${r.status}">${r.status}</span>` : ''}</div>
          <div class="a">${esc(r.artist)}</div>
          <div class="when">requested ${ago(r.created_at)}</div>
        </div>
        <div class="acts">${r.status === 'queue'
          ? `<button class="btn play" data-a="played" data-id="${r.id}">✓ Played</button><button class="btn skip" data-a="skip" data-id="${r.id}">Skip</button>`
          : `<button class="btn ghost" data-a="undo" data-id="${r.id}">↩ Undo</button>`}</div>
      </li>`).join('');
  }

  async function refresh() {
    try {
      data = await api('/api/dj/requests');
      $('status').textContent = `Live · updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}${data.paused ? ' · requests PAUSED' : ''}`;
      $('live').className = 'live';
      render();
    } catch (e) { if (e.message !== 'unauthorized') { $('status').textContent = 'Connection lost, retrying…'; $('live').className = 'live off'; } }
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    b.disabled = true;
    try { await api('/api/dj/action', { method: 'POST', body: JSON.stringify({ songId: Number(b.dataset.id), action: b.dataset.a }) }); }
    catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
    refresh();
  });
  $('tabQueue').onclick = () => { tab = 'queue'; render(); };
  $('tabDone').onclick = () => { tab = 'done'; render(); };
  $('pause').onchange = async (e) => {
    try { await api('/api/dj/pause', { method: 'POST', body: JSON.stringify({ paused: e.target.checked }) }); toast(e.target.checked ? 'Requests paused' : 'Requests open'); }
    catch (err) { toast(err.message, true); }
    refresh();
  };

  if (token) showMain(); else showLogin();
})();
