-- A refutation that did not happen is recorded as that.
--
-- memory_refute (20270113000000) archived p_drop only while it was active,
-- but recorded the step and answered 'refuted' either way. The server checks
-- both memories before it starts, so if the owner archived or deleted one of
-- them after that check, the consolidation still reported "archived X, kept
-- Y" and counted a contradiction as resolved that never was. If the memory
-- to keep was the one that went, the other was archived in favour of a
-- memory the owner had just put away (or, once deleted, the call failed).
--
-- Now both memories are locked and checked first. If either is no longer
-- active nothing is archived, and progress.missed says which one was gone,
-- under the contradiction's place in the plan:
--   "drop"  the memory to archive was already archived or deleted; what the
--           owner did to it stays as it is
--   "keep"  the memory to keep was, so the other one stays active
-- The step still counts as settled (it is added to progress.refuted and the
-- answer is 'refuted'), so the plan goes on and is not tried again. The
-- server builds its receipt and its counts from progress.
--
-- Same name, arguments and answers as before, so the server that is still
-- running keeps working; the migration goes first.

create or replace function public.memory_refute(p_owner uuid, p_keep uuid, p_drop uuid, p_cycle uuid, p_index integer)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_paused boolean;
  v_review boolean;
  v_progress jsonb;
  v_active uuid[];
  v_gone text;
begin
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused, review_writes into v_paused, v_review from public.brain_settings where owner_id = p_owner for share;
  if coalesce(v_paused, false) then return 'paused'; end if;
  if coalesce(v_review, true) then return 'review'; end if;

  select progress into v_progress from public.sleep_cycles
   where owner_id = p_owner and id = p_cycle and consolidation = 'processing'
   for update;
  if not found then return 'lost'; end if;
  -- Already settled (the answer to an earlier try was lost): nothing to change.
  if coalesce(v_progress->'refuted', '[]'::jsonb) @> to_jsonb(p_index) then return 'refuted'; end if;

  -- Both rows stay locked to the end, so neither can go in between.
  with m as (
    select id from public.memories
     where owner_id = p_owner and status = 'active' and id in (p_keep, p_drop)
     order by id for update)
  select coalesce(array_agg(id), '{}') into v_active from m;
  v_gone := case when not p_drop = any(v_active) then 'drop' when not p_keep = any(v_active) then 'keep' end;

  if v_gone is null then
    update public.memories set status = 'archived', archive_reason = 'REFUTED', archived_at = now(), superseded_by = p_keep
     where owner_id = p_owner and id = p_drop;
  end if;
  v_progress := jsonb_set(coalesce(v_progress, '{}'::jsonb), '{refuted}', coalesce(v_progress->'refuted', '[]'::jsonb) || to_jsonb(p_index));
  if v_gone is not null then
    v_progress := jsonb_set(v_progress, '{missed}', coalesce(v_progress->'missed', '{}'::jsonb) || jsonb_build_object(p_index::text, v_gone));
  end if;
  update public.sleep_cycles set progress = v_progress where owner_id = p_owner and id = p_cycle;
  return 'refuted';
end;
$$;
revoke execute on function public.memory_refute(uuid, uuid, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.memory_refute(uuid, uuid, uuid, uuid, integer) to service_role;
