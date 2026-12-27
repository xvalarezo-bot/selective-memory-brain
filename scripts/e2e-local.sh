#!/usr/bin/env bash
# Runs the end-to-end tests against a LOCAL Supabase stack in Docker.
# It wipes that local database first, so it refuses to touch anything else.
# CI sets E2E_SHARD (2/4: the second of four runners) and E2E_RESULTS (a file);
# without them every test runs here, one after the other.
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
# Before the build, so a shard that can't be worked out stops at once.
FILES=""
if [ -n "${E2E_SHARD:-}" ]; then
  FILES="$(node_modules/.bin/tsx scripts/e2e-shards.ts files "$E2E_SHARD")"
  printf 'Shard %s runs these %s files:\n%s\n' "$E2E_SHARD" "$(wc -l <<<"$FILES")" "$FILES"
fi
npm run build
if [ -z "${E2E_SHARD:-}" ]; then
  npm run test:e2e
  # Last, because it wipes the database again: back up, rebuild a fresh project
  # from the backup and check it (backup/, docs/BACKUP.md).
  npm run test:drill
else
  # The same command as test:e2e and test:drill, with this shard's files and a
  # line kept for each file that ran. The drill, once: on the first shard, last.
  run() {
    local results="$1"; shift
    NODE_ENV=test TSX_TSCONFIG_PATH=web/tsconfig.json node_modules/.bin/tsx --test --test-concurrency=1 \
      --test-reporter=tap --test-reporter-destination=stdout \
      --test-reporter=./scripts/e2e-reporter.ts --test-reporter-destination="$results" "$@"
  }
  # shellcheck disable=SC2086
  run "$E2E_RESULTS" $FILES
  case "$E2E_SHARD" in
    1/*)
      run "$E2E_RESULTS.drill" test/drill/*.test.ts
      cat "$E2E_RESULTS.drill" >>"$E2E_RESULTS" ;;
  esac
fi
