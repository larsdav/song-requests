#!/usr/bin/env node
// Replace the shared song library from a Lexicon "Quick Copy" text file, a CSV, or a converted .json.
// Same parser and API the DJ view's Library tab uses.
//
//   DJ_PASSWORD=... node scripts/import-songs.mjs <file> --url=https://<your-worker>.workers.dev [--order=auto|artist-title|title-artist] [--source=name] [--dry-run]
//
// The password is read only from the DJ_PASSWORD environment variable and is never printed.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseSongList } from '../public/lib/songs.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : def; };
const flag = (name) => args.includes(`--${name}`);
const file = args.find((a) => !a.startsWith('--'));
if (!file) { console.error('Usage: node scripts/import-songs.mjs <file> --url=<worker url> [--order=auto] [--source=name] [--dry-run]'); process.exit(1); }

// A .json file is the output of scripts/convert-library.mjs: [[title, artist, info], ...] (info = DJ-only
// "bpm|key|year|genre|seconds"). Anything else goes through the same text/CSV parser as the DJ view.
const parsed = file.endsWith('.json')
  ? (() => { const rows = JSON.parse(readFileSync(file, 'utf8')); return { songs: rows.map(([title, artist, info]) => ({ title, artist, info: info || '' })), total: rows.length, skipped: [], format: 'json', order: 'columns' }; })()
  : parseSongList(readFileSync(file, 'utf8'), { order: opt('order', 'auto') });
console.log(`Parsed ${parsed.songs.length} unique songs from ${parsed.total} rows (${parsed.format}, order ${parsed.order}); skipped ${parsed.skipped.length}.`);
parsed.songs.slice(0, 5).forEach((s) => console.log(`  ${s.title}  —  ${s.artist}`));
if (parsed.skipped.length) console.log('First skipped lines:', parsed.skipped.slice(0, 5));
if (flag('dry-run')) process.exit(0);
if (!parsed.songs.length) { console.error('Nothing to upload.'); process.exit(1); }

const base = (opt('url', process.env.SONG_REQUESTS_URL || '')).replace(/\/$/, '');
if (!base) { console.error('Pass --url=https://... or set SONG_REQUESTS_URL'); process.exit(1); }
if (!process.env.DJ_PASSWORD) { console.error('Set DJ_PASSWORD in the environment.'); process.exit(1); }

async function call(path, body, token) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${r.status} ${j.error || ''}`);
  return j;
}
const { token } = await call('/api/dj/login', { password: process.env.DJ_PASSWORD });
const { uploadId } = await call('/api/dj/library/begin', {}, token);
const rows = parsed.songs.map((s) => (s.info ? [s.title, s.artist, s.info] : [s.title, s.artist]));
const CHUNK = Number(opt('chunk', 250)); // same as the DJ view: keeps each request under the free plan's 10 ms CPU
for (let i = 0; i < rows.length; i += CHUNK) {
  await call('/api/dj/library/chunk', { uploadId, songs: rows.slice(i, i + CHUNK) }, token);
  process.stdout.write(`\r  uploaded ${Math.min(i + CHUNK, rows.length)}/${rows.length}`);
}
const res = await call('/api/dj/library/commit', { uploadId, source: opt('source', basename(file).replace(/\.[^.]+$/, '')) }, token);
console.log(`\nLibrary replaced: ${res.count} songs (version ${res.version}).`);
