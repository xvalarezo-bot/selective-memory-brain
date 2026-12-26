-- Who agreed that recall may send their text to OpenAI.
--
-- No row means no. Applying this gives nobody a yes, so from the server that
-- goes with it every account's recall runs on the built-in model until its
-- owner agrees in the web app. Accounts whose owners were told before this
-- existed are carried over by hand, one by one, with
-- `npm run openai:carry-over` (docs/DEPLOY.md); this file names nobody.
--
-- What counts now is decided by four rules, and none of them uses a clock:
--
-- * A yes needs a ticket. openai_consent_check hands one out to a page, and
--   that cancels the ticket before it; each is good for one yes.
-- * A no needs nothing and waits for nothing. It is a row of its own
--   (openai_consent_nos), and it cancels every yes whose ticket was handed out
--   before it, whether that yes is saved already, stuck part way or not here
--   yet. So a yes counts only while there are exactly as many no's as when
--   its ticket was handed out (openai_consent_now).
-- * A no has an id of its own, so one that arrives twice counts once.
-- * openai_consent_check waits for a yes that is being saved, and says how
--   things are in the same step in which it cancels the ticket before.
--   openai_consent_look waits too, and only says.
--
-- Tables:
--
-- * openai_consent: the last yes and the newest ticket, one row per account.
-- * openai_consent_nos: the no's. A backup leaves both out on purpose
--   (backup/tables.txt): after a rebuild everyone is asked again, so an old
--   backup never brings back a yes that was taken back since.
-- * openai_consent_log: every answer, never changed. It is the record of who
--   answered what, to which wording and when, it is backed up, and it is never
--   read as a yes.
-- * brain_cue_large_set saves OpenAI's vectors only for an account whose
--   answer is yes at that moment, so an answer that comes back after a
--   withdrawal is dropped.
--
-- Apply it after 20270119000000, then carry over, then deploy the server. The
-- server before this one never reads these tables; while it still runs, an
-- account with no yes simply gets no new larger vectors. To undo:
-- supabase/rollback/20270120000000_openai_consent_down.sql (turn OpenAI recall
-- off first: an older server asks nobody).

create table public.openai_consent (
  owner_id   uuid primary key references auth.users(id) on delete cascade,
  -- The last yes; all empty if there never was one. The wording is
  -- OPENAI_CONSENT_VERSION in src/openai-consent.ts.
  version    text check (char_length(version) between 1 and 32),
  source     text check (source in ('notice', 'settings', 'carried_over')),
  lang       text check (lang in ('en', 'es')),
  agreed_at  timestamptz,
  -- How many no's there were when its ticket was handed out, and that ticket's number.
  yes_nos    integer,
  yes_rev    bigint,
  -- How many tickets were handed out, and the last one, until it is used.
  rev        bigint not null default 0,
  ticket     uuid,
  ticket_nos integer,
  check (num_nonnulls(version, source, agreed_at, yes_nos, yes_rev) in (0, 5)),
  check (num_nonnulls(ticket, ticket_nos) in (0, 2))
);
create table public.openai_consent_nos (
  owner_id uuid not null references auth.users(id) on delete cascade,
  -- Made by the page when the person said no.
  id       uuid not null,
  -- False: it was found lost only after a newer yes, so it changes nothing (openai_consent_refuse).
  counts   boolean not null default true,
  -- The vectors OpenAI made before it are gone.
  cleared  boolean not null default false,
  primary key (owner_id, id)
);
create table public.openai_consent_log (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references auth.users(id) on delete cascade,
  state      text not null check (state in ('agreed', 'declined', 'withdrawn')),
  version    text not null check (char_length(version) between 1 and 32),
  source     text not null check (source in ('notice', 'settings', 'carried_over')),
  lang       text check (lang in ('en', 'es')),
  decided_at timestamptz not null default now()
);
create index openai_consent_log_owner_idx on public.openai_consent_log (owner_id, decided_at desc);

