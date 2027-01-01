-- Undoes 20270131000000_step_in_progress.sql. Put the server before it back first.
-- That server knows only to do and done. A step in progress goes back to to do,
-- and who was on it since when is lost from the board. Each log line that
-- marked a step in progress stays as a note saying so. That server can't put an
-- app's "in progress" or "back to to do" on a board as this one does, and logs
-- a "done" as if it happened when the step is done already. So of the changes
-- still waiting for review, those wait as notes of what was asked: approving
-- one changes no step.
begin;
-- Only the steps change: the board isn't moved up the list as if it were new.
alter table public.projects disable trigger projects_updated_at;
update public.projects p set version = version + 1, steps =
    (select jsonb_agg(s - 'started_by' - 'started_at' order by i) from jsonb_array_elements(p.steps) with ordinality x(s, i))
  where steps @? '$[*].started_at';
alter table public.projects enable trigger projects_updated_at;
update public.project_log l set kind = 'note', n = null, text = case when l.status = 'applied' then format('marked step %s in progress', l.n)
    when l.kind = 'step_in_progress' then format('asked to mark step %s in progress', l.n)
    when l.kind = 'step_done' then format('asked to mark step %s done', l.n) else format('asked to put step %s back to to do', l.n) end
  from public.projects p where p.id = l.project_id and (l.kind = 'step_in_progress' or (l.status = 'staged' and (l.kind = 'reopen_step'
    or (l.kind = 'step_done' and public.project_step_state(p.steps, l.n) = 'step_done'))));
alter table public.project_log drop constraint project_log_kind_check, add constraint project_log_kind_check check (kind in
  ('opened', 'note', 'add_step', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision',
   'reopen_step', 'edit_step', 'delete_step', 'rename')) not valid;
alter table public.project_log validate constraint project_log_kind_check;
-- project_apply as 20270106000000_project_owner_edits.sql made it.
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
drop function public.project_step_state(jsonb, integer);
delete from supabase_migrations.schema_migrations where version = '20270131000000';
commit;
