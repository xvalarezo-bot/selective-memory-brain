-- A consolidation's merge is made from all of its memories, or not at all,
-- and one that can no longer be made is settled as that.
--
-- A plan is checked when it starts. If it was interrupted and the owner then
-- archived or deleted a memory of a step that was left, sending the same plan
-- again was refused (400), every time, so the cycle never finished. And if the
-- owner did so while the plan was running, after the check, consolidate_merge
-- folded whichever sources were still active: the merged memory, written for
-- all of them, was saved from only some.
--
-- Now, called with p_whole, consolidate_merge locks the sources and checks
-- them in the merge's own transaction, before anything is saved. If one is no
-- longer active, or became a DECISION or ERROR (which merges leave out),
-- nothing is saved or archived, and the cycle records why under the merge's
-- place in the plan:
--   progress.unmerged {"<index>": {"gone": [ids], "locked": [ids]}}
-- The step is then settled: the plan goes on, the same call again answers the
-- same, and restoring the memory later doesn't make the merge happen. More
-- answers, only with p_whole:
--   {"outcome": "missed", "unmerged"}  it can't be made whole; nothing saved
--   {"outcome": "retry"}               also when p_ops is null (the server saw
--                                      a source missing) but all can be merged
-- A contradiction needs no change: memory_refute settles those already
-- (20270115000000).
--
-- p_whole is new and off by default, so the server that is still running,
-- which doesn't pass it and doesn't know the new answer, keeps the answers it
-- had. The one difference it can meet: a merge the new server settled as not
-- made is 'lost' to it, so it never makes that merge after all. The migration
-- goes first, then the server.

drop function public.consolidate_merge(uuid, integer, text, jsonb, boolean, uuid, integer, uuid[]);

create function public.consolidate_merge(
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
revoke execute on function public.consolidate_merge(uuid, integer, text, jsonb, boolean, uuid, integer, uuid[], boolean) from public, anon, authenticated;
grant execute on function public.consolidate_merge(uuid, integer, text, jsonb, boolean, uuid, integer, uuid[], boolean) to service_role;
