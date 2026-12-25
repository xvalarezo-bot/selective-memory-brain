-- Approving a waiting memory reads it and the memories it touches (the active
-- one saying the same thing, and the ones it replaces), may ask the person to
-- confirm it's them, and then writes. An edit saved in between must not be
-- lost or approved unseen. So the approval is one transaction that locks those
-- memories, checks they are still what the server read, and does all of it or
-- nothing.
--
-- p_seen_at  updated_at of the waiting memory as the server read it.
-- p_touched  [{"id", "at"}]: the active memories it touches, with theirs.
-- p_norm     the waiting memory's normalized summary.
-- p_replace  replace an active match the owner never approved.
-- Answers {"outcome": "approved", "id": the memory now active}, or, having
-- changed nothing: "gone" (not waiting any more), "changed" (read it again)
-- or "unapproved" (the match needs p_replace).
create function public.memory_approve(
  p_owner uuid, p_id uuid, p_seen_at timestamptz, p_touched jsonb, p_norm text, p_replace boolean, p_max_cues integer
) returns jsonb
language plpgsql security invoker
set search_path = public, pg_temp
as $$
declare
  m public.memories;
  live public.memories;
  v_id uuid := p_id;
  v_ids uuid[];
  v_replaced uuid[];
begin
  -- The same first lock as review_bulk, so two decisions never wait on each other.
  perform pg_advisory_xact_lock(hashtextextended('review:' || p_owner::text, 0));
  select * into m from public.memories where owner_id = p_owner and id = p_id and status = 'staged' for update;
  if not found then return jsonb_build_object('outcome', 'gone'); end if;
  if m.updated_at is distinct from p_seen_at then return jsonb_build_object('outcome', 'changed'); end if;

  select coalesce(array_agg(id), '{}') into v_ids from (
    select id from public.memories
     where owner_id = p_owner and status = 'active' and id <> p_id
       and (summary_norm = p_norm or id = any(m.staged_supersedes))
     order by id for update) s;
  if cardinality(v_ids) <> jsonb_array_length(p_touched) or exists (
    select 1 from public.memories a
     where a.id = any(v_ids) and not exists (select 1 from jsonb_array_elements(p_touched) t
       where (t->>'id')::uuid = a.id and (t->>'at')::timestamptz = a.updated_at)) then
    return jsonb_build_object('outcome', 'changed');
  end if;

  select * into live from public.memories where owner_id = p_owner and status = 'active' and id = any(v_ids) and summary_norm = p_norm;
  if found and not live.owner_approved then
    if p_replace is not true then return jsonb_build_object('outcome', 'unapproved'); end if;
    update public.memories set status = 'archived', archive_reason = 'SUPERSEDED', archived_at = now(), superseded_by = p_id
     where owner_id = p_owner and id = live.id;
    live := null;
  end if;

  if live.id is not null then
    -- Folded into the approved memory that already says it, whose own text stays.
    v_id := live.id;
    update public.memories set body = coalesce(live.body, m.body), strength = least(1, live.strength + 0.1 * (1 - live.strength)),
           evidence_count = live.evidence_count + m.evidence_count
     where owner_id = p_owner and id = v_id;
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
   where owner_id = p_owner and status = 'active' and id = any(m.staged_supersedes) and id <> v_id;
  if cardinality(v_replaced) > 0 then
    if m.staged_reason = 'MERGED' then
      update public.memories s set strength = greatest(s.strength, o.strength), fire_count = s.fire_count + o.fires,
             evidence_count = s.evidence_count + o.evidence
        from (select max(strength) as strength, sum(fire_count)::integer as fires, sum(evidence_count)::integer as evidence
                from public.memories where owner_id = p_owner and id = any(v_replaced)) o
       where s.owner_id = p_owner and s.id = v_id;
    end if;
    update public.memories set status = 'archived', archived_at = now(), superseded_by = v_id,
           archive_reason = case when m.staged_reason = 'MERGED' then 'MERGED' else 'SUPERSEDED' end
     where owner_id = p_owner and id = any(v_replaced);
  end if;
  return jsonb_build_object('outcome', 'approved', 'id', v_id);
end;
$$;
revoke execute on function public.memory_approve(uuid, uuid, timestamptz, jsonb, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.memory_approve(uuid, uuid, timestamptz, jsonb, text, boolean, integer) to service_role;

-- The same for a selection: each memory item may carry "at", its updated_at as
-- the server read it, and one changed since refuses the whole selection.
create or replace function public.review_bulk_rules(
  p_owner uuid, p_action text, p_items jsonb, p_max_per_memory integer, p_max_links integer, p_rules boolean
) returns integer
language plpgsql security invoker
set search_path = public, pg_temp
as $$
begin
  if p_action = 'approve' then
    -- review_bulk's own first lock, taken here first so two selections never wait on each other.
    perform pg_advisory_xact_lock(hashtextextended('review:' || p_owner::text, 0));
    perform 1 from public.memories
      where owner_id = p_owner and status = 'staged'
        and id in (select (i->>'id')::uuid from jsonb_array_elements(p_items) i where i->>'kind' = 'memory')
      order by id for update;
    if exists (select 1 from jsonb_array_elements(p_items) i join public.memories a on a.id = (i->>'id')::uuid
      where i->>'kind' = 'memory' and i ? 'at' and a.owner_id = p_owner and a.status = 'staged'
        and a.updated_at is distinct from (i->>'at')::timestamptz) then
      raise exception 'a memory changed since it was read' using errcode = 'PT410';
    end if;
    if p_rules is not true and exists (select 1 from public.memories
      where owner_id = p_owner and status = 'staged' and type = 'procedural'
        and id in (select (i->>'id')::uuid from jsonb_array_elements(p_items) i where i->>'kind' = 'memory')) then
      raise exception 'a standing rule needs a recent sign-in' using errcode = 'PT403';
    end if;
  end if;
  return public.review_bulk(p_owner, p_action, p_items, p_max_per_memory, p_max_links);
end;
$$;
revoke execute on function public.review_bulk_rules(uuid, text, jsonb, integer, integer, boolean) from public, anon, authenticated;
grant execute on function public.review_bulk_rules(uuid, text, jsonb, integer, integer, boolean) to service_role;
