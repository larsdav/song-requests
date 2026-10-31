// Big-screen "Up Next" board. Public data only (no notes, no DJ controls). Polls the same cached payload as guests.
// Loaded as a module (screen.html) for the shared adaptive poller.
import { createPoller, screenInterval, SCREEN_POLL } from '/lib/poll.js';
import { createLive } from '/lib/live.js';

(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const slug = (location.pathname.match(/^\/e\/([a-z0-9-]+)\/screen/) || [])[1];
  const TOP = 7;
  const guestUrl = `${location.origin}/e/${slug}`;
  let skew = 0;
  let ev = null;
  let rev = null; // events.rev of the payload on screen; sent as ?rev= so an unchanged event costs a tiny reply

  const qr = qrcode(0, 'M'); qr.addData(guestUrl); qr.make();
  $('qr').innerHTML = qr.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
  $('url').textContent = guestUrl.replace(/^https?:\/\//, '');

  function clock() {
    $('clock').textContent = new Date(Date.now() + skew).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
  }
  function stateText() {
    if (!ev) return '';
    if (ev.requests_off) return '';
    if (ev.paused) return '⏸️ Requests paused for a bit';
    const now = Date.now() + skew;
    if (ev.open_ts && now < ev.open_ts) return `⏰ Requests open at ${ev.open_label}`;
    if (ev.close_ts && now >= ev.close_ts) return '🌙 Requests are closed';
    if (ev.close_ts && ev.close_ts - now < 3600e3) return `⏳ Last requests by ${ev.close_label}`;
    return '';
  }

  async function load() {
    try {
      const q = new URLSearchParams();
      if (rev !== null) q.set('rev', rev);
      if (live.rev) q.set('min', live.rev); // after a nudge: never accept a cached copy older than it
      const qs = q.toString(); // (URLSearchParams.size is too new for older iPhones)
      const r = await fetch('/api/e/' + slug + (qs ? '?' + qs : ''), { cache: 'no-store' });
      if (r.status === 404) { rev = null; $('closed').hidden = false; $('closed').textContent = 'Event not found. Check the link in the DJ Booth.'; return {}; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (d.now) skew = d.now - Date.now();
      if (d.unchanged && ev) {
        // Nothing changed since the last full payload: keep the board, refresh only the time-based bits.
        const st = stateText();
        $('state').hidden = !st; $('state').textContent = st;
        $('dot').className = 'dot';
        clock();
        return { changed: false };
      }
      if (!d.event) throw new Error('bad payload');
      rev = typeof d.rev === 'number' ? d.rev : null; // older Workers send no rev: keep polling without it
      ev = d.event;
      const shown = ev.display_name || ev.name;
      document.title = `Up Next · ${shown}`;
      if (ev.color) document.documentElement.style.setProperty('--accent', ev.color);
      $('name').textContent = shown; // textContent only: event text is never HTML
      $('welcome').textContent = ev.welcome || ''; $('welcome').hidden = !ev.welcome;
      $('hashtag').textContent = ev.hashtag || ''; $('hashtagBox').hidden = !ev.hashtag;
      const dt = new Date(ev.date + 'T12:00:00');
      $('date').textContent = isNaN(dt) ? '' : dt.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
      // Guest requests turned off: no QR or "scan to request" prompts, the board just shows the music.
      for (const x of [$('qr'), $('url'), document.querySelector('.scan')]) x.hidden = !!ev.requests_off;
      $('closed').hidden = ev.status === 'active';
      if (ev.status !== 'active') $('closed').textContent = `🌙 That's a wrap for ${shown}. Thanks for dancing!`;
      $('now').hidden = !d.playing;
      if (d.playing) { $('nowT').textContent = d.playing.title; $('nowA').textContent = d.playing.artist; }
      const top = d.requests.slice(0, d.playing ? TOP - 1 : TOP);
      $('list').innerHTML = top.length
        ? top.map((x, i) => `<li><span class="r">${i + 1}</span><div class="meta"><div class="t">${esc(x.title)}</div><div class="a">${esc(x.artist)}</div></div><span class="v">▲ ${x.votes}</span></li>`).join('')
        : `<li class="empty" style="background:none;border:0">${ev.requests_off ? 'The DJ has the music tonight. Enjoy the party! 💃' : 'No requests yet. Scan the code and be the first! 💃'}</li>`;
      fit();
      const played = (d.done || []).filter((x) => x[1] === 'played').slice(0, 6);
      $('played').innerHTML = played.length ? played.map(([, , t, a]) => `<span><b>${esc(t)}</b> · ${esc(a)}</span>`).join('') : '<span>The night is just getting started…</span>';
      const st = stateText();
      $('state').hidden = !st; $('state').textContent = st;
      $('dot').className = 'dot';
      clock();
      return { changed: true };
    } catch { $('dot').className = 'dot off'; clock(); return { ok: false }; }
  }

  // Show only rows that fit completely (no half-cut songs at the bottom of the TV).
  function fit() {
    const ol = $('list'); const bottom = ol.getBoundingClientRect().bottom;
    for (const li of [...ol.children]) li.hidden = false;
    let over = false;
    for (const li of [...ol.children].slice(1)) { if (over || li.getBoundingClientRect().bottom > bottom + 1) { over = true; li.hidden = true; } }
  }
  addEventListener('resize', fit);

  // Keep the TV awake while this tab is visible.
  let lock = null;
  async function wake() { try { if ('wakeLock' in navigator && !document.hidden) lock = await navigator.wakeLock.request('screen'); } catch {} }
  // Live socket (public/lib/live.js): every change shows within about a second; polling is a 60 s safety net.
  // Without a socket: 5 s; 10 s after 3 unchanged polls in a row; 20 s after 10 min with no change.
  const live = createLive({ onChange: () => poller.refresh(), onState: (on) => { if (!on) poller.reschedule(); }, debounce: [100, 600] });
  const poller = createPoller({ run: load, interval: screenInterval, jitter: SCREEN_POLL.jitter, isLive: () => live.connected });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { wake(); poller.poke(); } });
  wake();

  const fs = $('fs');
  let fsTimer = setTimeout(() => fs.classList.add('hide'), 8000);
  document.addEventListener('mousemove', () => { fs.classList.remove('hide'); clearTimeout(fsTimer); fsTimer = setTimeout(() => fs.classList.add('hide'), 3000); });
  fs.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {}));
  if (!document.documentElement.requestFullscreen) fs.hidden = true;

  live.setSlug(slug);
  poller.start();
  setInterval(clock, 15000);
})();
