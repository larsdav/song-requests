#!/usr/bin/env bash
# Song Requests' one "is the work sound?" command: every script parses, the tests pass (unit tests and the Worker in
# Miniflare with an in-memory D1), and the pages bundle. About 10 seconds, no network, quiet on success.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null
for f in src/worker.js public/*.js public/lib/*.js scripts/*.mjs test/*.mjs; do node --check "$f"; done
out=$(npm test 2>&1) || { printf '%s\n' "$out" | tail -n 40; exit 1; }
node scripts/build.mjs >/dev/null
