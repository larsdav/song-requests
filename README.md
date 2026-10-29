# Song Requests 🎶

A reusable wedding/party DJ song request app. Guests scan a QR code on their table, search **the DJ's own library**, request a song (with an optional note) or upvote one that's already requested, and can tip the DJ on Venmo. The DJ runs any number of **events** from one password-protected booth: live queue, Played / Skip / Undo, per-event Do Not Play list, CSV export, and one shared library upload.

Runs entirely on Cloudflare's **free tier**: one Worker (pages + API) and one D1 database.

| Page | URL | What it does |
|---|---|---|
| Root | `/` | Redirects to the active event (soonest non-archived event dated yesterday or later), else a "no event running" page |
| Guest | `/e/<slug>` | **Name page first** (first name required, remembered per event on the phone, "Not you? Change name"). Event name/date/theme color, instant search over the library minus that event's Do Not Play list, request with optional 120-char note, upvote, Venmo tip pill + a tip card after a request (at most once per 5 min). Shows **Now playing**, a **Your requests** list with live status (Queued · #n / Now playing / Played / Not tonight), a one-time "your song is playing" alert, and the request-window banner |
| Big screen | `/e/<slug>/screen` | Landscape "Up Next" board for a TV or projector: now playing, top 7 by votes, large QR, just played, clock. Refreshes every 10 s, slowing to 20 s and then 30 s when nothing changes (only while the tab is visible), keeps the screen awake, has a full-screen button. No notes, no controls |
| Table card | `/e/<slug>/card` (or `/card?event=<slug>`) | Printable QR cards in the event's color. `?layout=four` (4 per US Letter, default), `five7` (one 5×7; pick 5×7 paper in the print dialog), or `stickers` (12 two-inch stickers per Letter sheet, `&shape=round` or `square`). `/card` alone uses the active event |
| Couple planning | `/p/<token>` | Private link for the couple (copy or regenerate it in DJ booth → Events → Edit). Tabs: **Must Play** (counts toward the limit), **Nice to Play** (no limit), **Do Not Play** (songs, whole artists, genres), **Moments** (a song picker per special moment: library search or typed song, plus a notes line; grand march Yes / No / Tell me more; an "Anything else" box) and **Guest requests** (Yes, freely / Yes, DJ's discretion / No). From the event day on, a **🎶 Your night** tab lists what was played, in order, with a copy button (played requests and ticked list songs; titles only, no votes or guest names); after the party the page opens on it. The couple never sees guest requests, guest names or DJ controls |
| Run sheet | `/dj/run?event=<id>` | DJ-only printable sheet (🗒️ Run sheet in the booth): event name and date, the special moments in order with song, artist, BPM/key and notes, then Must Play, Nice to Play, Do Not Play (songs, artists, genres) and the guest-requests setting. US Letter print CSS |
| DJ booth | `/dj` | Login, event switcher (defaults to the soonest upcoming event), tabs: **Queue / Done / Couple / Do Not Play / Events / Library**. The queue shows "Requested by Sarah +4" (tap +4 for the upvoters) and names on notes. ▶ Playing marks the current song (one at a time), dark mode by default, 56px action buttons, sound + vibration on new requests, guest notes, pause, request window, CSV export, big-screen link. **Installable**: "Add to Home Screen" (iOS) or Install (Chrome/Android) opens it full screen as "DJ Booth" |

## How it works

- **Events** (`events` table): name, date, optional theme color, `active`/`archived`, paused. Archiving stops new requests but keeps everything viewable. A daily cron (10:00 UTC, `[triggers]` in `wrangler.toml`) archives events dated 2+ days ago, so an old table card's QR code stops taking requests; an event the DJ restored or edited in the last 2 days is left alone. Changing an event's link name breaks QR cards already printed for it.
- **Requests and votes are per event.** Primary keys `(event_id, song_key)` and `(event_id, song_key, device)` enforce one vote per song per phone. Requesting an already-requested song counts as an upvote. Notes are stored on the vote, stripped of `<>`/control characters, capped at 120 chars, escaped when shown, and only visible to the DJ (and in the CSV).
- **Requests added by the DJ:** Queue → **➕ Add a request** searches the library and adds a song (or one more vote) for a guest who asked in person, under their name or "DJ". Pause, request times and spam limits don't apply; Do Not Play does. `POST /api/dj/events/<id>/request`.
- **Must Play on the night:** queue rows show ⭐ Must Play / 🙂 Nice to Play tags. In the Couple tab the DJ ticks list songs as played (`must_play.played_at`); a list song whose request was marked Playing or Played counts by itself. On the event day (and the night after) the queue shows "⭐ N Must Play songs not played yet" until they're all done.
- **Guest data retention:** the daily cron clears guest IP addresses after 30 days (they only serve the spam limits) and guest names and notes a year after the event date (`forgetGuests`). Requests, vote counts and the played history stay. The name page tells guests this.
- **Server errors:** an unhandled error is logged (Workers Logs) and counted in `meta` (`err_count`, `err_last`, …); the DJ booth shows "⚠️ N server errors … Latest: …" until **Dismiss**. Errors Cloudflare stops before the Worker runs (limits exceeded) only show in Workers Logs.
- **Security headers:** every page sends a Content Security Policy with `script-src 'self'` (no page has inline script or `on…=` handlers; a test enforces it), `frame-ancestors 'none'`, HSTS and a Permissions-Policy.
- **Past dates:** saving an event with a date in the past asks first, since the nightly auto-archive would close it 2 days later.
- **Do Not Play is per event.** Blocked songs are hidden from that event's guest search and rejected by the server (HTTP 403). Blocking a song that's already queued marks it skipped.
- **One shared library, grouped by song.** Every file has a stable key (hash of normalized title + artist) and a **group key** (see *Song versions* below). Requests, votes, Do Not Play and Must Play all use the group key, so they survive re-uploads and votes never split across versions. `/api/library` returns the whole library as one JSON, cached at the edge per version with an ETag. Phones search it in memory, so D1 isn't hit per keystroke.
- **Guest polling is cheap.** Each event's guest payload (event info, Do Not Play keys, queue) is edge-cached for 4 s and purged on every vote or DJ change. Guest polling is adaptive (see **Adaptive polling** below).
- **Change counter (v6, lighter polling):** `events.rev` goes up by one in the same transaction as every write the DJ booth, guests or big screen can see: a new request or upvote, ▶ Playing / Played / Skip / Undo, event edits (pause, window, names, guest-requests setting, plan link), Do Not Play songs and artist/genre rules (DJ or couple), the couple's Must Play / Nice to Play / moments / notes, and a library upload or regroup (bumps every event). Rejected writes (duplicate vote, unknown song, bad input) don't bump it. The DJ booth polls `GET /api/dj/events/<id>/requests?rev=<last seen>` and the big screen polls `GET /api/e/<slug>?rev=<last seen>` on the adaptive schedule below. If the counter hasn't moved they get `{"unchanged":true,"rev":N,"now":…}` instead of the full payload: the DJ check costs only the event-row read the DJ API already does (and skips the Do Not Play and plan fetches too), and the screen check is answered from the edge cache (`x-rev` header) or one `SELECT rev`. Full payloads carry `rev`. A request without `?rev` (guest phones, or an older cached DJ / screen script) always gets the full payload, so old clients keep working. The DJ's new-request sound and toast only fire on full payloads, which is exactly when something changed. Code: `bumpRev`, `sinceRev` and `unchanged` in `src/worker.js`; tests in `test/rev.test.mjs`.
- **Adaptive polling:** one shared scheduler, `createPoller` in `public/lib/poll.js`, drives all three pages. **Guests:** every 15 s for 2 minutes after any tap, key press or search; then every 30 s while that phone has a song queued, otherwise every 60 s. After 20 minutes with no touch the page stops polling and shows "💤 Paused to save battery. Tap to refresh". Any tap brings it back. **Big screen:** every 10 s; 20 s after 3 polls in a row with no change; 30 s after 10 minutes with no change. Any change goes back to 10 s. **DJ booth:** every 5 s for 5 minutes after any change or tap, then every 10 s. Each delay gets random jitter (±20% for guests, ±10% for screen and DJ) so a room of phones doesn't poll in lockstep. On a network error, 429 or 5xx the next poll backs off to 15 s, then 30, 60 and 120 s, and the first success goes back to the normal schedule. All pages still pause while the tab is hidden and refresh straight away when it comes back, and a guest's own vote refreshes at once. The schedule constants are `GUEST_POLL`, `SCREEN_POLL` and `DJ_POLL`; tests with a fake clock are in `test/poll.test.mjs`. This is client-side only: the `?rev=` replies are unchanged, and older cached scripts (5-minute JS cache) keep working at their old fixed rates until they reload.
- **Live status:** a request is `queue`, `playing`, `played` or `skipped`. Marking a song ▶ Playing moves the previous one to Played in the same transaction. Guest phones match their own requests from the polled payload (no names are stored).
- **Request windows:** optional open/close times per event, entered and shown in Central time (DST-aware) and enforced by the server (HTTP 423 outside the window). Pause overrides the window. Guest buttons switch on and off by themselves at the open and close times.
- **Couple planning link:** a random 128-bit token per event. Regenerating it kills the old link. Pages are served `noindex`, `no-referrer`, `no-store`. The couple can remove only Do Not Play songs they added; a song can't be on both Must Play and Do Not Play. Archived events are read-only for the couple. A song the couple typed in ("not in library yet") becomes a library item, on their lists and in their moments, once a library upload has it.
- **Installable DJ app:** `dj.webmanifest`, PNG icons, iOS meta tags and a service worker (`dj-sw.js`, scope `/dj`) that caches only the app shell, network-first. It never touches `/api`, so the queue is always live. Offline, the shell opens and shows "Connection lost, retrying…".
- **Guest-facing event text:** optional *names guests see* (falls back to the event name), a welcome line (max 140 chars) and a hashtag (`#` added automatically; letters, numbers and `_`, max 40). They show on the guest header (tap the hashtag to copy it), the big screen, the 4-up and 5×7 cards (hashtag on the date line, welcome only on 5×7). Stickers show the names only. Everything is inserted as text (`textContent` / escaped HTML), never as markup.
- **Must Play limit:** per event, default 25, `0` = no limit, max 150. The couple page shows "X of 25", disables ⭐ and the free-text form when full, and the server refuses new items with HTTP 409. Free-text songs count. Editing the note on a song already on the list always works.
- **Spam limits:** 8 requests per device per minute, and 150 per IP address per minute **per event** (a venue's guests usually share one WiFi address, so this is set high and another event on the same address isn't affected). A vote-stuffing guard allows at most 30 votes from one address on the same song in 10 minutes. Each 429 carries `limit` (`device` / `ip` / `song`) and its own message: "Whoa, slow down!" for a device, "Lots of requests right now, try again in a few seconds" for the busy-WiFi case, where the guest page retries once by itself after about 10 s. Requests can be paused per event. Code: `RATE_*` constants and `vote()` in `src/worker.js`; tests in `test/ratelimit.test.mjs`.
- **DJ auth:** the password lives only in the Worker secret `DJ_PASSWORD`. Login returns a session token `v2.<issued>.<HMAC>` signed with it. A token is good for 30 days; once it's a day old, any DJ API reply carries a fresh one in the `x-dj-token` header (the booth saves it), so a device in regular use stays signed in. **Library → Sign out all devices** bumps `meta.dj_epoch`, which invalidates every token at once; changing the secret does the same. Login is limited to 10 tries per minute per IP. If the secret isn't set, `/dj` APIs refuse all access (HTTP 503).

- **Guest names (v5):** every request and upvote needs a first name (trimmed, max 30 characters; empty, junk like "asdf", links, numbers-only and slurs are refused (checked per word, so names like "Ashita" or "Siriporn" aren't caught) by `checkGuestName()` on both the phone and the server, HTTP 400). Names are stored on `votes.name` and only returned by DJ endpoints (queue, CSV "Requested by" / "Upvoted by" columns). The guest payload, big screen, couple page and `/blocked` never include them. Votes stay one per phone.
- **Guest requests setting (v5):** `events.guest_requests` = `free` (default) / `discretion` / `off`, plus `guest_requests_by` (`couple` or `dj`). `off` shows guests a friendly closed page and the server rejects requests (HTTP 403). The DJ sees it in the status line and Couple tab and can override it in Events → Edit.
- **Do Not Play rules (v5):** `dnp_rules` per event, kind `artist` (matched on the lead act: the credit before feat./ft./with/vs/x, so "X feat. Y" counts as X, while band names with "&", "," or "/" stay whole: a rule for "Earth, Wind & Fire" doesn't block an artist called "Earth". Rules added before this stored the first name only and still match as before) or `genre` (whole-word match on the library's genre tag, so "Country" also blocks "Contemporary Country", but "Rock" doesn't block "Rockabilly"). The matching group keys are computed once when the rule is added (SQL, inside the free-tier CPU limit), stored on the rule, re-matched after a library upload, hidden from guest search via `/api/e/<slug>/blocked` (edge-cached per rule revision) and checked again on every request. Queued songs a new rule covers are marked skipped, and so are queued songs a later library upload brings under an existing rule (e.g. a newly tagged genre). The couple and DJ see which rule blocks a song. Couples can only remove rules they added.
- **Genre groups (Do Not Play kind `bucket`):** the library's 348 raw genre tags are sorted into 20 groups in `GENRE_BUCKETS` (`public/lib/songs.js`): Pop; Rock; Country; Jazz, Swing & Standards; Alternative & Punk; Dance & Electronic; R&B, Soul & Funk; Hip-Hop & Rap; Soundtracks & Broadway; Folk, Blues & Singer-Songwriter; Latin; Classical & Instrumental; Easy Listening & Lounge; World & International; Oldies & Decades; Christian & Gospel; Kids, Novelty & Party; Reggae & Caribbean; Christmas & Holiday; Metal. Lookups go through `normGenre`, so case and punctuation don't matter. Some judgement calls: "Broadway & Vocalists" is Jazz, Swing & Standards; "PROMO ONLY--Urban Radio" and "Rap/R&B" are Hip-Hop & Rap; Disco is Dance & Electronic; "60's" to "90's" and "Old School" are Oldies & Decades; two-step, Tush Push and Double Two are Country. Moods, tempos, dance styles and catch-alls (Slow, Ballad, Love Songs, Ballroom, Cha Cha, Waltz, Events, Other, Misc, default and so on) are deliberately in no group (`GENRE_UNBUCKETED`). The couple's and DJ's genre dropdowns list the groups with song counts first, then "More specific genres" (the raw tags, as before). A group rule stores the group (`value` = normalized group name, `label` = group name), is shown as "Genre group: …", and matches every raw tag in the group exactly. That's a lookup, not the word match of a `genre` rule, so the Country group covers "Tush Push" while a `genre` rule for "Country" still doesn't. Existing `genre` rules are unchanged. Group counts come from one SQL pass per library version (`libBuckets`, edge-cached). Nothing new is stored per song and the guest download is unchanged. A tag that a future upload brings in and that isn't in the table stays ungrouped (still blockable on its own) until it's added to `GENRE_BUCKETS`. `test/buckets.test.mjs` checks that every tag in `test/fixtures/library-genres.txt` (the library's distinct tag names) is in exactly one group or on the unbucketed list, and covers the rules end to end.
- **Moments (v5):** stored in `events.plan_notes` as `{v:2, moments, other}`. Older free-text notes are converted on read (first dance, entrance, cake, last dance into their moments, parent dances into Father/daughter's notes, "other" into Anything else), so nothing is lost.

### Free-tier budget (D1 Free: 100,000 rows written/day, 5M rows read/day, 50 queries per request)
A library upload creates a fresh `songs_<timestamp>` table (`PRIMARY KEY (gkey, key)` WITHOUT ROWID, no extra index, so one write per song) and inserts each 250-song chunk (server max 500) with **one** statement (`json_each` over a single JSON parameter). Commit switches the pointer and `DROP`s the old table, which costs no per-row deletes. A 35,000-song upload therefore costs about **35,000 row writes**, so up to two full re-uploads per day fit (the limit resets at 00:00 UTC, which is 7 PM CDT in summer and 6 PM CST in winter). A wedding night with a few hundred votes is a few thousand writes.

## Song versions (grouping)

DJ pools ship many files of one song. The library keeps every file, but guests, the couple and the DJ's Do Not Play search see **one result per song**. The DJ queue shows a "7 versions ▾" chip that lists the files. Code: `baseTitle`, `primaryArtist` and `groupKey` in `public/lib/songs.js`. Tests: `npm test` (`test/grouping.test.mjs` with a 52-line DJ-pool sample in `test/fixtures/dj-pool-sample.txt`).

**Group key = songKey(base title, primary artist).**
- *Base title*: strips bracketed `( )` / `[ ]` tags and trailing ` - …` suffixes made only of version words: radio/club/extended/original/album/single edit, mix, version, clean, dirty, explicit, intro, outro, DJ, quick hit, short, remaster(ed) + year, mono/stereo, acapella, instrumental, hype, transition, TV, official audio/video, HD, bonus, BPM numbers like `115 BPM` / `128bpm`, Camelot keys like `8A`. Any `feat./ft./featuring/with …` tag or unbracketed tail is stripped too. Repeats until nothing changes (`Song (Intro - Dirty) [Remastered 2011]` → `Song`).
- *Primary artist*: the first name before `feat./ft./featuring/with/vs/and/&/,/x/+/;`, with a leading "The" dropped (`Mark Ronson & Bruno Mars` → `mark ronson`). Lowercase `x` only, so "Lil Nas X" stays intact.
- **Kept separate on purpose:** remixes credited to someone (`(Dave Audé Remix)`, `(Alesso Remix)`), a bare `(Remix)`, `(Live)`, `(Acoustic)`, `(Taylor's Version)`, covers by other artists, and songs that merely share a title.
- The display title of a group is its plainest version.
- Limit: an artist spelled two ways (`Earth, Wind & Fire` / `Earth Wind and Fire`) gives two groups.

## Uploading your Serato library

In the DJ booth → **Library** tab:
1. In Lexicon DJ: Sync → Import from Serato → select all tracks → new playlist → right-click → Share → **Quick Copy**. Paste into a `.txt` file. A CSV with Title and Artist columns also works; optional BPM, Key, Year, Genre and Length columns are kept as DJ-only track info. So does the `.json` that `scripts/convert-library.mjs` writes.
2. Pick the file. It's parsed in your browser and shows the count plus 5 sample rows. Check that title and artist aren't swapped (or set **Line order** manually).
3. **Upload & replace library**. A progress bar runs and the song count and "last updated" update when done.

The preview shows both the number of tracks and the number of songs once versions are grouped.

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

### Upgrading an existing database
- v6 → v7 (Must Play tracking): `npx wrangler d1 execute song-requests --remote --file=migrations/0007_played.sql` (one additive `ALTER TABLE must_play ADD COLUMN played_at`), **then** deploy.
- v5 → v6 (lighter polling): `npx wrangler d1 execute song-requests --remote --file=migrations/0006_lighter_polling.sql` (one additive `ALTER TABLE events ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`, no row rewrites), **then** deploy. The new Worker reads and writes `events.rev`, so deploying first would break every request until the migration runs.
- v4 → v5 (Round 4: guest names, Nice to Play, moments, guest-requests setting, artist/genre Do Not Play): `npx wrangler d1 execute song-requests --remote --file=migrations/0005_round4.sql` (additive `ALTER TABLE ... ADD COLUMN` plus the new `dnp_rules` table, no row rewrites), then deploy.
- v1 → v2: `npx wrangler d1 execute song-requests --remote --file=migrations/0002_multi_event.sql`, then re-upload the library. The migration creates event 1 "Sample Wedding" (2026-11-20), moves v1 requests and votes into it, and keeps the old `songs` table until the first library upload drops it.
- v2 → v3 (Round 2): `npx wrangler d1 execute song-requests --remote --file=migrations/0003_round2.sql`. Adds request windows, planning tokens (one per existing event), couple notes, the `must_play` table and `do_not_play.source`. Run it **before** deploying the new Worker.

- v3 → v4 (Round 3: versions, welcome/hashtag, Must Play limit):
  1. `npx wrangler d1 execute song-requests --remote --file=migrations/0004_round3.sql` (adds `display_name`, `welcome`, `hashtag`, `must_limit` to `events`).
  2. Deploy.
  3. In the DJ booth → **Library** → **Group song versions** (or `POST /api/dj/library/regroup`). This copies the library into the grouped format (one row write per song) and moves requests, votes, Do Not Play and Must Play onto group keys in one transaction. Versions merge, votes are recounted, and a phone that voted for two versions keeps one vote. It's safe to repeat. Libraries over 3,000 songs must be re-uploaded instead; any upload computes group keys and remaps the same way. Until then the old library still works, grouped on the fly.

## Files
```
src/worker.js               Worker: API + pages
public/                     index.html + guest.js (guest), dj.html + dj.js (DJ booth), screen.html + screen.js (big screen),
                            plan.html + plan.js (couple), run.html + run.js (DJ run sheet), card.html, app.css
public/dj.webmanifest, dj-sw.js, icons/   installable DJ app (PNG icons are base64-inlined by the build)
public/lib/songs.js         shared parser + song key (browser, Worker and CLI)
public/lib/poll.js          adaptive polling scheduler (guest, big screen, DJ booth)
schema.sql                  D1 schema (fresh install)
migrations/0002_multi_event.sql  v1 -> v2 upgrade
migrations/0003_round2.sql       v2 -> v3 upgrade (Round 2)
migrations/0004_round3.sql       v3 -> v4 upgrade (Round 3)
migrations/0005_round4.sql       v4 -> v5 upgrade (Round 4)
migrations/0006_lighter_polling.sql  v5 -> v6 upgrade (events.rev change counter)
migrations/0007_played.sql           v6 -> v7 upgrade (must_play.played_at)
test/                       grouping + Round 4 (names, genre rules, moments) unit tests + DJ-pool fixture, and
                            poll.test.mjs (adaptive polling schedule, fake clock), buckets.test.mjs (genre groups), rev.test.mjs (change counter) ratelimit.test.mjs (spam limits) and session.test.mjs (DJ sessions, auto-archive cron) and library-refresh.test.mjs (accented artist rules, typed songs after an upload) and round6.test.mjs (DJ-added requests, played ticks, the couple's night list), the last six running the Worker in Miniflare with an in-memory local D1 (npm test)
scripts/build.mjs           inlines public/ into src/assets.gen.js (generated, gitignored)
scripts/import-songs.mjs    CLI library uploader
data/sample-songs.txt       SAMPLE library
```

## Continuous integration
`.github/workflows/test.yml` runs `npm ci && npm test` on every push and pull request. Deploys stay manual. `package.json` pins `miniflare` 4 for the tests (wrangler 4.151 bundles the Miniflare 5 beta, whose options changed) and overrides `undici` / `sharp` to patched versions (dev tools only; nothing ships in the Worker).

## Known limits
- The Venmo link opens the profile; Venmo links can't prefill an amount.
- Device ids live in the browser, so clearing site data gives a new vote. The per-IP limit keeps abuse small.
- Live updates use adaptive polling (guests 15 s right after a tap, then 30 s with a song queued or 60 s otherwise, stopping after 20 idle minutes; DJ booth 5–10 s; big screen 10–30 s; all pause while the tab is hidden). A change shows on an active guest phone within about 15–22 s (poll interval plus the 4 s edge cache), on an idle one within about a minute, and on the big screen within 10–30 s. Unchanged DJ and screen polls get a tiny reply, but each poll still counts as one Worker request against the free plan's 100,000 a day. Alert sounds need one tap on the DJ page first (browser autoplay rules), and iOS Safari doesn't support vibration.
- Guest phones download the whole library once per version (35k songs is about 1.5 MB raw, ~400 KB gzipped).
- Sticker sheet spacing (2-inch cells, 3×4, 0.75" margins) isn't matched to a specific label brand; print one on plain paper and hold it over your labels first. Print with "Margins: None/Default" and scale 100%.
- Grouping costs CPU when the library JSON is rebuilt (a 35k-song library takes about 40 ms to group and serialize on a cache miss). That's over the free plan's 10 ms CPU target, but it only happens once per library version per edge location, because the result is cached.
- iOS can't show an install prompt; use Share → Add to Home Screen in Safari.
- Genre rules are only as good as the library's genre tags: about 7% of tracks have none, and the names vary a lot (348 distinct, e.g. "Hip Hop/Rap" vs "Hip-Hop"), so a genre block may miss untagged songs. Genre groups help with the naming, but a song tagged only "Slow", "Other" or nothing still isn't in any group. Artist blocks are exact on the lead act (accents and case don't matter: "Beyonce" blocks "Beyoncé").
- Guest names are honor system: a guest can type any first name, and a different phone can use a different name.

### Real music library (Round 4)

- Convert the Rekordbox/Lexicon export: `node scripts/convert-library.mjs tracks.json library.json --report=report.json` (rows `[title, artist, "bpm|key|year|genre|seconds"]`). It drops junk rows (empty, generic "Track 01", URL titles, comedy albums, 20-minute-plus mixes), fixes messy `Artist - Title` file names, and dedupes. The library data file is gitignored: never commit it.
- Upload: `DJ_PASSWORD=... node scripts/import-songs.mjs library.json --url=https://<worker> --source=music-library`. The banner hides when the source isn't `sample`.
- `/api/library` is format `g3`: `songs: [[title, artist, versions?], ...]` with no group key (the browser recomputes it with `libSongs()` in `public/lib/songs.js`). Grouping runs in SQL so a cache miss stays inside the 10 ms free-tier CPU limit. About 500 KB gzipped for 32k songs, edge-cached with ETag/304.
- Swapped rows (a well-known artist in the title column, e.g. "Debussy / Clair de lune") are flipped back in a final pass, plus a few hand-checked ones (`SWAPS`).
- BPM, key, year, genre and duration are stored only for the DJ: the queue shows a small "124 BPM · Am" chip with the rest in the tooltip. Guests never download them.

### Live deployment

https://song-requests.therealdavidlarsen.workers.dev (Cloudflare account therealdavidlarsen@gmail.com, D1 `song-requests` `4d6479d4-cf36-4b47-aac2-a1fb4ef1a5fe`). Fresh install = `schema.sql` only; the `migrations/` files upgrade older databases.
