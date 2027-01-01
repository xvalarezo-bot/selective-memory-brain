-- Approving a waiting memory keeps what it says, and takes the ones it
-- corrects out of Review too, whatever order the owner decides in.
--
-- Before this, an update saved under a summary the owner had already approved
-- lost its new details as it was approved, and a memory that replaced one
-- still waiting left that one in Review: approved later, both were active.
--
-- staged_supersedes now holds everything approving a waiting memory replaces,
-- to the end of the line: what its app named, and all that the waiting ones
-- among those replace. The order things were said in is only known as they are
-- saved, so a list is worked out then, and only then. Approving, rejecting
-- and archiving never work one out again: each list is already whole, so
-- nothing has to be handed on when a memory leaves Review. Review counts what
-- is in the list and checks each version, and memory_approve archives exactly
-- that.
--
-- After a save (memory_staged_said):
--   * It replaces what it names, the other memory with the same summary as one
--     of those (an active one, or the update to it that waits), and all that
--     the waiting ones among them replace.
--   * It has the last word: none of those replaces it any more. So two that
--     wait never replace each other, however many are between them.
--   * Whatever still replaces it also replaces all it does.
--   * A new update to an active memory is replaced by whatever replaces that
--     one, unless the update says otherwise. The other way round too: a memory
--     restored while an update to it waits (memory_restore_capped).
-- All of this goes by the summary, so the owner can't change one into the
-- summary of another while either of them waits (memory_edit). They write a
-- different one, or decide the one that waits first.
-- One decision takes from lists: an update that was approved and the memory it
-- updates are one from then on, which only those that replaced both still
-- replace (memory_approve). An id that was deleted since can stay in a list, as
-- before, and means nothing: approving passes over it, and Review doesn't count
-- it (src/brain.ts).
--
-- staged_reason on an archived memory: it was replaced while it still waited,
-- so the owner never approved it. Apps can't read it, as before (src/mcp.ts).
-- Restoring it makes it an ordinary memory.
--
-- No signature changes and no column is added, so the server that runs before
-- this one keeps working. It goes before or after 20270129000000 (Review off at
-- sign-up): neither touches what the other does.

-- First what already waits, before anything is changed. Each gets its whole
-- list: what it names, the other memory with the same summary as one of those,
-- and all that the waiting ones among them replace.
--
-- A list was 20 at most, as many as an app can name. All that follows from
-- them can be more, and one left out would stay active beside its correction.
-- So none is ever left out. Without an end, a line of n corrections holds
-- n * n / 2 ids, 801 MB at 10,000, so a list holds 200 at most, and what needs
-- more is refused whole: a save (src/brain-write.ts says so), and this
-- migration too. Then nothing is changed, and it can run again once the owner
-- decided some. supabase/checks/20270130000000_before.sql counts them without
-- changing anything.
do $$
declare
  v_over integer;
  v_owners uuid[];
begin
  lock table public.memories in access exclusive mode;
  -- What each leads to: what a waiting one names, and the other one with its summary.
  create temporary table staged_next on commit drop as
  select w.id, o.id as other, n.ord from public.memories w cross join unnest(w.staged_supersedes) with ordinality n(id, ord)
    join public.memories o on o.id = n.id and o.owner_id = w.owner_id where w.status = 'staged'
  union all
  select a.id, b.id, null from public.memories a join public.memories b on b.owner_id = a.owner_id and b.summary_norm = a.summary_norm and b.id <> a.id
   where a.status in ('active', 'staged') and b.status in ('active', 'staged') and (a.status = 'staged' or b.status = 'staged');
  create index on staged_next (id);
  analyze staged_next;
  -- Counting stops at 201: that is enough to refuse.
  create temporary table staged_whole on commit drop as
  select w.id, w.owner_id, array(
    with recursive reached as (
      select other as id from (select n.other from staged_next n where n.id = w.id and n.ord is not null order by n.ord) named
      union
      -- offset 0: looked up by the index each time, whatever the planner expects.
      select n.other from reached r cross join lateral (select other from staged_next where id = r.id offset 0) n)
    select id from reached where id <> w.id limit 201) as list
    from public.memories w where w.status = 'staged' and cardinality(w.staged_supersedes) > 0;
  select count(*), array_agg(distinct owner_id) into v_over, v_owners from staged_whole where cardinality(list) > 200;
  if v_over > 0 then
    raise exception 'Nothing was changed. Waiting memories that would each replace more than 200 others: %. Accounts: %. Their owners approve or reject some of what waits in Review first. Then run this migration again.',
      v_over, cardinality(v_owners)
      using detail = 'Account ids: ' || array_to_string(v_owners[1:10], ', ') || case when cardinality(v_owners) > 10 then ' and more' else '' end;
  end if;
