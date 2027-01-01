-- Undoes 20270131000000_step_in_progress.sql. Put the server before it back first.
-- That server knows only to do and done. A step in progress goes back to to do,
-- and who was on it since when is lost from the board. Each log line that
-- marked a step in progress stays as a note saying so, and one still waiting
-- for review waits as that note.
begin;
-- Only the steps change: the board isn't moved up the list as if it were new.
alter table public.projects disable trigger projects_updated_at;
update public.projects p set version = version + 1, steps =
    (select jsonb_agg(s - 'started_by' - 'started_at' order by i) from jsonb_array_elements(p.steps) with ordinality x(s, i))
  where steps @? '$[*].started_at';
alter table public.projects enable trigger projects_updated_at;
update public.project_log set kind = 'note', text = 'marked step ' || n || ' in progress', n = null where kind = 'step_in_progress';
alter table public.project_log drop constraint project_log_kind_check, add constraint project_log_kind_check check (kind in
  ('opened', 'note', 'add_step', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision',
   'reopen_step', 'edit_step', 'delete_step', 'rename')) not valid;
alter table public.project_log validate constraint project_log_kind_check;
delete from supabase_migrations.schema_migrations where version = '20270131000000';
commit;
