-- Approving a waiting memory keeps what it says, and takes the ones it
-- corrects out of Review too, whatever order the owner decides in.
--
-- Before this, an update saved under a summary the owner had already approved
-- lost its new details as it was approved, and a memory that replaced one
-- still waiting left that one in Review: approved later, both were active.
--
-- The order things were said in is only known as they are saved, so that is
-- when what replaces what is worked out, and never while deciding:
--
--   staged_names       what a waiting memory replaces itself: the ones its app
--                      named, each with the other memory of the same summary
--                      (an active one and the update to it that waits).
--   staged_supersedes  all that approving it replaces: those, what the waiting
--                      ones among them replace, and so on to the end. Review
--                      counts them and checks each one's version, and
--                      memory_approve archives exactly them.
--
-- Five things keep both true, each under the account's 'memories:' lock:
--   * A memory that says it replaces others has the last word: none that it now
--     replaces, however far along, still replaces it. So there is never a circle.
--   * Whatever that changes is worked out again for all who reach it.
--   * An update to an active memory is replaced by whatever replaces that one,
--     unless the update says otherwise.
--   * Once an update is approved, it and the memory it updates are one, which
--     only those that replaced both still replace.
--   * One that stops waiting (approved, replaced or rejected) leaves what it
--     replaced to those that name it, so nothing is lost with it.
--
-- staged_reason on an archived memory: it was replaced while it still waited,
-- so the owner never approved it. Apps can't read it, as before (src/mcp.ts).
-- Restoring it makes it an ordinary memory.
--
-- No signature changes, so the server that runs before this one keeps working.
-- It goes before or after 20270129000000 (Review off at sign-up): neither
-- touches what the other does.

-- Null: worked out before this, or put back from an older backup. Then
-- staged_supersedes holds the names. No version counts it: what a decision
-- does is in staged_supersedes, which one does.
alter table public.memories add column staged_names uuid[];
-- A list was 20 at most, as many as an app can name. All that follows from
-- them can be more, and one left out would stay active beside its correction.
alter table public.memories drop constraint memories_staged_supersedes_check;

-- The memories an app named, in its order, each with the others under the same
-- summary, active or waiting. Gone ones, another account's and itself are left out.
create function public.memory_staged_twins(p_owner uuid, p_id uuid, p_names uuid[]) returns uuid[]
language sql stable security invoker set search_path = public, pg_temp as $$
  with named as (
    select m.id, m.status, m.summary_norm, min(u.ord) as ord
      from unnest(p_names) with ordinality u(id, ord) join public.memories m on m.owner_id = p_owner and m.id = u.id
     where m.id <> p_id group by m.id, m.status, m.summary_norm),
  twins as (
    select t.id, min(n.ord) as ord from named n join public.memories t
        on t.owner_id = p_owner and t.summary_norm = n.summary_norm and t.status in ('active', 'staged')
     where n.status in ('active', 'staged') and t.id <> p_id and t.id not in (select id from named)
     group by t.id)
  select coalesce(array_agg(id order by twin, ord, id), '{}')
    from (select id, ord, false as twin from named union all select id, ord, true from twins) a
$$;

-- Everything that follows from these names, them included and first. Only a
-- memory that waits replaces anything.
create function public.memory_staged_all(p_owner uuid, p_id uuid, p_names uuid[]) returns uuid[]
language sql stable security invoker set search_path = public, pg_temp as $$
  with recursive r(id) as (
    select unnest(p_names)
    union
    select n.id from r join public.memories m on m.owner_id = p_owner and m.id = r.id and m.status = 'staged'
     cross join lateral unnest(coalesce(m.staged_names, m.staged_supersedes)) n(id))
  select coalesce(array_agg(r.id order by array_position(p_names, r.id), r.id), '{}')
    from r join public.memories m on m.owner_id = p_owner and m.id = r.id where r.id <> p_id
$$;

-- Works staged_supersedes out again for these waiting memories and all that reach them.
create function public.memory_staged_again(p_owner uuid, p_ids uuid[]) returns void
language sql security invoker set search_path = public, pg_temp as $$
  update public.memories m set staged_names = n.names, staged_supersedes = n.everything
    from (select w.id, coalesce(w.staged_names, w.staged_supersedes) as names,
                 public.memory_staged_all(p_owner, w.id, coalesce(w.staged_names, w.staged_supersedes)) as everything
            from public.memories w
           where w.owner_id = p_owner and w.status = 'staged' and (w.id = any (p_ids) or w.staged_supersedes && p_ids)) n
   where m.id = n.id and m.staged_supersedes is distinct from n.everything
