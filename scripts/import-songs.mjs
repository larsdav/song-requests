#!/usr/bin/env node
// Import a song list into the D1 `songs` table.
//
// Accepts (auto-detected):
//   * Plain text, one song per line: "Title - Artist" or "Artist - Title" (also – or — as separator).
//     Order is auto-detected (the side whose values repeat more often is the artist), or force it
//     with --order=artist-title | --order=title-artist.
//   * CSV / TSV / semicolon-separated with a header row containing title + artist columns
//     (e.g. "Title,Artist,BPM,Key" or Lexicon/Rekordbox-style exports). Extra columns are ignored.
//
// Usage:
//   node scripts/import-songs.mjs <file> [--order=auto|artist-title|title-artist] [--replace]
//        [--source=serato] [--batch=5000] [--db=song-requests] [--apply] [--local]
//
//   Without --apply it only writes SQL batches to import-out/ and prints stats (dry run).
//   With --apply it runs each batch through `wrangler d1 execute <db> --remote --file=...`
//   (needs `wrangler login` or CLOUDFLARE_API_TOKEN in your environment; never commit tokens).
//   --replace wipes the existing library AND all requests/votes first (use before the event).

import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const opt = (name, def) => {
  const a = args.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return def;
  return a.includes('=') ? a.split('=').slice(1).join('=') : true;
};
if (!file) {
  console.error('Usage: node scripts/import-songs.mjs <file> [--order=auto|artist-title|title-artist] [--replace] [--source=serato] [--apply] [--local]');
  process.exit(1);
}
const ORDER = opt('order', 'auto');
const REPLACE = !!opt('replace', false);
const SOURCE = String(opt('source', 'serato'));
const BATCH = Number(opt('batch', 5000));
const DB = String(opt('db', 'song-requests'));
const APPLY = !!opt('apply', false);
const LOCAL = !!opt('local', false);

export const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/\b(feat|ft|featuring)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

let text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

// ---- CSV/TSV detection ----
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
function detectTable() {
  const head = lines[0] || '';
  for (const d of ['\t', ',', ';', '|']) {
    if (!head.includes(d)) continue;
    const cols = splitDelimited(head, d).map((c) => c.toLowerCase());
    const ti = cols.findIndex((c) => ['title', 'name', 'song', 'track', 'track title', 'song title'].includes(c));
    const ai = cols.findIndex((c) => ['artist', 'artists', 'artist name', 'performer'].includes(c));
    if (ti >= 0 && ai >= 0) return { d, ti, ai };
  }
  return null;
}

let songs = [];
let skipped = [];
const table = detectTable();
if (table) {
  console.log(`Detected delimited file with header (delimiter ${JSON.stringify(table.d)}).`);
  for (const line of lines.slice(1)) {
    const cols = splitDelimited(line, table.d);
    const title = clean(cols[table.ti]); const artist = clean(cols[table.ai]);
    if (title) songs.push({ title, artist }); else skipped.push(line);
  }
} else {
  const SEP = /\s+[-–—]\s+/;
  // Tab-separated without header: treat as two columns "left<TAB>right"
  const pairs = [];
  for (const line of lines) {
    let left, right;
    if (line.includes('\t')) {
      const p = line.split('\t').map(clean).filter(Boolean);
      [left, right] = [p[0], p[1]];
    } else {
      const m = line.match(SEP);
      if (m) {
        // keep both split candidates; resolve once order is known
        const first = line.indexOf(m[0]);
        const allSeps = [...line.matchAll(new RegExp(SEP, 'g'))];
        const last = allSeps[allSeps.length - 1];
        pairs.push({ line, firstSplit: [line.slice(0, first), line.slice(first + m[0].length)], lastSplit: [line.slice(0, last.index), line.slice(last.index + last[0].length)] });
        continue;
      }
    }
    if (left && right) pairs.push({ line, firstSplit: [left, right], lastSplit: [left, right] });
    else skipped.push(line);
  }
  let order = ORDER;
  if (order === 'auto') {
    // Artists repeat across a library far more than titles do.
    const count = (arr) => { const m = new Map(); for (const v of arr) m.set(norm(v), (m.get(norm(v)) || 0) + 1); return m; };
    const L = count(pairs.map((p) => p.firstSplit[0])); const R = count(pairs.map((p) => p.lastSplit[1]));
    const repeats = (m) => [...m.values()].reduce((s, n) => s + (n > 1 ? n : 0), 0);
    const featHits = (side) => pairs.filter((p) => /\b(feat\.?|ft\.?|featuring)\b|&| x /i.test(side === 'L' ? p.firstSplit[0] : p.lastSplit[1])).length;
    const scoreL = repeats(L) + featHits('L'); const scoreR = repeats(R) + featHits('R');
    order = scoreL > scoreR ? 'artist-title' : 'title-artist';
    console.log(`Auto-detected order: ${order} (artist-likeness left=${scoreL}, right=${scoreR}). Override with --order=... if wrong.`);
  }
  for (const p of pairs) {
    // Title may itself contain " - " (e.g. "Song - Radio Edit"): split so the extra dashes stay in the title.
    const [a, b] = order === 'artist-title' ? p.firstSplit : p.lastSplit;
    const title = clean(order === 'artist-title' ? b : a);
    const artist = clean(order === 'artist-title' ? a : b);
    if (title) songs.push({ title, artist }); else skipped.push(p.line);
  }
}

