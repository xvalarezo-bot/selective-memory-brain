#!/usr/bin/env bash
# The paired accent and language eval, both sides in one go: the matchers from
# before 20270127000000_accent_folding, then with it. Made-up cases only, on
# the local Supabase stack, which must be running; live is never touched.
#
#   bash scripts/eval/accents.sh                      # the test embedder, free
#   bash scripts/eval/accents.sh local                # MiniLM, free
#   KEY_SECRET=openai-recall-key KEY_PROJECT=<project> bash scripts/eval/accents.sh local openai-large
#
# openai-large sends the made-up texts to OpenAI once (about 0.2 cents, never
# more than 5) and keeps the vectors in OUT, so a second run is free. The key
# comes from Secret Manager into that one command and is never printed.
#
# Prints case counts and scores only. The numbers are also kept in OUT
# (default ~/miss-eval/accents). The accounts it makes are removed at the end.
set -euo pipefail
cd "$(dirname "$0")/../.."
stop() { echo "STOP: $*" >&2; exit 1; }
UP=supabase/migrations/20270127000000_accent_folding.sql
DOWN=supabase/rollback/20270127000000_accent_folding_down.sql
OUT=${OUT:-$HOME/miss-eval/accents}
[ $# -gt 0 ] || set -- hash hash-large
for e in "$@"; do case "$e" in hash|hash-large|local|openai-large) ;; *) stop "unknown embedder $e" ;; esac; done

eval "$(DO_NOT_TRACK=1 npx --yes supabase status -o env 2>/dev/null | grep -E '^(API_URL|SERVICE_ROLE_KEY)=' || true)"
case "${API_URL:-}" in http://127.0.0.1:*|http://localhost:*) ;; *) stop "the local Supabase stack is not running (npx supabase start)" ;; esac
DBC="supabase_db_$(basename "$(sed -nE 's/.*"project_id": *"([^"]+)".*/\1/p' supabase/config.jsonc | head -1)")"
docker ps --format '{{.Names}}' | grep -qx "$DBC" || stop "this project's local database ($DBC) is not running"
db() { docker exec -i "$DBC" psql -U postgres -X -q -tA -v ON_ERROR_STOP=1 "$@"; }
has() { db -c "select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'memory_cues' and column_name = 'cue_fold'"; }
[ "$(db -c "select count(*) from supabase_migrations.schema_migrations where version = '20270126000000'")" = 1 ] || stop "the local database is behind; run: npx supabase migration up --local"
up() { [ "$(has)" = 1 ] || db -1 < "$UP"; }
down() { [ "$(has)" = 0 ] || db < "$DOWN"; }

START=$(has)
# However this ends, the local database keeps the matchers it started with.
trap '[ "$START" = 1 ] && up || down' EXIT
KEY=""
for e in "$@"; do if [ "$e" = openai-large ]; then
  KEY=${OPENAI_API_KEY:-$(gcloud secrets versions access latest --secret="${KEY_SECRET:?set KEY_SECRET to the name of the secret that holds the OpenAI key}" ${KEY_PROJECT:+--project="$KEY_PROJECT"})}
fi; done
mkdir -p "$OUT"
run() { # side, embedder
  SUPABASE_URL="$API_URL" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" OPENAI_API_KEY="$([ "$2" = openai-large ] && printf %s "$KEY" || true)" \
    npx tsx scripts/eval/accents.ts run --embedder "$2" --out "$OUT/$1-$2.json" --cache "$OUT/vectors-$2.json"
}
down; for e in "$@"; do run before "$e"; done
up;   for e in "$@"; do run after "$e"; done
for e in "$@"; do echo; npx tsx scripts/eval/accents.ts compare "$OUT/before-$e.json" "$OUT/after-$e.json"; done
