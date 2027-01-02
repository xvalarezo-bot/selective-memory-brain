-- An app may read the owner's whole library (every active and archived
-- memory, in pages) only after the owner says yes to that one request in the
-- web app (brain_library_list, src/library.ts).
--
-- What a yes is:
-- - For one connection: a personal token, or an app's sign-in (its grant, which
--   stays the same when the app refreshes its tokens). No other app, and no
--   later connection of the same app, can use it.
-- - For one pass: pages go in order, and only the page given last can be given
--   again, in case its answer got lost.
-- - For one hour. There is no always-allow.
-- - For the library as it is at the yes: the ids are kept with the request. So
--   a memory saved, archived or restored between two pages moves nothing, and
--   none is skipped or given twice. Each is given as it reads when its page is,
--   and one deleted meanwhile is left out and counted.
-- It ends sooner when the owner stops it, disconnects the app or changes the
-- password. While memory is paused no page is given.
--
-- Left out of the library: what waits for review, and what was replaced while
-- it still waited (neverApproved in src/brain-core.ts). No app reads those.
--
-- Backups skip this table, so a yes never comes back after a rebuild.
--
-- Apply it before the server that goes with it. The server before that one
-- never uses it. To undo: supabase/rollback/20270201000000_library_requests_down.sql.

create table public.library_requests (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  -- The connection that asked (access_tokens.grant_id), and its name as the owner sees it.
  grant_id    uuid not null,
  asked_by    text not null check (char_length(asked_by) between 1 and 120),
  -- waiting: for the owner. approved: pages are left. done: the last page was
  -- given. denied and stopped: the owner said so. expired: time ran out.
  status      text not null default 'waiting' check (status in ('waiting', 'approved', 'done', 'denied', 'stopped', 'expired')),
  created_at  timestamptz not null default clock_timestamp(),
  -- Until when the owner can answer and, after a yes, until when pages are given.
  expires_at  timestamptz not null default clock_timestamp() + interval '24 hours',
  decided_at  timestamptz,
  memory_ids  uuid[],
  total       integer check (total >= 0),
  page_size   integer check (page_size between 1 and 200),
  pages       integer check (pages >= 1),
  pages_read  integer not null default 0 check (pages_read >= 0 and (pages_read = 0 or pages_read <= pages)),
  check (status not in ('approved', 'done') or (decided_at is not null and pages is not null))
);
create index library_requests_owner_idx on public.library_requests (owner_id, created_at desc);
-- One request at a time per connection.
create unique index library_requests_open_once on public.library_requests (owner_id, grant_id) where status in ('waiting', 'approved');

alter table public.library_requests enable row level security;
revoke all on public.library_requests from public, anon, authenticated;
grant select, insert, update, delete on public.library_requests to service_role;

-- An app asks. Answers:
--   asked     a new request waits for the owner
--   waiting   this connection's request already waits
--   approved  the owner said yes and pages are left
--   cap       this connection asked p_daily times in the last 24 hours
-- Under the account's own lock, so two asks at once make one request.
create function public.library_ask(p_owner uuid, p_grant uuid, p_asked_by text, p_daily int)
returns table (outcome text, request_id uuid, until timestamptz, next_page int, page_count int)
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  r public.library_requests;
  v_now timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('library:' || p_owner::text, 0));
  v_now := clock_timestamp();
  update public.library_requests set status = 'expired', memory_ids = null
    where owner_id = p_owner and status in ('waiting', 'approved') and expires_at <= v_now;
  -- Only the ids a yes can still give are kept, and no request for longer than 30 days.
  update public.library_requests set memory_ids = null
    where owner_id = p_owner and memory_ids is not null and (status not in ('approved', 'done') or expires_at <= v_now);
  delete from public.library_requests where owner_id = p_owner and created_at < v_now - interval '30 days';
  select * into r from public.library_requests
    where owner_id = p_owner and grant_id = p_grant and status in ('waiting', 'approved');
  if found then return query select r.status, r.id, r.expires_at, r.pages_read + 1, r.pages; return; end if;
  if (select count(*) from public.library_requests
      where owner_id = p_owner and grant_id = p_grant and created_at > v_now - interval '24 hours') >= p_daily then
    return query select 'cap'::text, null::uuid, null::timestamptz, null::int, null::int; return;
  end if;
  insert into public.library_requests (owner_id, grant_id, asked_by) values (p_owner, p_grant, p_asked_by) returning * into r;
  return query select 'asked'::text, r.id, r.expires_at, null::int, null::int;
