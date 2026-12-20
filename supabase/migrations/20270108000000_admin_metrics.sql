-- At most five rows per UTC day per server process. No event log,
-- account keys, arguments, client labels, response bodies or error strings.
create table public.admin_daily (
  day date not null,
  writer uuid not null, -- random at process startup, unrelated to accounts
  operation text not null check (operation in ('sweep','recall','write','other','web')),
  calls bigint not null check (calls > 0),
  refused bigint not null check (refused >= 0),
  failures bigint not null check (failures >= 0),
  check (refused + failures <= calls),
  elapsed_ms bigint not null check (elapsed_ms >= 0),
  primary key (day, writer, operation)
);
alter table public.admin_daily enable row level security;
revoke all on public.admin_daily from public, anon, authenticated;
grant select, insert, update, delete on public.admin_daily to service_role;

-- Independent writers never update a shared hot row. A batch contains
-- cumulative totals, so retries and late arrivals cannot add calls twice.
create function public.admin_count(p_writer uuid, p_rows jsonb)
returns void language sql security invoker set search_path = '' as $$
  insert into public.admin_daily as d (day, writer, operation, calls, refused, failures, elapsed_ms)
  select day, p_writer, operation, calls, refused, failures, elapsed_ms
  from jsonb_to_recordset(p_rows) as r(
    day date, operation text, calls bigint, refused bigint, failures bigint, elapsed_ms bigint
  )
  on conflict (day, writer, operation) do update set
    calls = excluded.calls, refused = excluded.refused, failures = excluded.failures,
    elapsed_ms = excluded.elapsed_ms
  where d.calls < excluded.calls;

  -- Retain today and the preceding 29 UTC dates. Running this after the
  -- upsert also removes expired rows from a late replay. The primary key
  -- starts with day, so an empty cleanup is an indexed range check.
  delete from public.admin_daily where day < (now() at time zone 'UTC')::date - 29;
$$;
revoke execute on function public.admin_count(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.admin_count(uuid, jsonb) to service_role;

-- Only the server may execute this. Definer access is needed for auth.users.
-- Fixed scope, no parameters. Never select an account's email or memory text.
create function public.admin_overview()
returns jsonb language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with apps as (
    select owner_id,
      count(distinct lower(btrim(name))) filter (
        where revoked_at is null and (expires_at is null or expires_at > now())
      ) as connected_apps,
      max(last_used_at) as last_used
    from public.access_tokens
    group by owner_id
  ), accounts as (
    select u.created_at::date as joined, coalesce(a.connected_apps,0) as connected_apps,
           greatest(u.last_sign_in_at, a.last_used) as active
    from auth.users u left join apps a on a.owner_id = u.id
    where u.deleted_at is null
  ), signups as (
    select joined, count(*) as n from accounts group by joined
  ), created as (
    select created_at::date as day, count(*) as n
    from public.memories
    where created_at >= current_date - 29 and status in ('active','archived')
    group by 1
  ), days as (
    select current_date - i as day from generate_series(0,29) i
  ), series as (
    select d.day, coalesce(s.n,0) as signups, coalesce(c.n,0) as memories
    from days d left join signups s on s.joined = d.day left join created c on c.day = d.day
  ), usage as (
    select operation, sum(calls) as calls, sum(refused) as refused,
           sum(failures) as failures, sum(elapsed_ms) as elapsed_ms
    from public.admin_daily where day between current_date - 6 and current_date
    group by operation
  )
  select jsonb_build_object(
    'accounts', count(*),
    'active_1d', count(*) filter (where active >= now() - interval '1 day'),
    'active_7d', count(*) filter (where active >= now() - interval '7 days'),
    'active_30d', count(*) filter (where active >= now() - interval '30 days'),
    'connected_apps', coalesce(sum(connected_apps),0),
    'distribution', jsonb_build_array(
      count(*) filter (where connected_apps = 0), count(*) filter (where connected_apps = 1),
      count(*) filter (where connected_apps = 2), count(*) filter (where connected_apps >= 3)
    ),
    'db_bytes', pg_database_size(current_database()),
    'days', (select jsonb_agg(to_jsonb(s) order by s.day) from series s),
    'operations', coalesce((select jsonb_agg(to_jsonb(u) order by u.operation) from usage u), '[]'::jsonb)
  ) from accounts;
$$;
revoke execute on function public.admin_overview() from public, anon, authenticated;
grant execute on function public.admin_overview() to service_role;
