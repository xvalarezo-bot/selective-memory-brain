-- Who agreed that recall may send their text to OpenAI.
--
-- No row means no. Applying this gives nobody a yes, so from the server that
-- goes with it every account's recall runs on the built-in model until its
-- owner agrees in the web app. Accounts whose owners were told before this
-- existed are carried over by hand, one by one, with
-- `npm run openai:carry-over` (docs/DEPLOY.md); this file names nobody.
--
-- * openai_consent: the decision that counts now, one row per account, and
--   the mark that puts answers in order: a yes is saved only while the mark is
--   still the one the page showed, and a no always is. So a yes on its way can
--   never replace a newer no, nor land after the app has said that nothing is
--   sent (openai_consent_settle). No clock and no time limit decides it. A
--   backup leaves it out on purpose (backup/tables.txt): after a rebuild
--   everyone is asked again, so an old backup never brings back a yes that was
--   taken back since.
-- * openai_consent_log: every decision, never changed. It is the record of who
--   agreed to which wording and when, it is backed up, and it is never read as
--   a yes.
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
  -- none: never answered, and the row is here only for its mark.
  state      text not null check (state in ('none', 'agreed', 'declined', 'withdrawn')),
  -- The wording that was answered (OPENAI_CONSENT_VERSION in src/openai-consent.ts).
  version    text check (char_length(version) between 1 and 32),
  source     text check (source in ('notice', 'settings', 'carried_over')),
  lang       text check (lang in ('en', 'es')),
  decided_at timestamptz,
  -- After a no: vectors made by OpenAI are still being removed.
  clearing   boolean not null default false,
  -- A new one with every answer, and whenever earlier answers are ruled out.
  mark       uuid not null default gen_random_uuid(),
  check (not (clearing and state = 'agreed')),
  check (state = 'none' or (version is not null and source is not null and decided_at is not null))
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

-- Only the server reads these, and only the functions below write them.
alter table public.openai_consent enable row level security;
alter table public.openai_consent_log enable row level security;
revoke all on public.openai_consent, public.openai_consent_log from public, anon, authenticated, service_role;
grant select on public.openai_consent, public.openai_consent_log to service_role;

-- Records the owner's own answer, given in the web app. p_mark is the mark the
-- page showed when it was given (null: no row yet). A yes counts only while
-- that is still the mark: after any later answer, or once the app has ruled it
-- out, it is refused (SMBLA) and changes nothing. A no is always taken, and by
-- changing the mark it cancels every yes still on its way, the same no again
-- included. The record gains a line only when the answer changes. One lock per
-- account, held until the change is committed, puts all of this in one order.
create function public.openai_consent_set(p_owner uuid, p_agree boolean, p_version text, p_source text, p_lang text, p_mark uuid)
returns text language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
declare
  had public.openai_consent%rowtype;
  v_state text;
begin
  if p_owner is null or p_agree is null or p_version is null or p_source is null or p_source not in ('notice', 'settings') then
    raise exception 'an owner, an answer, its wording and where it was given are required';
  end if;
  -- One answer at a time for an account, its first one included.
  perform pg_advisory_xact_lock(hashtextextended('openai_consent:' || p_owner::text, 0));
  select * into had from public.openai_consent where owner_id = p_owner for update;
  v_state := case when p_agree then 'agreed'
                  when had.state in ('agreed', 'withdrawn') then 'withdrawn'
                  else 'declined' end;
  if had.state = v_state and had.version = p_version then
    if not p_agree then update public.openai_consent set mark = gen_random_uuid() where owner_id = p_owner; end if;
    return v_state;
  end if;
  if p_agree and had.mark is distinct from p_mark then
    raise exception 'something changed since this yes was given' using errcode = 'SMBLA';
  end if;
  insert into public.openai_consent as c (owner_id, state, version, source, lang, decided_at, clearing)
    values (p_owner, v_state, p_version, p_source, p_lang, now(), not p_agree)
  on conflict (owner_id) do update set
    state = excluded.state, version = excluded.version, source = excluded.source, lang = excluded.lang,
    decided_at = excluded.decided_at, clearing = excluded.clearing, mark = excluded.mark;
  insert into public.openai_consent_log (owner_id, state, version, source, lang)
    values (p_owner, v_state, p_version, p_source, p_lang);
  return v_state;
end;
$$;

