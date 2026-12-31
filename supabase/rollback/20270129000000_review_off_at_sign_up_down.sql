-- Undoes supabase/migrations/20270129000000_review_off_at_sign_up.sql: accounts
-- made from now on start with Review on again, as before it. No account that
-- exists changes: one that started with Review off keeps it off until its
-- owner turns it on.
--
-- Not a migration: `supabase db push` never runs this folder. Run it by hand,
-- whatever server is running. The newer server's texts read each account's own
-- setting, so they stay true.
begin;
drop trigger if exists settings_at_sign_up on auth.users;
drop function if exists public.settings_at_sign_up();
comment on column public.brain_settings.review_writes is null;
delete from supabase_migrations.schema_migrations where version = '20270129000000';
commit;
