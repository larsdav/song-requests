---
name: work-issue
description: Take one issue from spec to a reviewed pull request - plan, build, check, independent review, pull request. Use when asked to work, build, fix or pick up an issue.
---

# Work an issue

One issue, one branch, one pull request. You are given an issue number (or its text).

1. **Understand.** Read the issue and its comments, `AGENTS.md`, and the code the issue touches. Write the acceptance
   criteria down as a checklist. If the issue has none, or they contradict the code, propose criteria and ask before
   building. That is the one question worth stopping for. In an unattended run (nobody to answer), ask it as a
   comment on the issue, label the issue `needs-owner`, remove `agent` and `in-progress`, and stop.

2. **Plan.** List the files you will change and the test that will prove each criterion. Show the plan and wait for
   a yes when the change needs a database migration, goes against a rule in `AGENTS.md`, or changes more than about
   three source files in a way the issue does not already settle (its Decisions section counts as settled; tests,
   docs and new scripts do not count). Otherwise state the plan in a few lines and continue.

3. **Branch.** Never work on a branch listed in `.agents/protected-branches`: a push there deploys or skips review.
   Use the branch your session was given, or create `issue-<number>-<short-slug>` from the deploy branch (the first
   non-comment line of `.agents/protected-branches`; GitHub's default branch is not always it). If that
   branch still has an open pull request for other work, get it merged first or ask; anything you push now would
   join it.

4. **Build.** Write the failing test first where the change is testable, then the code. Stay inside the issue: note
   unrelated problems for the pull request description instead of fixing them.

5. **Check.** Run `.agents/check.sh` until it passes. If the change is visible in the running app, run the app the
   way `AGENTS.md` describes and look at it. Never weaken, skip or delete a check to get a pass.

6. **Review.** Commit, then get an independent review that follows `.agents/workflows/review.md`, given the issue,
   the criteria and the base branch:
   - If your agent can start a separate agent with fresh context (a subagent, a second session), use that.
   - If it cannot, ask the person to start a fresh session for the review, or, if they would rather not, re-read the
     whole diff from scratch yourself against review.md and say in the pull request that the review was not
     independent.
   - Skip the review when the change is documentation only (Markdown and comments, nothing that runs or is tested),
     and say so in the pull request.

   Fix every blocker and unmet criterion, and the should-fix items you agree with; check again. Review a second time
   only if the fixes were substantial.

7. **Deliver.** Push the branch and open a pull request into the deploy branch that follows
   `.github/pull_request_template.md` and says `Closes #<number>`. Report what was done, what was checked and how,
   and anything left open. Never merge it yourself.

8. **Auto-merge, or leave it for the person.** Label the pull request `automerge` only when all of these hold: the
   review was independent and said ready (or it was skipped as documentation only), `.agents/check.sh` passed on the
   pushed commit, and the change needs nothing from the owner first (a migration to run, a secret or setting to
   change, a decision). The repo's `automerge` workflow then merges it once every check passes, and merging deploys.
   It refuses by itself anything touching dependencies (`package.json`, lock files), migrations, the schema,
   deploy config or scripts, `.env` files, `.agents/`, `.claude/`, `.github/` or `AGENTS.md`. Add the label last:
   commits pushed after it take it off again. Otherwise leave it off and say in your report what the person must do.

If you were corrected along the way, or the review caught something a rule would have prevented, say so at the end
and suggest a retro (`.agents/workflows/retro.md`).
