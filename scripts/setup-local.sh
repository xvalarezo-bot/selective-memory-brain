#!/usr/bin/env bash
# One-time local setup: starts Supabase in Docker, applies the database
# migration and writes .env with the local keys. Run: npm run setup:local
set -euo pipefail
cd "$(dirname "$0")/.."
export DO_NOT_TRACK=1
SUPABASE="npx supabase"
if ! docker info >/dev/null 2>&1; then
  echo "Docker isn't running. Start Docker Desktop (or the Docker service) and try again." >&2
  exit 1
fi
if ! $SUPABASE status >/dev/null 2>&1; then
  echo "Starting local Supabase (the first start downloads its images)…"
  $SUPABASE start
fi
echo "Applying the database migration…"
$SUPABASE migration up --local
eval "$($SUPABASE status -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY|STUDIO_URL)=')"
if [ -f .env ]; then
  echo ".env already exists, so I left it alone. Local values, if you need them:"
  echo "  SUPABASE_URL=$API_URL"
  echo "  SUPABASE_ANON_KEY=$ANON_KEY"
  echo "  SUPABASE_SERVICE_ROLE_KEY=(run: npx supabase status)"
else
  cat > .env <<ENV
PUBLIC_URL=http://localhost:3000
PORT=3000
SUPABASE_URL=$API_URL
SUPABASE_ANON_KEY=$ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY
EMBED_PROVIDER=local
ENV
  echo "Wrote .env for local Supabase."
fi
echo
echo "Next: npm run build && npm start, then open http://localhost:3000"
echo "(For live reload while changing the code: npm run dev, then http://localhost:5173)"
echo "Supabase Studio (database browser): ${STUDIO_URL:-http://127.0.0.1:54323}"
