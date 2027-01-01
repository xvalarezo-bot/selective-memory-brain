-- Undoes supabase/migrations/20270130000000_approve_keeps_update.sql: approving
-- an update keeps the old details again, and a correction leaves the waiting
-- memory it replaces in Review. Put the server before it back first. That server
-- also works without this, so run it only to undo the database too.
--
-- It loses something: a list could hold 20 before, so a waiting memory that
-- replaces more keeps only the first 20, and approving it later leaves the
-- others active. It warns with how many lists it cut. To lose nothing, let the
-- owner approve or reject those first; this counts them:
--   select count(*) from public.memories where cardinality(staged_supersedes) > 20;
-- What an app named comes first in a list, unless it was saved again with more
-- names, and some of what follows from it can stay.
--
-- Nothing already decided comes back. A memory that was replaced
-- while it waited stays in the archive, where that server lets an app that has
-- its id read it.
--
-- Not a migration: `supabase db push` never runs this folder. Run it by hand.
begin;
drop trigger memories_staged_new on public.memories;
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
  return new;
end;
$$;

do $$
declare v_cut integer;
begin
  update public.memories set staged_supersedes = staged_supersedes[1:20] where cardinality(staged_supersedes) > 20;
  get diagnostics v_cut = row_count;
  if v_cut > 0 then raise warning 'Waiting memories that kept only the first 20 of what they replace: %', v_cut; end if;
end;
$$;
alter table public.memories drop constraint memories_staged_supersedes_check,
  add constraint memories_staged_supersedes_check check (cardinality(staged_supersedes) <= 20);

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
          staged_supersedes = case when (v_op->>'staging')::boolean then
            array(select x from (select x, min(o) as o from unnest(v_t.staged_supersedes || v_super) with ordinality u(x, o)
                                 group by x order by min(o) limit 20) s)
            else v_t.staged_supersedes end,
          staged_reason = case when (v_op->>'staging')::boolean and cardinality(v_super) > 0
            then v_op->>'staged_reason' else v_t.staged_reason end
        where owner_id = p_owner and id = v_id;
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
     set status = 'active', archive_reason = null, archived_at = null, superseded_by = null
   where owner_id = p_owner and id = p_id;
  return 'restored';
end $$;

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

drop function public.memories_staged_new(), public.memory_staged_said(uuid, uuid, uuid[], uuid[]);
delete from supabase_migrations.schema_migrations where version = '20270130000000';
commit;
