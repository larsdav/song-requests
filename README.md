# Song Requests 🎶

A reusable wedding/party DJ song request app. Guests scan a QR code on their table, search **the DJ's own library**, request a song (with an optional note) or upvote one that's already requested, and can tip the DJ on Venmo. The DJ runs any number of **events** from one password-protected booth: live queue, Played / Skip / Undo, per-event Do Not Play list, CSV export, and one shared library upload.

Runs entirely on Cloudflare's **free tier**: one Worker (pages + API) and one D1 database.

| Page | URL | What it does |
|---|---|---|
| Root | `/` | Redirects to the active event (soonest non-archived event dated yesterday or later), else a "no event running" page |
| Guest | `/e/<slug>` | Event name/date/theme color, instant search over the library minus that event's Do Not Play list, request with optional 120-char note, upvote, Venmo tip pill + a tip card after a request (at most once per 5 min) |
| Table card | `/e/<slug>/card` (or `/card?event=<slug>`) | Printable QR cards with couple names and date: 4 per US Letter, or `?layout=one` for a 5×7. `/card` alone uses the active event |
| DJ booth | `/dj` | Login, event switcher (defaults to the soonest upcoming event), tabs: **Queue / Done / Do Not Play / Events / Library**. Dark mode by default (toggle saved), 56px action buttons, sound + vibration on new requests, guest notes, pause, CSV export |

## How it works

- **Events** (`events` table): name, date, optional theme color, `active`/`archived`, paused. Archiving stops new requests but keeps everything viewable. Changing an event's link name breaks QR cards already printed for it.
- **Requests and votes are per event.** Primary keys `(event_id, song_key)` and `(event_id, song_key, device)` enforce one vote per song per phone. Requesting an already-requested song counts as an upvote. Notes are stored on the vote, stripped of `<>`/control characters, capped at 120 chars, escaped when shown, and only visible to the DJ (and in the CSV).
- **Do Not Play is per event.** Blocked songs are hidden from that event's guest search and rejected by the server (HTTP 403). Blocking a song that's already queued marks it skipped.
- **One shared library.** Every song has a stable key (hash of normalized title + artist), so requests and Do Not Play entries survive re-uploads. `/api/library` returns the whole library as one JSON, cached at the edge per version with an ETag. Phones search it in memory, so D1 isn't hit per keystroke.
- **Guest polling is cheap.** Each event's guest payload (event info, Do Not Play keys, queue) is edge-cached for 4 s and purged on every vote or DJ change.
- **Spam limits:** 8 requests per device per minute and 40 per IP per minute. Requests can be paused per event.
- **DJ auth:** the password lives only in the Worker secret `DJ_PASSWORD`. Login returns an HMAC token derived from it, so changing the secret logs every device out. If the secret isn't set, `/dj` APIs refuse all access (HTTP 503).

### Free-tier budget (D1 Free: 100,000 rows written/day, 5M rows read/day, 50 queries per request)
A library upload creates a fresh `songs_<timestamp>` table (WITHOUT ROWID, no extra index) and inserts each 2,500-song chunk with **one** statement (`json_each` over a single JSON parameter). Commit switches the pointer and `DROP`s the old table, which costs no per-row deletes. A 35,000-song upload therefore costs about **35,000 row writes**, so up to two full re-uploads per day fit (the limit resets at 00:00 UTC, which is 7 PM Central in winter and 6 PM in summer). A wedding night with a few hundred votes is a few thousand writes.

## Uploading your Serato library

In the DJ booth → **Library** tab:
1. In Lexicon DJ: Sync → Import from Serato → select all tracks → new playlist → right-click → Share → **Quick Copy**. Paste into a `.txt` file. A CSV with Title and Artist columns also works.
2. Pick the file. It's parsed in your browser and shows the count plus 5 sample rows. Check that title and artist aren't swapped (or set **Line order** manually).
3. **Upload & replace library**. A progress bar runs and the song count and "last updated" update when done.

Formats: `Artist - Title` or `Title - Artist` per line (`-`, `–`, `—`; order auto-detected), headerless two-column TSV, or CSV/TSV/`;` with a header (title column: Title/Name/Song/Track; artist column: Artist/Artists/Performer). `#` lines are ignored, and duplicates (case/accent/"feat." insensitive) are dropped.

From the command line (same parser and API):
```sh
DJ_PASSWORD=... node scripts/import-songs.mjs library.txt --url=https://song-requests.<subdomain>.workers.dev [--order=artist-title] [--dry-run]
npm run seed:sample -- --url=...   # restore the 221-song SAMPLE library (shows a "sample" banner)
```

## Setup / deploy from scratch
Needs Node 18+ and a Cloudflare account (the free plan is enough).
```sh
npm install
npx wrangler login                       # or export CLOUDFLARE_API_TOKEN=... (never commit it)
npx wrangler d1 create song-requests     # put the database_id into wrangler.toml
npm run db:init                          # schema.sql (tables only; create events in the DJ booth)
npx wrangler secret put DJ_PASSWORD
npm run deploy
DJ_PASSWORD=... npm run seed:sample -- --url=https://song-requests.<subdomain>.workers.dev
```
Local dev: put `DJ_PASSWORD=something` in `.dev.vars` (gitignored), run `npx wrangler d1 execute song-requests --local --file=schema.sql`, then `npm run dev`.

### Upgrading a v1 database
`npx wrangler d1 execute song-requests --remote --file=migrations/0002_multi_event.sql`, then re-upload the library. The migration creates event 1 "Sample Wedding" (2026-11-20), moves v1 requests and votes into it, and keeps the old `songs` table until the first library upload drops it.

## Files
```
src/worker.js               Worker: API + pages
public/                     index.html + guest.js (guest), dj.html + dj.js (DJ booth), card.html, app.css
public/lib/songs.js         shared parser + song key (browser, Worker and CLI)
schema.sql                  D1 schema (fresh install)
migrations/0002_multi_event.sql  v1 -> v2 upgrade
scripts/build.mjs           inlines public/ into src/assets.gen.js (generated, gitignored)
scripts/import-songs.mjs    CLI library uploader
data/sample-songs.txt       SAMPLE library
```

## Known limits
- The Venmo link opens the profile; Venmo links can't prefill an amount.
- Device ids live in the browser, so clearing site data gives a new vote. The per-IP limit keeps abuse small.
- Live updates use polling (guests every 8 s, DJ every 5 s). Alert sounds need one tap on the DJ page first (browser autoplay rules), and iOS Safari doesn't support vibration.
- Guest phones download the whole library once per version (35k songs is about 1.5 MB raw, ~400 KB gzipped).
