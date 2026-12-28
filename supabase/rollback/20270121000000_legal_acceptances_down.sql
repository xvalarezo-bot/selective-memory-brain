-- Undoes 20270121000000_legal_acceptances. Roll the server back first: the one
-- that goes with it refuses every request when it can't read this table.
-- This erases the record of who accepted the Terms and the Privacy Policy.
-- Export it first if it may be needed.
begin;
drop function if exists public.legal_status(uuid, text, text);
drop function if exists public.legal_accept(uuid, text, text, boolean, text, text, inet);
drop table if exists public.legal_acceptances;
delete from supabase_migrations.schema_migrations where version = '20270121000000';
commit;
