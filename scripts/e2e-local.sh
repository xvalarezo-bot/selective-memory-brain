#!/usr/bin/env bash
# Runs the end-to-end tests against a local Supabase stack (needs Docker).
set -euo pipefail
cd "$(dirname "$0")/.."
export DO_NOT_TRACK=1
SUPABASE="npx supabase"
if ! $SUPABASE status >/dev/null 2>&1; then
  echo "Starting local Supabase…"
  $SUPABASE start
fi
echo "Resetting the local database to the migrations…"
$SUPABASE db reset
eval "$($SUPABASE status -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY)=')"
export SUPABASE_URL="$API_URL" SUPABASE_ANON_KEY="$ANON_KEY" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
npm run build
npm run test:e2e