end;
$$;

alter table public.memories drop constraint memories_staged_supersedes_check,
  add constraint memories_staged_supersedes_check check (cardinality(staged_supersedes) <= 200);

-- As before, a list only ever takes in this account's memories that exist, each
-- locked as a foreign key would lock it. Now an update checks only the ids that
-- are new to the list: checking all of them each time took seconds where
-- hundreds wait in a line.
create or replace function public.memories_staged_targets() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_had uuid[] := case when tg_op = 'UPDATE' then old.staged_supersedes else '{}' end;
  v_new uuid[] := array(select unnest(new.staged_supersedes) except select unnest(v_had) except select new.id);
  v_there uuid[];
begin
  perform 1 from public.memories where owner_id = new.owner_id and id = any (v_new) order by id for key share;
  v_there := array(select id from public.memories where owner_id = new.owner_id and id = any (v_new));
  new.staged_supersedes := array(select id from unnest(new.staged_supersedes) with ordinality u(id, ord)
    where id = any (v_there) or (id = any (v_had) and id <> new.id) group by id order by min(ord));
  return new;
end;
$$;

-- p_id, which waits, was just saved and names p_names. p_as: the other memories
-- with its summary, given when it is new. Under the account's 'memories:' lock,
-- which every save holds.
create function public.memory_staged_said(p_owner uuid, p_id uuid, p_names uuid[], p_as uuid[] default '{}') returns void
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_all uuid[];
begin
  with named as (
    select m.id, m.status, m.summary_norm, u.ord from unnest(p_names) with ordinality u(id, ord)
      join public.memories m on m.owner_id = p_owner and m.id = u.id and m.id <> p_id),
  meant as (
    select id, status, 1 as part, ord from named
    union all
    select t.id, t.status, 2, n.ord from named n join public.memories t on t.owner_id = p_owner and t.summary_norm = n.summary_norm
     where n.status in ('active', 'staged') and t.status in ('active', 'staged') and t.id <> n.id and t.id <> p_id),
  every as (
    select x.id, 0 as part, x.ord, 0::bigint as i from public.memories m cross join unnest(m.staged_supersedes) with ordinality x(id, ord) where m.id = p_id
    union all select id, part, ord, 0 from meant
    union all select x.id, 3, b.ord, x.i from meant b join public.memories w on w.id = b.id and w.status = 'staged'
      cross join unnest(w.staged_supersedes) with ordinality x(id, i))
  select coalesce(array_agg(id order by part, ord, i), '{}') into v_all
    from (select distinct on (id) id, part, ord, i from every
           where id <> p_id and exists (select 1 from public.memories m where m.owner_id = p_owner and m.id = every.id) order by id, part, ord, i) e;

  -- Only what changes is written: a list that says the same gets no new version.
  update public.memories set staged_supersedes = v_all where id = p_id and not staged_supersedes @> v_all;
  update public.memories set staged_supersedes = array_remove(staged_supersedes, p_id)
   where owner_id = p_owner and status = 'staged' and id = any (v_all) and p_id = any (staged_supersedes);
  update public.memories set staged_supersedes = array(
      select x from unnest(staged_supersedes || p_id || v_all) with ordinality u(x, o)
       -- Near the end of what a list holds, ids of memories that are gone make room.
       where cardinality(staged_supersedes) + cardinality(v_all) < 200 or exists (select 1 from public.memories g where g.id = x)
       group by x order by min(o))
   where owner_id = p_owner and status = 'staged' and id <> p_id and id <> all (v_all)
     and staged_supersedes && (p_as || p_id) and not staged_supersedes @> (v_all || p_id);
end;
$$;

create function public.memories_staged_new() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  perform public.memory_staged_said(new.owner_id, new.id, new.staged_supersedes, array(select id from public.memories
    where owner_id = new.owner_id and summary_norm = new.summary_norm and status in ('active', 'staged') and id <> new.id));
  return null;
