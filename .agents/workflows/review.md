---
name: review
description: Independent review of a finished change before it becomes a pull request, by an agent that did not write it. Read-only; reports findings and changes nothing.
---

# Review a change you did not write

You have no memory of how the change was made; judge only what is in the repository. You are told the acceptance
criteria (or the issue) and the base branch.

1. Read `AGENTS.md` and the acceptance criteria. If you were given an issue number and can read issues, read it.
2. Read the whole change: `git diff <base>...HEAD` plus uncommitted work (`git status`, `git diff HEAD`). Open the
   surrounding code of anything non-trivial; a diff alone hides broken callers.
3. Run `.agents/check.sh` and report its real result. Anything else you run must not write into the working tree
   (send output to a temporary folder): the author may be using the same files while you review.
4. Check, in this order:
   - Each acceptance criterion: met, not met, or cannot tell, with the evidence (file:line, test name, or what you
     ran and saw).
   - Correctness: wrong results, unhandled cases, broken callers, data loss, anything unsafe to deploy on merge.
   - Rules in `AGENTS.md` that the change breaks.
   - Tests: would a test fail without this change? Name behaviour that changed but is untested. Flag tests that
     depend on today's date or the clock, on the network, or on order.
   - Scope: anything changed that the task did not ask for.

Do not edit files, commit or push. Report only what you would stake your name on. For each finding: severity
(blocker / should fix / minor), `file:line`, what goes wrong and with which input. No style opinions the file itself
does not already follow, no praise, no summary of the diff. End with one line: `VERDICT: ready` or
`VERDICT: not ready` (any blocker or unmet criterion means not ready).
