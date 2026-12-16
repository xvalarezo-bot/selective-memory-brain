// Measures why an expected memory loses on ranking, without changing the
// ranking. LOCAL COPIES ONLY.
//
// Prints a SQL script to stdout; pipe it into psql on a local database that
// holds a copy of the account (see fresh-copy.sh). It changes nothing: it runs
// in one transaction that is rolled back, and the uncapped matcher it reads
// with lives only in that session. It prints counts, buckets, sums of score
// parts, and question and memory ids, never memory or question text.
//
// The live sweep ranks in two steps: the matcher keeps memories with an exact
// cue or a best cue similarity at or above the gate, and returns the first
// 3 x sweep-limit of them by activation; the sweep then orders those by its
// score and keeps the first sweep-limit. This script replays both steps from
// every memory's activation parts, checks the replay against the real matcher
// and sweep score (must be 0 differences), and checks that the activation
// rebuilt from its parts equals the matcher's (must be 0).
//
// For each general and guardrail question it reports where the expected
// memory stops: never woke (below the gate), cut at the matcher cap, cut at
// the re-rank, or a hit. For every wrong memory the sweep shows above the
// expected one, it splits the score gap exactly into:
//   meaning   best cue similarity
//   words     rare-word weighting (the matcher's lexical score)
//   exact     exact-cue cover
//   penalty   the x0.8 identifier conflict
//   strength/recency   strength with its 90-day half-life
//   salience
// The activation parts are taken in that order, from the expected memory's
// values to the wrong one's, so with several differences the split depends on
// the order; the total does not. It then counts top-1 and top-N hits with the
// exact-cue bonus at 75/50/25/0% of its lift, salience at 50% and 0%, exact 50%
// with salience 50% (also compared with exact 50% alone), and with
// one other part switched off at a time (measurement only), and lists each question whose top-1 or
// top-N result changes. Which memories clear the gate never changes under
// these, so off_topic wakes are the same throughout.
//
// Last, it replays deliberate recall (brain_recall with a query, Brain.search)
// with each question as the query: the matcher at max(0.2, gate - 0.15), first
// 10 by activation, plus summary-text matches at 0.9. brain_recall_deep only
// reads a memory by id, so it is not a search and is not replayed. An agent
// would word its own query; the question stands in for it.
//
//   EMBED_PROVIDER=local npx tsx scripts/eval/rank-why.ts --owner <account id> \
//     --questions sealed=sealed.json --questions rehearsal=questions.json:guardrail,off_topic \
//     [--bridge bridge.csv] [--gate 0.4] [--sweep-limit 5] \
//     [--expect-active N [--active-tolerance 0]] [--stop-if-unresolved] \
//     | psql "$LOCAL_DB_URL" -X -q -v VERBOSITY=terse

import { normalizeText } from "../../src/text.js";
import { SCORE, embedQuestions, lit, readCommon, setupSql, wideSql } from "./sweep-common.js";

const common = readCommon(process.argv.slice(2));
const { owner, sweepLimit, arg } = common;
const gate = Number(arg("gate", "0.4"));
if (!(gate > 0 && gate < 1)) throw new Error("--gate must be between 0 and 1");
const L = sweepLimit * 3;
const N = sweepLimit;
const g = gate.toFixed(4);

const simBucket = (c: string) => `case when ${c} is null then 'none' when ${c} >= 0.60 then '>= 0.60' when ${c} >= 0.50 then '0.50-0.60' ` +
  `when ${c} >= 0.45 then '0.45-0.50' when ${c} >= ${g} then '${gate.toFixed(2)}-0.45' else '< ${gate.toFixed(2)}' end`;
const rankBucket = (c: string) => `case when ${c} is null then '-' when ${c} = 1 then '1' when ${c} <= ${N} then '2-${N}' ` +
  `when ${c} <= ${L} then '${N + 1}-${L}' when ${c} <= 50 then '${L + 1}-50' else '> 50' end`;
