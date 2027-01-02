-- Undoes 20270201000000_library_requests. Put the server before it back first:
-- the newer one would answer brain_library_list, and the yes in Review, with an
-- error. Everything else works with either server.
-- Requests, and any yes still being used, are gone with the table, and putting
-- the migration in again brings none back. A page being given is finished first.
begin;
drop function if exists public.library_page(uuid, uuid, uuid, uuid, int);
drop function if exists public.library_approve(uuid, uuid, int, int);
drop function if exists public.library_ask(uuid, uuid, text, int);
drop table if exists public.library_requests;
delete from supabase_migrations.schema_migrations where version = '20270201000000';
commit;