-- Before the web app says that nothing is sent, or after the reply to an answer
-- was lost: waits for whatever holds the account's lock, its commit included,
-- and then changes the mark, so no yes given before this can be saved any
-- more. A yes that already counts stays. With p_stop the lost answer was a no,
-- given when the mark was p_mark: if nothing happened since, it is saved now.
-- If the lock can't be had in time this fails, and the app can't say it is off.
create function public.openai_consent_settle(p_owner uuid, p_version text, p_stop boolean, p_mark uuid, p_source text, p_lang text)
returns void language plpgsql security definer set search_path = '' set lock_timeout = '4s' as $$
declare
  had public.openai_consent%rowtype;
begin
  if p_owner is null or p_version is null or p_stop is null then raise exception 'an owner, the wording and whether to stop are required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('openai_consent:' || p_owner::text, 0));
  select * into had from public.openai_consent where owner_id = p_owner for update;
  if p_stop and had.mark is not distinct from p_mark then
    perform public.openai_consent_set(p_owner, false, p_version, p_source, p_lang, p_mark);
  elsif had.state = 'agreed' and had.version = p_version then
    return;
  else
    insert into public.openai_consent (owner_id, state) values (p_owner, 'none')
    on conflict (owner_id) do update set mark = excluded.mark;
  end if;
end;
$$;

-- Carries over one account whose owner was told about OpenAI before there was
-- anything to agree to. Refused for an account made after Dec 25 2026 12:32
-- UTC, when the owner of this service asked for this rule (new accounts agree
-- for themselves), and for one that ever gave an answer, the log included.
create function public.openai_consent_carry_over(p_owner uuid, p_version text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_made timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('openai_consent:' || p_owner::text, 0));
  select created_at into v_made from auth.users where id = p_owner;
  if not found then return 'no_account'; end if;
  if v_made is null or v_made >= timestamptz '2026-12-25 12:32:39+00' then return 'too_new'; end if;
  if exists (select 1 from public.openai_consent where owner_id = p_owner and state <> 'none')
     or exists (select 1 from public.openai_consent_log where owner_id = p_owner and source <> 'carried_over') then
    return 'already_answered';
  end if;
  insert into public.openai_consent (owner_id, state, version, source, decided_at) values (p_owner, 'agreed', p_version, 'carried_over', now())
  on conflict (owner_id) do update set
    state = excluded.state, version = excluded.version, source = excluded.source, decided_at = excluded.decided_at, mark = excluded.mark;
  insert into public.openai_consent_log (owner_id, state, version, source) values (p_owner, 'agreed', p_version, 'carried_over');
  return 'carried_over';
end;
$$;

-- Removes up to p_limit of the vectors OpenAI made for an account that has not
-- agreed, and says how many went. A few at a time, so a large account never
-- runs into the statement timeout. The built-in model's vectors stay.
create function public.openai_consent_clear(p_owner uuid, p_limit integer default 500)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_state text;
  v_n integer;
begin
  select state into v_state from public.openai_consent where owner_id = p_owner for update;
  if v_state = 'agreed' then return 0; end if;
  with batch as (
    select id from public.memory_cues
     where owner_id = p_owner and kind = 'semantic' and (embedding_large is not null or large_claimed_at is not null)
     limit greatest(1, least(coalesce(p_limit, 500), 2000))
  )
  update public.memory_cues c set embedding_large = null, large_claimed_at = null
    from batch where c.id = batch.id;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    update public.openai_consent set clearing = false where owner_id = p_owner and clearing;
  end if;
  return v_n;
end;
$$;

revoke execute on function public.openai_consent_set(uuid, boolean, text, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.openai_consent_settle(uuid, text, boolean, uuid, text, text) from public, anon, authenticated;
revoke execute on function public.openai_consent_carry_over(uuid, text) from public, anon, authenticated;
revoke execute on function public.openai_consent_clear(uuid, integer) from public, anon, authenticated;
grant execute on function public.openai_consent_set(uuid, boolean, text, text, text, uuid) to service_role;
grant execute on function public.openai_consent_settle(uuid, text, boolean, uuid, text, text) to service_role;
grant execute on function public.openai_consent_carry_over(uuid, text) to service_role;
grant execute on function public.openai_consent_clear(uuid, integer) to service_role;

-- As in 20270110000000, plus the check: no yes, nothing saved. The row is
-- locked while the vectors go in, so a withdrawal waits for them and then
-- clears them too. (security definer: the server may only read the consent
-- table, and a row lock needs more than that.) p_version is the wording the
-- server that sent the text goes by: a yes to another one doesn't count. The
-- server before this one calls it without, and keeps working.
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
  perform 1 from public.openai_consent where owner_id = p_owner and state = 'agreed' and version = coalesce(p_version, version) for share;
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