-- What counts now, for every account that was ever asked. Everything that
-- needs to know reads it here. No row means no.
create view public.openai_consent_now with (security_invoker = true) as
select s.owner_id, s.state, s.version, s.source, s.yes_rev, s.nos, s.rev, s.open,
       s.state <> 'agreed' and s.uncleared as clearing
  from (
    select o.owner_id, c.version, c.source, c.yes_rev, n.nos, n.uncleared, coalesce(c.rev, 0) as rev,
           case when c.version is not null and c.yes_nos = n.nos then 'agreed'
                when c.version is not null then 'withdrawn'
                when n.nos > 0 then 'declined'
                else 'none' end as state,
           -- Whether somebody holds a ticket that a yes could still be saved with.
           coalesce(c.ticket_nos = n.nos, false) as open
      from (select owner_id from public.openai_consent union select owner_id from public.openai_consent_nos) o
      left join public.openai_consent c on c.owner_id = o.owner_id
     cross join lateral (
       select count(*) filter (where x.counts)::integer as nos, coalesce(bool_or(not x.cleared), false) as uncleared
         from public.openai_consent_nos x where x.owner_id = o.owner_id) n
  ) s;

-- Only the server reads these, and only the functions below write them.
alter table public.openai_consent enable row level security;
alter table public.openai_consent_nos enable row level security;
alter table public.openai_consent_log enable row level security;
revoke all on public.openai_consent, public.openai_consent_nos, public.openai_consent_log, public.openai_consent_now from public, anon, authenticated, service_role;
grant select on public.openai_consent, public.openai_consent_nos, public.openai_consent_log, public.openai_consent_now to service_role;

-- Says how things are and hands out a ticket for a yes, unless it is yes
-- already. It waits for a yes that is being saved, its commit included, so
-- what it says takes that yes into account; any other yes given before this is
-- refused from now on. If the wait is too long it fails, and nobody knows.
create function public.openai_consent_check(p_owner uuid, p_version text)
returns table (state text, version text, clearing boolean, rev bigint, open boolean, ticket uuid)
language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
#variable_conflict use_column
declare
  v_ticket uuid;
begin
  if p_owner is null or p_version is null then raise exception 'an owner and the wording are required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('openai_consent:' || p_owner::text, 0));
  if not exists (select 1 from public.openai_consent_now w where w.owner_id = p_owner and w.state = 'agreed' and w.version = p_version) then
    v_ticket := gen_random_uuid();
    insert into public.openai_consent as c (owner_id, rev, ticket, ticket_nos)
      values (p_owner, 1, v_ticket, (select count(*) from public.openai_consent_nos x where x.owner_id = p_owner and x.counts))
    on conflict (owner_id) do update set rev = c.rev + 1, ticket = excluded.ticket, ticket_nos = excluded.ticket_nos;
  end if;
  return query select w.state, w.version, w.clearing, w.rev, w.open, v_ticket from public.openai_consent_now w where w.owner_id = p_owner;
end;
$$;

-- How things are, once whatever yes is being saved is over: for a page that
-- keeps showing it. It hands out nothing and cancels nothing. If the wait is
-- too long it fails, and nobody knows.
create function public.openai_consent_look(p_owner uuid)
returns table (state text, version text, clearing boolean, rev bigint, open boolean)
language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('openai_consent:' || p_owner::text, 0));
  return query select w.state, w.version, w.clearing, w.rev, w.open from public.openai_consent_now w where w.owner_id = p_owner;
end;
$$;

