#!/usr/bin/env bash
# The bilingual cue eval in one go: made-up memories with cues in one language
# against the same memories with cues in two, always four cues each. On the
# local Supabase stack, which must be running; live is never touched.
#
#   bash scripts/eval/bilingual.sh                    # the test embedder, free (letters, not meaning)
#   bash scripts/eval/bilingual.sh local              # MiniLM, free
#   KEY_SECRET=openai-recall-key KEY_PROJECT=<project> bash scripts/eval/bilingual.sh local openai-large
#
# openai-large sends the made-up texts to OpenAI once and stops before it could
# cost 2 cents. Vectors are kept in OUT, the same file accents.sh uses, so texts
# already there aren't sent again. The key comes from Secret Manager into that
# one command and is never printed.
#
# Prints counts only. The accounts it makes are removed at the end.
set -euo pipefail
cd "$(dirname "$0")/../.."
stop() { echo "STOP: $*" >&2; exit 1; }
OUT=${OUT:-$HOME/miss-eval/accents}
[ $# -gt 0 ] || set -- hash-large
for e in "$@"; do case "$e" in hash|hash-large|local|openai-large) ;; *) stop "unknown embedder $e" ;; esac; done

eval "$(DO_NOT_TRACK=1 npx --yes supabase status -o env 2>/dev/null | grep -E '^(API_URL|SERVICE_ROLE_KEY)=' || true)"
case "${API_URL:-}" in http://127.0.0.1:*|http://localhost:*) ;; *) stop "the local Supabase stack is not running (npx supabase start)" ;; esac
DO_NOT_TRACK=1 npx --yes supabase migration up --local >/dev/null 2>&1 || stop "could not bring the local database up to date (npx supabase migration up --local)"
KEY=""
for e in "$@"; do if [ "$e" = openai-large ]; then
  KEY=${OPENAI_API_KEY:-$(gcloud secrets versions access latest --secret="${KEY_SECRET:?set KEY_SECRET to the name of the secret that holds the OpenAI key}" ${KEY_PROJECT:+--project="$KEY_PROJECT"})}
  [ -n "$KEY" ] || stop "the OpenAI key is empty"
fi; done
mkdir -p "$OUT"
for e in "$@"; do
  SUPABASE_URL="$API_URL" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" OPENAI_API_KEY="$([ "$e" = openai-large ] && printf %s "$KEY" || true)" \
    npx tsx scripts/eval/bilingual.ts run --embedder "$e" --out "$OUT/bilingual-$e.json" --cache "$OUT/vectors-$e.json" --max-usd 0.02
done
# On the built-in model, once more without the guard: what it changes.
for e in "$@"; do if [ "$e" = local ]; then
  SUPABASE_URL="$API_URL" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" npx tsx scripts/eval/bilingual.ts run --embedder local --no-guard --out "$OUT/bilingual-local-no-guard.json"
  echo; npx tsx scripts/eval/bilingual.ts guard "$OUT/bilingual-local-no-guard.json" "$OUT/bilingual-local.json"
fi; done
for e in "$@"; do echo; npx tsx scripts/eval/bilingual.ts show "$OUT/bilingual-$e.json"; done
