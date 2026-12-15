---
name: spec
description: Turn a rough idea, bug report or request into an issue an agent can build without further questions. Use when asked to spec, write up or file an issue.
---

# Turn an idea into a buildable issue

1. Read `AGENTS.md` and the code and docs the idea touches, so the issue names real files, routes and settings, and
   you know what already exists.
2. Ask only what the code cannot answer and what would change what gets built: at most three questions, together.
   Choose sensible defaults for the rest and list them under Decisions so they can be overruled.
3. Write the issue in the shape of `.github/ISSUE_TEMPLATE/task.md`:
   - **Why**: the problem, in the user's terms, in one or two sentences.
   - **What**: the behaviour wanted, not the implementation.
   - **Acceptance criteria**: a checklist where each line can be checked by a test or by looking at the app, and
     starts with how: `[test]` an automated test proves it, `[look]` looking at the running app proves it, `[live]`
     only the deployed app can (real data, a real bank or email: it is checked after the deploy, by an agent reading
     the live app, `routines/verify.md` in the factory, or by a person where reading cannot prove it). A change to how
     the live app behaves gets at least one `[live]` criterion that can be checked by reading the live app, and names
     what to read: "[live] nights before 2026 have watch sleep: `daily_health` has `asleep_s` on most nights of 2023".
     "Works well" is not a criterion; "[test] a run with no heart rate shows a dash instead of 0" is. Prefer `[test]`
     where one is possible. These lines are the contract: the pull request must carry each one word for word.
   - **Out of scope**: what a keen builder might add and should not.
   - **Decisions**: the defaults you chose.
   - **Pointers**: the files and docs involved.
4. If it would take more than about a day, or touches unrelated parts of the app, split it into issues that can each
   be merged alone, and say in which order. If an agent could not see its own work for this issue (no way to run or
   look at the part it changes), make that missing tool the first issue.
5. Show the draft. Create the issue only after a yes.

**Unattended** (a scheduled run with nobody to answer, starting from an issue labelled `idea`): read the issue's
comments too, since answers to earlier questions are there. Don't ask; choose the defaults and list each under
Decisions, so the owner overrules them by editing the issue. Ask only when no default is sensible: then comment the
questions on the issue and stop. Write the spec into that issue and create no new ones: if it needs splitting (step 4),
write the first part and list the rest under "Next issues" for the owner to file. Keep the owner's original title and
body at the end, quoted. The owner's yes is swapping `spec-ready` for `agent`.
