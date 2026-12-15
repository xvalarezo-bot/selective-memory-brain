-- Recall latency benchmark, synthetic data. LOCAL DEV DATABASE ONLY: it adds users and memories.
-- 1. psql -f scripts/bench/match-setup.sql  (accounts of 1k, 5k and 20k memories, plus another 20k account)
-- 2. load the matcher to compare against as bench.match_baseline (same arguments, without p_message)
-- 3. psql -f scripts/bench/match-run.sql
-- Synthetic recall benchmark data. Dev database only.
create schema if not exists bench;
create or replace function bench.word(n int) returns text language sql immutable as $$
  select string_agg(chr(97 + ((n / (26 ^ i)::int) % 26)), '') from generate_series(0, 2) i $$;
create or replace function bench.vec(base float8[], noise float8) returns extensions.vector language sql volatile as $$
  select array_agg(base[i] + noise * (random() - 0.5) order by i)::float8[]::extensions.vector from generate_series(1, 384) i $$;
create table if not exists bench.topics(id int primary key, v float8[]);
insert into bench.topics select t, array(select random() - 0.5 from generate_series(1, 384) where t >= 0) from generate_series(0, 199) t on conflict do nothing;
create table if not exists bench.owners(label text primary key, id uuid, n int);
create or replace function bench.fill(p_label text, p_n int) returns uuid language plpgsql as $$
declare o uuid := gen_random_uuid(); begin
  insert into auth.users(id, email, aud, role) values (o, 'bench-' || p_label || '@example.com', 'authenticated', 'authenticated');
  insert into bench.owners values (p_label, o, p_n);
  drop table if exists tmp_m;
  create temp table tmp_m on commit drop as
    select gen_random_uuid() as id, g, (random() * 199)::int as topic from generate_series(1, p_n) g;
  insert into public.memories(id, owner_id, actor, summary, summary_norm)
    select id, o, 'bench', 'memory ' || g, 'memory ' || g from tmp_m;
  -- two cues per memory: skewed common words, a project word, sometimes a pr or phase number, sometimes a commit
  insert into public.memory_cues(memory_id, owner_id, kind, cue_text, cue_norm, embedding)
    select m.id, o, 'semantic', x.t, x.t, bench.vec((select v from bench.topics where id = m.topic), 1.6)
    from tmp_m m cross join generate_series(1, 2) k
    cross join lateral (select concat_ws(' ',
        bench.word(floor(2000 ^ random())::int), bench.word(floor(2000 ^ random())::int + k), bench.word(floor(2000 ^ random())::int),
        bench.word(3000 + m.topic),
        case when random() < 0.3 then 'pr ' || (1 + floor(random() * 400))::int end,
        case when random() < 0.1 then 'phase ' || (1 + floor(random() * 9))::int end,
        case when random() < 0.05 then substr(md5(random()::text), 1, 8) end) as t) x;
  return o;
end $$;
select bench.fill(label, n) from (values ('a1k', 1000), ('a5k', 5000), ('a20k', 20000), ('other20k', 20000)) v(label, n)
where not exists (select 1 from bench.owners o where o.label = v.label);
analyze public.memories; analyze public.memory_cues;
