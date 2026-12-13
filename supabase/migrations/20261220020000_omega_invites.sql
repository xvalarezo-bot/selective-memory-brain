-- Omega PR 1, part 3: QR codes and share links.
--
-- Two kinds of code, both random tokens stored only as SHA-256 hashes (not
-- signed, so revoking one is just a row), with no email or name in them:
--  - in_person: "show my QR". Lives 15 minutes and works once. Showing it is
--    the owner's yes, so whoever scans it and confirms becomes their friend
--    straight away.
--  - link: a share link that lives up to 7 days and may be used by several
--    people. It only sends the owner a friend request, which they accept in
--    the web app as usual. It works even when the owner takes requests only
--    through their QR code.
-- Making a new code of a kind revokes the owner's live ones of that kind, and
-- the owner can revoke any code at once. A code that doesn't work (unknown,
-- revoked, expired, already used, or an in-person code between a blocked
-- pair) gets one answer. A share link between a blocked pair looks and acts
-- like any other: it shows its owner and "sends" a request that is dropped,
-- because a link that stopped working for one person would tell them they
-- were blocked.
-- Using a code counts as a friend attempt for whoever uses it; looking at a
-- code's owner before using it, and making codes, count in their own bucket.
--
-- Same rules as parts 1 and 2: RLS on, no policies, no rights for anon or
-- authenticated, only the service role runs the functions.

alter table public.social_attempts drop constraint social_attempts_kind_check;
alter table public.social_attempts add constraint social_attempts_kind_check
  check (kind in ('friend', 'share', 'invite'));

create table public.friend_invites (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('in_person', 'link')),
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  used_by     uuid references auth.users(id) on delete set null,
  revoked_at  timestamptz,
  check (expires_at > created_at),
  check (kind <> 'in_person' or expires_at <= created_at + interval '15 minutes'),
  check (kind <> 'link' or expires_at <= created_at + interval '7 days')
);
create index friend_invites_owner_idx on public.friend_invites (owner_id, kind, created_at desc);

alter table public.friend_invites enable row level security;
revoke all on public.friend_invites from public, anon, authenticated;
grant select, insert, update, delete on public.friend_invites to service_role;

-- Makes a code for p_owner, revoking their live codes of the same kind.
-- Returns the new id, or null when today's code limit is reached.
create or replace function public.friend_invite_create(
  p_owner uuid, p_kind text, p_token_hash text, p_minutes int, p_daily int
) returns uuid
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  if not public.social_attempt(p_owner, 'invite', p_daily) then return null; end if;
  update public.friend_invites set revoked_at = now()
    where owner_id = p_owner and kind = p_kind and revoked_at is null and used_at is null and expires_at > now();
  insert into public.friend_invites (owner_id, kind, token_hash, expires_at)
    values (p_owner, p_kind, p_token_hash, now() + make_interval(mins => p_minutes))
    returning id into v_id;
  return v_id;
end;
$$;

-- A code that works right now, or nothing.
create or replace function public.friend_invite_live(p_token_hash text) returns public.friend_invites
language sql stable security invoker set search_path = public, pg_temp as $$
  select * from public.friend_invites
  where token_hash = p_token_hash and revoked_at is null and expires_at > now()
    and (kind = 'link' or used_at is null)
$$;

-- Whose code is this, before using it? Returns the owner's id, or null for a
-- code that doesn't work (an in-person code between a blocked pair included;
-- a share link shows its owner whatever, like redeem). Counts in the 'invite'
-- bucket; returns null once that is used up.
create or replace function public.friend_invite_peek(p_user uuid, p_token_hash text, p_daily int) returns uuid
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_inv public.friend_invites;
begin
  if not public.social_attempt(p_user, 'invite', p_daily) then return null; end if;
  v_inv := public.friend_invite_live(p_token_hash);
  if v_inv.id is null then return null; end if;
  if v_inv.kind = 'in_person' and public.social_blocked(p_user, v_inv.owner_id) then return null; end if;
  return v_inv.owner_id;
end;
$$;

-- Uses a code. Returns:
--   rate_limited  the user's daily friend attempts are used up
--   invalid       unknown, revoked, expired or used, or a blocked pair (in person)
--   self          the user's own code
--   friends       an in-person code: they are friends now (or already were)
--   requested     a share link: the owner has a friend request (or, as with
--                 any request, it was dropped without telling the user)
--   pending_cap   a share link, and the user has too many requests waiting
create or replace function public.friend_invite_redeem(
  p_user uuid, p_token_hash text, p_daily int, p_pending_cap int
) returns text
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_inv public.friend_invites;
  v_out text;
begin
  v_inv := public.friend_invite_live(p_token_hash);
  if v_inv.id is null then
    if not public.social_attempt(p_user, 'friend', p_daily) then return 'rate_limited'; end if;
    return 'invalid';
  end if;
  if v_inv.owner_id = p_user then return 'self'; end if;

  if v_inv.kind = 'link' then
    -- Again under the code's row lock: it may have been revoked meanwhile.
    select * into v_inv from public.friend_invites where id = v_inv.id for share;
    if v_inv.revoked_at is not null or v_inv.expires_at <= now() then
      if not public.social_attempt(p_user, 'friend', p_daily) then return 'rate_limited'; end if;
      return 'invalid';
    end if;
    v_out := public.friend_request_send(p_user, 'link', v_inv.owner_id::text, p_daily, p_pending_cap);
    return case v_out when 'sent' then 'requested' when 'quiet' then 'requested' else v_out end;
  end if;

  if not public.social_attempt(p_user, 'friend', p_daily) then return 'rate_limited'; end if;
  perform public.social_pair_lock(p_user, v_inv.owner_id);
  -- Again under the locks: the code may have been used or revoked meanwhile.
  select * into v_inv from public.friend_invites where id = v_inv.id for update;
  if v_inv.revoked_at is not null or v_inv.used_at is not null or v_inv.expires_at <= now() then return 'invalid'; end if;
  if public.social_blocked(p_user, v_inv.owner_id) then return 'invalid'; end if;
  update public.friend_invites set used_at = now(), used_by = p_user where id = v_inv.id;
  insert into public.friendships (owner_id, friend_id) values (p_user, v_inv.owner_id), (v_inv.owner_id, p_user)
    on conflict do nothing;
  perform public.social_sent_done(p_user, v_inv.owner_id);
  update public.friend_requests set status = 'accepted', decided_at = now()
    where status = 'pending'
      and ((sender_id = p_user and recipient_id = v_inv.owner_id) or (sender_id = v_inv.owner_id and recipient_id = p_user));
  return 'friends';
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.friend_invite_create(uuid, text, text, int, int)', 'public.friend_invite_live(text)',
    'public.friend_invite_peek(uuid, text, int)', 'public.friend_invite_redeem(uuid, text, int, int)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
