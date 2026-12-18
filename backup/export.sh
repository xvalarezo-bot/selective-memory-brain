#!/usr/bin/env bash
# Exports every row needed to rebuild all accounts (memories, cues, links,
# friends, shares, projects, to-dos, meetings, tokens, settings and the sign-in
# records) as one gzipped SQL file, and uploads it to a private Cloud Storage
# bucket under a new name, never over an existing file.
#
# Run by the scheduled Cloud Run job built from backup/Dockerfile. See
# docs/BACKUP.md for setup, retention and restore.
#
# Environment:
#   BACKUP_DATABASE_URL  postgres URL of a read-only role (backup/reader-role.sql). Required.
#   BACKUP_BUCKET        bucket name. Without it, BACKUP_OUT must name a local folder instead.
#   BACKUP_PREFIX        folder inside the bucket, default db-export
#   BACKUP_OUT           local folder for the file when there is no bucket (tests, drills)
#   PG_DUMP              pg_dump command, default pg_dump (17 or newer)
#
# It prints the file's name and size only, never any of its contents.
set -euo pipefail

: "${BACKUP_DATABASE_URL:?BACKUP_DATABASE_URL is not set}"
BUCKET="${BACKUP_BUCKET:-}"
PREFIX="${BACKUP_PREFIX:-db-export}"
OUT="${BACKUP_OUT:-}"
METADATA_TOKEN_URL="${METADATA_TOKEN_URL:-http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token}"
GCS_UPLOAD_BASE="${GCS_UPLOAD_BASE:-https://storage.googleapis.com/upload/storage/v1}"
read -r -a PGD <<< "${PG_DUMP:-pg_dump}"

if [[ -z "$BUCKET" && -z "$OUT" ]]; then
  echo "Set BACKUP_BUCKET (or BACKUP_OUT for a local file)." >&2; exit 2
fi
case "$PREFIX" in
  ""|/*|*..*|*[!A-Za-z0-9/_.-]*) echo "BACKUP_PREFIX must be a plain folder name like db-export." >&2; exit 2 ;;
esac

# Rows that are only useful while something is running, so a rebuilt brain
# starts without them: wake sessions and what they already recalled, half-used
# sign-in codes, who is in a meeting room right now, rate-limit counters and
# restores in progress. Their tables are still created by the migrations.
EXCLUDE_DATA=(
  public.brain_sessions
  public.session_recalls
  public.oauth_codes
  public.room_presence
  public.social_attempts
  public.import_runs
  public.import_run_pieces
  public.import_run_chunks
)

args=(--data-only --no-owner --no-privileges --dbname="$BACKUP_DATABASE_URL"
      --table='public.*' --table=auth.users --table=auth.identities)
for t in "${EXCLUDE_DATA[@]}"; do args+=(--exclude-table-data="$t"); done

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="smb-${stamp}.sql.gz"
object="${PREFIX%/}/$(date -u +%Y/%m/%d)/${name}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
umask 077

# One pg_dump run reads every table in one snapshot, so the file is consistent.
"${PGD[@]}" "${args[@]}" > "$work/dump.sql"

# A dump that stopped early has no closing line; never keep or upload one.
if ! tail -n 5 "$work/dump.sql" | grep -q -- "-- PostgreSQL database dump complete"; then
  echo "The dump did not finish; nothing was uploaded." >&2; exit 1
fi
gzip -9 -n -c "$work/dump.sql" > "$work/$name"
rm -f "$work/dump.sql"
gzip -t "$work/$name"
size="$(wc -c < "$work/$name" | tr -d ' ')"

if [[ -z "$BUCKET" ]]; then
  mkdir -p "$OUT"
  mv "$work/$name" "$OUT/$name"
  echo "Saved $OUT/$name ($size bytes)."
  exit 0
fi

token="$(curl -fsS -H 'Metadata-Flavor: Google' "$METADATA_TOKEN_URL" \
  | sed -n 's/.*"access_token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
if [[ -z "$token" ]]; then echo "No access token from the metadata server." >&2; exit 1; fi

enc_object="$(printf '%s' "$object" | sed 's/%/%25/g; s/\//%2F/g')"
# ifGenerationMatch=0: the upload fails if a file with this name exists, so a
# backup is never replaced.
resp="$(curl -fsS -X POST -T "$work/$name" \
  -H "Authorization: Bearer $token" -H "Content-Type: application/gzip" \
  "$GCS_UPLOAD_BASE/b/$BUCKET/o?uploadType=media&ifGenerationMatch=0&name=$enc_object")" \
  || { echo "Upload of $object failed; nothing was replaced." >&2; exit 1; }
stored="$(printf '%s' "$resp" | sed -n 's/.*"size"[[:space:]]*:[[:space:]]*"\([0-9]*\)".*/\1/p')"
if [[ "$stored" != "$size" ]]; then
  echo "Uploaded $object but the bucket reports ${stored:-no} size, not $size bytes." >&2; exit 1
fi
echo "Uploaded gs://$BUCKET/$object ($size bytes)."
