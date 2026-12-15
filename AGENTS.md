# Song Requests

A wedding and party DJ's song request app: guests request and upvote songs from the DJ's own library, a big screen
shows what's next, couples plan their night, and the DJ runs every event from a password-protected booth. One
Cloudflare Worker (plain JavaScript) with D1, a Durable Object per event, a rate limit, a cron and Email Routing.
`README.md` is the full reference; read the section you touch.

## Commands

- `.agents/check.sh`: every script parses, `npm test` passes (unit tests plus the Worker in Miniflare with an
  in-memory D1, about 10 s), and `node scripts/build.mjs` bundles the pages.
- One test file: `node --test test/round9.test.mjs`.

## Look at a change

The local server runs in a cloud session (no Cloudflare login):
```sh
echo 'DJ_PASSWORD=preview-pass' > .dev.vars     # git-ignored; any local password
npx wrangler d1 execute song-requests --local --file=schema.sql
npm run dev                                      # http://127.0.0.1:8787 (guest page, /dj, /e/<slug>/screen, /p/<token>)
DJ_PASSWORD=preview-pass node scripts/import-songs.mjs data/sample-songs.txt --order=title-artist --source=sample --url=http://127.0.0.1:8787
```
Then create an event in the DJ booth (`/dj`) and open its guest page. Never point `--url` at the live Worker.

## Layout

- `src/worker.js`: every route, the API, the DJ session, the Durable Object `EventLive`, the cron (auto-archive,
  planning email). `public/`: the pages, each an HTML file plus its script (guest, DJ booth, big screen, couple's
  planning page, run sheet, table cards) and `app.css`. `public/lib/`: code shared by the browser, the Worker and the
  CLI (`songs.js` parser and song keys, `poll.js`, `live.js`).
- `schema.sql`: a fresh database. `migrations/NNNN_name.sql`: upgrades for the live one, listed in README
  "Upgrading an existing database". `scripts/build.mjs` inlines `public/` into `src/assets.gen.js` (generated).
- `test/*.test.mjs`: `node:test`; the Worker tests run it in Miniflare against `schema.sql`.

## Rules

- **Every push to `main` deploys to production** through Workers Builds, which does not run the tests. Work on another
  branch and open a pull request; CI (`.github/workflows/test.yml`) must be green before merging. Never deploy, run
  anything `--remote` (`npm run db:init` is remote), change the `DJ_PASSWORD` secret, or upload a library to the live
  Worker (`import-songs.mjs --url=https://…`). The Cloudflare MCP `execute` tool reaches the same things; don't use it.
- **A schema change ships as a new `migrations/` file plus the same change in `schema.sql`**, and a line in README
  "Upgrading an existing database" saying to run it before deploying. Merged migrations are never edited. Say in the
  pull request that David must run the migration before merging.
- **The DJ's real music library is private.** Library exports and converted files (`data/*` except the sample,
  `library*.json`, `tracks*.json`, `*.xlsx`) stay out of git and out of pull requests, issues and logs.
- Guests never see BPM, key, genre or other DJ-only fields, or DJ controls; the couple never sees guest requests or
  names. Keep it so in the API responses, not just in the pages.
- DJ routes live under `/api/dj/`, where one session check covers them all; guest writes are rate-limited per phone
  and per IP. Keep both for anything new.
- Shared logic goes in `public/lib/` or a pure function in `src/worker.js` with a test. A behaviour change comes with a
  test that would have failed before it. Event dates are local calendar dates; tests pass dates in.
- **Update `README.md` in the same change** when behaviour, a page, a route or a setup step changes.
- No new dependencies without asking. The CSP and pages load nothing from other sites.
- Style: match the file. Plain modern JavaScript (ES modules), comments that say why. Commit subjects say what changes
  for the DJ, guests or couple, e.g. "DJ booth: the night in numbers (Recap), and Undo for Wrap up the night".

<!-- factory:start (managed by the factory: install.sh rewrites this block; edit the rest of the file freely) -->
## How agents work here

This applies to any coding agent, whatever the model or tool.

- **Done means checked:** run `.agents/check.sh` before saying work is done. It must pass. Never weaken, skip or delete
  a check to get a pass. A pull request's acceptance criteria each carry their evidence, and only an independent
  review's word that one is met counts (`.github/pull_request_template.md`).
- **Never** push to a branch in `.agents/protected-branches` (open a pull request), run a command
  `.agents/blocked-commands` lists, or change a file `.agents/frozen-paths` freezes. Unsure about a command? Run
  `.agents/bin/guard.sh cmd "<command>"`: exit 2 means no. These are deliberate; don't work around them.
- **New clone:** run `git config core.hooksPath .agents/git-hooks` once, so commits and pushes are checked too.
- **Commit messages never name an AI model** (no "Claude Opus", "GPT-5", no `Co-Authored-By` trailer naming one); the
  commit-msg hook refuses them. "Claude Code" or a session link is fine.
- **Lessons** every app learnt about the platforms they share are in `.agents/lessons.md`: read it before planning.
- **Procedures**, in `.agents/workflows/`: `spec.md` turns an idea into an issue; `work-issue.md` takes an issue to a
  reviewed pull request; `review.md` is how to review a change you did not write; `retro.md` turns a mistake into a
  rule, a check or a test. Follow them when asked to do those things, in any words.
<!-- factory:end -->
