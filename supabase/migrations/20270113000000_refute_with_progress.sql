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
