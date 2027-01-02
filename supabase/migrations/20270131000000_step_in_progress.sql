-- A board step can be in progress, between to do and done. The step says so
-- itself, in projects.steps, with who set it and when ("started_by" and
-- "started_at", only while it is in progress), so no board is changed here.
-- The log can hold the change that sets it, and project_apply keeps these
-- promises for the changes of a step's state, whichever server calls it: the
-- log says a step was set to a state only if its board shows it and didn't
-- before, a step that is done holds nothing from when it was in progress, and
-- a change that waited for review never undoes one that was sent after it.
-- Changes approved together each get their own time, so the log keeps the
-- order they went on in.
--
-- Apply it before the server that goes with it: the older server never writes
-- "in progress", and without this the new one can't either. Every row already fits.
-- While the older server still runs, it can't approve "in progress": that is
-- refused, nothing changes, and it stays waiting for the new server.
-- To undo: supabase/rollback/20270131000000_step_in_progress_down.sql.
alter table public.project_log drop constraint project_log_kind_check, add constraint project_log_kind_check check (kind in
  ('opened', 'note', 'add_step', 'step_in_progress', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision',
   'reopen_step', 'edit_step', 'delete_step', 'rename')) not valid;
alter table public.project_log validate constraint project_log_kind_check;

-- The state of one step of a board, as the change that sets it; null when the
-- board has no such step.
create or replace function public.project_step_state(p_steps jsonb, p_n integer) returns text
language sql immutable
set search_path = ''
as $$
  select case when s -> 'done' = 'true'::jsonb then 'step_done' when s ->> 'started_at' is not null then 'step_in_progress' else 'reopen_step' end
    from jsonb_array_elements(p_steps) s where (s ->> 'n')::integer = p_n limit 1
$$;
revoke execute on function public.project_step_state(jsonb, integer) from public, anon, authenticated;
grant execute on function public.project_step_state(jsonb, integer) to service_role;

-- Same as before (20270106000000), and the promises above.
create or replace function public.project_apply(
  p_owner uuid, p_id uuid, p_version integer, p_fields jsonb,
  p_actor text, p_kind text, p_text text, p_n integer, p_log_id uuid default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_log project_log;
  v_before jsonb;
  v_steps jsonb;
  v_title text;
begin
  select steps into v_before from projects
   where owner_id = p_owner and id = p_id and status = 'active' and version = p_version for update;
  if not found then
    return null;
  end if;

  -- The older server leaves these two on a step it marks done, and the step
  -- would be in progress again once it is reopened.
  select jsonb_agg(case when s -> 'done' = 'true'::jsonb then s - 'started_by' - 'started_at' else s end order by i) into v_steps
    from jsonb_array_elements(p_fields -> 'steps') with ordinality x(s, i);

  update projects set
    title          = case when p_fields ? 'title' then p_fields ->> 'title' else title end,
    steps          = coalesce(v_steps, p_fields -> 'steps', steps),
    blockers       = coalesce(p_fields -> 'blockers', blockers),
    decisions      = coalesce(p_fields -> 'decisions', decisions),
    next_step      = case when p_fields ? 'next_step' then p_fields ->> 'next_step' else next_step end,
    last_step_n    = coalesce((p_fields ->> 'last_step_n')::integer, last_step_n),
    last_blocker_n = coalesce((p_fields ->> 'last_blocker_n')::integer, last_blocker_n),
    version        = version + 1
  where owner_id = p_owner and id = p_id
  returning steps, title into v_steps, v_title;

  if p_log_id is null then
    insert into project_log (project_id, owner_id, actor, kind, text, n, status, applied_at)
    values (p_id, p_owner, p_actor, p_kind, p_text, p_n, 'applied', clock_timestamp())
    returning * into v_log;
  else
    update project_log set status = 'applied', applied_at = clock_timestamp()
     where id = p_log_id and owner_id = p_owner and project_id = p_id and status = 'staged'
    returning * into v_log;
    if not found then
      raise exception 'no change waiting for review with that id' using errcode = 'P0002';
    end if;
  end if;

  if v_log.kind in ('reopen_step', 'step_in_progress', 'step_done') then
    -- A server that doesn't know a change sends no fields for it, and the
    -- board would stay as it was under a log that says otherwise.
    if public.project_step_state(v_steps, v_log.n) is distinct from v_log.kind then
      raise exception 'the board does not show that change; nothing was changed' using errcode = 'PT409';
    end if;
    if public.project_step_state(v_before, v_log.n) = v_log.kind then
      -- The step was there already, so nothing happened to it: the log says
      -- what was asked. A note, which every server can read, and the only kind
      -- that names a step, so that it still counts below as sent after others.
      update project_log set kind = 'note', text = case v_log.kind
          when 'step_done' then format('asked to mark step %s done; it was already done', v_log.n)
          when 'step_in_progress' then format('asked to mark step %s in progress; it was already in progress', v_log.n)
          else format('asked to put step %s back to to do; it was already to do', v_log.n) end
       where id = v_log.id returning * into v_log;
    elsif p_log_id is not null and exists (
      -- Any change that was sent later and was let through, whichever way it went.
      select 1 from project_log l where l.owner_id = p_owner and l.project_id = p_id and l.status = 'applied' and l.n = v_log.n
        and l.kind in ('reopen_step', 'step_in_progress', 'step_done', 'note') and (l.created_at, l.id) > (v_log.created_at, v_log.id)
    ) then
      raise exception 'step % was changed again after this was sent', v_log.n using errcode = 'PT409', detail = v_title;
    end if;
  end if;
  return to_jsonb(v_log);
end $$;
revoke execute on function public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid) from public, anon, authenticated;
grant execute on function public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid) to service_role;
