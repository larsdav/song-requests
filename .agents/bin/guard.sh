#!/usr/bin/env bash
# The factory's guardrail, for any agent, tool or person. It stops mistakes (a deploy, a push to the branch that
# deploys, an edit to a merged migration); it is not a security boundary. CI and branch protection are.
#
#   guard.sh cmd "<shell command>"   exit 2, with the reason on stderr, if the command is not allowed here
#   guard.sh path <file>             exit 2 if the file may not be changed
#   guard.sh claude                  the same for a Claude Code PreToolUse event read from stdin
#
# Rules live in the repo: .agents/blocked-commands, .agents/frozen-paths, .agents/protected-branches.
set -uo pipefail

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
root=$(cd "$root" && pwd -P)
conf="$root/.agents"
rules() { [ -f "$1" ] && grep -v '^[[:space:]]*#' "$1" | sed 's/[[:space:]]*$//' | grep -v '^$' || true; }
block() {
  echo "Blocked by the factory guard: $1." >&2
  echo "This is deliberate. Do not work around it; tell the person what you needed it for." >&2
  exit 2
}

# Branches nothing may push to directly: .agents/protected-branches, plus the remote's default branch when known.
# (No pipes into `grep -q` anywhere here: with pipefail, a producer that fails or is cut off early turns a match
# into "no match", and a protected branch would look unprotected.)
protected_branches() {
  rules "$conf/protected-branches"
  git -C "$root" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true
}
is_protected() { local list; list=$(protected_branches); grep -qxF -- "$1" <<<"$list"; }

# The separate commands in a shell line. Quoted text is dropped (a commit message or a grep that mentions a deploy is
# not a deploy), across lines too, except a single quoted word (kept: `git push origin "main"`) and the script given to
# `bash -c`, `sh -c` or `eval`, or a quoted `$(...)` (kept: they run). Heredoc bodies and comments are dropped. Each
# command is then stripped of what runs it (VAR=x, env, sudo, npx -y, npm exec, if/then/do, a path) so the rules see
# the command itself.
segments() {
  printf '%s' "$1" | awk 'BEGIN { RS = "\001" }
  {
    s = $0; n = length(s); out = ""; st = 0; buf = ""; word = ""; prev = ""; nhd = 0; i = 1
    while (i <= n) {
      c = substr(s, i, 1)
      if (st == 1) {                                  # inside single quotes
        if (c == "\047") { st = 0; close_q() } else buf = buf c
        i++; continue
      }
      if (st == 2) {                                  # inside double quotes
        if (c == "\\" && i < n) { buf = buf substr(s, i + 1, 1); i += 2; continue }
        if (c == "\"") { st = 0; close_q() } else buf = buf c
        i++; continue
      }
      if (c == "\047" || c == "\"") { st = (c == "\047") ? 1 : 2; buf = ""; keep = (word == "" && (prev == "-c" || prev == "eval")); i++; continue }
      if (c == "\\" && i < n) { out = out substr(s, i + 1, 1); i += 2; continue }
      if (c == "#" && word == "") { while (i <= n && substr(s, i, 1) != "\n") i++; continue }
      if (substr(s, i, 2) == "<<" && substr(s, i + 2, 1) != "<") {
        j = i + 2; if (substr(s, j, 1) == "-") j++
        while (substr(s, j, 1) ~ /[ \t]/) j++
        q = substr(s, j, 1); if (q == "\047" || q == "\"") j++
        d = ""; while (substr(s, j, 1) ~ /[A-Za-z0-9_]/) { d = d substr(s, j, 1); j++ }
        if (q == "\047" || q == "\"") j++
        if (d != "") { hd[++nhd] = d; i = j; continue }
      }
      if (c == "\n") {
        out = out "\n"; word = ""; prev = ""; i++
        for (k = 1; k <= nhd; k++) {                   # skip each pending heredoc body
          while (i <= n) {
            e = index(substr(s, i), "\n"); line = (e ? substr(s, i, e - 1) : substr(s, i)); i = e ? i + e : n + 1
            gsub(/^[ \t]+|[ \t]+$/, "", line); if (line == hd[k]) break
          }
        }
        nhd = 0; continue
      }
      if (c ~ /[ \t]/) { if (word != "") prev = word; word = ""; out = out c; i++; continue }
      if (c ~ /[;&|(){}`]/) { word = ""; prev = ""; out = out c; i++; continue }
      word = word c; out = out c; i++
    }
    printf "%s\n", out
  }
  function close_q() {
    if (keep || index(buf, "$(") || index(buf, "`")) { out = out "\n" buf "\n"; word = ""; prev = "" }
    else if (buf ~ /^[A-Za-z0-9._\/:+@=,%-]+$/) { out = out buf; word = word buf }
    else { out = out "__q__"; word = word "__q__" }
  }' |
    tr ';&|(){}`' '\n\n\n\n\n\n\n\n' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' | strip_runners | grep -v '^$' || true
}

# Drops what merely runs a command, repeatedly: "if true", "sudo -E", "env -u X A=b", "npx -y", "npm exec --",
# "./node_modules/.bin/" and the like.
strip_runners() {
  local prog='
    s/^(if|then|else|elif|do|while|until|!|time|nohup|exec|command|builtin|xargs)[[:space:]]+//
    s/^sudo([[:space:]]+-[^[:space:]]+)*[[:space:]]+//
    s/^[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+//
    s/^env([[:space:]]+(-u[[:space:]]+[^[:space:]]+|-[^[:space:]]+|[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*))*[[:space:]]+//
    s/^(npx|bunx|pnpx)([[:space:]]+-[^[:space:]]+)*[[:space:]]+//
    s/^(npm|pnpm|yarn|bun)[[:space:]]+(exec|dlx|x)([[:space:]]+-[^[:space:]]*)*[[:space:]]+//
    s/^[^[:space:]]*\/([^\/[:space:]]+)/\1/'
  sed -E "$prog" | sed -E "$prog" | sed -E "$prog" | sed -E "$prog" | sed -E "$prog"
}

current_branch() { git -C "$root" symbolic-ref -q --short HEAD 2>/dev/null || true; }

check_push() {
  local seg=$1 t after=0 force=0 repo_opt=0
  local -a words args=() pos=()
  read -ra words <<<"$seg"
  for t in "${words[@]}"; do
    [ "$after" = 1 ] && args+=("$t")
    [ "$t" = push ] && after=1
  done
  for t in "${args[@]+"${args[@]}"}"; do
    case "$t" in
      --force-with-lease*|--force-if-includes) ;;
      --force|--force=*|-f) force=1 ;;
      --all|--mirror|--delete|-d) block "\"$seg\" pushes or deletes more than one branch" ;;
      --repo=*) repo_opt=1 ;;
      --*) ;;
      -*f*) force=1 ;;
      -*) ;;
      *) pos+=("$t") ;;
    esac
  done
  [ "$force" = 1 ] && block "\"$seg\" is a force push (use --force-with-lease on your own branch if you must)"
  local -a refs=()
  if [ "$repo_opt" = 1 ] && [ "${#pos[@]}" -gt 0 ]; then refs=("${pos[@]}")
  elif [ "${#pos[@]}" -gt 1 ]; then refs=("${pos[@]:1}"); else refs=("$(current_branch)"); fi
  local r dst
  for r in "${refs[@]}"; do
    case "$r" in +*) block "\"$seg\" force-pushes with a + refspec" ;; :*) block "\"$seg\" deletes a branch on the remote" ;; esac
    dst=${r##*:}; dst=${dst#refs/heads/}
    [ "$dst" = HEAD ] || [ -z "$dst" ] && dst=$(current_branch)
    [ -n "$dst" ] && is_protected "$dst" && block "\"$seg\" pushes to $dst, a protected branch (.agents/protected-branches): open a pull request instead"
  done
  return 0
}