// ---- dedupe ----
const seen = new Set(); const unique = [];
for (const s of songs) {
  s.title = s.title.slice(0, 300); s.artist = s.artist.slice(0, 300);
  const key = norm(s.title) + '|' + norm(s.artist);
  if (!norm(s.title) || seen.has(key)) continue;
  seen.add(key); s.norm = key; unique.push(s);
}
console.log(`Parsed ${songs.length} songs, ${unique.length} unique, ${skipped.length} unparseable lines skipped.`);
if (skipped.length) console.log('  e.g. skipped:', skipped.slice(0, 5));
console.log('  sample:', unique.slice(0, 5).map((s) => `${s.title} — ${s.artist}`));

// ---- SQL batches ----
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const outDir = join(process.cwd(), 'import-out');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const files = [];
const pre = REPLACE ? 'DELETE FROM votes;\nDELETE FROM requests;\nDELETE FROM songs;\n' : '';
for (let i = 0, n = 0; i < unique.length; i += BATCH, n++) {
  const chunk = unique.slice(i, i + BATCH);
  let sql = n === 0 ? pre : '';
  // 100 rows per INSERT statement keeps each statement well under D1's limits
  for (let j = 0; j < chunk.length; j += 100) {
    sql += 'INSERT OR IGNORE INTO songs (title, artist, norm) VALUES\n' +
      chunk.slice(j, j + 100).map((s) => `(${q(s.title)}, ${q(s.artist)}, ${q(s.norm)})`).join(',\n') + ';\n';
  }
  const f = join(outDir, `batch-${String(n).padStart(3, '0')}.sql`);
  writeFileSync(f, sql); files.push(f);
}
const metaSql = `INSERT INTO meta (key, value) VALUES ('library_version', '${Date.now()}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n` +
  `INSERT INTO meta (key, value) VALUES ('library_source', ${q(SOURCE)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n`;
const mf = join(outDir, 'zz-meta.sql'); writeFileSync(mf, metaSql); files.push(mf);
console.log(`Wrote ${files.length} SQL file(s) to ${outDir}`);

if (APPLY) {
  for (const f of files) {
    console.log(`Applying ${f} ...`);
    execFileSync('npx', ['wrangler', 'd1', 'execute', DB, LOCAL ? '--local' : '--remote', `--file=${f}`, '--yes'], { stdio: 'inherit' });
  }
  console.log('Done. Guests get the new library on their next page load.');
} else {
  console.log(`Dry run. To load: node scripts/import-songs.mjs ${file} ${REPLACE ? '--replace ' : ''}--apply`);
}
