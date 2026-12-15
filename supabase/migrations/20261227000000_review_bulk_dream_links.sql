-- Deploy before the web server. No client grants, schema objects or policies
-- beyond this function. A raised error rolls back every item in this RPC.
create or replace function public.review_bulk(
  p_owner uuid, p_action text, p_items jsonb, p_max_per_memory integer, p_max_links integer
) returns integer
language plpgsql security invoker
set search_path = public, pg_temp
as $$
declare
  item jsonb;
  target uuid;
  approving boolean := p_action = 'approve';
  paused_now boolean;
  mem public.memories;
  entry public.project_log;
  proposal public.dream_proposals;
  result jsonb;
begin
  if p_owner is null or p_action is null or p_action not in ('approve','reject')
     or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'invalid review request' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) not between 1 and 50 or
     (select count(distinct (e->>'id')::uuid) from jsonb_array_elements(p_items) e) <> jsonb_array_length(p_items) then
    raise exception 'invalid review selection' using errcode = '22023';
  end if;

  -- Serialize overlapping batches without changing the order of board edits.
  perform pg_advisory_xact_lock(hashtextextended('review:' || p_owner::text, 0));
  select paused into paused_now from public.brain_settings where owner_id = p_owner for share;
  if p_items @> '[{"kind":"dream"}]' then
    -- Use the same lock order as dream_approve before touching any links.
    perform pg_advisory_xact_lock(hashtextextended('dreams:' || p_owner::text, 0));
    perform pg_advisory_xact_lock(hashtextextended('memory_links:' || p_owner::text, 0));

    -- A dream may only make a related link. Check the original selection
    -- under both locks, before an earlier item can approve or remove a
    -- conflicting staged link. This also keeps rejection eligibility in sync.
    if exists (
      select 1 from jsonb_array_elements(p_items) i
      join public.dream_proposals d on d.owner_id = p_owner and d.id = (i->>'id')::uuid
      join public.memory_links l on l.owner_id = d.owner_id and l.from_id = d.a_id and l.to_id = d.b_id
      where i->>'kind' = 'dream' and d.status = 'pending' and l.type = 'related' and l.status = 'staged'
    ) then
      raise exception 'review the staged link first' using errcode = 'PT409';
    end if;
  end if;

  for item in select value from jsonb_array_elements(p_items) loop
    target := (item->>'id')::uuid;
    if approving and paused_now and item->>'kind' in ('project','change','link','dream') then
      raise exception 'memory paused' using errcode = 'PT423';
    end if;
    case item->>'kind'
    when 'memory' then
      select * into strict mem from public.memories
        where owner_id = p_owner and id = target and status = 'staged' for update;
      -- Include already-approved matches: single approval folds those in too.
      if mem.staged_reason is not null or cardinality(mem.staged_supersedes) > 0
         or exists (select 1 from public.memories where owner_id = p_owner and id <> target
                    and status in ('active','staged') and summary_norm = mem.summary_norm) then
        raise exception 'individual review required' using errcode = 'PT409';
      end if;
      if approving then
        update public.memories set status = 'active', owner_approved = true
          where owner_id = p_owner and id = target and status = 'staged';
      else
        delete from public.memories where owner_id = p_owner and id = target and status = 'staged';
      end if;
    when 'todo' then
      if approving then
        update public.todos set status = 'open' where owner_id = p_owner and id = target and status = 'staged';
      else
        delete from public.todos where owner_id = p_owner and id = target and status = 'staged';
      end if;
    when 'project' then
      if approving then
        update public.projects set status = 'active' where owner_id = p_owner and id = target and status = 'staged';
      else
        delete from public.projects where owner_id = p_owner and id = target and status = 'staged';
      end if;
    when 'change' then
      if approving then
        select * into strict entry from public.project_log
          where owner_id = p_owner and id = target and status = 'staged' and kind <> 'opened' for update;
        -- Only the server prepares fields from the staged log. project_apply
        -- checks the board version and consumes the log in this transaction.
        result := public.project_apply(p_owner, entry.project_id, (item->>'version')::integer,
          item->'fields', entry.actor, entry.kind, entry.text, entry.n, target);
        if result is null then raise exception 'board changed' using errcode = 'PT409'; end if;
      else
        delete from public.project_log where owner_id = p_owner and id = target and status = 'staged' and kind <> 'opened';
      end if;
    when 'link' then
      if approving then
        update public.memory_links set status = 'active', approved_at = now()
          where owner_id = p_owner and id = target and status = 'staged';
      else
        delete from public.memory_links where owner_id = p_owner and id = target and status = 'staged';
      end if;
    when 'dream' then
      select * into strict proposal from public.dream_proposals
        where owner_id = p_owner and id = target and status = 'pending' for update;
      -- Both are guesses about a link. Neither is a memory replacement.
      if proposal.kind not in ('related', 'duplicate') then
        raise exception 'individual review required' using errcode = 'PT409';
      end if;
      if approving then
        result := public.dream_approve(p_owner, target, 'web', p_max_per_memory, p_max_links);
        if result->>'outcome' is distinct from 'approved'
           or result->'link'->>'type' is distinct from 'related' then
          raise exception 'dream could not be approved' using errcode = 'PT409';
        end if;
      else
        update public.dream_proposals set status = 'rejected', decided_at = now()
          where owner_id = p_owner and id = target and status = 'pending';
      end if;
    else
      raise exception 'unsupported review kind' using errcode = '22023';
    end case;
    -- A missing, foreign or already-decided id has the same outcome.
    if not found then raise no_data_found; end if;
  end loop;
  return jsonb_array_length(p_items);
end;
$$;
revoke execute on function public.review_bulk(uuid, text, jsonb, integer, integer) from public, anon, authenticated;
grant execute on function public.review_bulk(uuid, text, jsonb, integer, integer) to service_role;
