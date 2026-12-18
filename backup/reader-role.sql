-- A login that can only read, for the scheduled export (backup/export.sh).
-- Run once in the Supabase SQL editor or with psql as postgres, with your own
-- long random password in place of the placeholder:
--
--   psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -v password="$NEW_PASSWORD" -f backup/reader-role.sql
--
-- pg_read_all_data lets it SELECT every table and nothing else; BYPASSRLS lets
-- pg_dump see every account's rows (it refuses to dump tables that row-level
-- security would filter). It owns nothing and can write nothing.
create role smb_backup login bypassrls password :'password';
grant pg_read_all_data to smb_backup;
alter role smb_backup set default_transaction_read_only = on;
