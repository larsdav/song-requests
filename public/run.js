// Printable run sheet for one event (/dj/run?event=ID). DJ-only: uses the DJ Booth's login.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const out = document.getElementById('out');
document.getElementById('print').onclick = () => window.print();
const GR = { free: 'Yes, freely', discretion: "Yes, DJ's discretion", off: 'No (guest page closed)' };
const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const CH = { yes: 'Yes', no: 'No', more: 'Tell me more' };
const clock = (t) => { if (!/^\d{2}:\d{2}$/.test(t || '')) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };

// "124 BPM · Am" from the library's track facts ("bpm|key|year|genre|seconds", one per version).
function bpmKey(info) {
  if (!info || !info.length) return '';
  const vs = info.map((s) => String(s).split('|'));
  const bpms = [...new Set(vs.map((v) => Number(v[0])).filter((n) => n > 0))].sort((a, b) => a - b);
  const keys = [...new Set(vs.map((v) => v[1]).filter(Boolean))];
  return [bpms.length ? `${bpms[0]}${bpms.length > 1 ? `–${bpms[bpms.length - 1]}` : ''} BPM` : '', keys.slice(0, 2).join('/')].filter(Boolean).join(' · ');
}
const song = (x) => (x.title ? `<b>${esc(x.title)}</b>${x.artist ? ` — ${esc(x.artist)}` : ''}${x.in_library ? '' : ' <span class="na">not in library</span>'}${x.blocked ? ` <span class="na blk">blocked: ${esc(x.blocked.label)}</span>` : ''}` : '');
function songTable(rows, empty) {
  if (!rows.length) return `<p class="empty">${empty}</p>`;
  return `<table><thead><tr><th>#</th><th>Song</th><th>BPM / key</th></tr></thead><tbody>${rows.map((x, i) =>
    `<tr><td class="n">${i + 1}</td><td>${song(x)}${x.note ? `<div class="nt">📝 ${esc(x.note)}</div>` : ''}</td><td class="bk">${esc(bpmKey(x.info))}</td></tr>`).join('')}</tbody></table>`;
}

(async () => {
  const id = Number(new URLSearchParams(location.search).get('event'));
  const token = localStorage.getItem('sr_dj_token') || '';
  if (!id || !token) { out.innerHTML = '<p class="err">Open the run sheet from the DJ Booth (log in first).</p>'; return; }
  const r = await fetch(`/api/dj/events/${id}/runsheet`, { headers: { authorization: 'Bearer ' + token } });
  if (r.status === 401) { out.innerHTML = '<p class="err">Your DJ Booth login expired. <a href="/dj">Log in again</a>, then reopen the run sheet.</p>'; return; }
  if (!r.ok) { out.innerHTML = '<p class="err">Could not load this event.</p>'; return; }
  const renewed = r.headers.get('x-dj-token'); // same 30-day session renewal as the DJ Booth
  if (renewed) localStorage.setItem('sr_dj_token', renewed);
  const d = await r.json();
  const ev = d.event;
  const date = new Date(ev.date + 'T12:00:00');
  const dateText = isNaN(date) ? ev.date : date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  document.title = `Run sheet · ${ev.name} · ${ev.date}`;
  // The couple's timeline in their order; moments they're not doing are listed in one line under it.
  const onDay = d.moments.filter((m) => !m.skip), skipped = d.moments.filter((m) => m.skip);
  const moments = onDay.map((m, i) => {
    const has = m.title || m.note || m.choice;
    return `<tr><td class="n">${i + 1}</td><td class="tm">${esc(clock(m.time))}</td><td class="m">${esc(m.label)}</td><td>${m.choice ? `<b>${esc(CH[m.choice])}</b>${m.title ? '<br>' : ''}` : ''}${song(m)}${!has ? '<span class="empty">—</span>' : ''}${m.note ? `<div class="nt">📝 ${esc(m.note)}</div>` : ''}</td><td class="bk">${esc(bpmKey(m.info))}</td></tr>`;
  }).join('');
  const intros = d.intros || [];
  const artists = d.rules.filter((x) => x.kind === 'artist'), genres = d.rules.filter((x) => x.kind === 'genre' || x.kind === 'bucket');
  const chips = (xs, f) => (xs.length ? `<div class="chips">${xs.map((x) => `<span class="chip">${f(x)}</span>`).join('')}</div>` : '<p class="empty">None</p>');
  out.innerHTML = `<div class="page">
    <h1>${esc(ev.display_name || ev.name)}</h1>
    <p class="sub">${esc(dateText)}${ev.display_name && ev.display_name !== ev.name ? ` · ${esc(ev.name)}` : ''}</p>
    <div class="meta"><span>Guest requests: <b>${esc(GR[d.guest_requests] || GR.free)}</b>${d.guest_requests_by ? ` (set by ${d.guest_requests_by === 'dj' ? 'DJ' : 'couple'})` : ''}</span><span>Must Play: <b>${d.must.length}</b></span><span>Nice to Play: <b>${d.nice.length}</b></span><span>Do Not Play: <b>${pl(d.dnp.length, 'song')}, ${pl(artists.length, 'artist')}, ${pl(genres.length, 'genre')}</b></span>${d.clean ? '<span><b>🧼 Clean only</b></span>' : ''}</div>

    <h2>Timeline</h2>
    <table><thead><tr><th>#</th><th>Time</th><th>Moment</th><th>Song &amp; notes</th><th>BPM / key</th></tr></thead><tbody>${moments}</tbody></table>
    ${skipped.length ? `<p class="skipped">Not doing: ${skipped.map((m) => esc(m.label)).join(', ')}</p>` : ''}
    ${intros.length ? `<h2>Introductions (${intros.length})</h2><table><thead><tr><th>#</th><th>Name(s)</th><th>Role</th><th>Say it</th></tr></thead><tbody>${intros.map((x, i) =>
      `<tr><td class="n">${i + 1}</td><td><b>${esc(x.who)}</b></td><td>${esc(x.role)}</td><td class="say">${esc(x.say)}</td></tr>`).join('')}</tbody></table>` : ''}
    ${d.other ? `<h2>Anything else</h2><div class="other">${esc(d.other)}</div>` : ''}

    <h2>Must Play (${d.must.length})</h2>${songTable(d.must, 'No Must Play songs.')}
    <h2>Nice to Play (${d.nice.length})</h2>${songTable(d.nice, 'No Nice to Play songs.')}

    <h2>Do Not Play</h2>
    <p style="margin:4px 0"><b>Artists</b></p>${chips(artists, (x) => esc(x.label))}
    <p style="margin:8px 0 4px"><b>Genres</b></p>${chips(genres, (x) => esc(x.label) + (x.kind === 'bucket' ? ' <small>(genre group)</small>' : ''))}
    <p style="margin:8px 0 4px"><b>Songs</b></p>${d.dnp.length ? `<table><tbody>${d.dnp.map((x, i) => `<tr><td class="n">${i + 1}</td><td><b>${esc(x.title)}</b> — ${esc(x.artist)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">None</p>'}

    <h2>Guest requests</h2><p class="gr">${esc(GR[d.guest_requests] || GR.free)}</p>
    <p class="foot">Printed ${esc(new Date(d.generated).toLocaleString('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' }))} CT</p>
  </div>`;
})();
