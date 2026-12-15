# Lessons the apps learnt the hard way

Facts about the platforms and services several apps share, each learnt in one app and written here so the others
don't learn it again. The factory keeps this file and replaces it on every update: add a lesson through a retro, as a
pull request to the factory (`.agents/workflows/retro.md`), never by editing it here. One line each, specific enough
to check, with the pull request or issue it came from. A lesson about one app alone belongs in that app's `AGENTS.md`.

## Cloudflare D1

- A statement takes at most 100 bound values: pass a list from the data as one JSON value read with `json_each`, never
  one `?` an item (budget#155: the Review tab failed once more than 100 charges waited).
- A statement over 100 KB of SQL text is refused: keep a test on the size of any SQL that is built up from parts
  (budget#173).
- Under a burst of reads D1 answers "D1 DB is overloaded. Too many resources consumed within a 10 second window":
  send independent reads together with `db.batch()`, answer a busy error rather than retrying every read one at a
  time (more of the load it refused), and spread background pulls out (budget#164, budget#207).

## Cloudflare Workers

- Cron schedules are UTC: a job at a local time lists both of its UTC hours (summer and winter) and checks the local
  hour in code, so it runs once a day all year (budget#8).
- A Workers preview of a branch uses the same bindings as production (the same D1, R2 and KV), so a branch's preview
  reads and writes live data: keep previews off for apps with real data (factory#8).
- Workers Logs record each request's full address, query string included, unless `[observability]`
  `redact_query_string = true`; `[observability.logs] invocation_logs = false` stops the per-request lines. A query
  string can hold a name or a search (budget#207).

## GitHub

- A merge or push made with a workflow's own `GITHUB_TOKEN` starts no other workflow (no `on: push`, nothing from
  the deploy's check): start what must follow with `workflow_dispatch` (factory#12).
- When the account's Actions artifact storage is full, `actions/upload-artifact` fails the job; an upload that is
  only for people to look at gets `continue-on-error: true`, so a full store never blocks a merge (running#71).
- Cloud agent sessions refuse GitHub's GraphQL API, so `gh pr create`, `gh issue edit` and other `gh` porcelain fail
  there: use `gh api` (REST) for pull requests, issues and labels (factory#13).
- A workflow switched off in the repo's Actions settings never runs, so anything waiting for it (auto-merge) waits
  for ever without saying why: check the workflow's `state` when a merge does not happen (running's `ui` workflow,
  factory#21).

## Services

- Garmin's API answers too many requests with HTTP 429 and a body like `{"retryInSeconds":18}`: wait that long (with
  a cap) before the next call, rather than a fixed back-off that is shorter (running#80).
- Pulling every Plaid connection at once, or once for each webhook Plaid sends, is a burst of database load: pull a
  connection at most once in a short window and let the next pull catch up from its cursor (budget#207,
  budget#229).

## Screenshots and Playwright

- On Linux, and so on CI, Chromium draws a page in the fallback font (DejaVu Sans), which is wider than the page's
  web font on a Mac: a table that fits locally can overflow at 360px on CI. Check widths in CI's font (budget#215).