-- The owner's yes, given in the web app with the ticket its page holds.
-- Refused (SMBLA), with nothing changed, once a newer ticket or a no came.
create function public.openai_consent_agree(p_owner uuid, p_ticket uuid, p_version text, p_source text, p_lang text)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
begin
  if p_owner is null or p_version is null or p_source is null or p_source not in ('notice', 'settings') then
    raise exception 'an owner, the wording and where it was answered are required';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('openai_consent:' || p_owner::text, 0));
  if exists (select 1 from public.openai_consent_now w where w.owner_id = p_owner and w.state = 'agreed' and w.version = p_version) then return; end if;
  update public.openai_consent c set version = p_version, source = p_source, lang = p_lang, agreed_at = now(),
         yes_nos = c.ticket_nos, yes_rev = c.rev, ticket = null, ticket_nos = null
   where c.owner_id = p_owner and c.ticket = p_ticket
     and c.ticket_nos = (select count(*) from public.openai_consent_nos x where x.owner_id = p_owner and x.counts);
  if not found then raise exception 'something changed since this yes was given' using errcode = 'SMBLA'; end if;
  insert into public.openai_consent_log (owner_id, state, version, source, lang) values (p_owner, 'agreed', p_version, p_source, p_lang);
end;
$$;

-- The owner's no. It takes no lock that a yes holds, so nothing can hold it
-- up: once it is in, no yes with an earlier ticket counts. p_id is the page's,
-- so the same no sent again changes nothing. p_seen is sent only when a page
-- finishes a no whose reply was lost: the last ticket it knew of. If it is on
-- by a ticket newer than that, the person agreed since, and this no only uses
-- up its id: the original, arriving later still, changes nothing either.
create function public.openai_consent_refuse(p_owner uuid, p_id uuid, p_version text, p_source text, p_lang text, p_seen bigint default null)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
declare
  now_ public.openai_consent_now%rowtype;
  v_counts boolean;
begin
  if p_owner is null or p_id is null or p_version is null or p_source is null or p_source not in ('notice', 'settings') then
    raise exception 'an owner, an id, the wording and where it was answered are required';
  end if;
  select * into now_ from public.openai_consent_now w where w.owner_id = p_owner;
  v_counts := not coalesce(now_.state = 'agreed' and now_.yes_rev > p_seen, false);
  insert into public.openai_consent_nos (owner_id, id, counts, cleared) values (p_owner, p_id, v_counts, not v_counts) on conflict do nothing;
  if found and v_counts then
    insert into public.openai_consent_log (owner_id, state, version, source, lang)
      values (p_owner, case when now_.version is null then 'declined' else 'withdrawn' end, p_version, p_source, p_lang);
  end if;
end;
$$;

-- Carries over one account whose owner was told about OpenAI before there was
-- anything to agree to. Refused for an account made after Dec 25 2026 12:32
-- UTC, when the owner of this service asked for this rule (new accounts agree
-- for themselves), and for one that ever gave an answer, the log included. A
-- no given meanwhile counts one more than the none noted here, so it wins.
create function public.openai_consent_carry_over(p_owner uuid, p_version text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_made timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('openai_consent:' || p_owner::text, 0));
  select created_at into v_made from auth.users where id = p_owner;
  if not found then return 'no_account'; end if;
  if v_made is null or v_made >= timestamptz '2026-12-25 12:32:39+00' then return 'too_new'; end if;
  if exists (select 1 from public.openai_consent where owner_id = p_owner and version is not null)
     or exists (select 1 from public.openai_consent_nos where owner_id = p_owner)
     or exists (select 1 from public.openai_consent_log where owner_id = p_owner and source <> 'carried_over') then
    return 'already_answered';
  end if;
  insert into public.openai_consent (owner_id, version, source, agreed_at, yes_nos, yes_rev) values (p_owner, p_version, 'carried_over', now(), 0, 0)
  on conflict (owner_id) do update set
    version = excluded.version, source = excluded.source, agreed_at = excluded.agreed_at, yes_nos = 0, yes_rev = 0, ticket = null, ticket_nos = null;
  insert into public.openai_consent_log (owner_id, state, version, source) values (p_owner, 'agreed', p_version, 'carried_over');
  return 'carried_over';
end;
$$;