const gapBucket = (c: string) => `case when ${c} <= 0 then '<= 0' when ${c} < 0.01 then '< 0.01' when ${c} < 0.03 then '0.01-0.03' ` +
  `when ${c} < 0.10 then '0.03-0.10' else '>= 0.10' end`;
const r3 = (c: string) => `round((${c})::numeric, 3)`;
const PARTS = ["meaning", "words", "exact", "penalty", "recency", "salience"] as const;
const LABEL: Record<string, string> = { recency: "strength/recency" };

// Deliberate recall (Brain.search): threshold max(0.2, gate - 0.15), limit 10.
const dg = Math.max(0.2, gate - 0.15).toFixed(4);
const DEEP = 10;
const EXACT = [0.75, 0.5, 0.25, 0];

const vectors = await embedQuestions(common.items);
const out = setupSql(common, vectors);
// The query exactly as search() takes it, embedded again only where trimming
// or the 500-character limit changes it.
const deepText = common.items.map(i => i.question.trim().slice(0, 500));
const changed = deepText.map((t, k) => (t !== common.items[k].question ? k : -1)).filter(k => k >= 0);
const reVec = changed.length ? await embedQuestions(changed.map(k => ({ ...common.items[k], question: deepText[k] }))) : [];
const deepVec = vectors.map((v, k) => (changed.includes(k) ? reVec[changed.indexOf(k)] : v));
const dq = common.items.map((it, k) => {
  const words = normalizeText(deepText[k]).split(" ").filter(x => x.length > 2).slice(0, 6);
  return `insert into dq values (${lit(it.id)}, ${lit(deepText[k])}, ${lit(normalizeText(deepText[k]))}, ` +
    `'[${deepVec[k].map(x => x.toFixed(7)).join(",")}]', ${words.length ? lit(`%${words.join("%")}%`) : "null"});`;
});
out.push(`
-- The live matcher without its cap, returning its activation parts, for this
-- session only.
${wideSql(true)}
-- A memory's activation from its parts, as the matcher computes it.
create function pg_temp.act(sim double precision, lex double precision, ec double precision, pen boolean)
returns double precision language sql immutable as $f$
  select (1 - (1 - ec) * (1 - (1 - (1 - greatest(0.0, least(1.0, coalesce(sim, 0.0)))) * (1 - 0.5 * lex))))
         * (case when pen then 0.8 else 1.0 end)
$f$;

create temp table w as
  select q.id, x.memory_id, x.exact, coalesce(x.exact_cover, 0.0) as ec, x.best_similarity as sim, x.lexical as lex,
         x.penalized as pen, x.activation as act, x.salience::double precision as sal,
         x.strength * power(0.5, greatest(0, extract(epoch from now() - coalesce(x.last_fired_at, x.created_at)) / 86400) / 90) as eff,
         ${SCORE} as score,
         coalesce(x.exact or x.best_similarity >= ${g}, false) as eligible
  from q cross join lateral pg_temp.match_wide('${owner}', q.emb, q.msg_norm, -1, 1000000, null, q.msg) x;

\\echo '== activation check: rows where the activation rebuilt from its parts differs (must be 0)'
select count(*) as differ from w where abs(pg_temp.act(sim, lex, ec, pen) - act) > 1e-9;
do $$ begin
  if exists (select 1 from w where abs(pg_temp.act(sim, lex, ec, pen) - act) > 1e-9) then
    raise exception 'the activation rebuilt from its parts differs from the matcher; stopping';
  end if;
end $$;

-- The two live steps: first ${L} by activation among memories that clear the
-- gate, then first ${N} of those by the sweep's score.
create temp table s1 as
  select id, memory_id, row_number() over (partition by id order by act desc, memory_id) as r1,
         row_number() over (partition by id order by score desc, memory_id) as rs
  from w where eligible;
create temp table s2 as
  select id, memory_id, r1, row_number() over (partition by id order by score desc, memory_id) as r2
  from w join s1 using (id, memory_id) where r1 <= ${L};

create temp table rr as
  select q.id, (select array_agg(memory_id order by score desc, memory_id) from (
    select x.memory_id, ${SCORE} as score
    from public.brain_match_cues('${owner}', q.emb, q.msg_norm, ${g}, ${L}, null, q.msg) x
    order by score desc, x.memory_id limit ${N}) s) as top
  from q;
create temp table sr as
  select q.id, (select array_agg(memory_id order by r2) from s2 where s2.id = q.id and r2 <= ${N}) as top from q;
\\echo '== simulation check: questions where the replayed sweep differs from the matcher (must be 0)'
select count(*) as differ from rr join sr using (id) where rr.top is distinct from sr.top;
do $$ begin
  if exists (select 1 from rr join sr using (id) where rr.top is distinct from sr.top) then
    raise exception 'the replayed sweep differs from the matcher; stopping';
  end if;
end $$;

create temp table ex as
  select q.src, q.id, q.category, q.expected, e.memory_id is not null as has_row, coalesce(e.eligible, false) as eligible,
         e.sim, e.exact, e.act, e.score, s1.r1, s1.rs, s2.r2,
         case when q.expected is null then 'unresolved'
              when e.memory_id is null then 'never woke (no cue vector or not active)'
              when not e.eligible then 'never woke (below gate)'
              when s1.r1 > ${L} then 'cut at matcher cap'
              when s2.r2 > ${N} then 'cut at re-rank'
              else 'hit' end as stage
  from q left join w e on e.id = q.id and e.memory_id = q.expected
  left join s1 on s1.id = q.id and s1.memory_id = q.expected
  left join s2 on s2.id = q.id and s2.memory_id = q.expected
  where q.category <> 'off_topic';

\\echo '== where the expected memory stops (general and guardrail)'
select category, stage, count(*) as questions from ex group by 1, 2 order by 1, 2;
\\echo '== expected memory rank among memories that clear the gate: by activation (matcher step), by score (sweep step)'
select category, ${rankBucket("r1")} as by_activation, ${rankBucket("rs")} as by_score, count(*) as questions
from ex where eligible group by 1, 2, 3 order by 1, 2, 3;

-- Every wrong memory the sweep shows above the expected one, with the score
-- gap split into parts (they add up to the gap).
create temp table pr as
  select ex.category, ex.id, ex.stage, ex.r2 as expected_rank, t.r2 as wrong_rank, t.memory_id as wrong,
         e.sim as sim_e, x.sim as sim_w, e.lex > 0 as words_e, x.lex > 0 as words_w, e.exact as exact_e, x.exact as exact_w,
         e.pen as pen_e, x.pen as pen_w,
         (pg_temp.act(x.sim, e.lex, e.ec, e.pen) - e.act) * k.k as meaning,
         (pg_temp.act(x.sim, x.lex, e.ec, e.pen) - pg_temp.act(x.sim, e.lex, e.ec, e.pen)) * k.k as words,
         (pg_temp.act(x.sim, x.lex, x.ec, e.pen) - pg_temp.act(x.sim, x.lex, e.ec, e.pen)) * k.k as exact,
         (x.act - pg_temp.act(x.sim, x.lex, x.ec, e.pen)) * k.k as penalty,
         x.act * 0.15 * (x.eff - e.eff) as recency,
         0.05 * (x.sal - e.sal) as salience,
         x.score - e.score as gap
  from ex
  join w e on e.id = ex.id and e.memory_id = ex.expected
  cross join lateral (select 0.85 + 0.15 * e.eff as k) k
  join s2 t on t.id = ex.id and t.r2 <= ${N} and t.memory_id <> ex.expected and (ex.r2 is null or t.r2 < ex.r2)
  join w x on x.id = t.id and x.memory_id = t.memory_id
  where ex.eligible;
alter table pr add column main text;
update pr set main = case when gap <= 1e-12 and stage = 'cut at matcher cap' then 'matcher cap (expected scored higher)'
  when gap <= 1e-12 then 'tie on score (id order)' else
  (select p from (values ${PARTS.map(p => `(${lit(LABEL[p] ?? p)}, ${p})`).join(", ")}) v(p, x) order by x desc, p limit 1) end;

\\echo '== parts check: pairs whose parts do not add up to the score gap (must be 0)'
select count(*) as differ from pr where abs(${PARTS.join(" + ")} - gap) > 1e-9;
do $$ begin
  if exists (select 1 from pr where abs(${PARTS.join(" + ")} - gap) > 1e-9) then
    raise exception 'the score parts do not add up to the gap; stopping';
  end if;
end $$;

\\echo '== wrong memories shown above the expected one: the largest part in each pair'
select category, case when stage = 'hit' then 'hit, ranked lower' else stage end as stage, main as largest_part,
       count(*) as pairs, count(distinct id) as questions
from pr group by 1, 2, 3 order by 1, 2, 4 desc, 3;
\\echo '== per part: pairs where it favours the wrong memory, and its sum over all pairs (positive = toward the wrong memory)'
select category, count(*) as pairs,
${PARTS.map(p => `       count(*) filter (where ${p} > 1e-9) as ${p === "recency" ? "recency" : p}_for_wrong, ${r3(`sum(${p})`)} as ${p}_sum`).join(",\n")},
       ${r3("sum(gap)")} as gap_sum
from pr group by 1 order by 1;
\\echo '== gap and similarity: wrong vs expected best cue similarity, and how far ahead the wrong memory is'
select category, ${simBucket("sim_e")} as expected_sim, ${simBucket("sim_w")} as wrong_sim, ${gapBucket("gap")} as gap, count(*) as pairs
from pr group by 1, 2, 3, 4 order by 1, 2, 3, 4;

\\echo '== misses past the gate, each wrong memory shown instead (ids only)'
select id, stage, ${rankBucket("expected_rank")} as expected_rank, wrong_rank, wrong,
       ${simBucket("sim_e")} as expected_sim, ${simBucket("sim_w")} as wrong_sim,
       words_e, words_w, exact_e, exact_w, pen_e, pen_w, main as largest_part, ${gapBucket("gap")} as gap,
${PARTS.map(p => `       ${r3(p)} as ${p}`).join(",\n")}
from pr where stage <> 'hit' order by id, wrong_rank;

\\echo '== each question (ids only)'
select ex.category, ex.id, ex.stage, ${simBucket("ex.sim")} as expected_sim, ex.exact,
       ${rankBucket("ex.r1")} as by_activation, ${rankBucket("ex.rs")} as by_score,
       (select count(*) from pr where pr.id = ex.id) as wrong_above,
       (select string_agg(main || ' ' || n, ', ' order by n desc, main) from
          (select main, count(*) as n from pr where pr.id = ex.id group by main) m) as largest_parts
from ex order by ex.category, ex.id;

-- Hits with one part of the ranking changed at a time: the exact-cue bonus
-- scaled down (its lift over meaning, e * (1 - sem), times the factor), then
-- one part switched off. Which memories clear the gate does not change, so
-- neither do off_topic wakes.
create temp table cf (variant text, ord int, cap int, id text, memory_id uuid, a double precision, s double precision);
insert into cf select 'live (exact 100%)', 0, ${L}, id, memory_id, act, score from w where eligible;
${EXACT.map((f, k) => `insert into cf select 'exact ${Math.round(f * 100)}%', ${k + 1}, ${L}, id, memory_id, a, a * (0.85 + 0.15 * eff) + 0.05 * sal
  from (select w.*, pg_temp.act(sim, lex, ${f} * ec, pen) as a from w where eligible) v;`).join("\n")}
insert into cf select 'exact 50% + salience 50%', 5, ${L}, id, memory_id, a, a * (0.85 + 0.15 * eff) + 0.025 * sal
  from (select w.*, pg_temp.act(sim, lex, 0.5 * ec, pen) as a from w where eligible) v;
insert into cf select 'exact 50% + salience 0%', 6, ${L}, id, memory_id, a, a * (0.85 + 0.15 * eff)
  from (select w.*, pg_temp.act(sim, lex, 0.5 * ec, pen) as a from w where eligible) v;
insert into cf select 'exact 50% + no identifier penalty', 7, ${L}, id, memory_id, a, a * (0.85 + 0.15 * eff) + 0.05 * sal
  from (select w.*, pg_temp.act(sim, lex, 0.5 * ec, false) as a from w where eligible) v;
insert into cf select 'activation only', 11, ${L}, id, memory_id, act, act from w where eligible;
insert into cf select 'salience 50%', 12, ${L}, id, memory_id, act, act * (0.85 + 0.15 * eff) + 0.025 * sal from w where eligible;
insert into cf select 'no salience (0%)', 13, ${L}, id, memory_id, act, act * (0.85 + 0.15 * eff) from w where eligible;
insert into cf select 'no strength/recency', 14, ${L}, id, memory_id, act, act + 0.05 * sal from w where eligible;
insert into cf select 'no identifier penalty', 15, ${L}, id, memory_id, a, a * (0.85 + 0.15 * eff) + 0.05 * sal
  from (select w.*, pg_temp.act(sim, lex, ec, false) as a from w where eligible) v;
insert into cf select 'no word weighting', 16, ${L}, id, memory_id, a, a * (0.85 + 0.15 * eff) + 0.05 * sal
  from (select w.*, pg_temp.act(sim, 0.0, ec, pen) as a from w where eligible) v;
insert into cf select 'no matcher cap', 17, 1000000, id, memory_id, act, score from w where eligible;
create temp table cfr as
  select variant, ord, id, memory_id, r2 from (
    select c.*, row_number() over (partition by variant, id order by s desc, memory_id) as r2 from (
      select c.*, row_number() over (partition by variant, id order by a desc, memory_id) as r1 from cf c) c
    where r1 <= cap) c;
-- Per variant and question: the expected memory's final rank (null: not shown
-- in any position), and for off_topic whether anything woke.
create temp table cfq as
  select v.variant, v.ord, q.src, q.id, q.category,
         (select min(r.r2) from cfr r where r.variant = v.variant and r.id = q.id and r.memory_id = q.expected) as rank,
         exists (select 1 from cfr r where r.variant = v.variant and r.id = q.id) as woke
  from (select distinct variant, ord from cf) v cross join q;
\\echo '== live check: the live variant agrees with the replayed sweep (must be 0)'
select count(*) as differ from cfq c join ex using (id) where c.ord = 0 and coalesce(c.rank <= ${N}, false) <> (ex.stage = 'hit');
\\echo '== exact-cue rows among memories that clear the gate (the rows the exact variants change)'
select q.category, count(*) filter (where w.exact) as exact_rows, count(distinct w.id) filter (where w.exact) as questions_with_one
from w join q using (id) where w.eligible group by 1 order by 1;
\\echo '== hits per variant (measurement only; top 1 and top ${N}: expected memory at rank 1 / in the first ${N}; off_topic: woke anything)'
select variant,
       count(*) filter (where category = 'general' and rank = 1) || '/' || count(*) filter (where category = 'general') as general_top1,
       count(*) filter (where category = 'general' and rank <= ${N}) || '/' || count(*) filter (where category = 'general') as general_top${N},
       count(*) filter (where category = 'guardrail' and rank = 1) || '/' || count(*) filter (where category = 'guardrail') as guardrail_top1,
       count(*) filter (where category = 'guardrail' and rank <= ${N}) || '/' || count(*) filter (where category = 'guardrail') as guardrail_top${N},
       count(*) filter (where category = 'off_topic' and woke) || '/' || count(*) filter (where category = 'off_topic') as off_topic_woke
from cfq group by variant, ord order by ord;
\\echo '== the same, by file'
select variant, src,
       count(*) filter (where category = 'general' and rank = 1) as general_top1,
       count(*) filter (where category = 'general' and rank <= ${N}) as general_top${N},
       count(*) filter (where category = 'guardrail' and rank = 1) as guardrail_top1,
       count(*) filter (where category = 'guardrail' and rank <= ${N}) as guardrail_top${N}
from cfq group by variant, ord, src order by ord, src;
\\echo '== each question whose top-1 or top-${N} result changes against live (ids only)'
select c.variant, c.category, c.id, ${rankBucket("l.rank")} as live_rank, ${rankBucket("c.rank")} as new_rank,
       case when (c.rank <= ${N}) is distinct from (l.rank <= ${N}) then case when c.rank <= ${N} then 'gains top ${N}' else 'loses top ${N}' end
            when c.rank = 1 then 'gains top 1' else 'loses top 1' end as change
from cfq c join cfq l on l.id = c.id and l.ord = 0
where c.ord <> 0 and c.category <> 'off_topic'
  and ((coalesce(c.rank, 999) <= ${N}) <> (coalesce(l.rank, 999) <= ${N}) or (c.rank = 1) is distinct from (l.rank = 1))
  and (coalesce(c.rank, 999) <= ${N} or coalesce(l.rank, 999) <= ${N})
order by c.ord, c.category, c.id;

\\echo '== exact 50% combined (salience 50%, salience 0%, no identifier penalty): each question whose top-1 or top-${N} result differs from exact 50% alone (ids only)'
select c.variant, c.category, c.id, ${rankBucket("l.rank")} as exact50_rank, ${rankBucket("c.rank")} as combo_rank,
       case when (coalesce(c.rank, 999) <= ${N}) <> (coalesce(l.rank, 999) <= ${N}) then case when c.rank <= ${N} then 'gains top ${N}' else 'loses top ${N}' end
            when c.rank = 1 then 'gains top 1' else 'loses top 1' end as change
from cfq c join cfq l on l.id = c.id and l.ord = 2
where c.ord in (5, 6, 7) and c.category <> 'off_topic'
  and ((coalesce(c.rank, 999) <= ${N}) <> (coalesce(l.rank, 999) <= ${N}) or (c.rank = 1) is distinct from (l.rank = 1))
  and (coalesce(c.rank, 999) <= ${N} or coalesce(l.rank, 999) <= ${N})
order by c.ord, c.category, c.id;

-- The exact-cue cases: guardrail and general hits where an exact-cue lift was
-- the largest part putting a wrong memory above the expected one, and live
-- hits whose expected memory itself has an exact cue (where turning the bonus
-- down could cost a hit).
create temp table xc as
  select distinct ex.category, ex.id, 'hit, wrong memory above it led by exact' as kind from pr join ex using (id)
  where pr.stage = 'hit' and pr.main = 'exact'
  union
  select ex.category, ex.id, 'hit, expected has an exact cue' from ex where ex.stage = 'hit' and ex.exact;
\\echo '== exact-cue cases: top 1 and top ${N} per exact level, and exact 50% combined'
select xc.category, xc.kind, count(distinct xc.id) as questions,
${[0, ...EXACT.map((_, k) => k + 1)].map(o => `       count(*) filter (where c.ord = ${o} and c.rank = 1) || ' / ' || count(*) filter (where c.ord = ${o} and c.rank <= ${N}) as ${o === 0 ? "exact100" : "exact" + Math.round(EXACT[o - 1] * 100)}_top1_top${N}`).join(",\n")},
       count(*) filter (where c.ord = 5 and c.rank = 1) || ' / ' || count(*) filter (where c.ord = 5 and c.rank <= ${N}) as exact50_sal50_top1_top${N},
       count(*) filter (where c.ord = 6 and c.rank = 1) || ' / ' || count(*) filter (where c.ord = 6 and c.rank <= ${N}) as exact50_sal0_top1_top${N},
       count(*) filter (where c.ord = 7 and c.rank = 1) || ' / ' || count(*) filter (where c.ord = 7 and c.rank <= ${N}) as exact50_nopen_top1_top${N}
from xc join cfq c on c.id = xc.id and c.ord between 0 and 7
group by 1, 2 order by 1, 2;

-- Deliberate recall: brain_recall with a query (Brain.search), replayed with
-- each question as the query. The matcher at the lower recall threshold
-- (${dg}), first ${DEEP} by activation, with no re-rank by the sweep score;
-- then active memories whose summary holds the query's first 6 words of 3+
-- letters in order (score 0.9, added when not already found); the first ${DEEP}
-- by score, ties kept in that order.
create temp table dq (id text primary key, msg text, msg_norm text, emb extensions.vector(384), pattern text);
${dq.join("\n")}
create temp table dr as
  select dq.id, x.memory_id, x.activation as s, 'cue' as via,
         row_number() over (partition by dq.id order by x.activation desc, x.memory_id) as ord
  from dq cross join lateral public.brain_match_cues('${owner}', dq.emb, dq.msg_norm, ${dg}, ${DEEP}, null, dq.msg) x;
create temp table dsum as
  select dq.id, m.id as memory_id from dq join memories m on m.owner_id = '${owner}' and m.status = 'active'
  where dq.pattern is not null and m.summary_norm ilike dq.pattern;
insert into dr select s.id, s.memory_id, 0.9, 'summary', 1000 + row_number() over (partition by s.id order by s.memory_id)
  from dsum s where not exists (select 1 from dr where dr.id = s.id and dr.memory_id = s.memory_id);
create temp table drr as
  select id, memory_id, via, row_number() over (partition by id order by s desc, ord) as rank from dr;
-- How far down a longer list the expected memory would be: rank by activation
-- among every memory that clears the recall threshold or has an exact cue.
create temp table dfar as
  select id, memory_id, row_number() over (partition by id order by act desc, memory_id) as rank
  from w where exact or sim >= ${dg};
create temp table dx as
  select ex.category, ex.id, ex.stage,
         (select min(rank) from drr where drr.id = ex.id and drr.memory_id = ex.expected and drr.rank <= ${DEEP}) as deep_rank,
         (select min(via) from drr where drr.id = ex.id and drr.memory_id = ex.expected and drr.rank <= ${DEEP}) as via,
         (select rank from dfar where dfar.id = ex.id and dfar.memory_id = ex.expected) as longer_rank,
         (select count(*) from dsum where dsum.id = ex.id) as summary_matches,
         ex.sim
  from ex;
\\echo '== deliberate recall with the question as query: where the expected memory lands (top ${DEEP})'
select category, case when stage = 'hit' then 'sweep hit' else 'sweep miss' end as sweep,
       count(*) as questions,
       count(*) filter (where deep_rank = 1) as top1,
       count(*) filter (where deep_rank <= ${N}) as top${N},
       count(*) filter (where deep_rank <= ${DEEP}) as top${DEEP},
       count(*) filter (where deep_rank is null) as not_found
from dx group by 1, 2 order by 1, 2;
\\echo '== off_topic: questions where deliberate recall returns anything'
select count(*) filter (where exists (select 1 from drr where drr.id = q.id and drr.rank <= ${DEEP})) || '/' || count(*) as returns_something
from q where category = 'off_topic';
\\echo '== the sweep misses in deliberate recall (ids only; longer_rank: by activation among all that clear ${dg})'
select category, id, stage, ${simBucket("sim")} as expected_sim, coalesce(deep_rank::text, 'not in top ${DEEP}') as deep_rank, via,
       ${rankBucket("longer_rank")} as longer_rank, summary_matches
from dx where stage <> 'hit' order by category, id;
\\echo '== summary-text matches over ${DEEP} (the app reads ${DEEP} of them in no set order, so those ranks are not exact)'
select count(*) as questions from (select id from dsum group by id having count(*) > ${DEEP}) s;
rollback;`);
process.stdout.write(out.join("\n") + "\n");
