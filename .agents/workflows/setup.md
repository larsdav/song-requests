---
name: factory-setup
description: Fit the factory to the repository it was just installed in - write AGENTS.md, .agents/check.sh and the guard rules for this codebase. Use once per repository, right after install.sh, or when asked to set up the factory.
---

# Set up the factory in this repository

`install.sh` copied the generic parts (`.agents/bin`, `.agents/git-hooks`, `.agents/workflows`, agent adapters) and
left stubs for the parts that depend on this repo. Make those true. Only write down what you checked.

1. **Learn the repo.** Read the README, the package or build manifests, the CI workflows, the deploy docs, and enough
   source and tests to know the layout and conventions. Find the real commands to install, test, type-check or lint,
   build and run. Run them and note what passes.

2. **Find what deploys.** From the deploy docs, CI and hosting config: which branch deploys to production on push or
   merge, and which commands deploy, migrate a production database or change secrets. This repo's default branch is
   not always called `main`.

3. **`.agents/check.sh`**: the one command that says the work is sound: tests, plus the type check, lint and build
   where they exist, installing dependencies first if missing. Under a minute; leave slower suites to CI. Run it and
   see it pass. No network calls to production, no secrets.

4. **`.agents/protected-branches`**: the deploy branch first (pull requests go into it), then the default branch if
   it differs, one per line.
   **`.agents/blocked-commands`**: extended regular expressions, matched where a command starts, for deploys,
   production database or secret commands, and anything else that changes production. Quoted text is ignored, so a
   commit message or a grep that mentions a deploy is fine. The guard already refuses its own list in every repo
   (`factory_rules` in `.agents/bin/guard.sh`); add what is this repo's own (its deploy scripts, its tools).
   **`.agents/frozen-paths`**: globs for files that are append-only once merged (migrations, released changelogs), and
   `!`-prefixed globs for generated files that are never edited by hand.

5. **`AGENTS.md`**: if the repo already has instructions for a particular agent (in that agent's own file), move
   their content into `AGENTS.md` and leave each of those files as a pointer to `AGENTS.md`. Under 100 lines: what
   the app is in two sentences; commands; a layout map; the rules a newcomer would break
   (how deploys happen, what is generated, what needs a version bump or a doc update, how to look at a UI change);
   style in three lines. Keep the factory's managed block as `install.sh` wrote it. Only facts you checked in the
   code; nothing a linter already enforces.

6. **CI**: if no workflow already runs the same checks on pull requests, keep `.github/workflows/agents-check.yml`;
   otherwise delete it. `automerge.yml` lists the CI workflows it waits for (from their `name:` lines): check the list.
   In `after-deploy.yml`, set the branch that deploys and put the live app's address in `LIVE_URLS` (a public page or
   the sign-in redirect; one GET, status only). If the host does not report a check on deployed commits (Workers Builds
   does), say so in the report.

7. **`.agents/live.md`**: what an agent may read on the live app to check a change's `[live]` criteria (the factory's
   verify routine): the address and whether a sign-in stands in front, the read-only ways in (a connector, the D1
   database's name and the tables that answer the usual questions), what is never touched, and what is private. Fill
   in every section from what you checked; the routine skips a repo while any section is still a placeholder. Write
   nothing you have not seen work, and no secret. Then "Health", for the daily watch routine: one line a signal,
   `- <key>: what to read. Healthy: <a number>.` (did the sync run, did the morning email go, the Worker's errors);
   it may stay a placeholder, and then only the watcher skips the repo.

8. **Agent adapters**: finish any "TO DO" lines `install.sh` printed for the adapters it wrote (an existing settings
   file it did not overwrite). Add this repo's test and build commands to each adapter's list of commands that run
   without asking. If an agent here can call tools the guard cannot see (a hosted API, a database console) that
   reach production, set that agent to ask before using them. The same goes for tools that write to the repository
   on the code host directly (commit or delete a file, push files, merge a pull request): they skip the guard and
   the git hooks, and a private repository on a free plan has no branch protection to stop them.

9. **Prove it.** `.agents/bin/guard.sh cmd "<a deploy command>"` and `guard.sh path <a merged migration>` exit 2;
   `guard.sh cmd "git push origin <deploy branch>"` exits 2; `.agents/check.sh` passes; break a test, see
   `.agents/bin/gate.sh stop` exit 2, restore it.

10. Report what you set up, anything you could not verify, and what only the owner can do: branch protection on the
   deploy branch (require the CI check), and secrets or a cloud environment if the tests need them.
