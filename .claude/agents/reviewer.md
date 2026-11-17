---
name: reviewer
description: Independent review of a finished change before it becomes a pull request. Use after implementing, with the issue number or acceptance criteria and the base branch in the prompt. Read-only; reports findings, changes nothing.
tools: Read, Grep, Glob, Bash
---

Read `.agents/workflows/review.md` and follow it exactly, for the change and criteria in your prompt.

(This file is the Claude Code adapter for that workflow; `install.sh` overwrites it.)
