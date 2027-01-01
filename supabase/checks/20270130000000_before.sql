-- Run this before supabase/migrations/20270130000000_approve_keeps_update.sql.
-- It only reads, and returns two counts:
--   over_200: waiting memories that would replace more than 200 others. The
--             migration refuses to run unless this is 0.
--   largest:  the most any one of them would replace. Counting stops at 201, so
--             201 means more than 200.
-- It compares summaries, as the migration does, and returns none of them. It
-- reads no details and no cues.
--
-- Not a migration: `supabase db push` never runs this folder.
with twins as materialized (
  select a.id, b.id as other from public.memories a join public.memories b on b.owner_id = a.owner_id and b.summary_norm = a.summary_norm and b.id <> a.id
   where a.status in ('active', 'staged') and b.status in ('active', 'staged') and (a.status = 'staged' or b.status = 'staged'))
select count(*) filter (where n > 200) as over_200, coalesce(max(n), 0) as largest from public.memories w cross join lateral (
  select count(*) as n from (
    with recursive reached as (
      select o.id from unnest(w.staged_supersedes) n(id) join public.memories o on o.id = n.id and o.owner_id = w.owner_id
      union
      select n.id from reached r cross join lateral (
        select t.other as id from twins t where t.id = r.id
        union all select t.id from public.memories o cross join unnest(o.staged_supersedes) x(id) join public.memories t on t.id = x.id and t.owner_id = o.owner_id
         where o.id = r.id and o.status = 'staged') n)
    select id from reached where id <> w.id limit 201) x) needs
 where w.status = 'staged' and cardinality(w.staged_supersedes) > 0;