$$;

-- A waiting memory was saved again and names these: they are added to what it
-- replaces, and it has the last word over each one it now reaches.
create function public.memory_staged_names(p_owner uuid, p_id uuid, p_names uuid[]) returns void
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_names uuid[];
  v_all uuid[];
begin
  v_names := public.memory_staged_twins(p_owner, p_id, p_names);
  if cardinality(v_names) = 0 then return; end if;
  perform 1 from public.memories where owner_id = p_owner and id = any (v_names) order by id for key share;
  select array(select x from unnest(coalesce(staged_names, staged_supersedes) || v_names) with ordinality u(x, o) group by x order by min(o))
    into v_names from public.memories where owner_id = p_owner and id = p_id and status = 'staged';
  if not found then return; end if;
  v_all := public.memory_staged_all(p_owner, p_id, v_names);
  update public.memories set staged_names = array_remove(coalesce(staged_names, staged_supersedes), p_id)
   where owner_id = p_owner and status = 'staged' and id = any (v_all) and p_id = any (coalesce(staged_names, staged_supersedes));
  update public.memories set staged_names = v_names where owner_id = p_owner and id = p_id;
  -- All that changes for reached this one until now, the silenced ones too.
  perform public.memory_staged_again(p_owner, array[p_id]);
end;
$$;

-- An active memory and the update that waits for it become one, p_kept. Only
-- those that replaced both replace that one: an update said after a correction
-- isn't undone by it because it was folded into the memory that was.
create function public.memory_staged_one(p_owner uuid, p_live uuid, p_waiting uuid, p_kept uuid) returns void
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_both uuid[];
  v_some uuid[];
begin
  select coalesce(array_agg(id) filter (where staged_supersedes @> array[p_live, p_waiting]), '{}'), coalesce(array_agg(id), '{}') into v_both, v_some
    from public.memories where owner_id = p_owner and status = 'staged' and id <> p_waiting and staged_supersedes && array[p_live, p_waiting];
  update public.memories set staged_names = array_remove(coalesce(staged_names, staged_supersedes), p_kept)
   where id = any (v_some) and id <> all (v_both) and p_kept = any (coalesce(staged_names, staged_supersedes));
  -- Those that reached it only through one that no longer does. The rest stay as they are, version and all.
  update public.memories set staged_names = coalesce(staged_names, staged_supersedes) || p_kept
   where id = any (v_both) and p_kept <> all (public.memory_staged_all(p_owner, id, coalesce(staged_names, staged_supersedes)));
  perform public.memory_staged_again(p_owner, v_some);
end;
$$;

-- As before, a list holds only this account's memories that exist, locked as a
-- foreign key would lock them. A new one that waits also gets all that follows.
create or replace function public.memories_staged_targets() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  perform 1 from public.memories
    where owner_id = new.owner_id and id = any (new.staged_supersedes) and id <> new.id
    order by id for key share;
  select coalesce(array_agg(k.id order by k.ord), '{}') into new.staged_supersedes
    from (select distinct on (u.id) u.id, u.ord
            from unnest(new.staged_supersedes) with ordinality as u(id, ord)
           where u.id <> new.id
             and exists (select 1 from public.memories m where m.owner_id = new.owner_id and m.id = u.id)
           order by u.id, u.ord) k;
  if tg_op = 'INSERT' and new.status = 'staged' then
    new.staged_names := public.memory_staged_twins(new.owner_id, new.id, new.staged_supersedes);
    new.staged_supersedes := public.memory_staged_all(new.owner_id, new.id, new.staged_names);
  end if;
  return new;
end;
$$;

-- A new one that waits under the summary of a memory others already replace:
-- they replace it too, but for those it replaces itself.
create function public.memories_staged_twin() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_twins uuid[];
begin
  select array_agg(id) into v_twins from public.memories
   where owner_id = new.owner_id and summary_norm = new.summary_norm and status in ('active', 'staged') and id <> new.id;
  if v_twins is null then return null; end if;
  update public.memories set staged_names = coalesce(staged_names, staged_supersedes) || new.id
   where owner_id = new.owner_id and status = 'staged' and id <> new.id and id <> all (new.staged_supersedes)
     and coalesce(staged_names, staged_supersedes) && v_twins;
  if found then
    perform public.memory_staged_again(new.owner_id, array(select id from public.memories
      where owner_id = new.owner_id and status = 'staged' and new.id = any (staged_names)));
  end if;
  return null;
