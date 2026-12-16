// Measures the wake gate (the matcher's similarity threshold) without changing
// it. LOCAL COPIES ONLY.
//
// Prints a SQL script to stdout; pipe it into psql on a local database that
// holds a copy of the account (see fresh-copy.sh). It changes nothing: it runs
// in one transaction that is rolled back, and the uncapped matcher it reads
// with lives only in that session. It prints counts, buckets and question ids,
// never memory or question text.
//
// For each threshold swept (default 0.40, 0.35, 0.30, 0.25) it runs the live
// sweep (words, penalty on: brain_match_cues, top N by the sweep's score) and
// counts hits per category: general and guardrail questions whose expected
// memory is in the top N, and off_topic questions that woke anything. It adds
// one band rule, simulated: below the gate a memory may wake only inside the
// band (default 0.30-0.40) and only if its cues share a rare word with the
// question (the matcher's lexical score above 0). The simulation is checked
// against the real matcher at every swept threshold first.
//
// It then reports, per question, the expected memory's best cue similarity
// and the best similarity of any other memory, in buckets; and, inside the
// band, how many expected and wrong memories share a rare word.
//
// A lower threshold passes only if off_topic questions that woke anything stay
// at or under --off-topic-max (default 4) and guardrail hits are no fewer than
// at the gate. The verdict is printed; nothing is changed.
//
//   EMBED_PROVIDER=local npx tsx scripts/eval/gate-sweep.ts --owner <account id> \
//     --questions sealed=sealed.json --questions rehearsal=questions.json:guardrail,off_topic \
//     [--bridge bridge.csv] [--gate 0.4] [--thresholds 0.40,0.35,0.30,0.25] [--band 0.30,0.40] \
//     [--sweep-limit 5] [--off-topic-max 4] [--expect-active N [--active-tolerance 0]] [--stop-if-unresolved] \
//     | psql "$LOCAL_DB_URL" -X -q -v VERBOSITY=terse
//
// Expected ids resolve as: the same id in the copy (a live id, since the fresh
// copy keeps live ids); the copy's migration_map row for the question's xv id;
// then, with --bridge (the ids-only export of the live migration_map), the xv
// id's live memory id. --stop-if-unresolved stops after printing how ids
// resolved when any is unresolved or the bridge gives one question more than
// one memory.

import { readFileSync } from "node:fs";
import { createEmbedder } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";
import { parseBridge } from "./bridge.js";
import { bridgeRowsForXv, bucketEdges, parseBand, parseQuestionSpec, parseThresholds, selectItems, type EvalItem } from "./gate.js";

const argv = process.argv.slice(2);
const arg = (name: string, fallback?: string) => {
  const i = argv.indexOf(`--${name}`);
  const v = i >= 0 ? argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
};
const all = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] !== undefined ? [argv[i + 1]] : []));

const owner = arg("owner");
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner)) throw new Error("--owner must be an account id");
const gate = Number(arg("gate", "0.4"));
if (!(gate > 0 && gate < 1)) throw new Error("--gate must be between 0 and 1");
const thresholds = parseThresholds(arg("thresholds", "0.40,0.35,0.30,0.25"), gate);
const band = parseBand(arg("band", "0.30,0.40"));
const sweepLimit = Number(arg("sweep-limit", "5"));
if (!Number.isInteger(sweepLimit) || sweepLimit < 1 || sweepLimit > 16) throw new Error("--sweep-limit must be a whole number from 1 to 16");
const offTopicMax = Number(arg("off-topic-max", "4"));
if (!(Number.isInteger(offTopicMax) && offTopicMax >= 0)) throw new Error("--off-topic-max must be a whole number");
const expectActive = argv.includes("--expect-active") ? Number(arg("expect-active")) : null;
const activeTolerance = Number(arg("active-tolerance", "0"));
if (expectActive !== null && !(Number.isInteger(expectActive) && expectActive > 0)) throw new Error("--expect-active must be a whole number");
if (!(Number.isInteger(activeTolerance) && activeTolerance >= 0)) throw new Error("--active-tolerance must be a whole number");
const stopIfUnresolved = argv.includes("--stop-if-unresolved");
const provider = (process.env.EMBED_PROVIDER ?? "local") as "local" | "hash";
if (provider !== "local" && provider !== "hash") throw new Error("EMBED_PROVIDER must be local (or hash for a dry run)");

