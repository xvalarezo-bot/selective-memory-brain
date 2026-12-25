-- Undoes supabase/migrations/20270117000000_password_change_ends_tokens.sql:
-- a password change ends the account's web sessions only, and its AI apps and
-- personal tokens stay connected, as before. Tokens already ended stay ended.
--
-- Not a migration: `supabase db push` never runs this folder. Run it by hand,
-- for example if password changes start to fail because of the migration. The
-- server works with or without it.
--
-- After running it, mark the migration as not applied so a later
-- `supabase db push` can apply it again:
--   npx supabase migration repair --status reverted 20270117000000
begin;
drop trigger if exists end_tokens_on_password_change on auth.users;
drop trigger if exists token_waits_for_password_change on public.access_tokens;
drop trigger if exists token_waits_for_password_change on public.oauth_codes;
drop function if exists public.end_tokens_on_password_change();
drop function if exists public.token_waits_for_password_change();
commit;