end;
$$;
create trigger memories_staged_twin after insert on public.memories
  for each row when (new.status = 'staged') execute function public.memories_staged_twin();

-- One that no longer waits. What it replaced goes to those that name it. An
-- account's own deletion runs as Supabase's auth role, which has no rights
-- here, so this runs as its owner. It can only run as a trigger.
create function public.memories_staged_leaves() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('memories:' || old.owner_id::text, 0));
  update public.memories m set staged_names = array(
      select x from unnest(coalesce(m.staged_names, m.staged_supersedes) || coalesce(old.staged_names, old.staged_supersedes)) with ordinality u(x, o)
       where x <> m.id group by x order by min(o))
   where m.owner_id = old.owner_id and m.status = 'staged' and old.id = any (coalesce(m.staged_names, m.staged_supersedes));
  return null;
end;
$$;
create trigger memories_staged_leaves_update after update of status on public.memories
  for each row when (old.status = 'staged' and new.status <> 'staged' and cardinality(coalesce(old.staged_names, old.staged_supersedes)) > 0)
  execute function public.memories_staged_leaves();
create trigger memories_staged_leaves_delete after delete on public.memories
  for each row when (old.status = 'staged' and cardinality(coalesce(old.staged_names, old.staged_supersedes)) > 0)
  execute function public.memories_staged_leaves();

