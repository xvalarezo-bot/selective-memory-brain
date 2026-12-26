-- One rule for every decision and edit the owner makes on memories: it names
-- the version of every memory it touches, as it was seen, and the database does
-- all of it, cues included, or nothing. One transaction locks those memories,
-- whatever their status, compares, and acts only on what it compared. If one
-- changed since, it says which, and the web app shows that one as it is now.
--
-- memories.version counts changes to what a memory says: its words, kind,
-- importance, approval, what it replaces, and its cues. The triggers here keep
-- it, so every writer is covered, apps and imports too. Waking, fading, more
-- evidence, a reminder that fired and a filled-in vector don't move it, so
-- they never cause a conflict.
--
-- An archived memory that comes back also gets a new version, whatever brought
-- it back: words written or deleted while it slept would otherwise wake in a
-- chat or open one, and what an app was given can't be taken back. So does one whose place in
-- the archive changes (why it is there, or what replaced it). Archiving alone
-- moves nothing, so decisions compare the status beside the version.
--
-- Locks are always taken in this order, so nothing here waits on itself:
--   'review:' (decisions), brain_settings, 'memories:' (also taken by app
--   saves, sleep merges, restores and imports), the waiting memory, then every
--   other memory by id. Waking and fading take many rows too, without
--   'memories:', so they now take them by id as well.

alter table public.memories add column version integer not null default 1;

create function public.memories_count_version() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;
revoke execute on function public.memories_count_version() from public, anon, authenticated;
create trigger memories_count_version before update on public.memories
  for each row when (
    (old.summary, old.body, old.type, old.salience, old.valence, old.claim_kind, old.owner_approved, old.staged_supersedes, old.staged_reason)
    is distinct from
    (new.summary, new.body, new.type, new.salience, new.valence, new.claim_kind, new.owner_approved, new.staged_supersedes, new.staged_reason)
    or (old.status = 'archived' and (old.status, old.archive_reason, old.superseded_by) is distinct from (new.status, new.archive_reason, new.superseded_by)))
  execute function public.memories_count_version();

-- Cues. Deleting an account removes them as Supabase's auth role, which has no
-- rights here, so these run as their owner. They can only run as triggers.
create function public.memory_cues_count_version() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from public.memories where id in (select memory_id from changed) order by id for no key update;
  update public.memories set version = version + 1 where id in (select memory_id from changed);
  return null;
end;
$$;
create function public.memory_cue_count_version() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform 1 from public.memories where id in (old.memory_id, new.memory_id) order by id for no key update;
  update public.memories set version = version + 1 where id in (old.memory_id, new.memory_id);
  return null;
end;
$$;
revoke execute on function public.memory_cues_count_version() from public, anon, authenticated;
revoke execute on function public.memory_cue_count_version() from public, anon, authenticated;
create trigger memory_cues_added_version after insert on public.memory_cues
  referencing new table as changed for each statement execute function public.memory_cues_count_version();
create trigger memory_cues_removed_version after delete on public.memory_cues
  referencing old table as changed for each statement execute function public.memory_cues_count_version();
create trigger memory_cue_changed_version after update on public.memory_cues
  for each row when (
    (old.memory_id, old.kind, old.auto, old.cue_text, old.cue_norm, old.fires_after, old.fires_until)
    is distinct from (new.memory_id, new.kind, new.auto, new.cue_text, new.cue_norm, new.fires_after, new.fires_until))
  execute function public.memory_cue_count_version();

-- Unchanged but for the order they lock memories in.
create or replace function public.brain_touch_memories(p_owner uuid, p_ids uuid[])
returns void
language sql
set search_path = public
as $$
  with hit as (select id from memories where owner_id = p_owner and id = any(p_ids) and status = 'active' order by id for no key update)
  update memories m
     set fire_count = fire_count + 1,
         last_fired_at = now(),
         strength = least(1, strength + 0.15 * (1 - strength))
    from hit where m.id = hit.id;
$$;
create or replace function public.brain_decay(p_owner uuid, p_now timestamptz)
returns table (weeks_elapsed double precision, decayed integer, last_decay_at timestamptz)
language plpgsql
set search_path = public
as $$
declare
  v_last     timestamptz;
  v_weeks    double precision := 0;
  v_decayed  integer := 0;
