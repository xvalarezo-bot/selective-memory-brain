-- Batch C: tokens fail closed.
--
-- 1. A token made without saying which access it has is read-only. The
--    server always sends the scope it means, so this only changes what a row
--    written without one would get: read, never write. Existing rows keep the
--    scope they have; nothing is widened or narrowed.
-- 2. Personal tokens are made in one database step that, under the owner's
--    own lock, refuses a name the account already uses for a live personal
--    token (same name ignoring case and spaces at either end) and refuses once
--    the account has p_max live personal tokens. Two requests at once can't
--    both slip past either check. Tokens that already exist, duplicates
--    included, are left as they are; the rules apply to new ones.

alter table public.access_tokens alter column scope set default 'read';
alter table public.oauth_codes alter column scope set default 'read';

-- Answers:
--   made       the token row was written (with its id)
--   duplicate  a live personal token of this account already has this name
--   cap        the account already has p_max live personal tokens
--   scope      p_scope is not exactly 'read' or 'write'
create or replace function public.personal_token_create(
  p_owner uuid, p_name text, p_scope text, p_hash text, p_expires timestamptz, p_max int)
returns table (outcome text, token_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_n int;
begin
  if p_scope is null or p_scope not in ('read', 'write') then
    return query select 'scope'::text, null::uuid; return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('personal_token:' || p_owner::text, 0));
  if exists (
    select 1 from public.access_tokens
    where owner_id = p_owner and kind = 'personal' and revoked_at is null
      and (expires_at is null or expires_at > now())
      and lower(btrim(name)) = lower(btrim(p_name))
  ) then
    return query select 'duplicate'::text, null::uuid; return;
  end if;
  select count(*) into v_n from public.access_tokens
    where owner_id = p_owner and kind = 'personal' and revoked_at is null
      and (expires_at is null or expires_at > now());
  if v_n >= p_max then
    return query select 'cap'::text, null::uuid; return;
  end if;
  insert into public.access_tokens (owner_id, kind, name, scope, token_hash, expires_at)
    values (p_owner, 'personal', p_name, p_scope, p_hash, p_expires)
    returning id into v_id;
  return query select 'made'::text, v_id;
end $$;

revoke execute on function public.personal_token_create(uuid, text, text, text, timestamptz, int) from public, anon, authenticated;
grant execute on function public.personal_token_create(uuid, text, text, text, timestamptz, int) to service_role;
