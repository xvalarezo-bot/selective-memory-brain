-- Undoes supabase/migrations/20270109000000_recall_large.sql: the larger recall
-- space, its matcher, its trigger and the embedding usage counts, and puts
-- admin_count back as 20270108000000_admin_metrics made it.
--
-- Not a migration: `supabase db push` never runs this folder. Run it by hand,
-- and only once no server uses the larger space (RECALL_EMBEDDER unset or off,
-- or a revision from before it). brain_match_cues and the 384-number vectors
-- were never changed, so recall is the same before and after this runs.
--
-- It deletes the 3,072-number vectors and the embedding usage counts. Keep a
-- copy of the counts first if you want them:
--   select * from public.admin_embedding_daily order by day, lane;
-- A server that sends embedding counts (RECALL_EMBEDDER=openai-large with
-- ADMIN_OWNER_ID) must be off the larger space first, or its counter batches
-- fail and stay queued. Putting the vectors back later means applying the
-- migration again and
-- running `npm run reembed:large` again (about a cent for today's cues).
--
-- After running it, mark the migration as not applied so a later
-- `supabase db push` puts it back only when you want it:
--   npx supabase migration repair --status reverted 20270109000000

begin;
drop function if exists public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer);
drop function if exists public.brain_match_cues_large_rows(uuid, extensions.vector, text, double precision, integer, uuid, text, integer);
drop function if exists public.brain_cue_large_set(uuid, jsonb);
drop function if exists public.admin_count(uuid, jsonb, jsonb);
create function public.admin_count(p_writer uuid, p_rows jsonb)
returns void language sql security invoker set search_path = '' as $$
  insert into public.admin_daily as d (day, writer, operation, calls, refused, failures, elapsed_ms)
  select day, p_writer, operation, calls, refused, failures, elapsed_ms
  from jsonb_to_recordset(p_rows) as r(
    day date, operation text, calls bigint, refused bigint, failures bigint, elapsed_ms bigint
  )
  on conflict (day, writer, operation) do update set
    calls = excluded.calls, refused = excluded.refused, failures = excluded.failures,
    elapsed_ms = excluded.elapsed_ms
  where d.calls < excluded.calls;
  delete from public.admin_daily where day < (now() at time zone 'UTC')::date - 29;
$$;
revoke execute on function public.admin_count(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.admin_count(uuid, jsonb) to service_role;
drop table if exists public.admin_embedding_daily;
drop trigger if exists memory_cues_clear_large on public.memory_cues;
drop function if exists public.memory_cues_clear_large();
drop index if exists public.memory_cues_large_missing_idx;
alter table public.memory_cues drop column if exists embedding_large;
alter table public.memory_cues drop column if exists large_claimed_at;
commit;
