-- A project's decision or note may be 4,000 characters long (was 500 and
-- 1,000), so a handover between apps fits in one entry. The server holds each kind to its
-- own limit (PROJECT_LIMITS); this is the ceiling for all of them.
--
-- Apply it before the server that goes with it: the older server never writes
-- more than 1,000. Every row already fits.
-- To undo: supabase/rollback/20270125000000_project_text_down.sql.
alter table public.project_log drop constraint project_log_text_check, add constraint project_log_text_check
  check (text is null or char_length(text) between 1 and 4000) not valid;
alter table public.project_log validate constraint project_log_text_check;
