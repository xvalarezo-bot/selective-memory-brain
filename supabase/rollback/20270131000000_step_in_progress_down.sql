-- Undoes 20270131000000_step_in_progress.sql. Put the server before it back first.
-- That server knows only to do and done, and lets an older request undo a newer
-- change. To keep what was refused off the boards, and every line of a log true:
-- - A step in progress goes back to to do. Who was on it since when is lost from
--   the board.
-- - Every request to change a step's state that still waits for review ("done"
--   too, from before the migration as well) becomes a note of what was asked.
--   Approving one changes no step: the owner marks those steps by hand. The
--   note has an id of its own, so an approval of the request that a server had
--   under way finds nothing and changes nothing.
-- - A log line that marked a step in progress becomes a note saying so, and so
--   does one that put a step back that wasn't done, which that server would call
--   "reopened".
-- Putting the migration in again brings none of this back. Requests sent in
-- between are not notes, and wait as any other.
-- It tries for 5 seconds to find no change under way, and stops with an error,
-- changing nothing, if there always is one: run it again.
begin;
-- Nothing is half saved while it runs: what began before is finished and seen
-- here, and the rest waits and finds the boards as this leaves them. Both tables
-- or neither: a change that holds one and wants the other must not wait for this.
do $$
begin
  for i in 1..100 loop
    begin
      lock table public.projects, public.project_log in access exclusive mode nowait;
      return;
    exception when lock_not_available then perform pg_sleep(0.05);
    end;
  end loop;
  raise exception 'a board is being changed; nothing was undone. Run this again' using errcode = '55P03';
end $$;
-- Only the steps change: the board isn't moved up the list as if it were new.
alter table public.projects disable trigger projects_updated_at;
update public.projects p set version = version + 1, steps =
    (select jsonb_agg(s - 'started_by' - 'started_at' order by i) from jsonb_array_elements(p.steps) with ordinality x(s, i))
  where steps @? '$[*].started_at';
alter table public.projects enable trigger projects_updated_at;
update public.project_log l set id = case l.status when 'staged' then gen_random_uuid() else l.id end, kind = 'note', n = null, text = format(case l.status || ' ' || l.kind
      when 'staged step_in_progress' then 'asked to mark step %s in progress'
      when 'staged step_done' then 'asked to mark step %s done'
      when 'staged reopen_step' then 'asked to put step %s back to to do'
      when 'applied step_in_progress' then 'marked step %s in progress'
      else 'put step %s back to to do' end, l.n)
  where l.kind = 'step_in_progress' or (l.status = 'staged' and l.kind in ('reopen_step', 'step_done'))
    -- The change of that step before it says whether it was done.
    or (l.kind = 'reopen_step' and 'step_done' is distinct from (select b.kind from public.project_log b
      where b.project_id = l.project_id and b.n = l.n and b.status = 'applied' and b.kind in ('reopen_step', 'step_in_progress', 'step_done')
        and (b.applied_at, b.id) < (l.applied_at, l.id) order by b.applied_at desc, b.id desc limit 1));
-- No app can ask that server to put a step back, and it would word one that
-- arrives late from the newer server as "reopened": only the owner's tap may.
alter table public.project_log drop constraint project_log_kind_check, add constraint project_log_kind_check check (kind in
  ('opened', 'note', 'add_step', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision',
   'reopen_step', 'edit_step', 'delete_step', 'rename') and (kind <> 'reopen_step' or status = 'applied')) not valid;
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
