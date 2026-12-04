#!/usr/bin/env bash
# Reads the review record in a pull request's description: its acceptance criteria, each with a kind and its evidence,
# and the independent review pasted under "## Review". Auto-merge runs it (the copy on the deploy branch, never the
# pull request's) and merges only when the record is complete; after-deploy runs it to list the criteria that can only
# be proven on the live app. It reads text and prints; it changes nothing and calls nothing.
#
#   review-record.sh check <pr-body> <changed-files> [<issue-body> ...]
#       exit 0: the record is complete. exit 1: it is not, with one reason a line on stdout.
#   review-record.sh issue <pr-body>    the issues the pull request closes ("Closes #12"), one number a line
#   review-record.sh live <pr-body>     the criteria marked [live], one a line
#
# The record, as .github/pull_request_template.md lays it out:
#   ## Acceptance criteria
#   - [ ] [test] A run with no heart rate shows a dash — evidence: test "no heart rate shows a dash"
#     a kind ([test] proven by an automated test, [look] by looking at the app, [live] only on the deployed app) and
#     evidence after "evidence:". Lines indented under a criterion (its sub-points) are part of it. The ticks are the
#     author's and decide nothing.
#   ## Review
#   CRITERION 1: met — <the reviewer's evidence>     one per criterion, in order (a [live] one may be "after deploy")
#   VERDICT: ready
#     or "REVIEW: skipped (documentation only)" when every changed file is documentation (.md outside the app's own
#     folders). The review is pasted as it came: its own headings and code blocks stay in it, and bold, backticks or a
#     quote mark around a line are read through. Only the template's next heading (Checked, Notes) ends it.
# With issue bodies, every criterion in each issue must be in the pull request word for word (case, spacing and the
# punctuation at its end aside) and of the same kind when the issue gives one: criteria may be added, never dropped,
# reworded or moved to a weaker kind. HTML comments are ignored, so the template's hints never count.
#
# A check against mistakes, not a security boundary: whoever writes the description writes the record.
set -uo pipefail

