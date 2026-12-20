-- Undoes supabase/migrations/20270108000000_recall_large.sql: the larger recall
-- space, its matcher, its trigger and the token counter.
--
-- Not a migration: `supabase db push` never runs this folder. Run it by hand,
-- and only once no server uses the larger space (RECALL_EMBEDDER unset or off,
-- or a revision from before it). brain_match_cues and the 384-number vectors
-- were never changed, so recall is the same before and after this runs.
--
-- It deletes the 3,072-number vectors and the token counts. Keep a copy of
-- the counts first if you want them:
--   select * from public.embedding_usage order by day, model, purpose;
-- Putting the vectors back later means applying the migration again and
-- running `npm run reembed:large` again (about a cent for today's cues).
--
-- After running it, mark the migration as not applied so a later
-- `supabase db push` puts it back only when you want it:
--   npx supabase migration repair --status reverted 20270108000000

begin;
drop function if exists public.brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer);
drop function if exists public.brain_cue_large_set(uuid, jsonb);
drop function if exists public.embedding_usage_add(date, text, text, bigint, bigint, bigint, bigint);
drop table if exists public.embedding_usage;
drop trigger if exists memory_cues_clear_large on public.memory_cues;
drop function if exists public.memory_cues_clear_large();
drop index if exists public.memory_cues_large_missing_idx;
alter table public.memory_cues drop column if exists embedding_large;
commit;
