-- Undoes 20270124000000_account_limits. Safe with either server running: the
-- one that goes with it then counts each limit per instance, as before.
begin;
drop function if exists public.account_limits_take(uuid, jsonb);
drop table if exists public.account_limits;
delete from supabase_migrations.schema_migrations where version = '20270124000000';
commit;
