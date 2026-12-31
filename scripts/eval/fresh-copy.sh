#!/usr/bin/env bash
# Fresh local copy of one live account's memories and cues, for the recall
# eval, so questions written against memories made after the Phase 2 import
# can be checked. Run by hand in Cloud Shell from a checkout of this repo,
# with the local Supabase stack running:
#
#   SEALED=<questions.json> bash scripts/eval/fresh-copy.sh --check-only
#   SEALED=<questions.json> bash scripts/eval/fresh-copy.sh
#
# It asks for the live project's Session pooler URI (without the password)
# and then the password, which goes to psql through the environment and is
# never echoed or written down. The live database is only read: every live
# session starts with default_transaction_read_only = on, checked before any
# read. Rows go from live straight into the local database through a pipe;
# nothing is written to disk and nothing but counts, column names and the
# first 8 characters of the account id is printed. Errors are terse, so a
# failed row never prints its values.
#
# Stops, in order, each with a STOP line and nothing copied after it:
#   - SEALED missing, not every question with an expected memory names a
#     live id (smb_memory_id), or an id is not a uuid
#   - the local stack is not running, SUPABASE_URL is not local, or the local
#     copy lacks migration 20261228000000
#   - the URI is not a Supabase host, or carries a password
#   - the live session is not read only
#   - the live account is not exactly one (the owner of the migration map,
#     or LIVE_OWNER if set)
#   - any expected id is not one of that account's live memories
#   - the local copy already holds memories for that account
#   (--check-only ends here, having copied nothing)
#   - after the copy, the local counts of memories, active memories, cues and
#     expected ids differ from live
# Then it runs scripts/eval/word-penalty.ts on the copy with --expect-active
# set to the live active count (tolerance 0) and --stop-if-unresolved, and
# saves the output to ~/miss-eval/fresh-out.txt.
#
# The copy keeps the live ids, so expected ids resolve as "same id" and no
# bridge file is needed. Cue embeddings are copied as they are; questions are
# embedded with EMBED_PROVIDER=local (MiniLM, the live embedder). lex_terms is
# generated again on insert; staged_supersedes and staged_names (import staging) are left empty.
# Remove the copy afterwards with: npx --yes supabase stop --no-backup

set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."

stop() { echo "STOP: $*"; exit 1; }
CHECK_ONLY=0
for a in "$@"; do
  case "$a" in
    --check-only) CHECK_ONLY=1 ;;
    *) stop "unknown option $a" ;;
  esac
done

: "${SEALED:?set SEALED to the questions file}"
[ -f "$SEALED" ] || stop "the SEALED file was not found"
for c in jq docker npx; do command -v "$c" >/dev/null || stop "$c is not installed"; done
UUID='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# 1. Expected ids from the questions file: read, checked, never printed.
WITH_EXPECTED=$(jq '[.items[] | select((.expected.smb_memory_id // .expected.xv_memory_id // "") != "")] | length' "$SEALED")
WITH_LIVE=$(jq '[.items[] | select((.expected.smb_memory_id // "") != "")] | length' "$SEALED")
IDS=$(jq -r '[.items[] | .expected.smb_memory_id // empty | ascii_downcase] | unique | .[]' "$SEALED")
N_IDS=$(printf '%s\n' "$IDS" | grep -c . || true)
echo "questions: $(jq '.items | length' "$SEALED"), with an expected memory: $WITH_EXPECTED, with a live id: $WITH_LIVE, distinct live ids: $N_IDS"
[ "$WITH_EXPECTED" -gt 0 ] || stop "no question names an expected memory"
[ "$WITH_LIVE" = "$WITH_EXPECTED" ] || stop "$((WITH_EXPECTED - WITH_LIVE)) questions name no live id"
[ "$(printf '%s\n' "$IDS" | grep -Evc "$UUID" || true)" = 0 ] || stop "an expected id is not a uuid"
ID_LIST=$(printf "'%s'," $IDS); ID_LIST=${ID_LIST%,}

# 2. The local stack.
eval "$(npx --yes supabase status -o env 2>/dev/null | grep -E '^(API_URL|SERVICE_ROLE_KEY)=' || true)"
case "${API_URL:-}" in
  http://127.0.0.1:*|http://localhost:*) echo "local stack: ok" ;;
  *) stop "the local stack is not running, or SUPABASE_URL is not local" ;;
esac
DBC=$(docker ps --format '{{.Names}}' | grep '^supabase_db_' | head -1 || true)
[ -n "$DBC" ] || stop "no local database container"
PSQL_OPTS=(-X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse -v SHOW_CONTEXT=never)
lsql() { docker exec -i "$DBC" psql -U postgres "${PSQL_OPTS[@]}" -At "$@"; }
[ "$(lsql -c "select count(*) from supabase_migrations.schema_migrations where version = '20261228000000'")" = 1 ] \
  || stop "the local copy lacks migration 20261228000000"

# 3. The live database, read only.
read -r -p "Live Session pooler URI (no password): " LIVE_URI
[[ "$LIVE_URI" =~ ^postgres(ql)?://[^/@:]+@([^/:?]+)(:[0-9]+)?/ ]] \
  || stop "that is not a postgres URI with a user and no password"
HOST=${BASH_REMATCH[2]}
case "$HOST" in
  *.pooler.supabase.com|*.supabase.co) echo "live host: $HOST" ;;
  *) stop "the live host is not a Supabase host" ;;
