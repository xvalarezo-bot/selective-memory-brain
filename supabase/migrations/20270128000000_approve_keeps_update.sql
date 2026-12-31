-- Approving a waiting memory keeps what it says, and takes the ones it
-- corrects out of Review too.
--
-- Before this, an update saved under a summary the owner had already approved
-- lost its new details as it was approved, and a memory that replaced one
-- still waiting left that one in Review: approved later, both were active.
--
-- What staged_supersedes holds from now on. An app that corrects a waiting
-- memory names it, and that one may itself wait to replace others, or to
-- update an active memory with its own summary. Approved oldest first, the
-- correction would end up replacing all of them, so it lists them from the
-- start: every order of approving ends the same, and Review counts them and
-- checks each one's version before anything is decided. Up to 20, those the
-- app named first. A list is worked out as it is written, so one that already
-- waits as this is applied stays as it is until the memory is saved again.
--
-- staged_reason on an archived memory: it was replaced while it still waited,
-- so the owner never approved it. Apps can't read it, as before (src/mcp.ts).
-- Restoring it makes it an ordinary memory.
--
-- No signature changes, so the server that runs before this one keeps working.

create or replace function public.memories_staged_targets() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_named uuid[] := new.staged_supersedes;
  v_all uuid[];
begin
  if new.status = 'staged' then
    select v_named || coalesce(array_agg(x.id order by x.ord, x.id), '{}') into v_all from (
      select u.id, min(t.at) as ord
        from (select m.id, m.staged_supersedes, m.summary_norm, array_position(v_named, m.id) as at from public.memories m
               where m.owner_id = new.owner_id and m.id = any (v_named) and m.id <> new.id and m.status = 'staged') t
       cross join lateral (
         select unnest(t.staged_supersedes) as id
         union select a.id from public.memories a
                where a.owner_id = new.owner_id and a.status = 'active' and a.summary_norm = t.summary_norm) u
       where u.id <> new.id and not (u.id = any (v_named))
       group by u.id) x;
    new.staged_supersedes := v_all;
  end if;
  perform 1 from public.memories
    where owner_id = new.owner_id and id = any (new.staged_supersedes) and id <> new.id
    order by id for key share;
  select coalesce(array_agg(k.id order by k.ord), '{}') into new.staged_supersedes
    from (select id, ord from (select distinct on (u.id) u.id, u.ord
            from unnest(new.staged_supersedes) with ordinality as u(id, ord)
           where u.id <> new.id
             and exists (select 1 from public.memories m where m.owner_id = new.owner_id and m.id = u.id)
           order by u.id, u.ord) d order by ord limit 20) k;
  return new;
end;
$$;

-- An app can go back on a correction: A, then B instead of A, then A again
-- instead of B. The last word counts, so B no longer replaces A. After, so that
-- the row this is about is already written.
create function public.memories_staged_last_word() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  update public.memories set staged_supersedes = array_remove(staged_supersedes, new.id)
   where owner_id = new.owner_id and status = 'staged' and id = any (new.staged_supersedes) and new.id = any (staged_supersedes);
  return null;
end;
$$;
revoke execute on function public.memories_staged_last_word() from public, anon, authenticated;
create trigger memories_staged_last_word after update of staged_supersedes on public.memories
  for each row when (new.status = 'staged' and cardinality(new.staged_supersedes) > cardinality(old.staged_supersedes))
  execute function public.memories_staged_last_word();

-- Unchanged but for the details it keeps and the ones it replaces that still wait.
create or replace function public.memory_approve(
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
    -- Folded into the approved memory that already says it. Its summary, kind and
    -- importance stay; details that came with this one take the place of its own,
    -- and one that came without any leaves them.
    v_id := live.id;
    update public.memories set body = case when m.body ~ '[^[:space:]]' then m.body else live.body end,
           strength = least(1, live.strength + 0.1 * (1 - live.strength)),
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

  -- Then the memories it was written to replace are archived, those still
  -- waiting too: approved later, one would come back beside its own correction.
  -- A merge starts as strong and as well used as they were, and carries their
  -- evidence.
  select coalesce(array_agg(id), '{}') into v_replaced from public.memories
   where id = any(v_ids) and id = any(m.staged_supersedes) and status in ('active', 'staged') and id <> v_id;
  if cardinality(v_replaced) > 0 then
    if m.staged_reason = 'MERGED' then
      update public.memories s set strength = greatest(s.strength, o.strength), fire_count = s.fire_count + o.fires,
             evidence_count = s.evidence_count + o.evidence
        from (select max(strength) as strength, sum(fire_count)::integer as fires, sum(evidence_count)::integer as evidence
                from public.memories where id = any(v_replaced)) o
       where s.id = v_id;
    end if;
    update public.memories set status = 'archived', archived_at = now(), superseded_by = v_id,
           archive_reason = case when m.staged_reason = 'MERGED' then 'MERGED' else 'SUPERSEDED' end,
           staged_supersedes = '{}', staged_reason = case when status = 'staged' then coalesce(staged_reason, 'SUPERSEDED') end
     where id = any(v_replaced);
  end if;
  return jsonb_build_object('outcome', 'approved', 'id', v_id);
end;
$$;

-- Unchanged but for staged_reason, above.
create or replace function public.memory_restore_capped(p_owner uuid, p_id uuid, p_max int, p_version int default null)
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
     set status = 'active', archive_reason = null, archived_at = null, superseded_by = null, staged_reason = null
   where owner_id = p_owner and id = p_id;
  return 'restored';
end $$;
