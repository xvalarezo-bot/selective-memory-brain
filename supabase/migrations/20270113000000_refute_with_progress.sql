-- A consolidation's refutation and the record that it is done, in one
-- transaction.
--
-- memory_refute (20270112000000) archived the refuted memory, and the server
-- recorded the step in the sleep cycle's progress afterwards. If the answer
-- was lost in between, the memory was archived but the step was not
-- recorded: sending the same plan again then found that memory no longer
-- active and refused the plan (400), so the cycle never finished.
--
-- Now memory_refute also takes the sleep cycle and the contradiction's place
-- in the plan. Under a lock on the cycle's row it archives the memory and
-- adds the place to progress.refuted together, so either both happen or
-- neither does. A place already recorded is answered 'refuted' again and
-- changes nothing, so a retry after a lost answer goes straight on. A cycle
-- that is no longer being consolidated answers 'lost'.
--
-- A merge's step is recorded the same way, by consolidate_merge_progress:
-- under the same lock, it sets only that merge's entry in progress.merges.
-- The server used to write its whole copy of progress back after each merge
-- step, so an app whose copy was older (another app had refuted a memory
-- since) erased that refutation from the record, and the plan then failed
-- the same way when sent again.
--
-- Pause and Review are checked first, under the settings lock, as before.
-- The old three-argument function is replaced: only a server with this
-- change calls memory_refute (the running one predates it), and the
-- migration goes first.

drop function public.memory_refute(uuid, uuid, uuid);

create function public.memory_refute(p_owner uuid, p_keep uuid, p_drop uuid, p_cycle uuid, p_index integer)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_paused boolean;
  v_review boolean;
  v_progress jsonb;
begin
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused, review_writes into v_paused, v_review from public.brain_settings where owner_id = p_owner for share;
  if coalesce(v_paused, false) then return 'paused'; end if;
  if coalesce(v_review, true) then return 'review'; end if;

  select progress into v_progress from public.sleep_cycles
   where owner_id = p_owner and id = p_cycle and consolidation = 'processing'
   for update;
  if not found then return 'lost'; end if;
  -- Already done (the answer to an earlier try was lost): nothing to change.
  if coalesce(v_progress->'refuted', '[]'::jsonb) @> to_jsonb(p_index) then return 'refuted'; end if;

  update public.memories set status = 'archived', archive_reason = 'REFUTED', archived_at = now(), superseded_by = p_keep
   where owner_id = p_owner and status = 'active' and id = p_drop;
  update public.sleep_cycles
     set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{refuted}', coalesce(progress->'refuted', '[]'::jsonb) || to_jsonb(p_index))
   where owner_id = p_owner and id = p_cycle;
  return 'refuted';
end;
$$;
revoke execute on function public.memory_refute(uuid, uuid, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.memory_refute(uuid, uuid, uuid, uuid, integer) to service_role;


-- Record one merge's step in a sleep cycle's progress, leaving every other
-- step as it is. Under a lock on the cycle's row, so it never races
-- memory_refute or another app's record. A step already recorded as done
-- for the same merged memory stays done. 'lost' when the cycle is no longer
-- being consolidated.
create function public.consolidate_merge_progress(p_owner uuid, p_cycle uuid, p_index integer, p_step jsonb)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_progress jsonb;
  v_old jsonb;
begin
  select progress into v_progress from public.sleep_cycles
   where owner_id = p_owner and id = p_cycle and consolidation = 'processing'
   for update;
  if not found then return 'lost'; end if;
  v_old := v_progress->'merges'->(p_index::text);
  if v_old is not null and v_old->>'id' = p_step->>'id' and coalesce((v_old->>'done')::boolean, false) then
    return 'saved';
  end if;
  update public.sleep_cycles
     set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{merges}',
                              coalesce(progress->'merges', '{}'::jsonb) || jsonb_build_object(p_index::text, p_step))
   where owner_id = p_owner and id = p_cycle;
  return 'saved';
end;
$$;

revoke execute on function public.consolidate_merge_progress(uuid, uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.consolidate_merge_progress(uuid, uuid, integer, jsonb) to service_role;
