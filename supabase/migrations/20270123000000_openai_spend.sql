-- A daily ceiling on what the service may spend at OpenAI, and a smaller share
-- of it per account.
--
-- Counted before a request is sent, never after: openai_spend_reserve adds the
-- most the request could be billed as (its UTF-8 bytes plus one per text, see
-- tokenBound in src/embeddings.ts) and answers whether it fits. A retry and a
-- later batch reserve again. Nothing is ever given back, so a lost answer, a
-- timeout or a server that stops half way can only leave the count too high,
-- and the bill below it. One lock decides for every server instance at once.
--
-- The amounts are the server's settings (OPENAI_DAILY_USD and
-- OPENAI_DAILY_USD_PER_ACCOUNT), handed over in tokens with each call. The day
-- is the database's own, in UTC, so no server's clock matters.
--
-- Tables, numbers only:
-- * openai_spend_daily: one row a day for the whole service, 30 days. It names
--   nobody and stays when an account is deleted, so deleting one frees nothing.
-- * openai_spend_accounts: one row per account, for the last day it sent
--   anything. It is written over on the next one and goes with the account.
--
-- Apply it before the server that goes with it. The server before that one
-- never calls it. Without it the new server sends nothing to OpenAI. To undo:
-- supabase/rollback/20270123000000_openai_spend_down.sql.

create table public.openai_spend_daily (
  day        date primary key,
  tokens     bigint not null default 0 check (tokens >= 0),
  -- When a request was first refused because the day's total was reached.
  refused_at timestamptz
);
create table public.openai_spend_accounts (
  owner_id   uuid primary key references auth.users(id) on delete cascade,
  day        date not null,
  tokens     bigint not null default 0 check (tokens >= 0),
  -- When a request of this account was first refused that day for its share.
  refused_at timestamptz
);

-- Only the two functions below touch these.
alter table public.openai_spend_daily enable row level security;
alter table public.openai_spend_accounts enable row level security;
revoke all on public.openai_spend_daily, public.openai_spend_accounts from public, anon, authenticated, service_role;

-- Counts p_tokens against today's total and the account's share, or neither.
-- 'ok': counted, the request may go. 'service' or 'account': it doesn't fit
-- there, nothing was counted. Without an owner (the owner's own bulk re-embed)
-- only the total counts. Anything it can't make sense of is an error, and an
-- error is a no.
create function public.openai_spend_reserve(p_owner uuid, p_tokens bigint, p_service_max bigint, p_account_max bigint)
returns text language plpgsql security definer set search_path = '' set lock_timeout = '1500ms' as $$
declare
  v_day   date;
  v_total bigint;
  v_mine  bigint := 0;
begin
  if p_tokens is null or p_tokens < 1 or p_service_max is null or p_service_max < 0
     or (p_owner is null) <> (p_account_max is null) or p_account_max < 0 then
    raise exception 'the tokens, both limits and whose they are, are required';
  end if;
  -- One request at a time, for the whole service. The day is read once it is
  -- held: a wait over midnight counts on the new day.
  perform pg_advisory_xact_lock(hashtextextended('openai_spend', 0));
  v_day := (clock_timestamp() at time zone 'UTC')::date;

  insert into public.openai_spend_daily (day) values (v_day) on conflict (day) do nothing;
  if found then delete from public.openai_spend_daily where day < v_day - 29; end if;
  select d.tokens into strict v_total from public.openai_spend_daily d where d.day = v_day;
  if p_owner is not null then
    insert into public.openai_spend_accounts as a (owner_id, day) values (p_owner, v_day)
      on conflict (owner_id) do update set day = excluded.day, tokens = 0, refused_at = null where a.day < excluded.day;
    select a.tokens into strict v_mine from public.openai_spend_accounts a where a.owner_id = p_owner;
  end if;

  if p_tokens > p_service_max - v_total then
    update public.openai_spend_daily set refused_at = coalesce(refused_at, clock_timestamp()) where day = v_day;
    return 'service';
  end if;
  if p_owner is not null and p_tokens > p_account_max - v_mine then
    update public.openai_spend_accounts set refused_at = coalesce(refused_at, clock_timestamp()) where owner_id = p_owner;
    return 'account';
  end if;
  update public.openai_spend_daily set tokens = tokens + p_tokens where day = v_day;
  if p_owner is not null then
    update public.openai_spend_accounts set tokens = tokens + p_tokens where owner_id = p_owner;
  end if;
  return 'ok';
end;
$$;

-- Today in three numbers, for the owner's telemetry and the health check: the
-- tokens counted, whether the total refused anything, and how many accounts
-- reached their share. No account is named.
create function public.openai_spend_today()
returns table (tokens bigint, service_reached boolean, accounts_reached bigint)
language sql stable security definer set search_path = '' as $$
  with today as (select (now() at time zone 'UTC')::date as day)
  select coalesce((select d.tokens from public.openai_spend_daily d where d.day = t.day), 0),
         coalesce((select d.refused_at is not null from public.openai_spend_daily d where d.day = t.day), false),
         (select count(*) from public.openai_spend_accounts a where a.day = t.day and a.refused_at is not null)
    from today t;
$$;

revoke execute on function public.openai_spend_reserve(uuid, bigint, bigint, bigint) from public, anon, authenticated;
revoke execute on function public.openai_spend_today() from public, anon, authenticated;
grant execute on function public.openai_spend_reserve(uuid, bigint, bigint, bigint) to service_role;
grant execute on function public.openai_spend_today() to service_role;
