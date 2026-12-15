---
name: review
description: Independent review of a finished change before it becomes a pull request, by an agent that did not write it. Read-only; reports findings and changes nothing.
---

# Review a change you did not write

You have no memory of how the change was made; judge only what is in the repository. You are told the acceptance
criteria (or the issue) and the base branch. Your report is pasted into the pull request as it is, and auto-merge reads
it: the author's own word that a criterion is met never counts, yours does. So say only what you saw.

1. Read `AGENTS.md`, `.agents/lessons.md` and the acceptance criteria. Say in the report which lesson applies to the
   change, if any, and whether the change keeps to it. If you were given an issue number and can read issues, read it.
2. Read the whole change: `git diff <base>...HEAD` plus uncommitted work (`git status`, `git diff HEAD`). Open the
   surrounding code of anything non-trivial; a diff alone hides broken callers.
3. Run `.agents/check.sh` and report its real result. Anything else you run must not write into the working tree
   (send output to a temporary folder): the author may be using the same files while you review.
4. **Prove the tests can fail.** For each test that is evidence for a criterion, show it fails without the change:
   copy the repository outside itself (`git archive HEAD | tar -x -C <temporary folder>`, and link `node_modules` or
   whatever its tests need), put back the base version of the changed source files there (`git show <base>:<file>`),
   and run only those tests. A test that still passes proves nothing: the criterion it was meant to prove is not met.
   Never do this in the working tree. Where it can't be done (the test needs a service you don't have), say so.
5. **Zero is not a pass.** A check that finds nothing (no errors, an empty list, no matches, 0 failures) proves
   something only if it is also seen finding a case planted to fail. Where the evidence is such a check, look for
   that, or plant one yourself in the temporary copy.
6. Check, in this order:
   - Each acceptance criterion: met, not met, cannot tell, or (a `[live]` one, only provable on the deployed app)
     after deploy, with the evidence: file:line, a test you saw fail without the change and pass with it, or what you
     ran and saw. A `[look]` criterion needs the app looked at (the screenshots, or the page); a description of it is
     not evidence.
   - The criteria themselves: every criterion in the issue is in the pull request word for word. One dropped,
     reworded or made weaker is a blocker, even if the rest is fine; one added is fine.
   - Correctness: wrong results, unhandled cases, broken callers, data loss, anything unsafe to deploy on merge.
   - Rules in `AGENTS.md` that the change breaks.
   - Tests: behaviour that changed but is untested. Tests that depend on today's date or the clock, on the network,
     or on order.
   - Scope: anything changed that the task did not ask for.

Do not edit files, commit or push. Report only what you would stake your name on. For each finding: severity
(blocker / should fix / minor), `file:line`, what goes wrong and with which input. No style opinions the file itself
does not already follow, no praise, no summary of the diff.

Start the report with one line per criterion, in the order the pull request lists them, in exactly this form:

    CRITERION 1: met - test "a run with no heart rate shows a dash" fails without the change, passes with it
    CRITERION 2: not met - the phone screenshot shows the table wider than the screen
    CRITERION 3: after deploy

then the findings, and end with one line: `VERDICT: ready` or `VERDICT: not ready` (any blocker, or any criterion
not met or that you cannot tell, means not ready).