end;
$$;

-- The owner says yes to one request, once. Answers:
--   approved      its hour starts, over the library as it is now
--   gone          it isn't waiting any more (or is not this account's)
--   disconnected  the connection that asked has ended
--   paused        memory is paused
create function public.library_approve(p_owner uuid, p_request uuid, p_page_size int, p_minutes int)
returns text language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  r public.library_requests;
  v_ids uuid[];
begin
  select * into r from public.library_requests where id = p_request and owner_id = p_owner for update;
  if not found or r.status <> 'waiting' or r.expires_at <= clock_timestamp() then return 'gone'; end if;
  if exists (select 1 from public.brain_settings where owner_id = p_owner and paused) then return 'paused'; end if;
  if not exists (select 1 from public.access_tokens where owner_id = p_owner and grant_id = r.grant_id
      and revoked_at is null and (expires_at is null or expires_at > clock_timestamp())) then return 'disconnected'; end if;
  select coalesce(array_agg(m.id order by m.created_at desc, m.id desc), '{}') into v_ids from public.memories m
    where m.owner_id = p_owner and (m.status = 'active' or (m.status = 'archived' and m.staged_reason is null));
  update public.library_requests set status = 'approved', decided_at = clock_timestamp(),
      expires_at = clock_timestamp() + make_interval(mins => p_minutes), memory_ids = v_ids, total = cardinality(v_ids),
      page_size = p_page_size, pages = greatest(1, ceil(cardinality(v_ids) / p_page_size::numeric)::int)
    where id = r.id;
  return 'approved';
end;
$$;

-- Gives one page. Answers {"outcome": ...}:
--   no_yes  there is no yes this connection can use. Never why: not whether the
--           request waits, was denied, ran out, is another's or never was.
--   paused  memory is paused
--   order   not the next page, nor the one given last: next_page says which is,
--           and done that the last one was given
--   page    the page, with the memories on it that are still in the library
-- The request's row is held while it runs, so once a stop is answered no page
-- follows it, and two calls for one page count it once.
create function public.library_page(p_owner uuid, p_grant uuid, p_token uuid, p_request uuid, p_page int)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  r public.library_requests;
  v_ids uuid[];
  v_rows jsonb;
begin
  select * into r from public.library_requests where id = p_request and owner_id = p_owner and grant_id = p_grant for update;
  if not found or r.status not in ('approved', 'done') or r.expires_at <= clock_timestamp()
    or not exists (select 1 from public.access_tokens where id = p_token and owner_id = p_owner and grant_id = p_grant
      and revoked_at is null and (expires_at is null or expires_at > clock_timestamp()))
    then return jsonb_build_object('outcome', 'no_yes'); end if;
  if exists (select 1 from public.brain_settings where owner_id = p_owner and paused) then return jsonb_build_object('outcome', 'paused'); end if;
  if p_page not in (r.pages_read, r.pages_read + 1) or p_page not between 1 and r.pages then
    return jsonb_build_object('outcome', 'order', 'next_page', least(r.pages_read + 1, r.pages), 'pages', r.pages, 'done', r.status = 'done');
  end if;
  v_ids := r.memory_ids[(p_page - 1) * r.page_size + 1 : p_page * r.page_size];
  select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'summary', m.summary, 'type', m.type, 'status', m.status,
      'archive_reason', m.archive_reason, 'created_at', m.created_at, 'details', coalesce(m.body ~ '[^[:space:]]', false)) order by x.i), '[]')
    into v_rows
    from unnest(v_ids) with ordinality x(id, i)
    join public.memories m on m.owner_id = p_owner and m.id = x.id
      and (m.status = 'active' or (m.status = 'archived' and m.staged_reason is null));
  update public.library_requests set pages_read = p_page,
      status = case when p_page = pages then 'done' else status end
    where id = r.id;
  return jsonb_build_object('outcome', 'page', 'page', p_page, 'pages', r.pages, 'total', r.total, 'from', (p_page - 1) * r.page_size + 1,
    'asked_for', cardinality(v_ids), 'as_of', r.decided_at, 'until', r.expires_at, 'memories', v_rows);
end;
$$;

revoke execute on function public.library_ask(uuid, uuid, text, int), public.library_approve(uuid, uuid, int, int),
  public.library_page(uuid, uuid, uuid, uuid, int) from public, anon, authenticated;
grant execute on function public.library_ask(uuid, uuid, text, int), public.library_approve(uuid, uuid, int, int),
  public.library_page(uuid, uuid, uuid, uuid, int) to service_role;