# The record as tab-separated lines:  crit <n> <kind, - for none> <has evidence 0|1> <text>, rev <n> <verdict>, verdict <text>,
# review <text>, closes <number>, unclosed (a code block never closed: what follows it was not read). Comments are
# dropped first (they may span lines); lines inside a code block are quoted text and never count.
parse() {
  tr -d '\r' < "$1" | awk '
    function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
    function indent(s) { match(s, /^[ \t]*/); return RLENGTH }
    function flush(   t, kind, ev, e, i, k, np, part, found) {
      if (!pending) return
      pending = 0; np = split(ctext, part, "\001"); t = ""; ev = 0; found = 0
      for (k = 1; k <= np; k++) {   # evidence runs to the end of its own line: sub-points after it are still the criterion
        i = found ? 0 : index(tolower(part[k]), "evidence:")
        if (i) {
          found = 1; e = trim(substr(part[k], i + 9)); gsub(/[.…()]/, "", e); ev = (trim(e) != "") ? 1 : 0
          part[k] = trim(substr(part[k], 1, i - 1)); sub(/[ \t]*(—|–|-|:|,|;|\(|\[)+$/, "", part[k])
        }
        if (part[k] != "") t = (t == "") ? part[k] : t " " part[k]
      }
      kind = ""; t = trim(t)
      if (match(t, /^\[[A-Za-z]+\]/)) { kind = tolower(substr(t, 2, RLENGTH - 2)); t = trim(substr(t, RLENGTH + 1)) }
      n++; print "crit\t" n "\t" (kind == "" ? "-" : kind) "\t" ev "\t" t
    }
    # a line of the review as written, without the decoration around it: > quote, ** bold, `code`, a list mark
    function bare(s) { s = trim(s); sub(/^([>*_`]+|[-+] |[0-9]+[.)] )[ \t>*_`]*/, "", s); sub(/[ \t*_`]+$/, "", s); return s }
    function val(s) { s = trim(s); gsub(/[*_`]/, "", s); return tolower(trim(s)) }   # **met** - x, `met`: the word itself
    {
      s = $0; out = ""
      while (1) {
        if (inc) { i = index(s, "-->"); if (!i) { s = ""; break }; s = substr(s, i + 3); inc = 0 }
        i = index(s, "<!--"); if (!i) { out = out s; break }
        out = out substr(s, 1, i - 1); s = substr(s, i + 4); inc = 1
      }
      line = out
      if (match(line, /^ ? ? ?(```+|~~~+)/)) {   # a code block: its lines are quoted, never the record itself
        f = substr(line, RSTART, RLENGTH); sub(/^ +/, "", f); r = substr(line, RSTART + RLENGTH)
        if (!fence && !(substr(f, 1, 1) == "`" && index(r, "`"))) { fence = f; flush(); next }
        if (fence && substr(f, 1, 1) == substr(fence, 1, 1) && length(f) >= length(fence) && r ~ /^[ \t]*$/) { fence = ""; next }
      }
      if (fence) next
      if (match(line, /^#+[ \t]+/)) {
        h = tolower(trim(substr(line, RLENGTH + 1)))
        # the review is pasted whole: a heading of its own (### Findings, ### Notes) is part of it; only one of the
        # template headings, at its level (## Checked), ends it
        if (sec != "review" || (line ~ /^##[ \t]/ && h ~ /^(what changed|acceptance criteria|review|checked|notes)/)) {
          flush(); sec = (h ~ /^acceptance criteria/) ? "ac" : (h ~ /^review/) ? "review" : "other"
          next
        }
      }
      low = tolower(line); rest = low
      while (match(rest, /(^|[^a-z0-9_\/])(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)([ \t]*:)?[ \t]+#[0-9]+/)) {
        m = substr(rest, RSTART, RLENGTH); rest = substr(rest, RSTART + RLENGTH)
        if (rest ~ /^[a-z0-9_]/) continue
        sub(/.*#/, "", m); if (!(m in said)) { said[m] = 1; print "closes\t" m }
      }
      if (sec == "ac") {
        if (match(line, /^[ \t]*[-*][ \t]+\[[ xX]\][ \t]+/)) {
          t = trim(substr(line, RLENGTH + 1))
          if (pending && indent(line) > cind) { ctext = ctext "\001" trim(line); next }
          flush(); pending = 1; cind = indent(line); ctext = t; next
        }
        if (pending && line ~ /^[ \t]+[^ \t]/) { ctext = ctext "\001" trim(line); next }
        if (line ~ /[^ \t]/) flush()
      }
      if (sec == "review") {
        b = bare(line); u = toupper(b)
        if (match(u, /^CRITERION[ \t]+[0-9]+[ \t]*:/)) {
          k = substr(u, RSTART, RLENGTH); gsub(/[^0-9]/, "", k); print "rev\t" k "\t" val(substr(b, RLENGTH + 1))
        } else if (match(u, /^VERDICT[ \t]*:/)) print "verdict\t" val(substr(b, RLENGTH + 1))
        else if (match(u, /^REVIEW[ \t]*:/)) print "review\t" val(substr(b, RLENGTH + 1))
      }
    }
    END { flush(); if (fence != "") print "unclosed" }'
}

# a criterion as compared with the issue: lower case, one space between words, no punctuation at the end or before a
# space (where "evidence:" may have been cut out of a criterion with sub-points)
norm() { tr 'A-Z' 'a-z' | tr -s ' \t' '  ' | sed -E 's/^ //; s/[.:;,]+ / /g; s/([ .:;,(-]|—|–)+$//'; }
# a word said as a whole: "met", "met - the test", "met: x", "met (x)"; never "met partially" or "ready-ish"
said() { printf '%s\n' "$2" | grep -Eq "^$1([[:space:]]*\$|[[:space:]]*([:(,;.]|—|–)|[[:space:]]+-)"; }

mode=${1:-}
case "$mode" in
  issue) parse "${2:?pr body file}" | awk -F'\t' '$1 == "closes" { print $2 }' ;;
  live) parse "${2:?pr body file}" | awk -F'\t' '$1 == "crit" && $3 == "live" { print $5 }' ;;
  check)
    rec=$(parse "${2:?pr body file}"); files=${3:?changed files list}; shift 3 || shift $#
    reasons=()
    crits=$(awk -F'\t' '$1 == "crit"' <<<"$rec")
    ! grep -qx unclosed <<<"$rec" || reasons+=("the description has a code block (\`\`\`) that is never closed, so what follows it was not read")
    count=$(grep -c . <<<"$crits" || true)
    [ "$count" -gt 0 ] || reasons+=("there are no acceptance criteria (\"- [ ] [test] … — evidence: …\" under \"## Acceptance criteria\")")
    while IFS=$'\t' read -r _ n kind ev text; do
      [ -n "$n" ] || continue
      case "$kind" in
        test|look|live) ;;
        -) reasons+=("criterion $n has no kind: start it with [test], [look] or [live]") ;;
        *) reasons+=("criterion $n has the kind [$kind]; only [test], [look] and [live] are known") ;;
      esac
      [ "$ev" = 1 ] || reasons+=("criterion $n has no evidence after \"evidence:\"")
    done <<<"$crits"
    review=$(awk -F'\t' '$1 == "review" { v = $2 } END { print v }' <<<"$rec")
    case "$review" in
      *"not independent"*) reasons+=("the review was not independent (REVIEW: $review): merge it by hand") ;;
      skipped*)
        # documentation is prose people read: .md outside the app's pages, tests and content (robots.txt, a word pack,
        # a screenshot allow list are not)
        notdocs=$(awk 'NF && (tolower($0) !~ /\.(md|markdown)$/ || tolower($0) ~ /(^|\/)(public|static|assets|tests?|content|src|\.[^\/]*)\//)' "$files" \
          | head -n 3 | paste -sd, - || true)
        [ -z "$notdocs" ] || reasons+=("the review was skipped as documentation only, but these changed files are not documentation: $notdocs")
        ;;
      *)
        verdict=$(awk -F'\t' '$1 == "verdict" { v = $2 } END { print v }' <<<"$rec")
        case "$verdict" in
          "") reasons+=("the review has no VERDICT line: paste the independent review under \"## Review\"") ;;
          *) said ready "$verdict" || reasons+=("the review's verdict is: $verdict") ;;
        esac
        while IFS=$'\t' read -r _ n kind _ _; do
          [ -n "$n" ] || continue
          v=$(awk -F'\t' -v n="$n" '$1 == "rev" && $2 == n { v = $3 } END { print v }' <<<"$rec")
          if [ -z "$v" ]; then reasons+=("the review has no line \"CRITERION $n: …\"")
          elif said met "$v"; then :
          elif said "after deploy" "$v"; then [ "$kind" = live ] || reasons+=("the review left criterion $n for after the deploy, but it is not a [live] criterion")
          else reasons+=("the review says criterion $n is: $v"); fi
        done <<<"$crits"
        ;;
    esac
    ours=$(while IFS=$'\t' read -r _ n kind _ text; do [ -n "$n" ] && printf '%s\t%s\n' "$kind" "$(norm <<<"$text")"; done <<<"$crits")
    for issue in "$@"; do
      [ -r "$issue" ] || continue
      irec=$(parse "$issue")
      ! grep -qx unclosed <<<"$irec" || reasons+=("an issue it closes has a code block (\`\`\`) that is never closed, so its criteria after it were not read")
      while IFS=$'\t' read -r _ n kind _ text; do
        [ -n "$text" ] || continue
        want=$(norm <<<"$text")
        got=$(W=$want awk -F'\t' '$2 == ENVIRON["W"] { print $1; exit }' <<<"$ours")   # not -v: it reads \n in the text
        if [ -z "$got" ]; then reasons+=("the issue's criterion $n is not in the pull request word for word: $text")
        elif [ "$kind" != - ] && [ "$got" != "$kind" ]; then reasons+=("the issue's criterion $n is [$kind], and the pull request makes it [$got]: $text"); fi
      done < <(awk -F'\t' '$1 == "crit"' <<<"$irec")
    done
    [ "${#reasons[@]}" -eq 0 ] && exit 0
    printf '%s\n' "${reasons[@]}"; exit 1
    ;;
  *) echo "usage: review-record.sh check <pr-body> <changed-files> [<issue-body> ...] | issue <pr-body> | live <pr-body>" >&2; exit 64 ;;
esac
