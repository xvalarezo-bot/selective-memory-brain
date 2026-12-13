-- Omega PR 1, part 2: friends, friend requests and blocks.
--
-- Friends first: nothing is ever shared between two accounts until one has
-- sent a friend request and the other has accepted it in the web app (or
-- scanned the other's in-person QR code, part 3). Friendships bind account
-- ids, never usernames.
--
-- A friendship is two rows, one per side, so each person keeps their own
-- nickname for the other ("Dad"). Nobody can set the name someone else sees
-- them by, so nobody can pose as someone else in another person's list.
--
-- Requests: 30 days to answer, no message field, one pending per pair. A
-- decline is silent (the sender sees it as pending until it expires), and the
-- same sender can't ask again for 90 days. Blocking, the "requests only
-- through my QR code" setting and a repeat request look the same to the
-- sender as a request that went through. Limits live here, under a lock, so
-- parallel calls can't get past them: 20 friend attempts a day per sender
-- (by username, email, share link or QR code, whether or not the account
-- exists) and 50 waiting requests per sender sent by username or link.
--
-- What the sender sees is kept apart from what happened. friend_requests is
-- the real request, which only the recipient's side ever reads.
-- friend_sent is the sender's own list: one row per name they typed (or
-- share link they used), made the same way whatever the name turned out to
-- be, so counting rows, sending twice, or sending by email and then by
-- username can't tell a sender whether an account exists, declined, blocked
-- them or already had a request waiting. Requests sent by email get no row
-- at all, and so no place in the waiting cap (the daily attempt limit still
-- counts them): any row would tell the sender something about the address.
--
-- Every step that touches two accounts takes a lock on the pair first, so a
-- block and an acceptance (or, from part 4, a share) can't cross.
--
-- Like part 1: RLS on, no policies, no rights for anon or authenticated, and
-- functions only the service role may run. Nothing existing changes.

create table public.friendships (
  owner_id   uuid not null references auth.users(id) on delete cascade,
  friend_id  uuid not null references auth.users(id) on delete cascade,
  nickname   text check (nickname is null or char_length(nickname) between 1 and 24),
  created_at timestamptz not null default now(),
  primary key (owner_id, friend_id),
  check (owner_id <> friend_id)
);
create index friendships_friend_idx on public.friendships (friend_id);

create table public.blocks (
  owner_id   uuid not null references auth.users(id) on delete cascade,
  blocked_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (owner_id, blocked_id),
  check (owner_id <> blocked_id)
);
create index blocks_blocked_idx on public.blocks (blocked_id);

create table public.friend_requests (
  id           uuid primary key default gen_random_uuid(),
  sender_id    uuid not null references auth.users(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  via          text not null check (via in ('username', 'email', 'link')),
  -- closed: dropped without telling the sender (a block, the QR-only
  -- setting, or the 90-day wait after a decline). The sender sees closed
  -- and declined requests as pending until they expire.
  status       text not null default 'pending'
               check (status in ('pending', 'accepted', 'declined', 'cancelled', 'closed', 'expired')),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '30 days',
  decided_at   timestamptz,
  check (sender_id <> recipient_id)
);
create unique index friend_requests_one_pending_idx on public.friend_requests
  (least(sender_id, recipient_id), greatest(sender_id, recipient_id)) where status = 'pending';
create index friend_requests_recipient_idx on public.friend_requests (recipient_id, status, created_at desc);
create index friend_requests_sender_idx on public.friend_requests (sender_id, status, created_at desc);

-- The sender's own view of what they sent: the name as they typed it, or the
-- owner of a share link they used. target_id is the account the name leads
-- to now, if any, and earlier_ids any account it led to before (a name given
-- up and taken by someone else); neither is ever shown to the sender. A row reads as waiting until it expires,
-- the sender cancels it, or the two become friends.
create table public.friend_sent (
  id           uuid primary key default gen_random_uuid(),
  sender_id    uuid not null references auth.users(id) on delete cascade,
  via          text not null check (via in ('username', 'link')),
  target       text not null check (char_length(target) between 1 and 64),
  target_id    uuid references auth.users(id) on delete set null,
  earlier_ids  uuid[] not null default '{}' check (cardinality(earlier_ids) <= 8),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '30 days',
  cancelled_at timestamptz
);
create index friend_sent_sender_idx on public.friend_sent (sender_id, created_at desc);

-- Every friend attempt, kept only to count against the daily limit.
create table public.social_attempts (
  id       bigint generated always as identity primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  kind     text not null check (kind in ('friend', 'share')),
  at       timestamptz not null default now()
);
create index social_attempts_owner_idx on public.social_attempts (owner_id, kind, at desc);

alter table public.friendships enable row level security;
alter table public.blocks enable row level security;
alter table public.friend_requests enable row level security;
alter table public.social_attempts enable row level security;
alter table public.friend_sent enable row level security;
revoke all on public.friendships, public.blocks, public.friend_requests, public.social_attempts, public.friend_sent
  from public, anon, authenticated;
revoke all on sequence public.social_attempts_id_seq from public, anon, authenticated;
grant select, insert, update, delete on public.friendships, public.blocks, public.friend_requests, public.social_attempts,
  public.friend_sent to service_role;

-- ------------------------------------------------------------------ helpers
create or replace function public.social_pair_lock(p_a uuid, p_b uuid) returns void
language sql security invoker set search_path = public, pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended(
    'pair:' || least(p_a, p_b)::text || ':' || greatest(p_a, p_b)::text, 0))
