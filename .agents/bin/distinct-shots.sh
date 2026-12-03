#!/usr/bin/env bash
# Fails when two screenshots in a folder are the same picture, byte for byte. A screenshot run that captured one
# screen several times (a view that never loaded, a click that did nothing, a wait that timed out on the same page)
# still passes "the file exists and is not empty" for each of them; only comparing them catches it.
#
#   distinct-shots.sh <folder> [<allowed-list>]
#       exit 0: every picture differs. exit 1: the identical ones are listed, a group a line, or there are no pictures
#       at all (a run that saved none proved nothing). exit 64: no folder.
#   <allowed-list>: a file of groups known to be identical on purpose, one a line, as this script prints them
#   (file names relative to the folder, space-separated, in the order printed; copied with or without the indent);
#   # starts a comment. File names must not contain spaces.
#
# Pictures are .png, .jpg, .jpeg, .webp and .gif files anywhere under the folder.
set -uo pipefail
dir=${1:-}; allowed=${2:-}
[ -n "$dir" ] && [ -d "$dir" ] || { echo "usage: distinct-shots.sh <folder> [<allowed-list>]" >&2; exit 64; }
pics=$(cd "$dir" && find . -type f \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.webp' -o -iname '*.gif' \) | wc -l | tr -d ' ')
[ "$pics" -gt 0 ] || { echo "No pictures in $dir: the screenshot run saved none, so nothing was looked at."; exit 1; }
groups=$(cd "$dir" && find . -type f \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.webp' -o -iname '*.gif' \) \
  | sed 's#^\./##' | LC_ALL=C sort | while IFS= read -r f; do printf '%s\t%s\n' "$(cksum < "$f" | tr ' ' '-')" "$f"; done \
  | awk -F'\t' '{ if (n[$1]++) g[$1] = g[$1] " " $2; else g[$1] = $2 } END { for (k in g) if (n[k] > 1) print g[k] }' | LC_ALL=C sort)
[ -n "$groups" ] || exit 0
if [ -n "$allowed" ] && [ -f "$allowed" ]; then
  groups=$(grep -vxF -f <(sed 's/#.*//; s/^[[:space:]]*//; s/[[:space:]]*$//' "$allowed" | grep -v '^$') <<<"$groups" || true)
  [ -n "$groups" ] || exit 0
fi
echo "These screenshots are identical, so at least one of each group shows the wrong screen:"
sed 's/^/  /' <<<"$groups"
exit 1