revoke execute on function public.memories_staged_twin(), public.memories_staged_leaves(), public.memory_staged_twins(uuid, uuid, uuid[]),
  public.memory_staged_all(uuid, uuid, uuid[]), public.memory_staged_again(uuid, uuid[]), public.memory_staged_names(uuid, uuid, uuid[]), public.memory_staged_one(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.memory_staged_twins(uuid, uuid, uuid[]), public.memory_staged_all(uuid, uuid, uuid[]),
  public.memory_staged_again(uuid, uuid[]), public.memory_staged_names(uuid, uuid, uuid[]), public.memory_staged_one(uuid, uuid, uuid, uuid) to service_role;

-- The ones that already wait. The order they were saved in wasn't kept, so two
-- that name each other still do until one is saved again.
update public.memories m set staged_names = public.memory_staged_twins(m.owner_id, m.id, m.staged_supersedes)
 where m.status = 'staged' and cardinality(m.staged_supersedes) > 0;
update public.memories m set staged_supersedes = public.memory_staged_all(m.owner_id, m.id, m.staged_names)
 where m.status = 'staged' and m.staged_names is not null;

-- Deletes one memory, only as it was seen when that is said. Under the lock
-- every writer takes, so rejecting one can hand on what it replaced.
create function public.memory_erase(p_owner uuid, p_id uuid, p_version integer default null, p_status text default null, p_waiting boolean default false)
returns boolean
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  delete from public.memories
   where owner_id = p_owner and id = p_id and (not p_waiting or status = 'staged')
     and (p_version is null or version = p_version) and (p_status is null or status = p_status);
  return found;
end;
$$;
revoke execute on function public.memory_erase(uuid, uuid, integer, text, boolean) from public, anon, authenticated;
grant execute on function public.memory_erase(uuid, uuid, integer, text, boolean) to service_role;

-- Unchanged but for the names of a memory that already waits (memory_staged_names).
create or replace function public.memory_write_batch(
  p_owner uuid, p_max integer, p_actor text, p_ops jsonb, p_app_review boolean default null
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_op jsonb;
  v_i integer := 0;
  v_ids uuid[] := '{}';
  v_results jsonb := '[]';
  v_id uuid;
  v_t public.memories%rowtype;
  v_keep boolean;
  v_approved boolean;
  v_super uuid[];
  v_archived uuid[];
  v_inserts integer := 0;
  v_n integer;
  v_paused boolean;
  v_review boolean;
begin
  -- Pause and Review as they stand now, with the settings row locked for
  -- share to the end of the transaction, as import_paused_locked does for
  -- restore: a pause or a Review switch that comes while this write saves
  -- waits for it, and one committed first is seen here. The row is made
  -- (with the defaults an account without one already has) when missing.
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused, review_writes into v_paused, v_review from public.brain_settings where owner_id = p_owner for share;
  -- Nothing is saved while memory is paused.
  if coalesce(v_paused, false) then return jsonb_build_object('outcome', 'paused'); end if;
  -- An app's write was planned for the Review setting the server read before
  -- embedding. If the owner switched it since, the plan is stale: plan again,
  -- so a write planned as active waits for review now (and nothing it
  -- replaces is archived), and one planned as staged no longer waits.
  if p_app_review is not null and coalesce(v_review, true) is distinct from p_app_review then
    return jsonb_build_object('outcome', 'retry');
  end if;

  -- The lock every memory writer takes, held to the end of the transaction.
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
  begin
    for v_op in select value from jsonb_array_elements(p_ops) loop
      v_approved := coalesce((v_op->>'approved')::boolean, false);
      v_super := coalesce(array(select jsonb_array_elements_text(coalesce(v_op->'supersedes', '[]')))::uuid[], '{}');
      if v_op->>'op' = 'insert' then
        -- The plan was made before this lock. A memory with this summary that
        -- another save made since (a pending review item has no unique index
        -- to catch it) means the plan is stale: plan again, so this one merges
        -- into it (or, for a distinct save with other text, takes the next number).
        if exists (select 1 from public.memories where owner_id = p_owner and status = v_op->>'status'
                     and summary_norm = v_op->>'summary_norm') then
          raise exception 'memory_write_batch: retry' using errcode = 'P0001';
        end if;
        insert into public.memories (owner_id, actor, owner_approved, type, summary, summary_norm, body, origin_body,
                                     salience, strength, valence, claim_kind, status, staged_supersedes, staged_reason)
        values (p_owner, p_actor, v_approved, v_op->>'type', v_op->>'summary', v_op->>'summary_norm',
                v_op->>'body', v_op->>'body', (v_op->>'salience')::real, (v_op->>'strength')::real,
                coalesce((v_op->>'valence')::real, 0), v_op->>'claim_kind', v_op->>'status',
                case when (v_op->>'staging')::boolean then v_super else '{}' end,
                v_op->>'staged_reason')
        returning id into v_id;
        v_inserts := v_inserts + 1;
      elsif v_op->>'op' = 'merge' then
        if v_op ? 'ref' and v_op->>'ref' is not null then
          v_id := v_ids[(v_op->>'ref')::integer + 1];
        else
          v_id := (v_op->>'target')::uuid;
        end if;
        select * into v_t from public.memories
         where owner_id = p_owner and id = v_id and status = v_op->>'status' and summary_norm = v_op->>'summary_norm'
         for update;
        if not found then raise exception 'memory_write_batch: retry' using errcode = 'P0001'; end if;
        -- An app saying it again never rewrites what the owner approved: not
        -- its text, its importance, its feeling or its kind. It adds evidence.
        v_keep := v_t.owner_approved and not v_approved;
        update public.memories set
          body = case when v_keep then v_t.body else coalesce(v_op->>'body', v_t.body) end,
          owner_approved = v_t.owner_approved or v_approved,
          salience = case when v_keep then v_t.salience else greatest((v_op->>'salience')::real, v_t.salience) end,
          strength = least(1, v_t.strength + 0.1 * (1 - v_t.strength)),
          evidence_count = v_t.evidence_count + 1,
          valence = case when v_keep then v_t.valence else coalesce((v_op->>'valence')::real, v_t.valence) end,
          claim_kind = case when v_keep then v_t.claim_kind else coalesce(v_op->>'claim_kind', v_t.claim_kind) end,
          staged_reason = case when (v_op->>'staging')::boolean and cardinality(v_super) > 0
            then v_op->>'staged_reason' else v_t.staged_reason end
        where owner_id = p_owner and id = v_id;
        if (v_op->>'staging')::boolean then perform public.memory_staged_names(p_owner, v_id, v_super); end if;
      else
        raise exception 'memory_write_batch: unknown op %', v_op->>'op';
      end if;
      v_ids := v_ids || v_id;

      -- Cues: a semantic cue the memory already has is not added twice.
      insert into public.memory_cues (memory_id, owner_id, kind, auto, cue_text, cue_norm, embedding, fires_after, fires_until)
      select v_id, p_owner, c->>'kind', coalesce((c->>'auto')::boolean, false), c->>'cue_text', coalesce(c->>'cue_norm', ''),
             (c->>'embedding')::extensions.vector, (c->>'fires_after')::timestamptz, (c->>'fires_until')::timestamptz
        from jsonb_array_elements(coalesce(v_op->'cues', '[]')) c
       where c->>'kind' <> 'semantic'
          or not exists (select 1 from public.memory_cues h
                          where h.owner_id = p_owner and h.memory_id = v_id and h.kind = 'semantic'
                            and h.cue_norm = c->>'cue_norm');

      -- An active write replaces the memories it supersedes now.
      v_archived := '{}';
      if not (v_op->>'staging')::boolean and cardinality(v_super) > 0 then
        with a as (
          update public.memories set status = 'archived', archive_reason = 'SUPERSEDED', archived_at = now(), superseded_by = v_id
           where owner_id = p_owner and status = 'active' and id = any(v_super) and id <> v_id
          returning id)
        select coalesce(array_agg(id), '{}') into v_archived from a;
      end if;

      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'id', v_id, 'merged', v_op->>'op' = 'merge', 'superseded', to_jsonb(v_archived)));
      v_i := v_i + 1;
    end loop;

    -- The cap is checked on what the write leaves behind, and only a write
    -- that adds memories can be refused for it.
    if p_max > 0 and v_inserts > 0 then
      select count(*) into v_n from public.memories where owner_id = p_owner and status in ('active', 'staged');
      if v_n > p_max then raise exception 'memory_write_batch: full' using errcode = 'P0001'; end if;
    end if;
  exception
    when unique_violation then
      return jsonb_build_object('outcome', 'retry');
    when raise_exception then
      if sqlerrm = 'memory_write_batch: full' then return jsonb_build_object('outcome', 'full'); end if;
      if sqlerrm = 'memory_write_batch: retry' then return jsonb_build_object('outcome', 'retry'); end if;
      raise;
  end;
  return jsonb_build_object('outcome', 'saved', 'results', v_results);