esac
read -r -s -p "Live database password: " PGPASSWORD; echo
export PGPASSWORD
trap 'unset PGPASSWORD' EXIT
rsql() { docker exec -i -e PGPASSWORD "$DBC" psql "$LIVE_URI" "${PSQL_OPTS[@]}" -At -c "set default_transaction_read_only = on" "$@"; }
[ "$(rsql -c "show transaction_read_only")" = on ] || stop "the live session is not read only"
echo "live session: read only"

OWNER=${LIVE_OWNER:-$(rsql -c "select coalesce(string_agg(distinct owner_id::text, ','), '') from public.migration_map where memory_id is not null")}
[[ "$OWNER" =~ $UUID ]] || stop "the live account is not exactly one (set LIVE_OWNER to choose)"
echo "live account: ${OWNER:0:8}"

IFS='|' read -r L_MEM L_ACT L_CUES <<<"$(rsql -c "select (select count(*) from public.memories where owner_id = '$OWNER'), (select count(*) from public.memories where owner_id = '$OWNER' and status = 'active'), (select count(*) from public.memory_cues where owner_id = '$OWNER')")"
IFS='|' read -r L_FOUND L_FOUND_ACT <<<"$(rsql -c "select count(*), count(*) filter (where status = 'active') from public.memories where owner_id = '$OWNER' and id in ($ID_LIST)")"
echo "live: memories $L_MEM, active $L_ACT, cues $L_CUES; expected ids found $L_FOUND of $N_IDS, active $L_FOUND_ACT"
[ "$L_FOUND" = "$N_IDS" ] || stop "$((N_IDS - L_FOUND)) expected ids are not this account's live memories"

[ "$(lsql -c "select count(*) from public.memories where owner_id = '$OWNER'")" = 0 ] \
  || stop "the local copy already holds this account; run npx --yes supabase stop --no-backup, start again, and rerun"

# Columns to copy: the local table's own (not generated) columns that live has too.
copy_cols() {
  local t=$1 lc rc out=() c
  lc=$(lsql -c "select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = '$t' and is_generated = 'NEVER' and column_name not in ('staged_supersedes', 'staged_names')")
  rc=$(rsql -c "select string_agg(column_name, ',') from information_schema.columns where table_schema = 'public' and table_name = '$t'")
  for c in ${lc//,/ }; do [[ ",$rc," == *",$c,"* ]] && out+=("$c"); done
  (IFS=,; echo "${out[*]}")
}
M_COLS=$(copy_cols memories); C_COLS=$(copy_cols memory_cues)
for c in id owner_id status; do [[ ",$M_COLS," == *",$c,"* ]] || stop "memories has no $c column to copy"; done
for c in memory_id owner_id embedding; do [[ ",$C_COLS," == *",$c,"* ]] || stop "memory_cues has no $c column to copy"; done
echo "columns to copy: memories $(tr ',' '\n' <<<"$M_COLS" | wc -l), memory_cues $(tr ',' '\n' <<<"$C_COLS" | wc -l)"

if [ "$CHECK_ONLY" = 1 ]; then echo "CHECK ONLY: all checks passed, nothing copied"; exit 0; fi

# 4. The copy: live to local through a pipe.
if lsql -c "select 1 from auth.users where id = '$OWNER'" | grep -q 1; then
  echo "local account: present"
else
  : "${SERVICE_ROLE_KEY:?}"
  SUPABASE_URL="$API_URL" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" OWNER="$OWNER" node -e '
    import("@supabase/supabase-js").then(async ({ createClient }) => {
      const a = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
      const { error } = await a.auth.admin.createUser({ id: process.env.OWNER, email: "live-copy@example.com", password: crypto.randomUUID(), email_confirm: true });
      if (error) { console.error("STOP: could not create the local account: " + error.message); process.exit(1); }
    })' || exit 1
  echo "local account: created"
fi
copy_table() {
  rsql -c "\\copy (select $2 from public.$1 where owner_id = '$OWNER' order by id) to stdout" \
    | lsql -c "\\copy public.$1 ($2) from stdin" \
    || stop "copying $1 failed; run npx --yes supabase stop --no-backup, start again, and rerun"
}
copy_table memories "$M_COLS"
copy_table memory_cues "$C_COLS"

IFS='|' read -r C_MEM C_ACT C_CUES C_FOUND <<<"$(lsql -c "select (select count(*) from public.memories where owner_id = '$OWNER'), (select count(*) from public.memories where owner_id = '$OWNER' and status = 'active'), (select count(*) from public.memory_cues where owner_id = '$OWNER'), (select count(*) from public.memories where owner_id = '$OWNER' and id in ($ID_LIST))")"
echo "local copy: memories $C_MEM, active $C_ACT, cues $C_CUES; expected ids $C_FOUND of $N_IDS"
[ "$C_MEM|$C_ACT|$C_CUES|$C_FOUND" = "$L_MEM|$L_ACT|$L_CUES|$N_IDS" ] || stop "the local copy's counts differ from live"
unset PGPASSWORD

# 5. The eval, on the copy.
mkdir -p ~/miss-eval
SUPABASE_URL="$API_URL" EMBED_PROVIDER=local npx tsx scripts/eval/word-penalty.ts \
    --questions "$SEALED" --owner "$OWNER" --expect-active "$L_ACT" --active-tolerance 0 --stop-if-unresolved \
  | docker exec -i "$DBC" psql -U postgres "${PSQL_OPTS[@]}" | tee ~/miss-eval/fresh-out.txt
