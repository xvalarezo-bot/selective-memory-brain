-- At most five rows per UTC day across the whole deployment. No event log,
-- account keys, arguments, client labels, response bodies or error strings.
create table public.admin_daily (
  day date not null,
  operation text not null check (operation in ('sweep','recall','write','other','web')),
  calls bigint not null check (calls > 0),
  errors bigint not null check (errors between 0 and calls),
  elapsed_ms bigint not null check (elapsed_ms >= 0),
  primary key (day, operation)
);
alter table public.admin_daily enable row level security;
revoke all on public.admin_daily from public, anon, authenticated;
grant select, insert, update on public.admin_daily to service_role;

-- Atomic increments shared by all Cloud Run instances.
create function public.admin_count(p_operation text, p_failed boolean, p_ms integer)
returns void language sql security invoker set search_path = '' as $$
  insert into public.admin_daily as d (day, operation, calls, errors, elapsed_ms)
  values ((now() at time zone 'UTC')::date, p_operation, 1, p_failed::int, p_ms)
  on conflict (day, operation) do update set
    calls = d.calls + 1, errors = d.errors + excluded.errors,
    elapsed_ms = d.elapsed_ms + excluded.elapsed_ms;
$$;
revoke execute on function public.admin_count(text, boolean, integer) from public, anon, authenticated;
grant execute on function public.admin_count(text, boolean, integer) to service_role;

-- Only the server may execute this. Definer access is needed for auth.users.
-- Fixed scope, no parameters. Never select an account's email or memory text.
create function public.admin_overview()
returns jsonb language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with apps as (
    select owner_id,
      count(distinct lower(btrim(name))) filter (
        where revoked_at is null and (expires_at is null or expires_at > now())
      ) as models,
      max(last_used_at) as last_used
    from public.access_tokens
    group by owner_id
  ), accounts as (
    select u.created_at::date as joined, coalesce(a.models,0) as models,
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
    select operation, sum(calls) as calls, sum(errors) as errors, sum(elapsed_ms) as elapsed_ms
    from public.admin_daily where day between current_date - 6 and current_date
    group by operation
  )
  select jsonb_build_object(
    'accounts', count(*),
    'active_1d', count(*) filter (where active >= now() - interval '1 day'),
    'active_7d', count(*) filter (where active >= now() - interval '7 days'),
    'active_30d', count(*) filter (where active >= now() - interval '30 days'),
    'models', coalesce(sum(models),0),
    'distribution', jsonb_build_array(
      count(*) filter (where models = 0), count(*) filter (where models = 1),
      count(*) filter (where models = 2), count(*) filter (where models >= 3)
    ),
    'db_bytes', pg_database_size(current_database()),
    'days', (select jsonb_agg(to_jsonb(s) order by s.day) from series s),
    'operations', coalesce((select jsonb_agg(to_jsonb(u) order by u.operation) from usage u), '[]'::jsonb)
  ) from accounts;
$$;
revoke execute on function public.admin_overview() from public, anon, authenticated;
grant execute on function public.admin_overview() to service_role;
