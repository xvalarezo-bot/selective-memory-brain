-- New accounts start with Review off: what an app saves goes straight into
-- memory, and the owner can turn Review on to approve each one first.
--
-- The new default is written down, not assumed. From now on every account is
-- made together with a settings row that says Review is off, in the same
-- transaction as the sign-up, whichever way the person signs up. An account
-- never spends a moment without a row, so the server, the functions here and
-- the web app all read one stored answer, and no account goes from one default
-- to the other.
--
-- Every account that exists when this runs keeps what it has:
--   with a settings row      -> the row is not touched, Review on or off
--   without a settings row   -> still no row, and that still means Review on:
--                               the column's default, the server's answer for
--                               a missing row and these functions are left as
--                               they are, on purpose
-- So a missing row always means "made before this, or something went wrong",
-- and both get the careful answer.
--
-- A sign-up under way when this runs: making the trigger waits for it to
-- finish, and holds new ones until this is in place. It is one or the other,
-- never half.
--
-- The server already running works with this at once: it reads the row. So the
-- time between this and the new server is safe, and an account made then
-- starts, is shown and stays with Review off.

create or replace function public.settings_at_sign_up()
returns trigger
-- Definer: Supabase Auth's own role adds the account, and it has no rights on this table.
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  begin
    insert into public.brain_settings (owner_id, review_writes) values (new.id, false)
    on conflict (owner_id) do nothing;
  exception when others then
    -- A sign-up never fails for a setting. Without the row, Review is on.
    raise warning 'no settings row for a new account, so its Review is on (%)', sqlstate;
  end;
  return null;
end $$;
revoke execute on function public.settings_at_sign_up() from public, anon, authenticated;

-- Waits at most 5 seconds for sign-ups and sign-ins under way, because others
-- wait behind it meanwhile. If it gives up, nothing changed: run it again.
set local lock_timeout = '5s';
create or replace trigger settings_at_sign_up
  after insert on auth.users for each row
  execute function public.settings_at_sign_up();

comment on column public.brain_settings.review_writes is
  'Whether what apps save waits for the owner. New accounts get a row that says false when they sign up (settings_at_sign_up). '
  'The default is true for an account without that row: one made before 20270129000000.';
