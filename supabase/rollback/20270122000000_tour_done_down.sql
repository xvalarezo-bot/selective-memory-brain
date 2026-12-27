-- Undoes 20270122000000_tour_done. Roll the server back first: the one that
-- goes with it can't open the introduction without this column.
begin;
alter table public.brain_settings drop column if exists tour_done;
delete from supabase_migrations.schema_migrations where version = '20270122000000';
commit;
