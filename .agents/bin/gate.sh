#!/usr/bin/env bash
# The factory's "done means checked" gate, for any agent harness that can run a command at session start and when
# the agent is about to stop (Claude Code's SessionStart and Stop hooks, and the like).
#
#   gate.sh start   records the tree as it was found, and turns on the git hooks in this clone
#   gate.sh stop    if anything changed since the last pass, runs .agents/check.sh; on failure prints the output
#                   and exits 2, so the agent keeps working. After 3 failures in a row it lets the agent stop, so a
#                   check that cannot pass in this environment never traps a session.
#
# Agents without such hooks run .agents/check.sh themselves (AGENTS.md says so).
set -uo pipefail
# drain the hook's input (unused) without waiting on a terminal or an open pipe nobody writes to
[ -t 0 ] || while IFS= read -r -t 1 _; do :; done
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
check="$root/.agents/check.sh"
[ -f "$check" ] || exit 0
state="$(git -C "$root" rev-parse --absolute-git-dir)/factory-gate"
# what the tree looks like: the commit, tracked changes, and the content of new (untracked, not ignored) files
tree() {
  { git -C "$root" rev-parse HEAD; git -C "$root" status --porcelain; git -C "$root" diff HEAD
    git -C "$root" ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do printf '%s ' "$f"; cksum < "$root/$f"; done
  } 2>/dev/null | cksum
}
now=$(tree)

case "${1:-stop}" in
  start)
    printf '%s\n0\n' "$now" > "$state"
    hp=$(git -C "$root" config --get core.hooksPath || true)
    if [ -z "$hp" ]; then git -C "$root" config core.hooksPath .agents/git-hooks
    elif [ "$hp" != .agents/git-hooks ]; then echo "factory: core.hooksPath is $hp, so the factory's git hooks are off" >&2; fi
    exit 0 ;;
  stop) ;;
  *) echo "usage: gate.sh start | stop" >&2; exit 64 ;;
esac

passed=$(sed -n 1p "$state" 2>/dev/null); fails=$(sed -n 2p "$state" 2>/dev/null); fails=${fails:-0}
[ "$now" = "$passed" ] && exit 0
if out=$(bash "$check" 2>&1); then printf '%s\n0\n' "$now" > "$state"; exit 0; fi
fails=$((fails + 1))
if [ "$fails" -ge 3 ]; then printf '%s\n0\n' "$passed" > "$state"; exit 0; fi
printf '%s\n%s\n' "$passed" "$fails" > "$state"
{ echo "The check failed (.agents/check.sh), attempt $fails of 3. Fix the cause; do not weaken or skip the check."
  echo "If it cannot pass for a reason outside your change, say so plainly."
  echo; printf '%s\n' "$out" | tail -n 60; } >&2
exit 2