begin
  insert into brain_maintenance (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select m.last_decay_at into v_last from brain_maintenance m where m.owner_id = p_owner for update;
  if v_last is not null and p_now > v_last then
    v_weeks := least(12, extract(epoch from (p_now - v_last)) / 604800.0);
  end if;

  if v_weeks > 0 then
    perform 1 from memories m where m.owner_id = p_owner and m.status = 'active'
       and coalesce(m.last_fired_at, m.created_at) <= p_now - interval '7 days' order by m.id for no key update;
    create temporary table if not exists pg_temp.decay_calc (id uuid primary key, next real) on commit drop;
    truncate pg_temp.decay_calc;
    insert into pg_temp.decay_calc (id, next)
    select m.id,
           greatest(m.strength * power(0.98 + 0.02 * 0.9 * least(m.fire_count, 50) / 50.0, v_weeks),
                    case when m.valence <= -0.5 then 0.4 else 0.1 end)
      from memories m
     where m.owner_id = p_owner and m.status = 'active'
       and coalesce(m.last_fired_at, m.created_at) <= p_now - interval '7 days';

    update memories m
       set strength = least(1, c.next)
      from pg_temp.decay_calc c
     where m.id = c.id and m.owner_id = p_owner and c.next < m.strength;
    get diagnostics v_decayed = row_count;
  end if;

  update brain_maintenance m set last_decay_at = p_now, updated_at = now() where m.owner_id = p_owner;
  return query select v_weeks, v_decayed, p_now;
end $$;

-- Approve a waiting memory.
-- p_seen     [{"id", "version", "status"}]: the waiting memory, the active one
--            saying the same thing, and every one it replaces that still
--            exists, archived or not.
-- p_norm     the waiting memory's normalized summary.
-- p_replace  replace an active match the owner never approved.
-- Answers {"outcome": "approved", "id": the memory now active}, or, having
-- changed nothing: "gone" (not waiting any more), "changed" with the id that
-- isn't as it was seen, or "unapproved" (the match needs p_replace).
create function public.memory_approve(
  p_owner uuid, p_id uuid, p_seen jsonb, p_norm text, p_replace boolean, p_max_cues integer
) returns jsonb
language plpgsql security invoker
set search_path = public, pg_temp
as $$
declare
  m public.memories;
  live public.memories;
  v_id uuid := p_id;
  v_ids uuid[];
  v_changed uuid;
  v_replaced uuid[];
begin
  perform pg_advisory_xact_lock(hashtextextended('review:' || p_owner::text, 0));
  perform 1 from public.brain_settings where owner_id = p_owner for share;
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  -- For update: folded into another it is deleted, so nothing may be adding to it.
  select * into m from public.memories where owner_id = p_owner and id = p_id and status = 'staged' for update;
  if not found then return jsonb_build_object('outcome', 'gone'); end if;
  select coalesce(array_agg(id), '{}') into v_ids from (
    select id from public.memories
     where owner_id = p_owner and id <> p_id
       and ((status = 'active' and summary_norm = p_norm) or id = any(m.staged_supersedes))
     order by id for no key update) s;

  select coalesce(a.id, s.id) into v_changed
    from (select id, version, status from public.memories where id = p_id or id = any(v_ids)) a
    full join (select (e->>'id')::uuid as id, (e->>'version')::integer as version, e->>'status' as status from jsonb_array_elements(p_seen) e) s
      on s.id = a.id
   where (a.id, a.version, a.status) is distinct from (s.id, s.version, s.status)
   order by coalesce(a.id, s.id) = p_id desc, 1 limit 1;
  if v_changed is not null then return jsonb_build_object('outcome', 'changed', 'id', v_changed); end if;

  -- From here on only the locked and compared memories (v_ids) are touched.
  select * into live from public.memories where id = any(v_ids) and status = 'active' and summary_norm = p_norm;
  if found and not live.owner_approved then
    if p_replace is not true then return jsonb_build_object('outcome', 'unapproved'); end if;
    update public.memories set status = 'archived', archive_reason = 'SUPERSEDED', archived_at = now(), superseded_by = p_id
     where id = live.id;
    live := null;
  end if;

  if live.id is not null then
    -- Folded into the approved memory that already says it, whose own text stays.
    v_id := live.id;
    update public.memories set body = coalesce(live.body, m.body), strength = least(1, live.strength + 0.1 * (1 - live.strength)),
           evidence_count = live.evidence_count + m.evidence_count
     where id = v_id;
    update public.memory_cues set memory_id = v_id where owner_id = p_owner and id in (
      select c.id from public.memory_cues c
       where c.owner_id = p_owner and c.memory_id = p_id
         and (c.kind = 'temporal' or (not c.auto and not exists (select 1 from public.memory_cues h
               where h.owner_id = p_owner and h.memory_id = v_id and h.kind = 'semantic' and h.cue_norm = c.cue_norm)))
       order by c.created_at, c.id limit p_max_cues);
    delete from public.memories where owner_id = p_owner and id = p_id;
  else
    update public.memories set status = 'active', staged_supersedes = '{}', staged_reason = null, owner_approved = true
     where owner_id = p_owner and id = p_id;
  end if;

  -- Then the memories it was written to replace are archived. A merge starts as
  -- strong and as well used as they were, and carries their evidence.
  select coalesce(array_agg(id), '{}') into v_replaced from public.memories
   where id = any(v_ids) and id = any(m.staged_supersedes) and status = 'active' and id <> v_id;
  if cardinality(v_replaced) > 0 then
    if m.staged_reason = 'MERGED' then
      update public.memories s set strength = greatest(s.strength, o.strength), fire_count = s.fire_count + o.fires,
             evidence_count = s.evidence_count + o.evidence
        from (select max(strength) as strength, sum(fire_count)::integer as fires, sum(evidence_count)::integer as evidence
                from public.memories where id = any(v_replaced)) o
       where s.id = v_id;
    end if;
    update public.memories set status = 'archived', archived_at = now(), superseded_by = v_id,
           archive_reason = case when m.staged_reason = 'MERGED' then 'MERGED' else 'SUPERSEDED' end
     where id = any(v_replaced);
  end if;
  return jsonb_build_object('outcome', 'approved', 'id', v_id);
end;
$$;
revoke execute on function public.memory_approve(uuid, uuid, jsonb, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.memory_approve(uuid, uuid, jsonb, text, boolean, integer) to service_role;

-- Save an edit, an archive or a rule approval of one memory, with its cues.
-- p_version      the version it was made on; null for a change that needs none.
-- p_status       the status it was made on.
-- p_set          the memory's columns to write.
-- p_cues         every hand-picked cue it has from now on; null leaves them.
-- p_summary_cue  the new cue made from its summary; null leaves it.
-- Answers {"outcome": "saved"}, or, having changed nothing: "missing",
-- "changed", or "replaced" with the memory that took its place meanwhile (it
-- was merged or replaced, so the edit would reach nobody). Archived by hand
-- meanwhile, the edit is saved and the memory stays archived: what was edited
-- was live on the page, and nothing asleep wakes in a chat or opens one. An app
-- that has its id can still read it, with the edit (brain_recall_deep).
-- Restored meanwhile, it has a new version, so the answer is "changed".
create function public.memory_edit(
  p_owner uuid, p_id uuid, p_version integer, p_status text, p_set jsonb, p_cues jsonb, p_summary_cue jsonb
) returns jsonb
language plpgsql security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  m public.memories;
  n public.memories;
  v_by uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  select * into m from public.memories where owner_id = p_owner and id = p_id for no key update;
  if not found then return jsonb_build_object('outcome', 'missing'); end if;
  if p_version is not null then
    if m.status = 'archived' and p_status <> 'archived' and m.archive_reason in ('MERGED', 'SUPERSEDED', 'REFUTED') then
      -- Follow what replaced it to the one in use now.
      v_by := p_id;
      for i in 1..20 loop
        select r.id into v_by from public.memories o join public.memories r on r.id = o.superseded_by
         where o.id = v_by and o.owner_id = p_owner and r.owner_id = p_owner and o.status = 'archived';
        exit when not found;
        m.superseded_by := v_by;
      end loop;
      return jsonb_build_object('outcome', 'replaced', 'id', coalesce(m.superseded_by, p_id));
    end if;
    if m.version <> p_version then return jsonb_build_object('outcome', 'changed', 'id', p_id); end if;
  end if;
  n := jsonb_populate_record(m, p_set);
  -- Archived already: it keeps when and why. Only memory_restore_capped makes one active.
  if m.status = 'archived' then
    n.status := m.status; n.archive_reason := m.archive_reason; n.archived_at := m.archived_at;
  end if;
  update public.memories set summary = n.summary, summary_norm = n.summary_norm, body = n.body, type = n.type, salience = n.salience,
         owner_approved = n.owner_approved, status = n.status, archive_reason = n.archive_reason, archived_at = n.archived_at
   where id = p_id;
  if p_cues is not null then
    delete from public.memory_cues where owner_id = p_owner and memory_id = p_id and kind = 'semantic' and not auto;
  end if;
  if p_summary_cue is not null then
    delete from public.memory_cues where owner_id = p_owner and memory_id = p_id and auto;
  end if;
  insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding)
  select p_id, p_owner, 'semantic', c.auto, c.cue_text, c.cue_norm, c.embedding::extensions.vector
    from (select false as auto, e->>'cue_text' as cue_text, e->>'cue_norm' as cue_norm, e->>'embedding' as embedding
            from jsonb_array_elements(coalesce(p_cues, '[]'::jsonb)) e
          union all
          select true, p_summary_cue->>'cue_text', p_summary_cue->>'cue_norm', p_summary_cue->>'embedding' where p_summary_cue is not null) c;
  return jsonb_build_object('outcome', 'saved');
end;
$$;
revoke execute on function public.memory_edit(uuid, uuid, integer, text, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.memory_edit(uuid, uuid, integer, text, jsonb, jsonb, jsonb) to service_role;

-- Restore, only the version that was seen (p_version null: whichever it is, as
-- the server running before this migration asks). Answers as before, and
--   changed   it isn't as it was seen
drop function public.memory_restore_capped(uuid, uuid, int);
create function public.memory_restore_capped(p_owner uuid, p_id uuid, p_max int, p_version int default null)
returns text
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_n int;
  v_version int;
begin
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  select version into v_version from public.memories where owner_id = p_owner and id = p_id and status = 'archived' for no key update;
  if not found then return 'missing'; end if;
  if p_version is not null and v_version <> p_version then return 'changed'; end if;
  if p_max > 0 then
    select count(*) into v_n from public.memories where owner_id = p_owner and status in ('active', 'staged');
    if v_n >= p_max then return 'cap'; end if;
  end if;
  update public.memories
     set status = 'active', archive_reason = null, archived_at = null, superseded_by = null
   where owner_id = p_owner and id = p_id;
  return 'restored';
end $$;
revoke execute on function public.memory_restore_capped(uuid, uuid, int, int) from public, anon, authenticated;
grant execute on function public.memory_restore_capped(uuid, uuid, int, int) to service_role;

-- The owner's own save of a memory, when it lands on one that already says
-- the same thing: p_seen is [{"id", "version"}], each as it was read. Changed
-- since: 'retry', so the save is planned again from what is there now.
create function public.memory_write_seen(p_owner uuid, p_max integer, p_actor text, p_ops jsonb, p_app_review boolean, p_seen jsonb)
returns jsonb
language plpgsql security invoker
set search_path = public, extensions, pg_temp
as $$
begin
  perform 1 from public.brain_settings where owner_id = p_owner for share;
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  perform 1 from public.memories where owner_id = p_owner and id in (select (e->>'id')::uuid from jsonb_array_elements(p_seen) e)
    order by id for no key update;
  if exists (select 1 from jsonb_array_elements(p_seen) e where not exists (select 1 from public.memories a
       where a.owner_id = p_owner and a.id = (e->>'id')::uuid and a.version = (e->>'version')::integer)) then
    return jsonb_build_object('outcome', 'retry');
  end if;
  return public.memory_write_batch(p_owner, p_max, p_actor, p_ops, p_app_review);
end;
$$;
revoke execute on function public.memory_write_seen(uuid, integer, text, jsonb, boolean, jsonb) from public, anon, authenticated;
grant execute on function public.memory_write_seen(uuid, integer, text, jsonb, boolean, jsonb) to service_role;

-- A selection, approved or rejected: each memory item carries "seen", its
-- version. One changed since refuses the whole selection (PT410, its id in
-- the detail).
create or replace function public.review_bulk_rules(
  p_owner uuid, p_action text, p_items jsonb, p_max_per_memory integer, p_max_links integer, p_rules boolean
) returns integer
language plpgsql security invoker
set search_path = public, pg_temp
as $$
declare
  v_changed uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('review:' || p_owner::text, 0));
  perform 1 from public.brain_settings where owner_id = p_owner for share;
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  perform 1 from public.memories
    where owner_id = p_owner and status = 'staged'
      and id in (select (i->>'id')::uuid from jsonb_array_elements(p_items) i where i->>'kind' = 'memory')
    order by id for update;
  select a.id into v_changed from jsonb_array_elements(p_items) i join public.memories a on a.id = (i->>'id')::uuid
    where i->>'kind' = 'memory' and i ? 'seen' and a.owner_id = p_owner and a.status = 'staged' and a.version is distinct from (i->>'seen')::integer
    order by a.id limit 1;
  if found then raise exception 'a memory changed since it was seen' using errcode = 'PT410', detail = v_changed::text; end if;
  if p_action = 'approve' and p_rules is not true and exists (select 1 from public.memories
    where owner_id = p_owner and status = 'staged' and type = 'procedural'
      and id in (select (i->>'id')::uuid from jsonb_array_elements(p_items) i where i->>'kind' = 'memory')) then
    raise exception 'a standing rule needs a recent sign-in' using errcode = 'PT403';
  end if;
  return public.review_bulk(p_owner, p_action, p_items, p_max_per_memory, p_max_links);
end;
$$;
revoke execute on function public.review_bulk_rules(uuid, text, jsonb, integer, integer, boolean) from public, anon, authenticated;
grant execute on function public.review_bulk_rules(uuid, text, jsonb, integer, integer, boolean) to service_role;
