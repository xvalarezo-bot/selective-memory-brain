#!/usr/bin/env bash
# Runs the end-to-end tests against a LOCAL Supabase stack in Docker.
# It wipes that local database first, so it refuses to touch anything else.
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
npm run build
npm run test:e2e
# Last, because it wipes the database again: back up, rebuild a fresh project
# from the backup and check it (backup/, docs/BACKUP.md).
npm run test:drill