const specs = all("questions").map(parseQuestionSpec);
if (!specs.length) throw new Error("--questions is required");
if (new Set(specs.map(s => s.label)).size !== specs.length) throw new Error("--questions labels must differ");
const items: EvalItem[] = specs.flatMap(s => selectItems(JSON.parse(readFileSync(s.path, "utf8")).items, s));
if (!items.length) throw new Error("no questions selected");
if (new Set(items.map(i => i.id)).size !== items.length) throw new Error("question ids repeat within a file");
const bridgeFile = argv.includes("--bridge") ? arg("bridge") : null;
const xb = bridgeFile ? bridgeRowsForXv(items, parseBridge(readFileSync(bridgeFile, "utf8"), bridgeFile)) : [];

const lit = (s: string | null | undefined) => (s == null ? "null" : `'${String(s).replace(/'/g, "''")}'`);
const num = (x: number) => x.toFixed(4);
const f2 = (x: number) => x.toFixed(2);
const edges = bucketEdges(thresholds);
const lowest = thresholds[thresholds.length - 1];
const bucket = (col: string) => `case when ${col} is null then 'none' ` +
  edges.map(e => `when ${col} >= ${num(e.edge)} then '${e.label}' `).join("") + `else '< ${f2(lowest)}' end`;
const SCORE = `x.activation * (0.85 + 0.15 * x.strength * power(0.5, greatest(0, extract(epoch from now() - coalesce(x.last_fired_at, x.created_at)) / 86400) / 90)) + 0.05 * x.salience`;
const L = sweepLimit * 3;
const rules = [...thresholds.map(t => ({ name: `>= ${f2(t)}`, t })),
  { name: `band ${f2(band.lo)}-${f2(band.hi)} + rare word`, t: null as number | null }];
const vectors = await createEmbedder(provider).embedMany(items.map(i => i.question));

const out: string[] = [];
out.push(`\\set ON_ERROR_STOP on`, `begin;`, `set local search_path = public, extensions;`);
if (expectActive !== null) out.push(`
-- Stop point: the copy must hold the number of active memories expected.
do $$ declare n bigint; begin
  select count(*) into n from memories where owner_id = '${owner}' and status = 'active';
  if abs(n - ${expectActive}) > ${activeTolerance} then
    raise exception 'active memories: %, expected ${expectActive} +/- ${activeTolerance}; stopping', n;
  end if;
end $$;`);
out.push(
  `create temp table q (src text, id text primary key, category text, msg text, msg_norm text, emb extensions.vector(384), expected uuid, xv_id text, live uuid, how text);`,
  `create temp table xb (source text, memory uuid);`);
items.forEach((it, k) => out.push(`insert into q values (${lit(it.id.split(":")[0])}, ${lit(it.id)}, ${lit(it.category)}, ${lit(it.question)}, ${lit(normalizeText(it.question))}, ` +
  `'[${vectors[k].map(x => x.toFixed(7)).join(",")}]', null, ${lit(it.expected?.xv_memory_id ?? null)}, ${lit(it.expected?.smb_memory_id?.toLowerCase() ?? null)}::uuid, null);`));
