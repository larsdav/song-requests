# The live app, for agents that check it

What an agent may read on the deployed app, and how, when it checks a change's `[live]` criteria
(`routines/verify.md` in the factory) or the app's health. Everything here is **read only**: an agent that follows
this file never writes, deploys, rolls back, changes a setting or a secret, or sends a message. Fill in every
section but Health: an agent skips the whole repo while any of them is still its placeholder comment, and says so.
Agents read this file as it is on the deploy branch.

## Address

<!-- The live address(es), and whether a sign-in stands in front (Cloudflare Access: an agent cannot pass it). -->

## How to read it

<!-- What an agent may use, one line each, with exactly what it is for. For example:
- The Cloudflare connector, read only: the D1 database `<name>` (id `<id>`), `SELECT` statements only, counts and
  shapes; the Worker's logs and its error count.
- The app's own connector (`get_today`, `get_runs`): what the person sees, without signing in.
Name the tables or tools that answer the usual questions ("did last night's sync run": `sync_log`). -->

## Never

<!-- What an agent must not touch even to read, or must never run. For example: `execute` with anything but a SELECT;
the `tokens` table; any route that sends an email. -->

## Private data

<!-- What is private here and how to report on it. Everything read on the live app counts as private unless this
says otherwise: counts and shapes only, never a row, a name, an amount, a log message or an account number in an
issue, a comment or a log. Say if this repo is public on GitHub. -->

## Health

<!-- What the daily watch routine (routines/watch.md in the factory) reads to tell whether the app is well, one signal
a line: `- <key>: what to read. Healthy: <a number it can compare>.` The key (lower-case, no spaces) names the signal
in the issue the routine files, so keep it the same from day to day. For example:
- sync: `SELECT max(started_at), sum(coalesce(ok, 0) = 0) FROM sync_log WHERE started_at > datetime('now', '-1 day')`
  (a run that died never set `ok`). Healthy: a run in the last 2 hours, and no failed run in the last day.
- errors: the Worker's error count over the last 24 hours (Cloudflare connector). Healthy: under 5.
This section may stay a placeholder: then the watch routine skips the repo, and the verify routine does not mind. -->
