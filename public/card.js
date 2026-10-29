// Printable QR table cards and stickers (/e/<slug>/card). Public event data only.
document.getElementById('printBtn').onclick = () => window.print();
(async () => {
  const params = new URLSearchParams(location.search);
  let slug = (location.pathname.match(/^\/e\/([a-z0-9-]+)\/card/) || [])[1] || params.get('event');
  let ev = null;
  try {
    const r = await fetch(slug ? '/api/e/' + slug : '/api/active');
    if (r.ok) { const j = await r.json(); ev = j.event; slug = ev.slug; }
  } catch {}
  const target = params.get('url') || (slug ? `${location.origin}/e/${slug}` : location.origin + '/');
  document.getElementById('target').textContent = target;
  if (ev && ev.color) {
    document.documentElement.style.setProperty('--accent', ev.color);
    document.documentElement.style.setProperty('--tint', `color-mix(in srgb, ${ev.color} 14%, #fff)`);
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const d = ev ? new Date(ev.date + 'T12:00:00') : null;
  const shown = ev ? ev.display_name || ev.name : '';
  const couple = ev ? `<p class="couple">${esc(shown)}</p>` : '';
  const dateTxt = ev ? (d && !isNaN(d) ? d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) : '') : 'Live DJ requests';
  const sub = esc(dateTxt) + (ev && ev.hashtag ? ` · <span class="htag">${esc(ev.hashtag)}</span>` : '');
  // Welcome line only on the roomy 5x7.
  const welcome = () => (ev && ev.welcome && layout === 'five7' ? `<p class="welcome">${esc(ev.welcome)}</p>` : '');
  if (ev) document.title = `Table Cards · ${shown}`;
  const qr = qrcode(0, 'M'); qr.addData(target); qr.make();
  const svg = qr.createSvgTag({ cellSize: 8, margin: 4, scalable: true });
  const shortUrl = esc(target.replace(/^https?:\/\//, '').replace(/\/$/, ''));
  const card = () => `
    <div class="card">
      <div><div class="note">🪩 🎶</div><h1>Request a Song</h1>${couple}<p class="tag">${sub}</p>${welcome()}</div>
      <div class="qr">${svg}</div>
      <p class="steps"><b>1.</b> Point your phone camera at the code<br><b>2.</b> Search for a song or artist<br><b>3.</b> Tap <b>Request</b> or <b>upvote</b> what's already on the list</p>
      <p class="tipline">Loving the music? Tip the DJ on Venmo <b>@thedavidlarsen</b></p>
      <div class="url">${shortUrl}</div>
    </div>`;
  const sticker = (shape) => `<div class="sticker ${shape}"><div class="s1">🎶 Request a song</div><div class="qr">${svg}</div><div class="s2">${ev ? esc(shown) : 'Scan me'}</div></div>`;
  const PAGE = {
    four: '@page { size: letter portrait; margin: 0.4in; }',
    five7: '@page { size: 5in 7in; margin: 0; }',
    stickers: '@page { size: letter portrait; margin: 0; }',
  };
  const HINT = {
    four: 'Prints 4 cards on US Letter cardstock. Cut on the dashed lines and fold or use table stands.',
    five7: 'Prints one card on 5×7 paper. In the print dialog, pick a 5×7 paper size and set scale to 100% (Actual size).',
    stickers: 'Prints 12 two-inch stickers on US Letter (3 across, 4 down, 0.75in margins, 0.5in gaps). Print at 100% on plain paper first and hold it up to your label sheet to check the fit.',
  };
  const sheet = document.getElementById('sheet');
  let layout = ['four', 'five7', 'stickers'].includes(params.get('layout')) ? params.get('layout') : params.get('layout') === 'one' ? 'five7' : 'four';
  let shape = params.get('shape') === 'square' ? 'square' : 'round';
  function draw() {
    document.getElementById('pageSize').textContent = PAGE[layout];
    document.getElementById('hint').textContent = HINT[layout];
    document.getElementById('shapes').hidden = layout !== 'stickers';
    sheet.className = 'sheet' + (layout === 'four' ? '' : ' ' + layout);
    sheet.innerHTML = layout === 'four' ? [1, 2, 3, 4].map(card).join('') : layout === 'five7' ? card() : Array.from({ length: 12 }, () => sticker(shape)).join('');
    const u = new URL(location.href); u.searchParams.set('layout', layout); if (layout === 'stickers') u.searchParams.set('shape', shape); else u.searchParams.delete('shape');
    history.replaceState(null, '', u);
  }
  document.querySelectorAll('input[name=layout]').forEach((r) => (r.onchange = () => { layout = r.value; draw(); }));
  document.querySelectorAll('input[name=shape]').forEach((r) => (r.onchange = () => { shape = r.value; draw(); }));
  document.querySelector(`input[name=layout][value=${layout}]`).checked = true;
  document.querySelector(`input[name=shape][value=${shape}]`).checked = true;
  draw();
  document.body.dataset.ready = '1';
})();
