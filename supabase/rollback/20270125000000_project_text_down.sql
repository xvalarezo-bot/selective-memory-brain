-- Undoes 20270125000000_project_text.sql. Put the server before it back first.
-- An entry longer than 1,000 characters stays as it is: the old limit holds for new
-- ones only ("not valid"), and nothing is cut.
begin;
alter table public.project_log drop constraint project_log_text_check, add constraint project_log_text_check
  check (text is null or char_length(text) between 1 and 1000) not valid;
delete from supabase_migrations.schema_migrations where version = '20270125000000';
commit;
