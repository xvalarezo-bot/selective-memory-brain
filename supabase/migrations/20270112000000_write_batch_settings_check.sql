-- memory_write_batch checks Pause and Review inside its own transaction.
--
-- The server reads the owner's settings, embeds the write's cues, then hands
-- the plan to memory_write_batch. A pause confirmed, or Review switched on,
-- while the cues were being embedded used to be missed: the write still
-- saved, made the new memory active and archived the memories it replaces.
-- Now the function locks the settings row for share and checks it before it
-- saves anything:
--   paused                 -> {"outcome": "paused"}, nothing saved
--   p_app_review given and
--   review_writes differs  -> {"outcome": "retry"}, nothing saved; the server
--                             reads the settings again and plans the write anew
-- p_app_review is the review_writes value an app's write was planned under;
-- null (the owner's own writes, restores, and callers that don't pass it) skips
-- that check. A call with the four arguments as before keeps working, so the
-- server that is still running is fine while the new one deploys; the pause
-- check applies to it at once. Restore (import_chunk_write) already checks
-- the pause before calling this; checking again under the same lock is harmless.
--
-- The rest of the function is as in 20270103000000_memory_write_batch.
--
-- It also adds, at the end, project_abandon_close (a failed project close
-- is given back only while it still holds its claim) and memory_refute (a
-- consolidation's contradiction checks Pause and Review under the same lock).

drop function public.memory_write_batch(uuid, integer, text, jsonb);

create function public.memory_write_batch(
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
revoke execute on function public.memory_write_batch(uuid, integer, text, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.memory_write_batch(uuid, integer, text, jsonb, boolean) to service_role;

-- Give back a project close that could not save its summary, in one
-- transaction, and only while that close still holds its claim (the
-- project is still closing under the same closing_at). Then the summary
-- parts it saved itself (p_parts) are deleted and the board is active
-- again, as it was. If the claim was lost meanwhile (it lapsed, and another
-- close resumed it, perhaps reusing those parts, and maybe finished),
-- nothing is deleted or changed: the close that holds it now answers for
-- them. Returns 'abandoned' or 'lost'.
create function public.project_abandon_close(p_owner uuid, p_id uuid, p_closing_at timestamptz, p_parts uuid[])
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  perform 1 from public.projects
   where owner_id = p_owner and id = p_id and status = 'closing' and closing_at = p_closing_at
   for update;
  if not found then return 'lost'; end if;
  if cardinality(coalesce(p_parts, '{}')) > 0 then
    delete from public.memories where owner_id = p_owner and id = any(p_parts);
  end if;
  update public.projects set status = 'active', closing_at = null, closing_outcome = null, closing_cues = null, closed_by = null
   where owner_id = p_owner and id = p_id;
  return 'abandoned';
end;
$$;
revoke execute on function public.project_abandon_close(uuid, uuid, timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.project_abandon_close(uuid, uuid, timestamptz, uuid[]) to service_role;

-- Refute one memory for a consolidation: archive p_drop as REFUTED by
-- p_keep, in one transaction that first locks the owner's settings row for
-- share, as memory_write_batch does. While memory is paused it answers
-- 'paused', and while the owner has review on it answers 'review' (no app
-- may archive a memory without the owner then); nothing changes in either
-- case. Otherwise 'refuted' (also when p_drop was no longer active).
create function public.memory_refute(p_owner uuid, p_keep uuid, p_drop uuid)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_paused boolean;
  v_review boolean;
begin
  insert into public.brain_settings (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select paused, review_writes into v_paused, v_review from public.brain_settings where owner_id = p_owner for share;
  if coalesce(v_paused, false) then return 'paused'; end if;
  if coalesce(v_review, true) then return 'review'; end if;
  update public.memories set status = 'archived', archive_reason = 'REFUTED', archived_at = now(), superseded_by = p_keep
   where owner_id = p_owner and status = 'active' and id = p_drop;
  return 'refuted';
end;
$$;
revoke execute on function public.memory_refute(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.memory_refute(uuid, uuid, uuid) to service_role;
