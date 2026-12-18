# Checks that a file is a complete data-only pg_dump of the expected tables and
# holds nothing else, before export.sh keeps it or restore.sh loads it:
#   awk -v tables="auth.users public.memories ..." [-v format=2] -f validate-dump.awk dump.sql
# Outside the rows of a COPY block, only the lines pg_dump itself writes are
# allowed (comments, a few SETs, set_config and setval, COPY headers and the
# \restrict pair), so a backup can't carry other SQL or psql commands. Its
# COPY blocks must be exactly the listed tables, one each, even an empty one:
# none missing and none more. With format, the first line must be the one
# export.sh writes, "-- smb-backup format N", with that same N.
# It prints line numbers and table names only, never a row.
function fail(msg) { print "The backup is not usable: " msg "." > "/dev/stderr"; bad = 1; exit 1 }
BEGIN {
  n = split(tables, req, " ")
  if (n < 2) { print "The backup check was given no table list." > "/dev/stderr"; bad = 1; exit 1 }
  for (i = 1; i <= n; i++) need[req[i]] = 1
  incopy = 0; restricted = 0; done = 0; bad = 0
}
NR == 1 && format != "" {
  if ($0 == "-- smb-backup format " format) next
  if ($0 ~ /^-- smb-backup format [0-9]+$/)
    fail("it was made with backup format " $4 " and these scripts read format " format \
         ". Restore it with the backup folder from a commit whose tables.txt says format " $4)
  fail("its first line does not say which backup format it is, so backup/export.sh did not make it")
}
incopy {
  if ($0 == "\\.") incopy = 0
  next
}
/^$/ || /^--/ {
  if ($0 == "-- PostgreSQL database dump complete") done = NR
  next
}
/^SET (client_encoding|standard_conforming_strings|statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|check_function_bodies|xmloption|client_min_messages|row_security|default_table_access_method|default_tablespace) = [A-Za-z0-9_']+;$/ { next }
/^SELECT pg_catalog\.set_config\('search_path', '', false\);$/ { next }
/^SELECT pg_catalog\.setval\('(public|auth)\.[a-z0-9_]+', [0-9]+, (true|false)\);$/ { next }
/^\\restrict [A-Za-z0-9]+$/ {
  if (restricted) fail("line " NR " repeats \\restrict")
  restricted = 1; next
}
/^\\unrestrict [A-Za-z0-9]+$/ {
  if (!restricted) fail("line " NR " has \\unrestrict without \\restrict")
  restricted = 2; next
}
/^COPY (public|auth)\.[a-z0-9_]+ \([^;]*\) FROM stdin;$/ {
  t = $2
  if (!(t in need)) fail("it has rows for " t ", which a backup must not hold")
  if (t in seen) fail("table " t " appears twice")
  seen[t] = 1; incopy = 1; next
}
{ fail("line " NR " is not something pg_dump writes in a data-only dump") }
END {
  if (bad) exit 1
  if (incopy) fail("it ends inside a table's rows")
  if (!done) fail("it has no closing line, so the dump did not finish")
  if (restricted == 1) fail("it has \\restrict without \\unrestrict")
  missing = ""
  for (t in need) if (!(t in seen)) missing = missing (missing == "" ? "" : ", ") t
  if (missing != "") fail("it has no rows section for " missing)
}
