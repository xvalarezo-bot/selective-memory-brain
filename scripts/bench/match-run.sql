create table if not exists bench.timings(label text, fn text, mode text, q int, ms float8, rows int);
truncate bench.timings;
do $$
declare o record; q int; msg text; e float8[]; v extensions.vector; t0 timestamptz; n int; thr float8; lim int; mode text;
begin
  for o in select * from bench.owners where label like 'a%' order by n loop
    for q in 1..60 loop
      select c.cue_text || ' and what did we decide about it last time', (c.embedding::real[]::float8[])
        into msg, e from public.memory_cues c where c.owner_id = o.id offset floor(random() * o.n * 2)::int limit 1;
      v := bench.vec(e, 1.0);
      foreach mode in array array['sweep', 'search'] loop
        thr := case mode when 'sweep' then 0.4 else 0.25 end; lim := case mode when 'sweep' then 15 else 10 end;
        -- warm both, then time both
        perform count(*) from bench.match_baseline(o.id, v, msg, thr, lim);
        perform count(*) from public.brain_match_cues(o.id, v, msg, thr, lim, null, msg);
        t0 := clock_timestamp(); select count(*) into n from bench.match_baseline(o.id, v, msg, thr, lim);
        insert into bench.timings values (o.label, 'baseline', mode, q, extract(epoch from clock_timestamp() - t0) * 1000, n);
        t0 := clock_timestamp(); select count(*) into n from public.brain_match_cues(o.id, v, msg, thr, lim, null, msg);
        insert into bench.timings values (o.label, 'words', mode, q, extract(epoch from clock_timestamp() - t0) * 1000, n);
      end loop;
    end loop;
  end loop;
end $$;
select label, mode, fn,
  round(percentile_cont(0.5) within group (order by ms)::numeric, 1) p50,
  round(percentile_cont(0.95) within group (order by ms)::numeric, 1) p95,
  round(max(ms)::numeric, 1) max, round(avg(rows)::numeric, 1) avg_rows
from bench.timings group by 1, 2, 3 order by (select n from bench.owners b where b.label = timings.label), 2 desc, 3;
