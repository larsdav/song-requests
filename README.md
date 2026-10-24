# Song Requests 🎶

A one-night wedding DJ song request app. Guests scan a QR code on their table, search **the DJ's own library**, request a song or upvote one that's already been requested, and can tip the DJ on Venmo. The DJ watches a live, password-protected queue and marks songs **Played** / **Skip** / **Undo**.

Runs entirely on Cloudflare's free tier: one **Worker** (serves the pages + API) and one **D1** database.

| Page | URL | What it does |
|---|---|---|
| Guest | `/` | Instant search over the library, request, upvote, Venmo tip button |
| DJ booth | `/dj` | Password login, live queue (polls every 5 s) sorted by votes then time, Queue/Done tabs, Played/Skip/Undo, pause-requests toggle |
| Table card | `/card` | Printable QR card: 4 per US Letter page or a single 5×7 (`/card?layout=one`). `?url=` overrides the QR target |

## How it works

- **No logins for guests.** Each phone gets a random device id in `localStorage`. The `votes` table has a primary key on `(song_id, device)`, so one vote per song per device is enforced by the database. Requesting an already-requested song counts as an upvote.
- **Spam limits:** max 8 requests/votes per device per minute and 40 per IP per minute (one whole table on venue wifi). Requests can be paused from the DJ booth.
- **Played/skipped songs disappear** from the guest list, and guests can't re-request them (the DJ can hit Undo).
- **DJ auth:** the password lives only in the Worker secret `DJ_PASSWORD`. Login returns an HMAC token derived from it (changing the secret logs every device out). If the secret isn't set, `/dj` refuses all access (HTTP 503).
- **Search is client-side.** `/api/library` returns the whole library as one compact JSON (35k songs ≈ 1.5 MB raw, ~400 KB gzipped), cached at the edge and revalidated by ETag. The phone filters it in memory on every keystroke (a few ms for 35k rows). Why not search in D1? Instant search fires a query per keystroke, and a `LIKE '%…%'` scan of 35k rows on each one would burn through D1's free 5M-rows-read/day in about 150 searches. This way the database is read only once per library version per edge location.
- **Static files are inlined into the Worker** by `scripts/build.mjs` (runs automatically on `wrangler deploy`/`wrangler dev`), so the whole app is a single script. The QR code is generated in the browser with the vendored [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), so it doesn't depend on any outside service.

## Loading your real Serato library

The repo ships with **SAMPLE data** (`data/sample-songs.txt`, ~220 popular wedding songs) so the app works before the real library is ready. Guests and the DJ booth show a "Sample library" banner until a real import replaces it.

1. Export from Serato via Lexicon DJ: Sync → Import from Serato → select all tracks → new playlist → right-click → Share → **Quick Copy**. Paste it into a text file, e.g. `library.txt`.
2. Dry run (parses, dedupes, and writes SQL batches to `import-out/` without touching the database):
   ```sh
   node scripts/import-songs.mjs library.txt --replace
   ```
   Check the printed "Auto-detected order" and sample lines.
3. Load it (replaces the sample library **and clears all requests/votes**):
   ```sh
   node scripts/import-songs.mjs library.txt --replace --apply
   ```

Accepted formats:
- One song per line, `Artist - Title` **or** `Title - Artist` (`-`, `–`, `—` all work). The order is auto-detected because artist names repeat across a library and titles don't. Force it with `--order=artist-title` or `--order=title-artist`. Extra dashes stay in the title (`Queen - Somebody to Love - 2011 Remaster`).
- Two tab-separated columns with no header.
- CSV/TSV/semicolon files with a header containing a title column (`Title`/`Name`/`Song`/`Track`) and an `Artist` column. Other columns are ignored.

Lines starting with `#` are ignored. Duplicates (case, accent, punctuation, and "feat." insensitive) are dropped. Rows go in 5,000 per batch file and 100 per INSERT statement. `--source=name` sets the label (anything except `sample` hides the banner).

## Setup / deploy from scratch

Needs Node 18+ and a Cloudflare account (the free plan is enough).

```sh
npm install
npx wrangler login                       # or export CLOUDFLARE_API_TOKEN=... (never commit it)
npx wrangler d1 create song-requests     # put the returned database_id into wrangler.toml
npm run db:init                          # creates the tables (schema.sql)
npm run seed:sample                      # optional: sample songs
npx wrangler secret put DJ_PASSWORD      # prompts for the DJ password
npm run deploy                           # builds + deploys to https://song-requests.<subdomain>.workers.dev
```

Local dev: put `DJ_PASSWORD=something` in `.dev.vars` (gitignored), run `npx wrangler d1 execute song-requests --local --file=schema.sql`, then `npm run dev`.

### Reset before the event
```sh
npx wrangler d1 execute song-requests --remote --command "DELETE FROM votes; DELETE FROM requests;"
```

## Files
```
src/worker.js            Worker: API + page serving
public/                  index.html, guest.js, dj.html, dj.js, card.html, app.css, vendor/qrcode.js
schema.sql               D1 schema
scripts/build.mjs        inlines public/ into src/assets.gen.js (generated, gitignored)
scripts/import-songs.mjs library importer
data/sample-songs.txt    SAMPLE library
```

## Known limits
- The Venmo link (`venmo.com/u/thedavidlarsen`) opens the profile; Venmo links can't prefill an amount.
- Device ids live in the browser, so clearing site data or using another browser gives a new vote. The per-IP limit keeps abuse small, and that's fine for one wedding.
- Live updates use polling (guests every 8 s, DJ every 5 s), not websockets.
