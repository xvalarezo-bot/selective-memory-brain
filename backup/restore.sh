#!/usr/bin/env bash
# Loads a backup made by backup/export.sh into a FRESH Supabase project whose
# migrations are already applied (npx supabase db push --remote). It refuses a
# database that already has accounts or memories, loads everything in one
# transaction and rolls it all back if any row points at a row that isn't there.
#
#   RESTORE_DATABASE_URL=postgres://... backup/restore.sh smb-YYYYMMDDTHHMMSSZ.sql.gz
#
# PSQL can name another psql command (17 or newer; the dump uses \restrict).
# It prints table names and row counts only, never any contents.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
file="${1:?usage: restore.sh <backup .sql.gz>}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is not set}"
read -r -a PSQL_CMD <<< "${PSQL:-psql}"
psql_() { "${PSQL_CMD[@]}" -X -v ON_ERROR_STOP=1 --dbname="$RESTORE_DATABASE_URL" "$@"; }

gzip -t "$file"
if ! gzip -dc "$file" | tail -n 5 | grep -q -- "-- PostgreSQL database dump complete"; then
  echo "$file is not a complete backup." >&2; exit 1
fi

existing="$(psql_ -tA -c "select (select count(*) from auth.users) + (select count(*) from public.memories)")"
if [[ "$existing" != "0" ]]; then
  echo "The target already has accounts or memories; restore only into a fresh project." >&2; exit 1
fi

# replica: skips triggers and foreign-key checks while loading, as Supabase's own
# restore guide does, so rows load in any order. check.sql then checks every
# foreign key itself before the transaction commits.
{ echo "SET session_replication_role = replica;"
  gzip -dc "$file"
  echo "SET session_replication_role = origin;"
  cat "$here/check.sql"
} | psql_ --single-transaction -q -f - >/dev/null

echo "Restored $file. Row counts:"
psql_ -tA -F ' ' -c "select 'auth.users', count(*) from auth.users
  union all select 'public.memories', count(*) from public.memories
  union all select 'public.memory_cues', count(*) from public.memory_cues
  union all select 'public.friendships', count(*) from public.friendships
  union all select 'public.projects', count(*) from public.projects
  union all select 'public.todos', count(*) from public.todos
  union all select 'public.rooms', count(*) from public.rooms"
