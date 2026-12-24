-- A consolidation's merge, all of it, in one transaction: the merged memory,
-- the folding of its sources, and the record that the step is done.
--
-- The server used to do these one after the other: memory_write_batch saved
-- the merged memory, consolidate_merge_progress recorded it, and then the
-- sources' evidence was added to it and the sources were archived, each as
-- its own request. An answer lost in between, or another app sending the same
-- plan at the same time, made a finished part happen again:
--   - the merged memory was saved again, which counts as the same thing said
--     once more: evidence 8 became 9, strength 0.60 became 0.64;
--   - the sources' evidence was added again: 8 became 15.
--
-- consolidate_merge does the whole step under a lock on the sleep cycle's
-- row. The step's place in the plan (p_cycle, p_index) is its identity: once
-- it is recorded, the same call again changes nothing and answers with the
-- recorded step. Answers:
--   {"outcome": "saved", "results", "step"}  the merge was made by this call
--   {"outcome": "recorded", "step"}          it was already made
--   {"outcome": "paused" | "retry" | "full"} as memory_write_batch; nothing saved
--   {"outcome": "lost"}                      the cycle is no longer being consolidated
-- The step is {id, summary, staged, done, sources}; sources are the memories
-- the merged one really took in (those that were still active, and the merged
-- memory itself when it is one of them), or, for a merge that waits for the
-- owner's review, the ones approval will fold.
--
-- A step an earlier server recorded with done false was saved but perhaps not
-- folded. p_ops null finishes it (p_ops given does too: the recorded step
-- wins), so a consolidation started before this change can still be finished.
--
-- Only new functions: the running server keeps calling memory_write_batch and
-- consolidate_merge_progress, which stay as they are. The migration goes
-- first, then the server.

-- Fold a merge's sources into the merged memory: it becomes as strong as the
-- strongest, sums their use and evidence, and they are archived as MERGED.
-- Only sources still active are folded, so none is ever counted twice, and
-- only into a memory that is still active. The caller holds the account's
-- memory lock. Returns the sources folded.
create function public.consolidate_fold(p_owner uuid, p_into uuid, p_sources uuid[])
returns uuid[]
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_ids uuid[];
  v_strength real;
  v_fires bigint;
  v_evidence bigint;
begin
  perform 1 from public.memories where owner_id = p_owner and id = p_into and status = 'active' for update;
  if not found then return '{}'; end if;
  with s as (
    select id, strength, fire_count, evidence_count from public.memories
     where owner_id = p_owner and status = 'active' and id = any(p_sources) and id <> p_into
     order by id for update)
  select coalesce(array_agg(id), '{}'), max(strength), sum(fire_count), sum(evidence_count)
    into v_ids, v_strength, v_fires, v_evidence from s;
  if cardinality(v_ids) = 0 then return v_ids; end if;
  update public.memories
     set strength = greatest(strength, v_strength), fire_count = fire_count + v_fires, evidence_count = evidence_count + v_evidence
   where owner_id = p_owner and id = p_into;
  update public.memories set status = 'archived', archive_reason = 'MERGED', archived_at = now(), superseded_by = p_into
   where owner_id = p_owner and id = any(v_ids);
  return v_ids;
end;
$$;
revoke execute on function public.consolidate_fold(uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.consolidate_fold(uuid, uuid, uuid[]) to service_role;

create function public.consolidate_merge(
  p_owner uuid, p_max integer, p_actor text, p_ops jsonb, p_app_review boolean,
  p_cycle uuid, p_index integer, p_sources uuid[]
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_paused boolean;
  v_progress jsonb;
  v_step jsonb;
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

  if v_step is null then
    if p_ops is null or jsonb_array_length(p_ops) <> 1 then
      raise exception 'consolidate_merge: a merge is one memory';
    end if;
    -- Checks Pause again and Review against the plan, and takes the
    -- account's memory lock, held to the end of this transaction.
    v_saved := public.memory_write_batch(p_owner, p_max, p_actor, p_ops, p_app_review);
    if v_saved->>'outcome' <> 'saved' then return v_saved; end if;
    v_step := jsonb_build_object('id', v_saved->'results'->0->'id', 'summary', p_ops->0->'summary',
                                 'staged', coalesce((p_ops->0->>'staging')::boolean, false));
  else
    perform pg_advisory_xact_lock(hashtextextended('memories:' || p_owner::text, 0));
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
revoke execute on function public.consolidate_merge(uuid, integer, text, jsonb, boolean, uuid, integer, uuid[]) from public, anon, authenticated;
grant execute on function public.consolidate_merge(uuid, integer, text, jsonb, boolean, uuid, integer, uuid[]) to service_role;
