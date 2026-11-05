#!/usr/bin/env node
// Turn a library export (JSON array of track objects, e.g. dumped from the cleanup spreadsheet's
// "Tracks" sheet) into the importer's JSON format: [[title, artist, info], ...].
//   node scripts/convert-library.mjs tracks.json out.json [--report=report.json]
// info = "bpm|key|year|genre|seconds[|file location]" (DJ view only; never sent to guests).
// Messy-row rules are documented in README → "Converting a messy library".
import { readFileSync, writeFileSync } from 'node:fs';
import { clean, norm, songKey, groupKey, primaryArtist, pathField } from '../public/lib/songs.js';

const [inFile, outFile] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const reportFile = (process.argv.find((a) => a.startsWith('--report=')) || '').slice(9);
if (!inFile || !outFile) { console.error('usage: convert-library.mjs tracks.json out.json [--report=r.json]'); process.exit(1); }
const tracks = JSON.parse(readFileSync(inFile, 'utf8'));
const s = (v) => (v === null || v === undefined || v === 'None' ? '' : String(v));

const GENERIC = /^(\d+[\s._-]*)?(audio track|track\s*\d*|untitled|unknown|piste\s*\d+)$/i;
const URL_TITLE = /^(https?:\/\/|www\.)\S*\.(com|net|org)\b/i;
const SITE_ARTIST = /(https?:\/\/|www\.|\.com\b|\.net\b|\.org\b|downloaded from|::)/i;
const STANDUP = new Set(['george carlin', 'denis leary', 'dennis leary']);
const SITE_JUNK = [/\s*\[[^\]]*\.(net|com|org)[^\]]*\]/gi, /\s*\bmp3\.com\/\S+/gi, /\s+l\s+(منتديات\s+)?النيل الازرق\s*$/u, /\s*::\s*/g];
// Truncated artists spotted by hand in this library (title|artist -> [title, artist]).
const FIXUPS = { 'the next episode|dr': ['The Next Episode', 'Dr. Dre'], 'lose yourself/eminem|va': ['Lose Yourself', 'Eminem'] };
const fixTitle = (t) => {
  for (const re of SITE_JUNK) t = t.replace(re, (m) => (m.includes('::') ? ' ' : ''));
  t = t.replace(/\s+(fea|feat|featuring)\.?$/i, '');               // truncated "(… Remix Fea"
  t = t.replace(/^"([^"]+)"/, '$1');
  if ((t.match(/\(/g) || []).length > (t.match(/\)/g) || []).length) t += ')';
  return clean(t);
};

// Pass 1: artists we trust (rows with a real artist) for orienting "A - B" titles.
const missingArtist = (r) => {
  const t = s(r.title).trim(), a = s(r.artist).trim();
  return !a || /placeholder|missing artist|artist was a website/.test(s(r.needs_review)) || SITE_ARTIST.test(a) || t.startsWith('- ') || t === a;
};
const known = new Map();
for (const r of tracks) if (!missingArtist(r)) { const k = primaryArtist(s(r.primary_artist) || s(r.artist)); if (k) known.set(k, (known.get(k) || 0) + 1); }
// Repetition among the messy rows themselves ("Hakim", "Quad City DJ's" appear many times).
const splitDash = (t) => t.replace(/^[-–—\s]+/, '').split(/\s+[-–—]\s+/).map((x) => x.trim()).filter((x) => x && !/^\d+$/.test(x));
const rep = new Map();
for (const r of tracks) if (missingArtist(r)) for (const p of splitDash(s(r.title))) { const k = primaryArtist(p); rep.set(k, (rep.get(k) || 0) + 1); }

