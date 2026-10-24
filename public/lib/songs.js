// Shared song-list helpers (ES module). Used by the browser (DJ library upload),
// the Worker (server-side key computation), and scripts/import-songs.mjs (Node).

export const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/\b(feat|ft|featuring)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

export const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

// Stable short id for a song: 53-bit cyrb53 hash of normalized "title|artist", base36.
// The same song keeps the same key across library re-uploads, so requests and
// Do-Not-Play entries survive a library refresh.
export function songKey(title, artist) {
  const str = norm(title) + '|' + norm(artist);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function splitDelimited(line, d) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === d) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map(clean);
}

const TITLE_COLS = ['title', 'name', 'song', 'track', 'track title', 'song title', 'track name'];
const ARTIST_COLS = ['artist', 'artists', 'artist name', 'performer'];

/**
 * Parse a song list. Accepts:
 *  - one song per line: "Title - Artist" or "Artist - Title" (-, – or — separators; order auto-detected)
 *  - two tab-separated columns without a header
 *  - CSV/TSV/semicolon/pipe with a header containing title + artist columns
 * Returns { songs: [{title, artist, key}], skipped: [lines], order, format, total }.
 */
export function parseSongList(text, { order = 'auto' } = {}) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const raw = []; const skipped = [];
  let format = 'lines'; let usedOrder = order;

  let table = null;
  const head = lines[0] || '';
  for (const d of ['\t', ',', ';', '|']) {
    if (!head.includes(d)) continue;
    const cols = splitDelimited(head, d).map((c) => c.toLowerCase());
    const ti = cols.findIndex((c) => TITLE_COLS.includes(c));
    const ai = cols.findIndex((c) => ARTIST_COLS.includes(c));
    if (ti >= 0 && ai >= 0) { table = { d, ti, ai }; break; }
  }

  if (table) {
    format = 'table'; usedOrder = 'columns';
    for (const line of lines.slice(1)) {
      const cols = splitDelimited(line, table.d);
      const title = clean(cols[table.ti]); const artist = clean(cols[table.ai]);
      if (title) raw.push({ title, artist }); else skipped.push(line);
    }
  } else {
    const SEP = /\s+[-–—]\s+/g;
    const pairs = [];
    for (const line of lines) {
      if (line.includes('\t')) {
        const p = line.split('\t').map(clean).filter(Boolean);
        if (p.length >= 2) pairs.push({ line, first: [p[0], p[1]], last: [p[0], p[1]] });
        else skipped.push(line);
        continue;
      }
      const seps = [...line.matchAll(SEP)];
      if (!seps.length) { skipped.push(line); continue; }
      const f = seps[0]; const l = seps[seps.length - 1];
      pairs.push({ line, first: [line.slice(0, f.index), line.slice(f.index + f[0].length)], last: [line.slice(0, l.index), line.slice(l.index + l[0].length)] });
    }
    if (usedOrder === 'auto') {
      // Artist names repeat across a library far more than titles do.
      const count = (arr) => { const m = new Map(); for (const v of arr) { const k = norm(v); m.set(k, (m.get(k) || 0) + 1); } return m; };
      const repeats = (m) => [...m.values()].reduce((s, n) => s + (n > 1 ? n : 0), 0);
      const feat = (arr) => arr.filter((v) => /\b(feat\.?|ft\.?|featuring)\b|&| x /i.test(v)).length;
      const L = pairs.map((p) => p.first[0]); const R = pairs.map((p) => p.last[1]);
      const sL = repeats(count(L)) + feat(L); const sR = repeats(count(R)) + feat(R);
      usedOrder = sL > sR ? 'artist-title' : 'title-artist';
    }
    for (const p of pairs) {
      // Extra " - " stays in the title (e.g. "Queen - Somebody to Love - 2011 Remaster").
      const [a, b] = usedOrder === 'artist-title' ? p.first : p.last;
      const title = clean(usedOrder === 'artist-title' ? b : a);
      const artist = clean(usedOrder === 'artist-title' ? a : b);
      if (title) raw.push({ title, artist }); else skipped.push(p.line);
    }
  }

  const seen = new Set(); const songs = [];
  for (const s of raw) {
    const title = s.title.slice(0, 300); const artist = s.artist.slice(0, 300);
    if (!norm(title)) continue;
    const key = songKey(title, artist);
    if (seen.has(key)) continue;
    seen.add(key); songs.push({ title, artist, key });
  }
  return { songs, skipped, order: usedOrder, format, total: raw.length };
}
