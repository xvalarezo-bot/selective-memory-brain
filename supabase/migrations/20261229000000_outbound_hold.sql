-- Outbound hold: a friend request an AI app asks to send waits here until the
-- owner approves it once, or denies it, in the web app.
--
-- An AI app can be steered by text it read (a memory, a page, a shared
-- note). A friend request reaches another person and, once they accept,
-- opens the way for shares that can't be taken back. So an app never sends
-- one: it can only ask, and the owner decides each request on its own. There
-- is no always-allow, no per-app trust and no review setting that skips this.
-- (Memory shares an app sends wait the same way, as 'held' rows of
-- memory_shares, which already exist.)
--
-- A hold names only the username the app typed. Nothing is looked up when it
-- is made, so holding a request says nothing about whether that account
-- exists; the owner's approval sends it through friend_request_send, with
-- its own daily limit and its own same-answer-for-everything rule.
--
-- Like the other Omega tables it has row level security on and no policies,
-- and only the server's service role can touch it.

create table public.friend_holds (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  -- The username as the app typed it, already in the server's format.
  target      text not null check (target ~ '^[a-z][a-z0-9_]{2,19}$'),
  -- Which app asked (its connection's name), shown to the owner.
  asked_by    text not null check (char_length(asked_by) between 1 and 80),
  -- held: waits for the owner. sent: the owner approved it once. denied:
  -- the owner said no. expired: nobody decided in time.
  status      text not null default 'held' check (status in ('held', 'sent', 'denied', 'expired')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '7 days',
  decided_at  timestamptz,
  check (expires_at > created_at)
);
create index friend_holds_owner_idx on public.friend_holds (owner_id, status, created_at desc);
-- One waiting ask per username at a time: asking again doesn't stack up.
create unique index friend_holds_live_once on public.friend_holds (owner_id, target) where status = 'held';

alter table public.friend_holds enable row level security;
revoke all on public.friend_holds from public, anon, authenticated;
grant select, insert, update, delete on public.friend_holds to service_role;

-- An app asks to send a friend request. Answers:
--   held     a new ask waits for the owner (with its id)
--   already  an ask for this username already waits (with that ask's id)
--   cap      p_cap asks already wait; the owner has to decide some first
-- Under the owner's own lock, so two asks at once can't both slip past the cap.
create or replace function public.friend_hold_create(p_owner uuid, p_target text, p_asked_by text, p_cap int)
returns table (outcome text, hold_id uuid)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_n int;
begin
  perform public.social_sender_lock(p_owner);
  update public.friend_holds set status = 'expired', decided_at = now()
    where owner_id = p_owner and status = 'held' and expires_at <= now();
  select id into v_id from public.friend_holds where owner_id = p_owner and target = p_target and status = 'held';
  if v_id is not null then return query select 'already'::text, v_id; return; end if;
  select count(*) into v_n from public.friend_holds where owner_id = p_owner and status = 'held';
  if v_n >= p_cap then return query select 'cap'::text, null::uuid; return; end if;
  insert into public.friend_holds (owner_id, target, asked_by) values (p_owner, p_target, p_asked_by)
    returning id into v_id;
  return query select 'held'::text, v_id;
end;
$$;

revoke execute on function public.friend_hold_create(uuid, text, text, int) from public, anon, authenticated;
grant execute on function public.friend_hold_create(uuid, text, text, int) to service_role;