$$;

create or replace function public.social_are_friends(p_a uuid, p_b uuid) returns boolean
language sql stable security invoker set search_path = public, pg_temp as $$
  select exists (select 1 from public.friendships where owner_id = p_a and friend_id = p_b)
     and exists (select 1 from public.friendships where owner_id = p_b and friend_id = p_a)
$$;

create or replace function public.social_blocked(p_a uuid, p_b uuid) returns boolean
language sql stable security invoker set search_path = public, pg_temp as $$
  select exists (select 1 from public.blocks
    where (owner_id = p_a and blocked_id = p_b) or (owner_id = p_b and blocked_id = p_a))
$$;

-- What ends between two accounts when one removes or blocks the other:
-- every waiting friend request, both ways. Part 4 replaces this to end
-- waiting shares too. Call it with the pair locked.
create or replace function public.social_close_pair(p_a uuid, p_b uuid) returns void
language sql security invoker set search_path = public, pg_temp as $$
  update public.friend_requests set status = 'closed', decided_at = now()
  where status = 'pending'
    and ((sender_id = p_a and recipient_id = p_b) or (sender_id = p_b and recipient_id = p_a));
$$;

-- An account's id from an email, for friend requests by email. Auth's table
-- is closed to the service role, so this one lookup runs as its owner. It
-- returns only an id, and only the server can call it.
create or replace function public.social_account_by_email(p_email text) returns uuid
language sql stable security definer set search_path = '' as $$
  select u.id from auth.users u
  where lower(u.email) = lower(trim(p_email)) and u.deleted_at is null
  order by u.created_at limit 1
$$;

-- Counts one friend attempt against the daily limit. Returns false, and
-- counts nothing, when the limit is reached. Takes the sender's lock.
-- One account's own lock: every change to what that account sent (asking,
-- taking back, using a code) takes it first, then a pair lock. Accepting
-- takes only the pair lock, so the order is always sender, then pair.
create or replace function public.social_sender_lock(p_owner uuid) returns void
language sql security invoker set search_path = public, pg_temp as $$
  select pg_advisory_xact_lock(hashtextextended('social:' || p_owner::text, 0))
$$;

create or replace function public.social_attempt(p_owner uuid, p_kind text, p_daily int) returns boolean
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  perform public.social_sender_lock(p_owner);
  if p_daily > 0 and (select count(*) from public.social_attempts
      where owner_id = p_owner and kind = p_kind and at > now() - interval '1 day') >= p_daily then
    return false;
  end if;
  insert into public.social_attempts (owner_id, kind) values (p_owner, p_kind);
  delete from public.social_attempts where owner_id = p_owner and at < now() - interval '2 days';
  return true;
end;
$$;

-- ------------------------------------------------------------------ requests
-- Sends a friend request from p_sender. p_via says how the target was named:
-- 'username' or 'email' (p_target is what was typed) or 'link' (p_target is
-- the owner id from a share link, part 3). Returns:
--   rate_limited  the sender's daily friend attempts are used up
--   pending_cap   the sender has too many waiting rows (by username or link)
--   self          the target is the sender
--   sent          a request is waiting for the target
--   quiet         nothing the sender may learn about: no such account, a
--                 block either way, the QR-only setting, the wait after a
--                 decline, already friends, or a request already waiting.
-- The server answers sent and quiet alike, and the sender's own list
-- (friend_sent) changes the same way for both, so a sender can't tell them
-- apart.
create or replace function public.friend_request_send(
  p_sender uuid, p_via text, p_target text, p_daily int, p_pending_cap int
) returns text
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_target uuid;
  v_key text;
  v_sent uuid;
  v_status text := 'pending';
