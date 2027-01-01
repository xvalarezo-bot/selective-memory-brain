-- A board step can be in progress, between to do and done. The step says so
-- itself, in projects.steps, with who set it and when ("started_by" and
-- "started_at", only while it is in progress), so no board is changed here.
-- This lets the log hold the change that sets it.
--
-- Apply it before the server that goes with it: the older server never writes
-- this kind, and without this the new one can't mark a step in progress.
-- Every row already fits.
-- To undo: supabase/rollback/20270131000000_step_in_progress_down.sql.
alter table public.project_log drop constraint project_log_kind_check, add constraint project_log_kind_check check (kind in
  ('opened', 'note', 'add_step', 'step_in_progress', 'step_done', 'next_step', 'add_blocker', 'clear_blocker', 'decision',
   'reopen_step', 'edit_step', 'delete_step', 'rename')) not valid;
alter table public.project_log validate constraint project_log_kind_check;
