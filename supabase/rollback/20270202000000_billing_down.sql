-- Undoes supabase/migrations/20270202000000_billing.sql: the plan tables and
-- functions go, and memory_write_batch and consolidate_merge are as they were.
--
-- Not a migration: `supabase db push` never runs this folder. Run it by hand,
-- and only after the server before this one is back (it never uses them).
--
-- It refuses while any account still has a subscription that hasn't ended: this
-- would forget who pays, and Stripe would go on charging them. Cancel those at
-- Stripe first. It also forgets who the first 10 accounts were; to keep that list:
--   select * from public.billing_places order by n;
-- Applying the migration again makes the list anew from the accounts there are
-- then, so the place of one deleted meanwhile goes to the next.
--
-- After running it, mark the migration as not applied:
--   npx supabase migration repair --status reverted 20270202000000

begin;
lock table public.billing_accounts in access exclusive mode;
do $$
begin
  if exists (select 1 from public.billing_accounts where live) then
    raise exception 'an account still has a subscription: cancel it at Stripe first; nothing was changed';
  end if;
end $$;
drop function public.billing_plan(uuid);
drop trigger billing_place_take on auth.users;
drop function public.billing_place_take();
drop function public.billing_customer(uuid, text);
drop function public.billing_ask(uuid);
drop function public.billing_save(uuid, text, bigint, jsonb);
drop function public.billing_claim(uuid, uuid);
drop function public.billing_claim_done(uuid, uuid, text);
drop function public.billing_forget(uuid, text);
drop table public.billing_accounts;
drop table public.billing_places;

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

create or replace function public.consolidate_merge(
  p_owner uuid, p_max integer, p_actor text, p_ops jsonb, p_app_review boolean,
  p_cycle uuid, p_index integer, p_sources uuid[], p_whole boolean default false
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_paused boolean;
  v_progress jsonb;
  v_step jsonb;
  v_unmerged jsonb;
  v_active uuid[];
  v_locked uuid[];
  v_saved jsonb;
  v_id uuid;
  v_folded uuid[];
begin
  -- The settings first, then the cycle, then the memories: the order
  -- memory_refute and memory_write_batch take their locks in.
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused into v_paused from public.brain_settings where owner_id = p_owner for share;
  if coalesce(v_paused, false) then return jsonb_build_object('outcome', 'paused'); end if;

  select progress into v_progress from public.sleep_cycles
   where owner_id = p_owner and id = p_cycle and consolidation = 'processing'
   for update;
  if not found then return jsonb_build_object('outcome', 'lost'); end if;

  v_step := v_progress->'merges'->(p_index::text);
  if coalesce((v_step->>'done')::boolean, false) then
    return jsonb_build_object('outcome', 'recorded', 'step', v_step);
  end if;
  v_unmerged := v_progress->'unmerged'->(p_index::text);
  if v_unmerged is not null then
    if not p_whole then return jsonb_build_object('outcome', 'lost'); end if;
    return jsonb_build_object('outcome', 'missed', 'unmerged', v_unmerged);
  end if;

  -- The account's memory lock, held to the end of this transaction.
  perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));

  if v_step is null then
    if p_whole then
      -- The rows stay locked to the end, so no source can go in between.
      with m as (
        select id, claim_kind from public.memories
         where owner_id = p_owner and status = 'active' and id = any(p_sources)
         order by id for update)
      select coalesce(array_agg(id), '{}'), coalesce(array_agg(id) filter (where claim_kind in ('DECISION', 'ERROR')), '{}')
        into v_active, v_locked from m;
      if cardinality(v_locked) > 0 or not p_sources <@ v_active then
        v_unmerged := jsonb_build_object(
          'gone', to_jsonb(array(select x from unnest(p_sources) with ordinality u(x, o) where x <> all(v_active) order by o)),
          'locked', to_jsonb(array(select x from unnest(p_sources) with ordinality u(x, o) where x = any(v_locked) order by o)));
        update public.sleep_cycles
           set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{unmerged}',
                                    coalesce(progress->'unmerged', '{}'::jsonb) || jsonb_build_object(p_index::text, v_unmerged))
         where owner_id = p_owner and id = p_cycle;
        return jsonb_build_object('outcome', 'missed', 'unmerged', v_unmerged);
      end if;
      -- The server read a source as missing, and the owner has restored it since.
      if p_ops is null then return jsonb_build_object('outcome', 'retry'); end if;
    end if;
    if p_ops is null or jsonb_array_length(p_ops) <> 1 then
      raise exception 'consolidate_merge: a merge is one memory';
    end if;
    -- Checks Pause again and Review against the plan.
    v_saved := public.memory_write_batch(p_owner, p_max, p_actor, p_ops, p_app_review);
    if v_saved->>'outcome' <> 'saved' then return v_saved; end if;
    v_step := jsonb_build_object('id', v_saved->'results'->0->'id', 'summary', p_ops->0->'summary',
                                 'staged', coalesce((p_ops->0->>'staging')::boolean, false));
  end if;

  v_id := (v_step->>'id')::uuid;
  if (v_step->>'staged')::boolean then
    v_folded := p_sources;
  else
    v_folded := public.consolidate_fold(p_owner, v_id, p_sources);
  end if;
  v_step := v_step || jsonb_build_object('done', true, 'sources',
    to_jsonb(array(select x from unnest(p_sources) with ordinality u(x, o) where x = v_id or x = any(v_folded) order by o)));

  update public.sleep_cycles
     set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{merges}',
                              coalesce(progress->'merges', '{}'::jsonb) || jsonb_build_object(p_index::text, v_step))
   where owner_id = p_owner and id = p_cycle;
  if v_saved is null then return jsonb_build_object('outcome', 'recorded', 'step', v_step); end if;
  return v_saved || jsonb_build_object('step', v_step);
end;
$$;

commit;