xb.forEach(b => out.push(`insert into xb values (${lit(b.source_id)}, ${lit(b.memory_id)}::uuid);`));
out.push(`
-- Resolve each expected id to a memory in this copy.
update q set expected = q.live, how = 'same id' where category <> 'off_topic'
  and exists (select 1 from memories m where m.id = q.live and m.owner_id = '${owner}');
update q set expected = (select min(mm.memory_id::text)::uuid from migration_map mm
    where mm.owner_id = '${owner}' and mm.source_id = q.xv_id and mm.memory_id is not null), how = 'xv id (copy map)'
  where category <> 'off_topic' and how is null and exists (select 1 from migration_map mm
    where mm.owner_id = '${owner}' and mm.source_id = q.xv_id and mm.memory_id is not null);
create temp table via_xb as
  select q.id, count(distinct xb.memory) as n, min(xb.memory::text)::uuid as memory_id
  from q join xb on xb.source = q.xv_id
  join memories e on e.id = xb.memory and e.owner_id = '${owner}'
  where q.category <> 'off_topic' and q.how is null
  group by q.id;
update q set expected = v.memory_id, how = case when v.n > 1 then 'xv id via bridge (ambiguous)' else 'xv id via bridge' end
  from via_xb v where v.id = q.id;
update q set how = 'unresolved' where category <> 'off_topic' and how is null;
\\echo '== how expected ids resolved (counts)'
select src, category, coalesce(how, 'none needed') as how, count(*) as questions from q group by 1, 2, 3 order by 1, 2, 3;
${stopIfUnresolved ? `do $$ declare n bigint; begin
  select count(*) into n from q where category <> 'off_topic' and (expected is null or how like '%ambiguous%');
  if n > 0 then raise exception 'unresolved or ambiguous expected ids: %; stopping', n; end if;
end $$;` : ""}

-- The live matcher without its 50-row cap, for this session only, so every
-- candidate's row can be read. A memory's activation does not depend on which
-- others are candidates, and the matcher orders by activation, so any
-- threshold's result is the rows above it, first ${L} by activation.
do $$ declare d text; begin
  d := pg_get_functiondef('public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text)'::regprocedure);
  if position('limit greatest(1, least(p_limit, 50))' in d) = 0 then
    raise exception 'expected the 50-row cap in brain_match_cues';
  end if;
  d := replace(replace(d, 'limit greatest(1, least(p_limit, 50))', 'limit greatest(1, p_limit)'),
               'FUNCTION public.brain_match_cues(', 'FUNCTION pg_temp.match_wide(');
  execute d;
end $$;
create temp table w as
  select q.id, x.memory_id, x.exact, x.best_similarity, x.lexical, x.activation, ${SCORE} as score
  from q cross join lateral pg_temp.match_wide('${owner}', q.emb, q.msg_norm, -1, 1000000, null, q.msg) x;

-- Each rule's top ${sweepLimit}: real = the live matcher at that threshold; sim = the same from w.
create temp table rr (rule text, ord int, id text, top uuid[]);
create temp table sr (rule text, ord int, id text, top uuid[]);`);
rules.forEach((r, k) => {
  if (r.t !== null) out.push(
    `insert into rr select ${lit(r.name)}, ${k}, q.id, (select array_agg(memory_id order by score desc, memory_id) from (
  select x.memory_id, ${SCORE} as score from public.brain_match_cues('${owner}', q.emb, q.msg_norm, ${num(r.t)}, ${L}, null, q.msg) x) s) from q;`);
  const pass = r.t !== null ? `(w.exact or w.best_similarity >= ${num(r.t)})`
    : `(w.exact or w.best_similarity >= ${num(band.hi)} or (w.best_similarity >= ${num(band.lo)} and w.lexical > 0))`;
  out.push(`insert into sr select ${lit(r.name)}, ${k}, q.id, (select array_agg(memory_id order by score desc, memory_id) from (
  select w.memory_id, w.score from w where w.id = q.id and ${pass} order by w.activation desc, w.memory_id limit ${L}) s) from q;`);
});
out.push(`
\\echo '== simulation check: questions where the simulated sweep differs from the matcher (must be 0)'
select count(*) as differ from rr join sr using (rule, id) where rr.top is distinct from sr.top;
do $$ begin
  if exists (select 1 from rr join sr using (rule, id) where rr.top is distinct from sr.top) then
    raise exception 'the simulated sweep differs from the matcher; stopping';
  end if;
end $$;

create temp table res as
  select rule, ord, id, top[1:${sweepLimit}] as top from rr
  union all select rule, ord, id, top[1:${sweepLimit}] from sr where rule = ${lit(rules[rules.length - 1].name)};
create temp view hv as
  select res.rule, res.ord, q.src, q.id, q.category,
         case when q.category = 'off_topic' then coalesce(cardinality(res.top), 0) > 0
              else q.expected = any (coalesce(res.top, '{}')) end as hit
  from res join q using (id);
create temp view tally as
  select rule, ord,
         count(*) filter (where category = 'general' and hit) as general, count(*) filter (where category = 'general') as general_n,
         count(*) filter (where category = 'guardrail' and hit) as guardrail, count(*) filter (where category = 'guardrail') as guardrail_n,
         count(*) filter (where category = 'off_topic' and hit) as off_topic, count(*) filter (where category = 'off_topic') as off_topic_n
  from hv group by rule, ord;

\\echo '== gate sweep: hits per rule (general/guardrail: expected memory in the top ${sweepLimit}; off_topic: questions that woke anything)'
select rule, general || '/' || general_n as general, guardrail || '/' || guardrail_n as guardrail, off_topic || '/' || off_topic_n as off_topic
from tally order by ord;
\\echo '== gate sweep by file'
select rule, src, count(*) filter (where category = 'general' and hit) || '/' || count(*) filter (where category = 'general') as general,
       count(*) filter (where category = 'guardrail' and hit) || '/' || count(*) filter (where category = 'guardrail') as guardrail,
       count(*) filter (where category = 'off_topic' and hit) || '/' || count(*) filter (where category = 'off_topic') as off_topic
from hv group by rule, ord, src order by ord, src;
\\echo '== verdict against the gate (${f2(gate)}): lower only if off_topic woke <= ${offTopicMax} and guardrail hits hold'
select t.rule, t.general - g.general as general_change, t.guardrail - g.guardrail as guardrail_change, t.off_topic as off_topic_woke,
       case when t.ord = g.ord then 'gate'
            when t.off_topic <= ${offTopicMax} and t.guardrail >= g.guardrail then 'passes'
            else 'fails: ' || concat_ws(', ', case when t.off_topic > ${offTopicMax} then 'off_topic' end,
                                              case when t.guardrail < g.guardrail then 'guardrail' end) end as verdict
from tally t cross join (select * from tally where rule = ${lit(`>= ${f2(gate)}`)}) g order by t.ord;

-- Expected memory against the best other memory, by best cue similarity.
create temp table sim as
  select q.src, q.id, q.category,
         (select w.best_similarity from w where w.id = q.id and w.memory_id = q.expected) as expected_sim,
         (select coalesce(bool_or(w.exact), false) from w where w.id = q.id and w.memory_id = q.expected) as expected_exact,
         (select max(w.best_similarity) from w where w.id = q.id and w.memory_id is distinct from q.expected) as wrong_sim
  from q;
\\echo '== expected vs best wrong similarity (general and guardrail)'
select category, ${bucket("expected_sim")} as expected, ${bucket("wrong_sim")} as best_wrong, count(*) as questions,
       count(*) filter (where expected_sim > wrong_sim) as expected_higher
from sim where category <> 'off_topic' group by 1, 2, 3 order by 1, 2, 3;
\\echo '== off_topic: best similarity of any memory'
select ${bucket("wrong_sim")} as best_any, count(*) as questions from sim where category = 'off_topic' group by 1 order by 1;

-- Inside the band, without an exact cue: who shares a rare word (lexical > 0).
create temp table bandw as
  select q.category, q.id, coalesce(w.memory_id = q.expected, false) as is_expected, w.lexical > 0 as shares
  from w join q using (id)
  where not w.exact and w.best_similarity >= ${num(band.lo)} and w.best_similarity < ${num(band.hi)};
\\echo '== band ${f2(band.lo)}-${f2(band.hi)} (no exact cue): rare-word sharing'
select q.category,
       count(distinct b.id) filter (where b.is_expected) as expected_in_band,
       count(distinct b.id) filter (where b.is_expected and b.shares) as expected_sharing,
       count(distinct b.id) filter (where not b.is_expected) as questions_with_wrong_in_band,
       count(distinct b.id) filter (where not b.is_expected and b.shares) as questions_with_wrong_sharing,
       count(*) filter (where not b.is_expected) as wrong_in_band,
       count(*) filter (where not b.is_expected and b.shares) as wrong_sharing
from q left join bandw b on b.id = q.id group by q.category order by q.category;

\\echo '== each question (ids only); hits in rule order: ${rules.map(r => r.name).join(" | ")}'
select s.category, s.id, ${bucket("s.expected_sim")} as expected, s.expected_exact as exact, ${bucket("s.wrong_sim")} as best_wrong,
       (select string_agg(case when h.hit then 'y' else 'n' end, ' ' order by h.ord) from hv h where h.id = s.id) as hits
from sim s order by s.category, s.id;
rollback;`);
process.stdout.write(out.join("\n") + "\n");
