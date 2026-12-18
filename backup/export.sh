#!/usr/bin/env bash
# Exports every row needed to rebuild all accounts (the tables listed in
# backup/tables.txt: memories, cues, links, friends, shares, projects, to-dos,
# meetings, tokens, settings and the sign-in records) as one gzipped SQL file, and uploads it to a private Cloud Storage
# bucket under a new name, never over an existing file.
#
# Run by the scheduled Cloud Run job built from backup/Dockerfile. See
# docs/BACKUP.md for setup, retention and restore.
#
# Environment:
#   BACKUP_DATABASE_URL  postgres URL of a read-only role (backup/reader-role.sql). Required.
#   BACKUP_BUCKET        bucket name. Without it, BACKUP_OUT must name a local folder instead
#                        (never both: a local run never uploads).
#   BACKUP_PREFIX        folder inside the bucket, default db-export
#   BACKUP_OUT           local folder for the file when there is no bucket (tests, drills)
#   PG_DUMP              pg_dump command, default pg_dump (17 or newer)
#
# It prints the file's name and size only, never any of its contents.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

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
if [[ -n "$BUCKET" && -n "$OUT" ]]; then
  echo "Set BACKUP_BUCKET or BACKUP_OUT, not both: a local run never uploads." >&2; exit 2
fi
case "$PREFIX" in
  ""|/*|*..*|*[!A-Za-z0-9/_.-]*) echo "BACKUP_PREFIX must be a plain folder name like db-export." >&2; exit 2 ;;
esac

# The tables to back up, by name (backup/tables.txt). --strict-names makes
# pg_dump fail if any of them is missing, instead of quietly leaving it out.
mapfile -t TABLES < <(awk '$1 !~ /^#/ && $2 == "backup" { print $1 }' "$here/tables.txt")
if [[ ${#TABLES[@]} -lt 2 ]]; then echo "No tables listed in $here/tables.txt." >&2; exit 2; fi
FORMAT="$(awk '$1 == "format" { print $2 }' "$here/tables.txt")"
if [[ ! "$FORMAT" =~ ^[0-9]+$ ]]; then echo "No format line in $here/tables.txt." >&2; exit 2; fi

args=(--data-only --no-owner --no-privileges --strict-names --dbname="$BACKUP_DATABASE_URL")
for t in "${TABLES[@]}"; do args+=(--table="$t"); done

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="smb-${stamp}.sql.gz"
object="${PREFIX%/}/$(date -u +%Y/%m/%d)/${name}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
umask 077

# One pg_dump run reads every table in one snapshot, so the file is consistent.
if ! "${PGD[@]}" "${args[@]}" > "$work/dump.sql"; then
  echo "pg_dump failed; nothing was uploaded." >&2; exit 1
fi

# A dump that stopped early has no closing line; never keep or upload one.
if ! tail -n 5 "$work/dump.sql" | grep -q -- "-- PostgreSQL database dump complete"; then
  echo "The dump did not finish; nothing was uploaded." >&2; exit 1
fi
# Exactly the listed tables must be in it, and nothing but data.
if ! awk -v tables="${TABLES[*]}" -f "$here/validate-dump.awk" "$work/dump.sql"; then
  echo "Nothing was uploaded." >&2; exit 1
fi
# The first line records which table list (format) the backup was made with.
{ printf -- '-- smb-backup format %s\n' "$FORMAT"; cat "$work/dump.sql"; } | gzip -9 -n -c > "$work/$name"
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
