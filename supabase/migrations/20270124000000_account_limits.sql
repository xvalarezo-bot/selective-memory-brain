-- Request limits per account, counted in one place for every server instance.
--
-- Each server also keeps its own count in memory (src/limiter.ts), which
-- answers first and without a wait. This is the count they share, so an account
-- gets each limit once and not once per instance.
--
-- One row per account and limit, written over when its window ends, so the
-- table never holds more than that and needs no cleaning up. It keeps the
-- number of requests in the current window and when the window ends; no address,
-- no path, no content. UNLOGGED: it is written on every request and losing it in
-- a database crash only starts the windows over.
--
-- Apply it before the server that goes with it. The server before that one
-- never calls it, and without it the new server counts per instance, as before.
-- To undo: supabase/rollback/20270124000000_account_limits_down.sql.

create table public.account_limits (
  owner_id uuid not null references auth.users(id) on delete cascade,
  kind     text not null check (kind ~ '^[a-z_]{1,32}$'),
  n        integer not null check (n > 0),
  ends_at  timestamptz not null,
  primary key (owner_id, kind)
);
alter table public.account_limits set unlogged;
-- Only the function below touches it.
alter table public.account_limits enable row level security;
revoke all on public.account_limits from public, anon, authenticated, service_role;

-- Counts one request against each limit in p_hits, in order:
-- [{"kind": "mcp", "n": 1, "max": 600, "window_ms": 60000}, ...]. Answers 0 when
-- all of them allow it, else the whole seconds until the first full one starts
-- over. A full one counts nothing, and neither do the ones after it; the ones
-- before it stay counted. A window starts with its first request and has a fixed
-- length, as in RateLimiter. The time is the database's, the same for every
-- server. Each count is one statement on one row, so requests arriving together
-- at different servers can't pass a limit between them.
create function public.account_limits_take(p_owner uuid, p_hits jsonb)
returns integer language plpgsql security definer set search_path = '' set lock_timeout = '800ms' as $$
declare
  h     record;
  v_now timestamptz;
  v_end timestamptz;
begin
  if p_owner is null or jsonb_typeof(p_hits) is distinct from 'array' then
    raise exception 'an account and a list of limits are required';
  end if;
  for h in select r.kind, r.n, r.max, r.window_ms from jsonb_array_elements(p_hits) with ordinality e(v, i)
             cross join lateral jsonb_to_record(e.v) as r(kind text, n integer, max integer, window_ms bigint) order by e.i loop
    if h.kind is null or h.n is null or h.n < 1 or h.max is null or h.max < 1 or h.window_ms is null or h.window_ms < 1 then
      raise exception 'a limit needs its kind, n, max and window_ms';
    end if;
    -- More at once than the limit ever allows.
    if h.n > h.max then return greatest(1, ceil(h.window_ms / 1000.0))::integer; end if;
    v_now := clock_timestamp();
    insert into public.account_limits as a (owner_id, kind, n, ends_at)
      values (p_owner, h.kind, h.n, v_now + h.window_ms * interval '1 millisecond')
    on conflict (owner_id, kind) do update
      set n = case when a.ends_at <= v_now then excluded.n else a.n + excluded.n end,
          ends_at = case when a.ends_at <= v_now then excluded.ends_at else a.ends_at end
      where a.ends_at <= v_now or a.n + excluded.n <= h.max;
    if not found then
      select a.ends_at into v_end from public.account_limits a where a.owner_id = p_owner and a.kind = h.kind;
      return greatest(1, ceil(extract(epoch from v_end - v_now)))::integer;
    end if;
  end loop;
  return 0;
end;
$$;
revoke execute on function public.account_limits_take(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.account_limits_take(uuid, jsonb) to service_role;