const drops = {}; const drop = (why) => { drops[why] = (drops[why] || 0) + 1; };
const fixes = {}; const fix = (why) => { fixes[why] = (fixes[why] || 0) + 1; };
const out = new Map(); let dupFiles = 0; const examples = [];
for (const r of tracks) {
  let title = clean(s(r.title));
  const dur = Number(s(r.duration_sec)) || 0;
  if (!title) { drop('empty title'); continue; }
  if (/generic title/.test(s(r.needs_review)) || GENERIC.test(title)) { drop("generic title ('Track 3', 'Audio Track')"); continue; }
  if (URL_TITLE.test(title)) { drop('website address as title'); continue; }
  if (s(r.genre) === 'Comedy' && STANDUP.has(norm(s(r.artist)))) { drop('stand-up comedy (not a song)'); continue; }
  if (dur > 1200 && /\bmix\b/i.test(title)) { drop('continuous DJ mix (20+ min)'); continue; }
  let artist;
  if (missingArtist(r)) {
    const parts = splitDash(title);
    if (parts.length > 2 && /^booty$/i.test(parts[0])) parts.shift();
    const VERSION = /^(karaoke|instrumental|remix|radio edit|extended( mix)?|live|acapella|clean|dirty)$/i;
    const FEAT = /\b(feat\.?|ft\.|featuring)\s/i;
    const TITLEISH = /\((.*\b(remix|mix|cover|instrumental|enstrümantal|klip|edit|version|radio))\)\s*$/i;
    if (parts.length === 2 && (VERSION.test(parts[1]) || /^(feat\.?|ft\.|featuring)\s/i.test(parts[1]))) {
      title = VERSION.test(parts[1]) ? `${parts[0]} (${parts[1]})` : `${parts[0]} (${parts[1].replace(/^(feat\.?|ft\.|featuring)\s*/i, 'feat. ')})`; artist = ''; fix('placeholder/unknown artist left blank');
    } else if (parts.length >= 2) {
      const a = parts[0], z = parts[parts.length - 1];
      const ka = primaryArtist(a), kz = primaryArtist(z);
      const ca = known.get(ka) || 0, cz = known.get(kz) || 0, ra = rep.get(ka) || 0, rz = rep.get(kz) || 0;
      let artistFirst;
      if (FEAT.test(a) !== FEAT.test(z)) artistFirst = FEAT.test(a);          // "feat." marks the artist side
      else if (TITLEISH.test(a) !== TITLEISH.test(z)) artistFirst = TITLEISH.test(z); // "(… Remix)" marks the title side
      else if (ca !== cz) artistFirst = ca > cz;                              // side that is a known artist (more tracks)
      else if (Math.max(ra, rz) >= 3 && ra !== rz) artistFirst = ra > rz;                              // side repeated across messy rows
      else artistFirst = !s(r.relative_path).startsWith('Unknown Artist/');   // that folder is "Title - Artist"
      if (artistFirst) { artist = a; title = parts.slice(1).join(' - '); } else { title = parts.slice(0, -1).join(' - '); artist = z; }
      fix('artist split out of "Artist - Title" text');
      examples.push([s(r.title), s(r.artist), title, artist, ca, cz, ra, rz]);
    } else { title = parts[0] || title; artist = ''; fix('placeholder/unknown artist left blank'); }
  } else artist = s(r.primary_artist) || s(r.artist);
  const t2 = fixTitle(title); if (t2 !== title) fix('website/truncation junk removed from title'); title = t2;
  artist = fixTitle(artist);
  if (!title) { drop('empty title'); continue; }
  const bpm = Number(s(r.bpm)) ? String(Math.round(Number(s(r.bpm)))) : '';
  let info = [bpm, s(r.musical_key), s(r.year).slice(0, 4), clean(s(r.genre)).slice(0, 30), dur ? String(Math.round(dur)) : ''].join('|');
  const loc = pathField(s(r.location) || s(r.full_path) || s(r.path) || s(r.relative_path)); // lets playlist exports find the file
  if (loc) info += '|' + loc;
  const fx = FIXUPS[`${norm(title)}|${norm(artist)}`]; if (fx) { [title, artist] = fx; fix('hand-fixed truncated artist'); }
  const key = songKey(title, artist);
  if (out.has(key)) { dupFiles++; continue; }
  out.set(key, [title.slice(0, 300), artist.slice(0, 300), info]);
}
// Final pass: un-swap rows whose "title" is a well-known artist and whose "artist" is a known title
// that is never an artist (e.g. "Debussy" / "Clair de lune"), plus four hand-checked rows.
const SWAPS = new Set(['bachelors of science|song for lovers', 'nfl fox|football theme', 'mr c|cha cha slide', 'debussy|prelude la fille aux cheveux de lin']);
const nk = (x) => norm(x).replace(/[^a-z0-9]/g, '');
const titleN = new Map(), artistN = new Map();
for (const [t, a] of out.values()) { titleN.set(nk(t), (titleN.get(nk(t)) || 0) + 1); artistN.set(nk(a), (artistN.get(nk(a)) || 0) + 1); }
for (const [k, row] of [...out.entries()]) {
  const [t, a, info] = row;
  const auto = a && (artistN.get(nk(t)) || 0) >= 2 && (titleN.get(nk(a)) || 0) >= 1 && (artistN.get(nk(a)) || 0) <= 1;
  if (!auto && !SWAPS.has(`${norm(t)}|${norm(a)}`)) continue;
  out.delete(k); fix('swapped title/artist corrected');
  const k2 = songKey(a, t);
  if (out.has(k2)) dupFiles++; else out.set(k2, [a, t, info]);
}
const rows = [...out.values()];
const groups = new Set(rows.map(([t, a]) => groupKey(t, a)));
writeFileSync(outFile, JSON.stringify(rows));
const report = { input: tracks.length, dropped: drops, droppedTotal: Object.values(drops).reduce((a, b) => a + b, 0), fixed: fixes,
  duplicateFilesMerged: dupFiles, songs: rows.length, grouped: groups.size, examples };
if (reportFile) writeFileSync(reportFile, JSON.stringify(report, null, 1));
console.log(JSON.stringify({ ...report, examples: undefined }, null, 1));
