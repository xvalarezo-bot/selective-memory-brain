#!/usr/bin/env bash
# Loads a backup made by backup/export.sh into a FRESH Supabase project whose
# migrations are already applied (npx supabase db push --remote).
#
#   RESTORE_DATABASE_URL=postgres://... backup/restore.sh [--reset-passwords] smb-YYYYMMDDTHHMMSSZ.sql.gz
#
# Before loading, it checks the file is a complete data-only dump of this
# format (backup/tables.txt), with every listed table and nothing else in it:
# no table missing, none left out on purpose, no other SQL. It refuses a database
# that already has accounts or memories. It then loads everything in one
# transaction and commits only after both of these ran to the end:
#   check.sql   every foreign key holds: no row points at a row that isn't there
#   revoke.sql  every app token and open invite link from the backup is revoked,
#               and links already emailed (password reset, confirmation, email
#               change) stop working (with --reset-passwords, every password too)
# Anything else, an error, a missing step or a file that stops early, rolls the
# whole restore back.
#
# PSQL can name another psql command (17 or newer; the dump uses \restrict).
# It prints table names, row counts, error codes and constraint names only,
# never any row: database errors are cut down to those before they're shown.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

reset_passwords=off
if [[ "${1:-}" == "--reset-passwords" ]]; then reset_passwords=on; shift; fi
file="${1:?usage: restore.sh [--reset-passwords] <backup .sql.gz>}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is not set}"
read -r -a PSQL_CMD <<< "${PSQL:-psql}"
psql_() { "${PSQL_CMD[@]}" -X -v ON_ERROR_STOP=1 --dbname="$RESTORE_DATABASE_URL" "$@"; }
stop() { echo "Restore stopped, nothing was saved: $*" >&2; exit 1; }

# The steps that must run before the commit, each ending with its marker line.
for step in check.sql revoke.sql; do
  [[ -s "$here/$step" ]] || stop "$here/$step is missing."
  grep -q ":'restore_nonce'" "$here/$step" || stop "$here/$step does not record that it ran."
done
[[ -s "$here/tables.txt" && -s "$here/validate-dump.awk" ]] || stop "tables.txt or validate-dump.awk is missing from $here."

gzip -t "$file" 2>/dev/null || stop "$file is not a readable gzip file."
if ! gzip -dc "$file" | tail -n 5 | grep -q -- "-- PostgreSQL database dump complete"; then
  stop "$file is not a complete backup."
fi
tables="$(awk '$1 !~ /^#/ && $2 == "backup" { printf "%s ", $1 }' "$here/tables.txt")"
format="$(awk '$1 == "format" { print $2 }' "$here/tables.txt")"
[[ "$format" =~ ^[0-9]+$ ]] || stop "tables.txt in $here has no format line."
gzip -dc "$file" | awk -v tables="$tables" -v format="$format" -f "$here/validate-dump.awk" || stop "$file was refused before loading."

existing="$(psql_ -tA -c "select (select count(*) from auth.users) + (select count(*) from public.memories)")"
if [[ "$existing" != "0" ]]; then
  stop "the target already has accounts or memories; restore only into a fresh project."
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
umask 077
nonce="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"

# replica: skips triggers and foreign-key checks while loading, as Supabase's own
# restore guide does, so rows load in any order. check.sql then checks every
# foreign key itself. COMMIT is reached only if both steps set their marker to
# this run's random value, which nothing in the backup can know.
set +e
{ echo "BEGIN;"
  echo "SET session_replication_role = replica;"
  gzip -dc "$file" || exit 1   # a failed read ends the input before COMMIT
  echo "SET session_replication_role = origin;"
  cat "$here/check.sql" "$here/revoke.sql" || exit 1
  cat <<'SQL'
SELECT coalesce(current_setting('smb.restore_checked', true) = :'restore_nonce'
            and current_setting('smb.restore_revoked', true) = :'restore_nonce', false) AS smb_restore_ok \gset
\if :smb_restore_ok
COMMIT;
\echo restore-committed :restore_nonce
\else
ROLLBACK;
\endif
SQL
} | psql_ -q -v VERBOSITY=verbose -v SHOW_CONTEXT=errors -v restore_nonce="$nonce" -v reset_passwords="$reset_passwords" \
      -f - > "$work/out" 2> "$work/err"
status=$?
set -e

if [[ $status -ne 0 ]] || ! grep -qx "restore-committed $nonce" "$work/out"; then
  # Database errors can quote whole rows (DETAIL "Failing row contains ...",
  # CONTEXT "COPY memories, line 3: ..."). Show only the error code and the
  # names of the constraint, table and line, never the message's own text,
  # except check.sql's own message, which names constraints only.
  line="$(grep -m1 -E 'ERROR:  [0-9A-Z]{5}: ' "$work/err" || true)"
  code="$(sed -nE 's/.*ERROR:  ([0-9A-Z]{5}): .*/\1/p' <<< "$line")"
  msg="$(sed -nE 's/.*ERROR:  [0-9A-Z]{5}: //p' <<< "$line")"
  if [[ "$code" == P0001 && "$msg" =~ ^Restore\ stopped,\ nothing\ was\ saved:\ rows\ point\ at\ missing\ rows:\ [A-Za-z0-9_\ \(\),]+$ ]]; then
    echo "$msg" >&2; exit 1
  fi
  constraint="$(sed -nE 's/.*constraint "([A-Za-z0-9_]+)".*/\1/p' <<< "$msg")"
  table="$(sed -nE 's/.*(on table|of relation|relation) "([A-Za-z0-9_]+)".*/\2/p' <<< "$msg")"
  where="$(grep -m1 -oE '^CONTEXT:  COPY [A-Za-z0-9_]+, line [0-9]+' "$work/err" | sed 's/^CONTEXT:  //' || true)"
  if [[ -n "$code" ]]; then
    stop "database error $code${constraint:+, constraint $constraint}${table:+ on $table}${where:+ ($where)}."
  elif [[ $status -eq 0 ]]; then
    stop "the checks did not finish, so the restore was rolled back."
  else
    stop "psql failed (exit $status) before the restore could commit."
  fi
fi

echo "Restored $file. App tokens, open invite links and emailed sign-in links from the backup are revoked; people reconnect their apps."
if [[ "$reset_passwords" == on ]]; then echo "Passwords from the backup are cleared; people set new ones with Forgot password."; fi
echo "Row counts:"
psql_ -tA -F ' ' -c "select 'auth.users', count(*) from auth.users
  union all select 'public.memories', count(*) from public.memories
  union all select 'public.memory_cues', count(*) from public.memory_cues
  union all select 'public.friendships', count(*) from public.friendships
  union all select 'public.projects', count(*) from public.projects
  union all select 'public.todos', count(*) from public.todos
  union all select 'public.rooms', count(*) from public.rooms"