end;
$$;
create trigger memories_staged_new after insert on public.memories
  for each row when (new.status = 'staged') execute function public.memories_staged_new();

revoke execute on function public.memory_staged_said(uuid, uuid, uuid[], uuid[]), public.memories_staged_new() from public, anon, authenticated;
grant execute on function public.memory_staged_said(uuid, uuid, uuid[], uuid[]) to service_role;

-- The ones that already wait get the lists worked out at the top.
do $$
declare
  v_row record;
begin
  create unique index on staged_whole (id);
  analyze staged_whole;
  -- Two can replace each other on main, each named after the other. Those, and
  -- the ones that replace any of them, are said again in the order they were
  -- last saved or edited in, so that the last one has the last word.
  create temporary table staged_again on commit drop as
  with circle as materialized (select distinct w.id from staged_whole w cross join unnest(w.list) u(id)
    join staged_whole o on o.id = u.id where w.id = any (o.list))
  select w.id, m.owner_id, m.staged_supersedes as names, m.updated_at, m.created_at from staged_whole w join public.memories m on m.id = w.id
   where exists (select 1 from circle c where c.id = w.id or c.id = any (w.list));
  update staged_whole w set list = '{}' where exists (select 1 from staged_again a where a.id = w.id);
  update public.memories m set staged_supersedes = w.list from staged_whole w
   where m.id = w.id and m.staged_supersedes is distinct from w.list;
  for v_row in select * from staged_again order by updated_at, created_at, id loop
    perform public.memory_staged_said(v_row.owner_id, v_row.id, v_row.names);
  end loop;
end;
$$;

-- Unchanged but for the names of a memory that already waits (memory_staged_said).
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
        if (v_op->>'staging')::boolean then perform public.memory_staged_said(p_owner, v_id, v_super); end if;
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

  -- From here on only the locked and compared memories (v_ids) are touched. Others
  -- that wait can lose an id from their lists, and nothing else of any other.
  select * into live from public.memories where id = any(v_ids) and status = 'active' and summary_norm = p_norm;
  if found and not live.owner_approved and p_replace is not true then return jsonb_build_object('outcome', 'unapproved'); end if;
  if live.id is not null then
    -- It and the memory it updates are one from here on. Only those that replaced
    -- both still replace it: an update said after a correction isn't undone by it.
    v_id := case when live.owner_approved then live.id else p_id end;
    update public.memories set staged_supersedes = array_remove(staged_supersedes, v_id)
     where owner_id = p_owner and status = 'staged' and id <> p_id and v_id = any (staged_supersedes)
       and not staged_supersedes @> array[live.id, p_id];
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

-- Unchanged but for staged_reason, above, and for one that comes back while an
-- update to it waits: whatever replaces the update replaces it too.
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
  update public.memories set staged_supersedes = array(select x from unnest(staged_supersedes) with ordinality u(x, o)
       where cardinality(staged_supersedes) < 200 or exists (select 1 from public.memories g where g.id = x) order by o) || p_id
   where owner_id = p_owner and status = 'staged' and p_id <> all (staged_supersedes)
     and staged_supersedes && array(select w.id from public.memories w join public.memories m on m.id = p_id
       where w.owner_id = p_owner and w.status = 'staged' and w.summary_norm = m.summary_norm);
  return 'restored';
end $$;

-- Unchanged but for a new summary that another memory already has, below.
create or replace function public.memory_edit(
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
  -- Two that say the same become one as one of them is approved, and what replaces
  -- each was worked out while they were two. So an edit never makes such a pair:
  -- not one of two that wait, nor of one that waits and an active one. (Two active
  -- ones never have the same summary.) The server before this one gives this error
  -- the message it has for that.
  if n.status in ('active', 'staged') and n.summary_norm <> m.summary_norm then
    select o.id into v_by from public.memories o where o.owner_id = p_owner and o.id <> p_id and o.summary_norm = n.summary_norm
       and (o.status = 'staged' or (o.status = 'active' and n.status = 'staged')) order by o.status desc, o.id limit 1;
    if found then
      raise exception 'memory_edit: another one has this summary, and one of them waits' using errcode = 'unique_violation', detail = v_by;
    end if;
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
