-- A new password ends every way in that the old one gave out.
--
-- Supabase Auth ends the account's other web sessions when its password
-- changes, but the tokens AI apps hold (personal tokens, app connections and
-- their refresh tokens) are this app's own, and went on working. Someone who
-- changes a password because another person got in has to be able to count on
-- that person being out.
--
-- It is done here, on the password itself, so no way of changing it skips it:
-- the web app's reset and Profile screens, a call straight to Supabase Auth,
-- the dashboard, or SQL. Both changes are one transaction. If ending the
-- tokens fails, the password isn't changed either and the person sees an
-- error, so a new password never means tokens that quietly live on.
--
-- 1. When an account's password changes, every live token is revoked and every
--    approval still waiting to be turned into tokens is spent. Setting a first
--    password counts as a change; signing in, a new email address or anything
--    else about the account does not.
-- 2. A token or approval being saved at the same moment is either saved first,
--    and then ended with the rest, or waits until the new password is in
--    place. The server checks each one again after saving it (the refresh
--    token or approval it came from, or the sign-in that asked for it) and
--    ends it if that is gone.
--
-- Nothing is ended by applying this, only by the next password change.

create or replace function public.end_tokens_on_password_change()
returns trigger
-- Definer: Supabase Auth's own role makes the change, and it has no rights on these tables.
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- Waits for tokens being saved for this account, so the updates below see them.
  perform pg_advisory_xact_lock(hashtextextended('account_tokens:' || new.id::text, 0));
  update public.access_tokens set revoked_at = clock_timestamp() where owner_id = new.id and revoked_at is null;
  update public.oauth_codes set used_at = clock_timestamp() where owner_id = new.id and used_at is null;
  return null;
end $$;
revoke execute on function public.end_tokens_on_password_change() from public, anon, authenticated;

drop trigger if exists end_tokens_on_password_change on auth.users;
create trigger end_tokens_on_password_change
  after update on auth.users for each row
  when (coalesce(old.encrypted_password, '') is distinct from coalesce(new.encrypted_password, ''))
  execute function public.end_tokens_on_password_change();

create or replace function public.token_waits_for_password_change()
returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  -- Shared: tokens of one account don't wait for each other, only for a password change.
  perform pg_advisory_xact_lock_shared(hashtextextended('account_tokens:' || new.owner_id::text, 0));
  return new;
end $$;
revoke execute on function public.token_waits_for_password_change() from public, anon, authenticated;

drop trigger if exists token_waits_for_password_change on public.access_tokens;
create trigger token_waits_for_password_change before insert on public.access_tokens
  for each row execute function public.token_waits_for_password_change();
drop trigger if exists token_waits_for_password_change on public.oauth_codes;
create trigger token_waits_for_password_change before insert on public.oauth_codes
  for each row execute function public.token_waits_for_password_change();