begin
  if p_via not in ('username', 'email', 'link') then raise exception 'unknown via %', p_via; end if;
  -- Takes the sender's lock for the rest of the transaction.
  if not public.social_attempt(p_sender, 'friend', p_daily) then return 'rate_limited'; end if;

  v_target := case p_via
    when 'username' then (select owner_id from public.profiles where username = lower(p_target))
    when 'email' then public.social_account_by_email(p_target)
    else p_target::uuid end;   -- from the link's own row, so the account exists
  if v_target = p_sender then return 'self'; end if;
  -- The pair lock comes before the sender's row is touched, the same order
  -- as taking a row back, so the two never wait on each other.
  if v_target is not null then perform public.social_pair_lock(p_sender, v_target); end if;

  -- The sender's own row, one per name: the username typed, or for a link the
  -- owner's username as it was when the link was used. Rows are found and
  -- shown by that name only, never by the account behind it, so a rename, a
  -- name that only exists later, or a link to someone already asked never
  -- shows the sender that two names are one person. Email never makes one,
  -- so it can't be told apart from none.
  if p_via <> 'email' then
    v_key := case p_via when 'username' then lower(p_target)
      else coalesce((select username from public.profiles where owner_id = v_target), '-') end;  -- '-' is never a username
    select id into v_sent from public.friend_sent
      where sender_id = p_sender and cancelled_at is null and expires_at > now() and target = v_key
      limit 1;
    if v_sent is not null then
      -- Asking the same name again restarts the row's 30 days, the same way
      -- whatever happened on the other side. The row follows the account the
      -- name leads to now (registered since, or given up and taken by someone
      -- else), unseen, and keeps any earlier one, so taking the row back ends
      -- every request the name reached.
      update public.friend_sent
        set expires_at = now() + interval '30 days',
            earlier_ids = case when target_id is not null and v_target is not null and target_id <> v_target
                                and not target_id = any(earlier_ids)
                               then (earlier_ids || target_id)[greatest(1, cardinality(earlier_ids) - 6):]
                               else earlier_ids end,
            target_id = coalesce(v_target, target_id)
        where id = v_sent;
    end if;
    if v_sent is null then
      if p_pending_cap > 0 and (select count(*) from public.friend_sent
          where sender_id = p_sender and cancelled_at is null and expires_at > now()) >= p_pending_cap then
        return 'pending_cap';
      end if;
      insert into public.friend_sent (sender_id, via, target, target_id) values (p_sender, p_via, v_key, v_target);
    end if;
  end if;
  if v_target is null then return 'quiet'; end if;

  update public.friend_requests set status = 'expired'
    where status = 'pending' and expires_at <= now()
      and least(sender_id, recipient_id) = least(p_sender, v_target)
      and greatest(sender_id, recipient_id) = greatest(p_sender, v_target);

  if public.social_are_friends(p_sender, v_target) then return 'quiet'; end if;
  if exists (select 1 from public.friend_requests where status = 'pending'
      and least(sender_id, recipient_id) = least(p_sender, v_target)
      and greatest(sender_id, recipient_id) = greatest(p_sender, v_target)) then
    return 'quiet';
  end if;

  -- Dropped without telling the sender: they see it waiting until it expires.
  if public.social_blocked(p_sender, v_target)
     or (p_via <> 'link' and coalesce((select requests_qr_only from public.profiles where owner_id = v_target), false))
     or exists (select 1 from public.friend_requests where sender_id = p_sender and recipient_id = v_target
                and status = 'declined' and decided_at > now() - interval '90 days') then
    v_status := 'closed';
  end if;

  insert into public.friend_requests (sender_id, recipient_id, via, status, decided_at)
  values (p_sender, v_target, p_via, v_status, case when v_status = 'closed' then now() end);
  return case when v_status = 'pending' then 'sent' else 'quiet' end;
end;
$$;

-- The recipient accepts, in the web app only (the server never offers this
-- to AI apps). Returns ok, or not_found for anything else, including a
-- block that landed first.
-- Two people became friends: each one's list of requests sent to the other
-- is done, so it can't come back as "waiting" if they later part.
create or replace function public.social_sent_done(p_a uuid, p_b uuid) returns void
language sql security invoker set search_path = public, pg_temp as $$
  update public.friend_sent f set cancelled_at = now()
  where f.cancelled_at is null
    and ((f.sender_id = p_a and (f.target_id = p_b or f.target = (select username from public.profiles where owner_id = p_b)))
      or (f.sender_id = p_b and (f.target_id = p_a or f.target = (select username from public.profiles where owner_id = p_a))));
$$;

