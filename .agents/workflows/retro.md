---
name: retro
description: Turn what went wrong into a lasting fix - after a correction, a failed review, a bad pull request or a bug that reached production. Use when asked for a retro or to make sure something does not happen again.
---

# Retro: make the factory better because of this

1. **Collect the evidence.** With nothing given, use the current session: every time the person corrected you, a
   check failed, or the review found something. Given a pull request, read its review comments and the commits
   pushed after it opened. List each incident in one line: what happened, and what it cost.

2. **For each, ask why nothing stopped it**, and pick the cheapest layer that would have:

   | Cause | Fix |
   |---|---|
   | Did not know a fact or convention of this repo | One line in `AGENTS.md` |
   | Got a multi-step procedure wrong | A new workflow file in `.agents/workflows/` for this repo (the factory's own workflows there are replaced on update; change those in the factory) |
   | Knew the rule and broke it anyway | `.agents/blocked-commands`, `frozen-paths`, `protected-branches`, a check in `.agents/check.sh`, or CI |
   | Changed behaviour without noticing | A test |
   | The issue was vague or wrong | `.github/ISSUE_TEMPLATE/task.md` or the spec workflow |
   | A one-off that will not recur | Nothing. Say so. |

3. **Decide where it belongs.** A lesson about a platform or service other apps share too (Cloudflare Workers, D1,
   R2, GitHub Actions, Playwright, an outside API such as Garmin or Plaid) goes to the factory's `core/lessons.md`,
   one line with this pull request or issue as its source, so every repo gets it as `.agents/lessons.md` on its next
   update; never into this repo's `AGENTS.md`. A lesson about this repo goes in this repo. A lesson about how agents work in any
   repo (a workflow step, the guard, the gate, a git hook) belongs in the factory itself, so every repo gets it:
   propose the change to the factory repository named in `.agents/FACTORY` and say which repos it will reach on
   their next update.

4. **Propose the changes** as exact edits, smallest first. A rule must be specific enough to check ("migrations are
   append-only"), never a mood ("be careful with the database"). Prefer changing or deleting an existing line to
   adding one. Keep `AGENTS.md` under 100 lines: if it would pass that, say what to remove.

5. Apply them after a yes, in their own commit, separate from feature work.

Also report anything in the steering files this session showed to be stale, wrong or ignored.
