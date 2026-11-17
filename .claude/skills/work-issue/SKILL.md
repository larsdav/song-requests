---
name: work-issue
description: Take one issue from spec to a reviewed pull request - plan, build, check, independent review, pull request. Use when asked to work, build, fix or pick up an issue by number.
argument-hint: <issue number>
---

Read `.agents/workflows/work-issue.md` and follow it exactly. The issue is: $ARGUMENTS. For step 6, the independent review, use the `reviewer` agent.

(This file is the Claude Code adapter for that workflow. The workflow itself is agent-neutral; change it
in the factory repository, not here: `install.sh` overwrites this file.)