create or replace function public.friend_request_accept(p_owner uuid, p_request uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_req public.friend_requests%rowtype;
begin
  select * into v_req from public.friend_requests where id = p_request and recipient_id = p_owner;
  if not found then return 'not_found'; end if;
  perform public.social_pair_lock(v_req.sender_id, p_owner);
  select * into v_req from public.friend_requests where id = p_request and recipient_id = p_owner for update;
  if v_req.status <> 'pending' or v_req.expires_at <= now() then return 'not_found'; end if;
  if public.social_blocked(v_req.sender_id, p_owner) then
    update public.friend_requests set status = 'closed', decided_at = now() where id = p_request;
    return 'not_found';
  end if;
  insert into public.friendships (owner_id, friend_id) values (p_owner, v_req.sender_id), (v_req.sender_id, p_owner)
    on conflict do nothing;
  update public.friend_requests set status = 'accepted', decided_at = now() where id = p_request;
  perform public.social_sent_done(p_owner, v_req.sender_id);
  return 'ok';
end;
$$;

-- The recipient declines a request (silently), or the sender cancels a row
-- of their own list (p_request is then a friend_sent id), which also ends
-- whatever real request it reached. True when something waiting changed.
create or replace function public.friend_request_end(p_owner uuid, p_request uuid, p_as text) returns boolean
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_sent public.friend_sent%rowtype;
  v_ids uuid[];
  v_id uuid;
begin
  if p_as = 'recipient' then
    update public.friend_requests set status = 'declined', decided_at = now()
      where id = p_request and recipient_id = p_owner and status = 'pending';
    return found;
  elsif p_as = 'sender' then
    -- Sender's lock, then the pair locks (in a fixed order), then the row: the
    -- same order as asking, and after any accept holding a pair lock, so
    -- taking back and accepting can't both succeed.
    perform public.social_sender_lock(p_owner);
    select * into v_sent from public.friend_sent
      where id = p_request and sender_id = p_owner and cancelled_at is null and expires_at > now();
    if v_sent.id is null then return false; end if;
    v_ids := array(select distinct x from unnest(v_sent.earlier_ids || v_sent.target_id) x where x is not null order by x);
    foreach v_id in array v_ids loop perform public.social_pair_lock(p_owner, v_id); end loop;
    update public.friend_sent set cancelled_at = now()
      where id = p_request and cancelled_at is null and expires_at > now();
    if not found then return false; end if;   -- accepted (or ended) meanwhile
    -- Only a request still waiting ends. A decline (and its 90-day wait) or a
    -- quietly dropped request stays as it is, so taking the row back and
    -- asking again never reaches someone who said no.
    update public.friend_requests set status = 'cancelled', decided_at = now()
      where sender_id = p_owner and recipient_id = any(v_ids) and status = 'pending';
    return true;
  end if;
  raise exception 'unknown side %', p_as;
end;
$$;

-- ------------------------------------------------------------------ friends
-- Ends a friendship, both sides at once. Memories already shared stay with
-- whoever accepted them; anything still waiting between the two ends.
create or replace function public.friend_remove(p_owner uuid, p_friend uuid) returns boolean
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_n int;
begin
  perform public.social_pair_lock(p_owner, p_friend);
  delete from public.friendships
    where (owner_id = p_owner and friend_id = p_friend) or (owner_id = p_friend and friend_id = p_owner);
  get diagnostics v_n = row_count;
  -- Only a real friendship ends anything else: an id that isn't a friend
  -- changes nothing, waiting requests included.
  if v_n > 0 then perform public.social_close_pair(p_owner, p_friend); end if;
  return v_n > 0;
end;
$$;

-- Blocks an account: ends any friendship and everything waiting both ways,
-- and from then on drops their requests silently. True when newly blocked.
create or replace function public.friend_block(p_owner uuid, p_target uuid) returns boolean
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_new boolean;
begin
  if p_owner = p_target then return false; end if;
  perform public.social_pair_lock(p_owner, p_target);
  insert into public.blocks (owner_id, blocked_id) values (p_owner, p_target) on conflict do nothing;
  v_new := found;
  delete from public.friendships
    where (owner_id = p_owner and friend_id = p_target) or (owner_id = p_target and friend_id = p_owner);
  perform public.social_close_pair(p_owner, p_target);
  return v_new;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.social_pair_lock(uuid, uuid)', 'public.social_sender_lock(uuid)', 'public.social_are_friends(uuid, uuid)', 'public.social_blocked(uuid, uuid)',
    'public.social_close_pair(uuid, uuid)', 'public.social_account_by_email(text)', 'public.social_attempt(uuid, text, int)',
    'public.friend_request_send(uuid, text, text, int, int)', 'public.friend_request_accept(uuid, uuid)',
    'public.friend_request_end(uuid, uuid, text)', 'public.social_sent_done(uuid, uuid)', 'public.friend_remove(uuid, uuid)', 'public.friend_block(uuid, uuid)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
