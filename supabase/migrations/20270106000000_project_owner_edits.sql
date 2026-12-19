-- The owner can fix a board from the web app: reopen a step that was marked
-- done, edit or delete a step, and rename the project. Each lands in the log
-- like any other change. Apps can't send these: the MCP tool keeps its list.

alter table public.project_log drop constraint if exists project_log_kind_check;
alter table public.project_log add constraint project_log_kind_check check (kind in
  ('opened', 'note', 'add_step', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision',
   'reopen_step', 'edit_step', 'delete_step', 'rename'));

-- Same as before, and a rename can now change the title.
create or replace function public.project_apply(
  p_owner uuid, p_id uuid, p_version integer, p_fields jsonb,
  p_actor text, p_kind text, p_text text, p_n integer, p_log_id uuid default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_log project_log;
begin
  update projects set
    title          = case when p_fields ? 'title' then p_fields ->> 'title' else title end,
    steps          = coalesce(p_fields -> 'steps', steps),
    blockers       = coalesce(p_fields -> 'blockers', blockers),
    decisions      = coalesce(p_fields -> 'decisions', decisions),
    next_step      = case when p_fields ? 'next_step' then p_fields ->> 'next_step' else next_step end,
    last_step_n    = coalesce((p_fields ->> 'last_step_n')::integer, last_step_n),
    last_blocker_n = coalesce((p_fields ->> 'last_blocker_n')::integer, last_blocker_n),
    version        = version + 1
  where owner_id = p_owner and id = p_id and status = 'active' and version = p_version;
  if not found then
    return null;
  end if;

  if p_log_id is null then
    insert into project_log (project_id, owner_id, actor, kind, text, n, status, applied_at)
    values (p_id, p_owner, p_actor, p_kind, p_text, p_n, 'applied', now())
    returning * into v_log;
  else
    update project_log set status = 'applied', applied_at = now()
     where id = p_log_id and owner_id = p_owner and project_id = p_id and status = 'staged'
    returning * into v_log;
    if not found then
      raise exception 'no change waiting for review with that id' using errcode = 'P0002';
    end if;
  end if;
  return to_jsonb(v_log);
end $$;
revoke execute on function public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid) from public, anon, authenticated;
grant execute on function public.project_apply(uuid, uuid, integer, jsonb, text, text, text, integer, uuid) to service_role;