-- Removes up to p_limit of the vectors OpenAI made for an account that has not
-- agreed, and says how many went. A few at a time, so a large account never
-- runs into the statement timeout. The built-in model's vectors stay. It waits
-- for vectors that are being saved (brain_cue_large_set), and removes them too.
create function public.openai_consent_clear(p_owner uuid, p_limit integer default 500)
returns integer language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
declare
  v_n integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('openai_vectors:' || p_owner::text, 0));
  if exists (select 1 from public.openai_consent_now w where w.owner_id = p_owner and w.state = 'agreed') then return 0; end if;
  with batch as (
    select id from public.memory_cues
     where owner_id = p_owner and kind = 'semantic' and (embedding_large is not null or large_claimed_at is not null)
     limit greatest(1, least(coalesce(p_limit, 500), 2000))
  )
  update public.memory_cues c set embedding_large = null, large_claimed_at = null
    from batch where c.id = batch.id;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    update public.openai_consent_nos set cleared = true where owner_id = p_owner and not cleared;
  end if;
  return v_n;
end;
$$;

revoke execute on function public.openai_consent_check(uuid, text) from public, anon, authenticated;
revoke execute on function public.openai_consent_look(uuid) from public, anon, authenticated;
revoke execute on function public.openai_consent_agree(uuid, uuid, text, text, text) from public, anon, authenticated;
revoke execute on function public.openai_consent_refuse(uuid, uuid, text, text, text, bigint) from public, anon, authenticated;
revoke execute on function public.openai_consent_carry_over(uuid, text) from public, anon, authenticated;
revoke execute on function public.openai_consent_clear(uuid, integer) from public, anon, authenticated;
grant execute on function public.openai_consent_check(uuid, text) to service_role;
grant execute on function public.openai_consent_look(uuid) to service_role;
grant execute on function public.openai_consent_agree(uuid, uuid, text, text, text) to service_role;
grant execute on function public.openai_consent_refuse(uuid, uuid, text, text, text, bigint) to service_role;
grant execute on function public.openai_consent_carry_over(uuid, text) to service_role;
grant execute on function public.openai_consent_clear(uuid, integer) to service_role;

-- As in 20270110000000, plus the check: no yes, nothing saved. The vectors go
-- in under a lock that openai_consent_clear waits for, and the yes is read
-- once it is held. So either the no is seen here, or the clearing that follows
-- it finds these vectors. (security definer: the server may only read the
-- consent tables.) p_version is the wording the server that sent the text goes
-- by: a yes to another one doesn't count. The server before this one calls it
-- without, and keeps working.
drop function public.brain_cue_large_set(uuid, jsonb);
create function public.brain_cue_large_set(p_owner uuid, p_rows jsonb, p_version text default null)
returns integer
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_n integer;
begin
  if p_owner is null or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'an owner and a list of cues are required';
  end if;
  if jsonb_array_length(p_rows) > 200 then
    raise exception 'at most 200 cues at a time';
  end if;
  -- Checked at the precision it is kept at: a vector so small that half
  -- precision rounds it to all zeros has no direction either.
  if exists (select 1 from jsonb_array_elements(p_rows) r
              where extensions.l2_norm((r->>'embedding')::extensions.halfvec(3072)) = 0) then
    raise exception 'a vector with no length (all zeros) is refused';
  end if;
  perform pg_advisory_xact_lock_shared(hashtextextended('openai_vectors:' || p_owner::text, 0));
  perform 1 from public.openai_consent_now where owner_id = p_owner and state = 'agreed' and version = coalesce(p_version, version);
  if not found then return 0; end if;
  update public.memory_cues c
     set embedding_large = (r->>'embedding')::extensions.halfvec(3072), large_claimed_at = null
    from jsonb_array_elements(p_rows) r
   where c.owner_id = p_owner and c.id = (r->>'id')::uuid and c.kind = 'semantic'
     and c.cue_text = r->>'text' and c.embedding_large is null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke execute on function public.brain_cue_large_set(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.brain_cue_large_set(uuid, jsonb, text) to service_role;