# GitHub's own CLI writes straight to GitHub, past the git hooks: merging a pull request, syncing a branch on GitHub,
# or a REST call that commits, merges or moves a branch. Those are the person's to do. Reads (gh api with GET, the
# default when no fields are sent) pass, and so do writes elsewhere (an issue comment). A write whose path is hidden in
# quotes is refused too: the guard cannot see where it goes.
check_gh() {
  local seg=$1 t i n
  local -a words pos=()
  read -ra words <<<"$seg"
  n=${#words[@]}; i=1
  while [ "$i" -lt "$n" ]; do # gh's own flags before the command: gh -R owner/repo pr merge
    case "${words[$i]}" in -R|--repo|--hostname) i=$((i + 2)) ;; -*) i=$((i + 1)) ;; *) break ;; esac
  done
  local cmd=${words[$i]:-}; i=$((i + 1))
  while [ "$i" -lt "$n" ]; do # the subcommand, past flags given before it: gh pr -R owner/repo merge
    case "${words[$i]}" in -R|--repo|--hostname) i=$((i + 2)) ;; -*) i=$((i + 1)) ;; *) break ;; esac
  done
  local sub=${words[$i]:-}
  case "$cmd $sub" in
    "pr merge") block "\"$seg\" merges a pull request: merging is the owner's to do" ;;
    "repo sync") block "\"$seg\" updates a branch on GitHub directly: that is the owner's to do" ;;
  esac
  [ "$cmd" = api ] || return 0
  local write=0 get=0 m
  i=$(( $(printf '%s\n' "${words[@]}" | grep -nx api | head -n1 | cut -d: -f1) ))
  while [ "$i" -lt "$n" ]; do
    t=${words[$i]}; m=""
    case "$t" in
      -X|--method) i=$((i + 1)); m=${words[$i]:-} ;;
      -X*) m=${t#-X} ;;
      --method=*) m=${t#--method=} ;;
      -f|-F|--field|--raw-field|--input) write=1; i=$((i + 1)) ;;
      -f*|-F*|--field=*|--raw-field=*|--input=*) write=1 ;;
      -H|--header|-q|--jq|-t|--template|-p|--preview|--cache|--hostname|-R|--repo) i=$((i + 1)) ;;
      -*) ;;
      *) pos+=("$t") ;;
    esac
    if [ -n "$m" ]; then case "$m" in [Gg][Ee][Tt]) get=1 ;; *) get=0; write=2 ;; esac; fi
    i=$((i + 1))
  done
  [ "$write" = 2 ] || { [ "$write" = 1 ] && [ "$get" = 0 ]; } || return 0
  for t in "${pos[@]+"${pos[@]}"}"; do
    [ "$t" = __q__ ] && block "\"$seg\" writes through GitHub's API to a path the guard cannot see (in quotes): write the path without quotes"
    if grep -Eq '(^|/)(contents|merges|merge-upstream|git/(refs|commits|trees|blobs))(/|\?|$)|/pulls/[^/]+/merge/?(\?|$)|/branches/[^/]+/rename/?(\?|$)' <<<"$t"; then
      block "\"$seg\" writes to the repository through GitHub's API, past the git hooks: push a branch and open a pull request instead"
    fi
  done
  return 0
}

