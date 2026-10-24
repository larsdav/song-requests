// Shared song-list helpers (ES module). Used by the browser (DJ library upload),
// the Worker (server-side key computation), and scripts/import-songs.mjs (Node).

export const norm = (s) => { s = String(s ?? '').toLowerCase(); return (/^[\x00-\x7f]*$/.test(s) ? s : s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
  .replace(/&/g, ' and ').replace(/\b(feat|ft|featuring)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim(); };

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

// ---------- version grouping ----------
// DJ libraries hold many versions of one song ("Song (Radio Edit)", "Song - Extended Mix",
// "Song (DJ Intro Clean)", "Song [Remastered 2011]", "Song (feat. X)"). Guests should see ONE
// result and votes should land on ONE request, so every song also gets a group key:
//   groupKey = songKey(base title, primary artist)
// Base title: remove every bracketed tag ( ), [ ], { } and every trailing " - " suffix whose words
// are ALL generic version words (VERSION_WORDS below, numbers, BPM and Camelot keys), plus any tag
// or suffix that starts with feat./ft./featuring/with, plus an unbracketed "feat. X" tail.
// A tag with any other word survives, so remixes/edits credited to someone ("(David Guetta Remix)",
// "- Kaskade Club Mix"), "(Live)", "(Acoustic)", "(Taylor's Version)" stay separate songs.
// Primary artist: text before the first feat./ft./featuring/with/&/and/,/x/vs/+/(/; and a leading
// "The" is dropped, so "Pitbull feat. Ne-Yo", "Pitbull, Ne-Yo" and "Pitbull" all match.
const VERSION_WORDS = new Set(('radio edit edits edited extended ext xtended club original album single version ver mix mixes ' +
  'clean cln dirty drty explicit censored uncensored intro outro dj quick hit hits short long main full lp ' +
  'remaster remastered remasters re mastered master mono stereo acapella acappella cappella capella a instrumental inst ' +
  'bpm hype transition trans tv official audio video hd hq deluxe bonus track cut vocal super snip quickie mixshow to and no').split(' '));
const FEAT_START = /^(feat|ft|featuring|with)\b/i;
const ASCII = /^[\x00-\x7f]*$/;
const words = (s) => { s = String(s).toLowerCase(); if (!ASCII.test(s)) s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); return s.split(/[^a-z0-9]+/).filter(Boolean); };
const isVersionWord = (w) => VERSION_WORDS.has(w) || /^\d+$/.test(w) || /^\d+(bpm|s)$/.test(w) || /^\d{1,2}[ab]$/.test(w);
export function isVersionTag(tag) {
  const t = String(tag).trim();
  if (FEAT_START.test(t)) return true;
  const w = words(t);
  return w.length > 0 && w.every(isVersionWord);
}
// Title with version tags removed, original casing kept (used for display and for the group key).
const MAYBE_TAG = /[([{]|\s[-–—]\s|\b(feat|ft|featuring)\b|bpm/i;
export function baseTitle(title) {
  let t = clean(title);
  if (!MAYBE_TAG.test(t)) return t; // fast path: nothing to strip
  for (let i = 0; i < 12; i++) {
    const before = t;
    t = t.replace(/\s*[([{]([^()[\]{}]*)[)\]}]/g, (m, inner) => (isVersionTag(inner) ? '' : m));
    t = t.replace(/\s+[-–—]\s+([^-–—]+)$/, (m, tail) => (isVersionTag(tail) ? '' : m));
    t = t.replace(/\s+(feat\.?|ft\.?|featuring)\s+[^()[\]{}]*$/i, '');
    t = t.replace(/\s+\d{2,3}\s*bpm$/i, '');
    t = t.replace(/\s*[-–—]\s*$/, '').trim();
    if (t === before) break;
  }
  return t || clean(title);
}
export function primaryArtist(artist) {
  // "x" is a separator only in lowercase, so "Lil Nas X" stays whole.
  const a = clean(artist).split(/\s+(?:feat\.?|ft\.?|featuring|with|vs\.?|and)\s+|\s*[&,;+/(]\s*/i)[0]
    .split(/\s+x\s+/)[0];
  return norm(a).replace(/^the /, '');
}
export const groupKey = (title, artist, base) => songKey(base ?? baseTitle(title), primaryArtist(artist));
// Pick the version whose title/artist is shown for a group: fewest stripped characters, then
// alphabetical, so the choice is stable across uploads.
export function pickVersion(versions) {
  let best = null; let bestScore = Infinity;
  for (const v of versions) {
    const b = v.base || baseTitle(v.title); // stored "base" column saves the regex work on big libraries
    const score = (v.title.length - b.length) * 1000 + v.title.length + v.artist.length / 1000;
    if (score < bestScore || (score === bestScore && (v.title + v.artist) < (best.title + best.artist))) { best = v; bestScore = score; }
  }
  return best && { title: best.base || baseTitle(best.title), artist: best.artist };
}
// Collapse [{title, artist}] into groups: [{gkey, title, artist, versions}]
export function groupSongs(songs) {
  const m = new Map();
  for (const s of songs) {
    const g = s.gkey || groupKey(s.title, s.artist);
    if (!m.has(g)) m.set(g, []);
    m.get(g).push(s);
  }
  return [...m].map(([gkey, vs]) => ({ gkey, ...pickVersion(vs), versions: vs.length }));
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
 * Returns { songs: [{title, artist, key, gkey}], skipped: [lines], order, format, total }.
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
    seen.add(key); songs.push({ title, artist, key, gkey: groupKey(title, artist) });
  }
  return { songs, skipped, order: usedOrder, format, total: raw.length };
}

// /api/library payload -> [{key, title, artist, v}]. Format 'g3' rows are [title, artist, versions?]
// and leave the group key out (it was ~40% of the download): `key` is recomputed on first use with
// groupKey(title, artist), which matches the server's key for any version of the song.
class LibSong {
  constructor(title, artist, v) { this.title = title; this.artist = artist; this.v = v; this._k = ''; }
  get key() { return this._k || (this._k = groupKey(this.title, this.artist)); }
}
export function libSongs(payload) {
  const rows = (payload && payload.songs) || [];
  if (payload.format === 'g3') return rows.map((r) => new LibSong(r[0], r[1], r[2] || 1));
  return rows.map(([key, title, artist, v]) => ({ key, title, artist, v: v || 1 }));
}

// ---------- Round 4 shared helpers (Worker + browser) ----------
// Guest first name: required before requesting. Returns { name } or { error }. The server runs the
// same check, so a guest page that skips it still can't send a request without a name.
const NAME_JUNK = new Set(['asdf', 'asdfg', 'asdfgh', 'qwerty', 'qwer', 'xxx', 'none', 'null', 'undefined', 'anon', 'anonymous',
  'noname', 'no name', 'nobody', 'na', 'n a', 'test', 'name', 'first name', 'your name', 'idk', 'nope', 'dj']);
const NAME_BAD = /(fuck|shit|bitch|cunt|asshole|pussy|whore|slut|nigg|penis|vagina|porn)/i;
export const NAME_MAX = 30;
export function checkGuestName(raw) {
  const name = clean(raw).replace(/[<>"`\\{}[\]=]/g, '').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'Please enter your first name.' };
  if ([...name].length > NAME_MAX) return { error: `Please keep it under ${NAME_MAX} characters.` };
  if (!/\p{L}/u.test(name)) return { error: 'Please enter your first name (letters, please).' };
  if (/https?:|www\.|\.(com|net|org|io)\b|@/i.test(name)) return { error: 'Just your first name, please.' };
  const n = norm(name);
  if (/^(.)\1{2,}$/.test(n.replace(/ /g, '')) || NAME_JUNK.has(n) || NAME_BAD.test(n.replace(/ /g, ''))) return { error: 'Please enter your real first name.' };
  return { name };
}

// Track facts "bpm|key|year|genre|seconds" -> genre text ('' if none).
export const genreOf = (info) => String(info || '').split('|')[3] || '';
// A genre rule ("country") blocks every genre whose words contain the rule's words in order
// ("Country", "Contemporary Country"; "hip hop" blocks "Hip Hop/Rap"). Both sides normalized.
export const genreMatches = (ruleValue, genre) => { const g = norm(genre); return !!g && !!ruleValue && (' ' + g + ' ').includes(' ' + ruleValue + ' '); };
export const normGenre = (s) => norm(s).slice(0, 60);

// Couple's special moments, in the order they happen. `choice` = moment also asks yes / no / tell me more.
export const MOMENTS = [
  { id: 'prelude', label: 'Prelude', hint: 'Music while guests arrive: a style or a song' },
  { id: 'processional', label: 'Processional' },
  { id: 'honored_entrance', label: 'Bride / honored entrance' },
  { id: 'recessional', label: 'Recessional' },
  { id: 'party_entrance', label: 'Wedding party entrance' },
  { id: 'couple_entrance', label: "Couple's grand entrance" },
  { id: 'first_dance', label: 'First dance' },
  { id: 'father_daughter', label: 'Father / daughter dance' },
  { id: 'mother_son', label: 'Mother / son dance' },
  { id: 'anniversary', label: 'Anniversary dance' },
  { id: 'other_dance', label: 'Other special dance' },
  { id: 'grand_march', label: 'Grand march', choice: true },
  { id: 'cake', label: 'Cake cutting' },
  { id: 'bouquet', label: 'Bouquet toss' },
  { id: 'garter', label: 'Garter toss' },
  { id: 'last_song', label: 'Last song' },
];
export const MOMENT_CHOICES = { yes: 'Yes', no: 'No', more: 'Tell me more' };
// Guest requests setting chosen by the couple (the DJ can override it).
export const GUEST_REQUESTS = { free: 'Yes, freely', discretion: "Yes, DJ's discretion", off: 'No' };