end;
$$;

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

  -- From here on only the locked and compared memories (v_ids) are touched, and
  -- the lists of others that wait. One update can also get details, below.
  select * into live from public.memories where id = any(v_ids) and status = 'active' and summary_norm = p_norm;
  if found and not live.owner_approved and p_replace is not true then return jsonb_build_object('outcome', 'unapproved'); end if;
  if live.id is not null then
    perform public.memory_staged_one(p_owner, live.id, p_id, case when live.owner_approved then live.id else p_id end);
  end if;
  if live.id is not null and not live.owner_approved then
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
    update public.memories set status = 'active', staged_supersedes = '{}', staged_names = null, staged_reason = null, owner_approved = true
     where owner_id = p_owner and id = p_id;
  end if;

  -- Then the memories it was written to replace are archived, those still
  -- waiting too: approved later, one would come back beside its own correction.
  -- A merge starts as strong and as well used as they were, and carries their
  -- evidence.
  select coalesce(array_agg(id), '{}') into v_replaced from public.memories
   where id = any(v_ids) and id = any(m.staged_supersedes) and status in ('active', 'staged') and id <> v_id;
  if cardinality(v_replaced) > 0 then
    -- One of them can have an update that waits and that this doesn't replace,
    -- because it was saved later. Approved first, an update without details
    -- would have kept the ones the owner approved, so it keeps them now too.
    update public.memories w set body = o.body from public.memories o
     where o.id = any(v_replaced) and o.status = 'active' and o.owner_approved and o.body ~ '[^[:space:]]'
       and w.owner_id = p_owner and w.status = 'staged' and w.id <> all(v_replaced)
       and w.summary_norm = o.summary_norm and coalesce(w.body, '') !~ '[^[:space:]]';
    if m.staged_reason = 'MERGED' then
      update public.memories s set strength = greatest(s.strength, o.strength), fire_count = s.fire_count + o.fires,
             evidence_count = s.evidence_count + o.evidence
        from (select max(strength) as strength, sum(fire_count)::integer as fires, sum(evidence_count)::integer as evidence
                from public.memories where id = any(v_replaced)) o
       where s.id = v_id;
    end if;
    update public.memories set status = 'archived', archived_at = now(), superseded_by = v_id,
           archive_reason = case when m.staged_reason = 'MERGED' then 'MERGED' else 'SUPERSEDED' end,
           staged_supersedes = '{}', staged_names = null, staged_reason = case when status = 'staged' then coalesce(staged_reason, 'SUPERSEDED') end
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
