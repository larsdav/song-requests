// Shared song-list helpers (ES module). Used by the browser (DJ library upload),
// the Worker (server-side key computation), and scripts/import-songs.mjs (Node).

export const norm = (s) => { s = String(s ?? '').toLowerCase(); return (/^[\x00-\x7f]*$/.test(s) ? s : s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
  .replace(/&/g, ' and ').replace(/\b(feat|ft|featuring)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim(); };

// Text for search boxes: lower case, accents and "&" handled like norm, but apostrophes vanish instead of splitting
// a word ("dont", "don't" and "Don't" all find "Don't Stop Believin'"), and words like "feat" stay (so "little feat"
// finds Little Feat). For matching only; song keys keep using norm, so they never change.
export const searchText = (s) => { s = String(s ?? '').toLowerCase().replace(/['\u2018\u2019`\u00b4]/g, '');
  return (/^[\x00-\x7f]*$/.test(s) ? s : s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')).replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim(); };

// The guest search: songs whose title + artist contain every word of the query, best first (exact title, then a
// title or artist that starts with the query, then a title containing it; shorter titles first). Each song's
// cleaned title and artist are cached on it (nt, na) the first time.
export function rankSongs(songs, q) {
  const terms = searchText(q).split(' ').filter(Boolean);
  if (!terms.length) return [];
  const nq = terms.join(' ');
  const out = [];
  for (const s of songs) {
    if (s.nt === undefined) { s.nt = searchText(s.title); s.na = searchText(s.artist); }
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
  return out.map(([, s]) => s);
}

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
// Lead act of a credit: text before feat./ft./featuring/with/vs/x/(/; only, so a band name with "&", ",",
// "and", "+" or "/" in it stays whole ("Earth, Wind & Fire", "Simon & Garfunkel", "AC/DC").
export const leadCredit = (artist) => clean(artist).split(/\s+(?:feat\.?|ft\.?|featuring|with|vs\.?)\s+|\s*[(;]\s*/i)[0].split(/\s+x\s+/)[0].trim();
export const leadArtist = (artist) => norm(leadCredit(artist)).replace(/^the /, '');
// Artist Do Not Play rule. New rules store the typed name's lead act ("earth wind and fire") and match
// only that act; older rules stored the primary artist ("earth"), which still matches as before.
export const artistMatches = (ruleValue, artist) => !!ruleValue && (primaryArtist(artist) === ruleValue || leadArtist(artist) === ruleValue);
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
// Optional DJ-only track facts in a table, stored as info "bpm|key|year|genre|seconds".
const INFO_COLS = [['bpm', 'tempo'], ['key', 'musical key', 'initial key', 'camelot', 'key camelot'], ['year', 'release year'],
  ['genre', 'genres'], ['time', 'length', 'duration', 'track length'],
  ['location', 'path', 'file', 'file path', 'filepath', 'filename', 'file name', 'relative path', 'full path']];
const seconds = (v) => {
  const s = String(v || '').trim();
  if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) return String(s.split(':').reduce((t, p) => t * 60 + Math.floor(Number(p)), 0));
  const n = Number(s);
  return n > 0 ? String(Math.round(n > 36000 ? n / 1000 : n)) : ''; // plain seconds, or milliseconds
};
const infoField = (v) => clean(v).replace(/\|/g, '/').slice(0, 30);
// The file's location (6th field, only when known) lets playlist exports point DJ software at the real file.
export const pathField = (v) => String(v ?? '').replace(/[\u0000-\u001f|]/g, '').trim().slice(0, 400);
export function makeInfo(bpm, key, year, genre, time, path) {
  const b = Number(String(bpm || '').replace(',', '.'));
  let info = [b > 0 ? String(Math.round(b * 10) / 10) : '', infoField(key), /^\d{4}$/.test(String(year || '').trim()) ? String(year).trim() : '', infoField(genre), seconds(time)].join('|');
  const loc = pathField(path);
  if (loc) info += '|' + loc;
  return info === '||||' ? '' : info;
}
// Track facts "bpm|key|year|genre|seconds|path" -> file location ('' if none).
export const pathOf = (info) => String(info || '').split('|').slice(5).join('|');
export const secondsOf = (info) => Number(String(info || '').split('|')[4]) || 0;

// Explicit versions: a version tag (in brackets, or after " - ") saying Dirty / Explicit / Uncensored.
// "Dirty Diana" or "Dirty Dancing" are titles, not tags, so they don't count.
const EXPLICIT_TAG = /[([{][^)\]}]*\b(dirty|explicit|uncensored|nsfw)\b|\s[-–—]\s.*\b(dirty|explicit|uncensored)\b/i;
export const isExplicitVersion = (title) => EXPLICIT_TAG.test(String(title || ''));
// A song is hidden on a clean-only night when every version the DJ has is explicit (no clean or plain version).
export const explicitOnly = (versions) => !!versions.length && versions.every((v) => isExplicitVersion(v.title));

/**
 * Parse a song list. Accepts:
 *  - one song per line: "Title - Artist" or "Artist - Title" (-, – or — separators; order auto-detected)
 *  - two tab-separated columns without a header
 *  - CSV/TSV/semicolon/pipe with a header containing title + artist columns
 * Returns { songs: [{title, artist, key, gkey}], skipped: [lines], order, format, total }.
 */
export function parseSongList(text, { order = 'auto' } = {}) {
  text = String(text).replace(/^\uFEFF/, '');
  // scripts/convert-library.mjs output: [[title, artist, info], ...]
  if (/^\s*\[\s*\[/.test(text)) {
    let rows = null; try { rows = JSON.parse(text); } catch {}
    if (Array.isArray(rows)) return dedupe(rows.filter(Array.isArray).map(([title, artist, info]) => ({ title: clean(title), artist: clean(artist), info: typeof info === 'string' ? info : '' })), [], 'columns', 'json');
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const raw = []; const skipped = [];
  let format = 'lines'; let usedOrder = order;

  let table = null;
  const head = lines[0] || '';
  for (const d of ['\t', ',', ';', '|']) {
    if (!head.includes(d)) continue;
    const cols = splitDelimited(head, d).map((c) => c.toLowerCase());
    const ti = cols.findIndex((c) => TITLE_COLS.includes(c));
    const ai = cols.findIndex((c) => ARTIST_COLS.includes(c));
    if (ti >= 0 && ai >= 0) { table = { d, ti, ai, ii: INFO_COLS.map((names) => cols.findIndex((c) => names.includes(norm(c)))) }; break; }
  }

  if (table) {
    format = 'table'; usedOrder = 'columns';
    for (const line of lines.slice(1)) {
      const cols = splitDelimited(line, table.d);
      const title = clean(cols[table.ti]); const artist = clean(cols[table.ai]);
      const info = makeInfo(...table.ii.map((i) => (i >= 0 ? cols[i] : '')));
      if (title) raw.push({ title, artist, info }); else skipped.push(line);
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

  return dedupe(raw, skipped, usedOrder, format);
}
function dedupe(raw, skipped, order, format) {
  const seen = new Set(); const songs = [];
  for (const s of raw) {
    const title = s.title.slice(0, 300); const artist = s.artist.slice(0, 300);
    if (!norm(title)) continue;
    const key = songKey(title, artist);
    if (seen.has(key)) continue;
    seen.add(key); songs.push({ title, artist, key, gkey: groupKey(title, artist), info: s.info || '' });
  }
  return { songs, skipped, order, format, total: raw.length };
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
// Checked per word: a word that starts or ends with a swear, or is one of a few whole words. Matching
// inside words rejected real names ("Ashita", "Siriporn", "Pornthip").
const NAME_BAD = /^(fuck|shit|bitch|cunt|asshole|pussy|whore|slut|nigg)|(fuck|shit|bitch|cunt|asshole|pussy|whore|slut)$|^(penis|vagina|porn|porno)$/;
const badName = (n) => n.split(' ').some((w) => NAME_BAD.test(w)) || (/^(\S )+\S$/.test(n) && NAME_BAD.test(n.replace(/ /g, ''))); // "f u c k"
export const NAME_MAX = 30;
export function checkGuestName(raw) {
  const name = clean(raw).replace(/[<>"`\\{}[\]=]/g, '').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'Please enter your first name.' };
  if ([...name].length > NAME_MAX) return { error: `Please keep it under ${NAME_MAX} characters.` };
  if (!/\p{L}/u.test(name)) return { error: 'Please enter your first name (letters, please).' };
  if (/https?:|www\.|\.(com|net|org|io)\b|@/i.test(name)) return { error: 'Just your first name, please.' };
  const n = norm(name);
  if (/^(.)\1{2,}$/.test(n.replace(/ /g, '')) || NAME_JUNK.has(n) || badName(n)) return { error: 'Please enter your real first name.' };
  return { name };
}

// Notes to the DJ (and songs typed for "ask the DJ"): song titles and party talk can swear, so only slurs,
// sexual insults and links are refused. Checked word by word, so "Scunthorpe"-style words pass.
const NOTE_BAD = /^(nigg\w*|fags?|faggots?|retards?|retarded|kikes?|spics?|chinks?|trann(y|ies)|cunts?|whores?|sluts?|kys)$/; // whole words ("spicy" is fine)
export function checkNote(raw) {
  const note = clean(raw);
  if (!note) return { note: '' };
  if (/https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|ly|gg)\b/i.test(note)) return { error: 'Please leave links out of notes.' };
  const n = norm(note);
  if (n.split(' ').some((w) => NOTE_BAD.test(w)) || /\bkill (your ?self|urself)\b/.test(n)) return { error: 'Please keep it friendly. The DJ sees every note.' };
  return { note };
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

// ---------- Genre groups (Do Not Play "bucket" rules) ----------
// DJ-pool genre tags are messy (349 distinct tags in the current library). These 20 groups let a couple
// or DJ block e.g. all of "Hip-Hop & Rap" at once. Each group lists the raw tags it covers, as they
// appear in the library; lookups use normGenre(), so case and punctuation don't matter. A tag that is
// in no group (and not in GENRE_UNBUCKETED) can still be blocked on its own as a specific genre.
// Built from the distinct tags in the DJ's library; test/buckets.test.mjs keeps it free of duplicates.
export const GENRE_BUCKETS = [
  { name: 'Pop', genres: ['Pop', 'Pop (Charts)', 'MAINSTREAM RADIO', 'Top 40', 'General Pop', 'Pop/Rock', 'Pop Vocals', 'Vocal Pop',
    'Adult Contemporary', 'Power Pop', 'Dance Pop', 'Pop Dance', 'Indie Pop', 'Rhythm Top 40', 'Hot AC Rhythm Top 40', 'Dance Rhythm Top 40',
    'A Cappella', 'A Capella', 'Instrumental Pop'] },
  { name: 'Rock', genres: ['Rock', 'General Rock', 'Rock/Pop', 'Soft Rock', 'Classic Rock', 'Clsc. Rock', 'Hard Rock', 'Rock & Roll', 'RocknRoll',
    'Southern Rock', 'Slow Rock', 'Progressive Rock', 'Arena Rock', 'Rock Guitarists', 'Roots Rock', 'Jam Bands', 'Pop/Hair Metal'] },
  { name: 'Country', genres: ['Country', 'Country & Folk', 'General Country', 'Traditional Country', 'COUNTRY SLOW', 'Country and Western',
    'Contemporary Country', 'Bluegrass', '2 Step', 'Two Step', 'Two Step (slow)', 'Two Step (fast)', '2 Step/Fast', '2 Step/Slow', '2 Step/Line',
    '2 Step/Polka', 'Double Two', 'Tush Push'] },
  { name: 'Jazz, Swing & Standards', genres: ['Jazz', 'General Jazz', 'Swing', 'Big Band', 'Vocal', 'Bop', 'Vocal Jazz', 'Jazz Vocals', 'Latin Jazz',
    'Social Smooth Jazz', 'Social Jazz', 'Social Rat Pack', 'Standards', 'Michael Buble', 'Broadway & Vocalists', 'East Coast Swing'] },
  { name: 'Alternative & Punk', genres: ['Alternative', 'Alternative & Punk', 'Alternative Rock', 'Modern Rock', 'Ambient Alternative', 'General Alternative',
    'Indie Rock', 'Indie', 'AlternRock', 'Alt. Rock', 'Alt. Rock; AlternRock', 'Adult Alternative', 'AAA Alternative', 'Active Rock Alternative',
    'Punk', 'Punk Rock', 'Pop-Punk', 'Punk Rock; Drum Solo', 'New Wave', 'Industrial', 'Gothic', 'Noise', 'Avant-Garde'] },
  { name: 'Dance & Electronic', genres: ['Dance', 'Electronic', 'Electronica/Dance', 'Electronica', 'Electronica & Dance', 'Dance & DJ', 'Dance & Electronic',
    'Dance & House', 'Disco', 'Club', 'Club Dance', 'Rhythm Club', 'Med Dance', 'General Dance', 'General Electronic', 'Fast/Dance', 'Ultimix',
    'Techno', 'Euro-Techno', 'House', 'AFRO-HOUSE', 'Trance', "Jungle/Drum'n'bass", 'Breakbeat', 'Booty Bass', 'Booty Bass; Primus', 'Bass',
    'MOOMBAHTON', 'Twerk', 'mashup', 'Jump Smokers', 'Girl Talk', 'Freestyle', 'Freestyle Duet', 'Exercise', 'Fitness & Workout'] },
  { name: 'R&B, Soul & Funk', genres: ['R&B', 'R&B/Soul', 'Soul And R&B', 'General R&B', 'Soul', 'RnB', 'R&B/MixTape', 'Urban Contemporary', 'Funk',
    'Pop Funk', 'Motown', 'Rock Soul'] },
  { name: 'Hip-Hop & Rap', genres: ['Hip Hop/Rap', 'Hip Hop', 'Rap & Hip-Hop', 'Rap', 'Rap/R&B', 'R&B/Hip Hop', 'PROMO ONLY--Urban Radio', 'Hip Hop Remixes',
    'Old School Hip Hop', 'AFRICAN HIP-HOP', 'Rap/Club', 'Gangsta', 'East Coast'] },
  { name: 'Soundtracks & Broadway', genres: ['Soundtrack', 'Soundtracks', 'TV Soundtrack', 'Film Soundtrack', 'Bandas Sonoras', 'Hollywood', 'Theme',
    'Disney', 'Musical', 'Musicals', 'Musicals/Broadway', 'Cabaret'] },
  { name: 'Folk, Blues & Singer-Songwriter', genres: ['Singer/Songwriter', 'Contemporary Singer/Songwriter', 'Social Singer/Songwriter', 'Folk', 'General Folk',
    'Folk-Rock', 'Alternative Folk', 'Pop Folk', 'Acoustic', 'Traditional', 'Blues', 'General Blues', 'Blues/R&B', 'Zydeco'] },
  { name: 'Latin', genres: ['Latin', 'Latino', 'Latin Music', 'iTunes Latino', 'Latin Pop', 'Pop Latino', 'Latin Urban', 'Urbano latino', 'Reggaeton',
    'Reggaeton y Hip-Hop', 'Salsa', 'Salsa y Tropical', 'Pop Salsa', 'Tropical', 'Merengue', 'Mambo', 'Afro-Cuban', 'Regional Mexicano', 'Raíces',
    'Alternativo & Rock Latino', 'Balada', 'Columbian', 'Ballenato', 'Folklore', 'Spain', 'Tango', 'Club; Tango', 'Milonga', 'Brazilian', 'MPB',
    'Samba', 'Axé', 'Sertanejo', 'carnaval'] },
  { name: 'Classical & Instrumental', genres: ['Classical', 'General Classical', 'Classical Crossover', 'Opera', 'Opera & Vocal', 'Instrumental',
    'Social Instrumental Classical', 'Social Instrumental Piano', 'Social Instrumental Acoustic', 'Powerful Exhilarating Piano Mu'] },
  { name: 'Easy Listening & Lounge', genres: ['Easy Listening', 'General Easy Listening', 'Cocktail', 'Dinner', 'Mood Music', 'Smooth',
    'Social Acid Lounge', 'Margarita Social', 'New Age', 'General New Age', 'Meditative', 'Ambient', 'Lo Fi'] },
  { name: 'World & International', genres: ['World', 'International', 'Ethnic', 'Bollywood', 'Telugu', 'Indian Pop', 'Indian Classical', 'Arabic',
    'Jewish', 'Russian', 'Italian', 'French Pop', 'Chanson', 'Japan', 'Hmong Songs', 'Celtic', 'Contemporary Celtic', 'Polka', 'Polkas/Waltz'] },
  { name: 'Oldies & Decades', genres: ['Oldies', "60's Rock/Pop", "60's Pop/Rock", "70's", "70's/80's", "80's", "80's Dance", '80/90s', '80s Retro',
    "90's", 'Rock 1978', '1979', 'Old School', 'British Invasion', 'Beach', 'Beach Music'] },
  { name: 'Christian & Gospel', genres: ['Christian & Gospel', 'Gospel & Religious', 'Gospel', 'Religious', 'Inspirational', 'Christian',
    'Contemporary Christian', 'Christian Pop', 'Christian Rock'] },
  { name: 'Kids, Novelty & Party', genres: ["Children's", "Children's Music", 'Childrens Song', 'Comedic Music', 'Comedy', 'Party Dance', 'Party Song',
    'Fight Songs', 'Sports', 'National Anthem', 'Karaoke', 'Sound Clip'] },
  { name: 'Reggae & Caribbean', genres: ['Reggae', 'General Reggae', 'Roots Reggae', 'Dancehall', 'Dancehall Reggae', 'Caribbean', 'Soca', 'Ska'] },
  { name: 'Christmas & Holiday', genres: ['Holiday', 'General Holiday', 'Christmas', 'X-mas'] },
  { name: 'Metal', genres: ['Metal', 'Heavy Metal', 'Heavy', 'Hard Rock & Metal'] },
];
// Tags deliberately left out of every group: moods, tempos and dance styles that cut across genres,
// catch-alls, and junk. They can still be blocked one by one under "More specific genres".
export const GENRE_UNBUCKETED = ['Slow', 'Med. Slow', 'Medium Slow', 'Ballad', 'Power Ballad', 'Upbeat Ballad', 'Anniversary/Ballad', 'Love Songs',
  'Ballroom', 'Cha Cha', 'Cha Cha (slow)', 'Cha Cha (Fast)', 'Waltz', 'One Step', 'West Coast Swing', 'Events', 'Wedding', 'Wedding Music',
  'Trisha Wedding', 'GOODBYE SONG', 'Vacation', 'Cover', 'Spoken Word', 'Podcast', 'Other', 'Miscellaneous', 'Misc', 'Unclassifiable',
  'General Unclassifiable', 'Various', 'Music', 'default', 'yes', 'OK', 'Social 89.3 Current', '˙·٠•●Ali Media Center●•٠·˙', 'ÿþB'];
const BUCKET_BY_GENRE = new Map();
for (const b of GENRE_BUCKETS) for (const g of b.genres) { const k = normGenre(g); if (k && !BUCKET_BY_GENRE.has(k)) BUCKET_BY_GENRE.set(k, b.name); }
// Rule value for a group ("hip hop and rap"), and the group a raw tag belongs to ('' if none).
export const bucketValue = (name) => normGenre(name);
export const bucketOf = (genre) => BUCKET_BY_GENRE.get(normGenre(genre)) || '';
export const bucketByValue = (value) => GENRE_BUCKETS.find((b) => bucketValue(b.name) === value) || null;

// Couple's timeline extras: their own timeline items (e.g. Dinner, Toasts) and the introductions list.
export const PLAN_LIMITS = { custom: 12, customLabel: 40, intros: 40, introWho: 120, introRole: 60, introSay: 120 };
