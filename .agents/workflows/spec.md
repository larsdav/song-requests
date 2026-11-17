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
   - **Acceptance criteria**: a checklist where each line can be checked by a test or by looking at the app.
     "Works well" is not a criterion; "a run with no heart rate shows a dash instead of 0" is.
   - **Out of scope**: what a keen builder might add and should not.
   - **Decisions**: the defaults you chose.
   - **Pointers**: the files and docs involved.
4. If it would take more than about a day, or touches unrelated parts of the app, split it into issues that can each
   be merged alone, and say in which order. If an agent could not see its own work for this issue (no way to run or
   look at the part it changes), make that missing tool the first issue.
5. Show the draft. Create the issue only after a yes.
