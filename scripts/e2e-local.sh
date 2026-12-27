#!/usr/bin/env bash
# Runs the end-to-end tests against a LOCAL Supabase stack in Docker.
# It wipes that local database first, so it refuses to touch anything else.
# CI sets E2E_SHARD (2/4: the second of four runners) and E2E_RESULTS (a folder
# for what ran); without them every test runs here, one after the other.
set -euo pipefail
cd "$(dirname "$0")/.."
export DO_NOT_TRACK=1
SUPABASE="npx supabase"
if ! $SUPABASE status >/dev/null 2>&1; then
  echo "Starting local Supabase…"
  $SUPABASE start
fi
eval "$($SUPABASE status -o env | grep -E '^(API_URL|DB_URL|ANON_KEY|SERVICE_ROLE_KEY)=')"
# Guard: the reset below deletes every row. Only ever run it on the local stack.
case "$API_URL" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "Refusing to run: Supabase API is $API_URL, not a local stack." >&2; exit 1 ;;
esac
case "${DB_URL:-}" in
  postgresql://*@127.0.0.1:*|postgresql://*@localhost:*) ;;
  *) echo "Refusing to run: the database is not a local stack." >&2; exit 1 ;;
esac
echo "Resetting the local database to the migrations…"
$SUPABASE db reset --local
export SUPABASE_URL="$API_URL" SUPABASE_ANON_KEY="$ANON_KEY" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
# The local database itself, for tests that hold two sessions open at once.
export LOCAL_DB_URL="$DB_URL"
# Before the build, so a file that would never run stops this at once. The list
# is NUL-separated and goes through a file: names may hold spaces, and a failure
# to make it must not pass for an empty list.
SHARD="${E2E_SHARD:-1/1}"
RESULTS="${E2E_RESULTS:-$(mktemp -d)}"
mkdir -p "$RESULTS"
node_modules/.bin/tsx scripts/e2e-shards.ts files "$SHARD" >"$RESULTS/files"
FILES=()
while IFS= read -r -d '' f; do FILES+=("$f"); done <"$RESULTS/files"
echo "Shard $SHARD runs these ${#FILES[@]} files:"
printf '%s\n' "${FILES[@]}"
npm run build
# The same command as test:e2e and test:drill, for these files, with a line kept
# for each one that ran.
run() {
  local results="$1"; shift
  NODE_ENV=test TSX_TSCONFIG_PATH=web/tsconfig.json node_modules/.bin/tsx --test --test-concurrency=1 \
    --test-reporter=tap --test-reporter-destination=stdout \
    --test-reporter=./scripts/e2e-reporter.ts --test-reporter-destination="$results" "$@"
}
run "$RESULTS/shard-${SHARD%/*}.jsonl" "${FILES[@]}"
# Last, and once, on the first shard, because it wipes the database again: back
# up, rebuild a fresh project from the backup and check it (backup/, docs/BACKUP.md).
case "$SHARD" in 1/*) run "$RESULTS/drill.jsonl" test/drill/*.test.ts ;; esac