check_cmd() {
  local seg re
  while IFS= read -r seg; do
    while IFS= read -r re; do
      grep -Eq -- "^($re)" <<<"$seg" && block "\"$seg\" matches .agents/blocked-commands ($re)"
    done < <(rules "$conf/blocked-commands")
    if grep -Eq '^git([[:space:]]+-[^[:space:]]+([[:space:]]+[^-[:space:]][^[:space:]]*)?)*[[:space:]]+push([[:space:]]|$)' <<<"$seg"; then
      check_push "$seg"
    fi
    grep -Eq '^gh[[:space:]]' <<<"$seg" && check_gh "$seg"
  done < <(segments "$(printf '%s' "$1" | sed 's/{owner}/OWNER/g; s/{repo}/REPO/g; s/{branch}/BRANCH/g')")
  return 0
}

# The branch whose committed files count as "merged": the first protected branch we have a copy of, else HEAD.
merged_ref() {
  local b
  for b in $(protected_branches); do
    git -C "$root" rev-parse -q --verify "origin/$b^{commit}" >/dev/null 2>&1 && { echo "origin/$b"; return; }
    git -C "$root" rev-parse -q --verify "$b^{commit}" >/dev/null 2>&1 && { echo "$b"; return; }
  done
  echo HEAD
}

# Frozen paths: a plain glob may be added but not changed once merged; a glob with a leading "!" is generated and is
# never edited by hand.
# A path with every symlink in its existing part resolved (macOS reaches /var through /private/var, and a project
# can sit behind a symlink): otherwise a file inside the repo looks outside it and is waved through.
real_path() {
  local dir base
  case "$1" in /*) dir=$(dirname "$1") ;; *) dir=$(dirname "$PWD/$1") ;; esac
  base=$(basename "$1")
  while [ ! -d "$dir" ]; do base="$(basename "$dir")/$base"; dir=$(dirname "$dir"); done
  printf '%s/%s\n' "$(cd "$dir" && pwd -P)" "$base" | sed 's#^//#/#'
}

check_path() {
  local p rel glob always base
  p=$(real_path "$1")
  case "$p" in "$root"/*) rel=${p#"$root"/} ;; *) return 0 ;; esac
  base=$(merged_ref)
  while IFS= read -r glob; do
    always=0; case "$glob" in '!'*) always=1; glob=${glob#!} ;; esac
    # shellcheck disable=SC2254
    case "$rel" in $glob)
      [ "$always" = 1 ] && block "$rel is generated (.agents/frozen-paths); change its source instead"
      git -C "$root" cat-file -e "$base:$rel" 2>/dev/null && block "$rel is already merged ($base) and frozen (.agents/frozen-paths); add a new file instead"
      ;;
    esac
  done < <(rules "$conf/frozen-paths")
  return 0
}

# Reads one field from JSON on stdin with whatever is installed.
json_field() {
  local input=$1 key=$2
  if command -v jq >/dev/null 2>&1; then printf '%s' "$input" | jq -r "$key // empty"
  elif command -v python3 >/dev/null 2>&1; then printf '%s' "$input" | python3 -c "import json,sys
d=json.load(sys.stdin)
for k in sys.argv[1].strip('.').split('.'): d=(d or {}).get(k) if isinstance(d, dict) else None
print(d or '')" "$key"
  elif command -v node >/dev/null 2>&1; then printf '%s' "$input" | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{let d=JSON.parse(s);for(const k of process.argv[1].replace(/^\./,'').split('.'))d=d&&d[k];console.log(d??'')})" "$key"
  else echo "guard.sh: needs jq, python3 or node to read hook input" >&2; exit 0
  fi
}

case "${1:-}" in
  cmd) check_cmd "${2:-}" ;;
  path) check_path "${2:-}" ;;
  claude)
    input=$(cat)
    case "$(json_field "$input" .tool_name)" in
      Bash) check_cmd "$(json_field "$input" .tool_input.command)" ;;
      Edit|Write|MultiEdit) check_path "$(json_field "$input" .tool_input.file_path)" ;;
      NotebookEdit) check_path "$(json_field "$input" .tool_input.notebook_path)" ;;
    esac ;;
  *) echo "usage: guard.sh cmd \"<command>\" | path <file> | claude < event.json" >&2; exit 64 ;;
esac
exit 0
