-- Undoes 20270123000000_openai_spend. Roll the server back first: the one that
-- goes with it sends nothing to OpenAI without these functions (recall then
-- runs on the built-in model). The server before it has no ceiling at all, so
-- set a budget in OpenAI's own settings, or turn OpenAI recall off in Admin.
begin;
drop function if exists public.openai_spend_today();
drop function if exists public.openai_spend_reserve(uuid, bigint, bigint, bigint);
drop table if exists public.openai_spend_accounts;
drop table if exists public.openai_spend_daily;
delete from supabase_migrations.schema_migrations where version = '20270123000000';
commit;
