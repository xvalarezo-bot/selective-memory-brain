// Paired recall check for word weighting: meaning only, words with the x0.8
// identifier penalty, and words without it. LOCAL COPIES ONLY.
//
// Prints a SQL script to stdout; pipe it into psql on a local database that
// holds an imported copy of the account. It changes nothing: it runs in one
// transaction that is rolled back, and the penalty-off matcher lives only in
// that session. It prints counts and question ids, never memory or question
// text.
//
// It ends with a miss diagnosis for the live sweep (words, penalty on): for
// each general or guardrail question it missed, the question id and category,
// where the expected memory stood (ranked just below the top N among the
// candidates the sweep scores, woke but further down, or never woke), its
// activation and its best cue similarity in buckets against the threshold,
// and how many of the question's rare terms its cues share. Counts, ids and
// buckets only.
//
//   EMBED_PROVIDER=local npx tsx scripts/eval/word-penalty.ts \
//     --questions questions.json --owner <account id> [--threshold 0.4] [--sweep-limit 5] \
//     [--expect-active 922 [--active-tolerance 5]] \
//     | psql "$LOCAL_DB_URL" -X -q
//
// --expect-active stops the run, before anything else, when the account's
// active memory count is not within the tolerance of the number given.
//
// Expected ids. A question names its expected memory by smb_memory_id (a live
// id) and/or xv_memory_id (the old brain's id). The local copy gets new ids on
// import, so each expected id is resolved in this order: the same id in the
// copy; the copy's migration_map row for xv_memory_id; then, with
// --bridge <file>, the live id's source id from the bridge (ids only, made from
// the live migration_map; see bridge.ts) and the copy's migration_map row for
// that source id. --stop-if-unresolved stops the run after printing how the ids
// resolved when any is left unresolved, or when the bridge leads one question
// to more than one memory in the copy (ambiguous).
//
// --coverage-only reads the questions and the bridge and prints how many
// expected ids the bridge covers, then exits. It needs no database, no model
// and no --owner.
//
// questions.json: { items: [{ id, category: general|guardrail|off_topic, question,
//   expected?: { smb_memory_id?, xv_memory_id? } }] }
import { readFileSync } from "node:fs";
import { createEmbedder } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";
import { bridgeRowsFor, coverage, parseBridge, type BridgeRow } from "./bridge.js";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
};
const coverageOnly = process.argv.includes("--coverage-only");
const stopIfUnresolved = process.argv.includes("--stop-if-unresolved");
const bridgeFile = process.argv.includes("--bridge") ? arg("bridge") : null;
const threshold = Number(arg("threshold", "0.4"));
const sweepLimit = Number(arg("sweep-limit", "5"));
if (!(threshold > 0 && threshold < 1)) throw new Error("--threshold must be between 0 and 1");
if (!Number.isInteger(sweepLimit) || sweepLimit < 1 || sweepLimit > 16) throw new Error("--sweep-limit must be a whole number from 1 to 16");
const expectActive = process.argv.includes("--expect-active") ? Number(arg("expect-active")) : null;
const activeTolerance = Number(arg("active-tolerance", "5"));
if (expectActive !== null && !(Number.isInteger(expectActive) && expectActive > 0)) throw new Error("--expect-active must be a whole number");
if (!(Number.isInteger(activeTolerance) && activeTolerance >= 0)) throw new Error("--active-tolerance must be a whole number");
const provider = (process.env.EMBED_PROVIDER ?? "local") as "local" | "hash";
if (provider !== "local" && provider !== "hash") throw new Error("EMBED_PROVIDER must be local (or hash for a dry run)");

interface Item { id: string; category: string; question: string; expected?: { smb_memory_id?: string | null; xv_memory_id?: string | null } | null }
const items = (JSON.parse(readFileSync(arg("questions"), "utf8")).items ?? []) as Item[];
if (!items.length) throw new Error("no questions");
const bridge: BridgeRow[] = bridgeFile ? parseBridge(readFileSync(bridgeFile, "utf8"), bridgeFile) : [];

if (coverageOnly) {
  // Counts only, no ids or text.
  const c = coverage(items, bridge);
  for (const [k, v] of Object.entries(c)) process.stdout.write(`${k}: ${v}\n`);
  process.exit(0);
}
const owner = arg("owner");
if (!/^[0-9a-f-]{36}$/i.test(owner)) throw new Error("--owner must be an account id");

// A score in buckets against the threshold: at or above it, then three steps
// below it, then the rest. Null means the memory has no embedded cue.
const bucket = (col: string) => {
  const t = threshold, f = (x: number) => Math.max(0, x).toFixed(2);
  return `case when ${col} is null then 'none' when ${col} >= ${t} then '>= ${f(t)}' ` +
    `when ${col} >= ${t - 0.05} then '${f(t - 0.05)}-${f(t)}' when ${col} >= ${t - 0.1} then '${f(t - 0.1)}-${f(t - 0.05)}' ` +
    `when ${col} >= ${t - 0.2} then '${f(t - 0.2)}-${f(t - 0.1)}' else '< ${f(t - 0.2)}' end`;
};
const lit = (s: string | null | undefined) => (s == null ? "null" : `'${String(s).replace(/'/g, "''")}'`);
const vectors = await createEmbedder(provider).embedMany(items.map(i => i.question));

const out: string[] = [];
out.push(`\\set ON_ERROR_STOP on`, `begin;`, `set local search_path = public, extensions;`);
if (expectActive !== null) out.push(`
-- Stop point: the copy must hold about the number of active memories expected.
do $$ declare n bigint; begin
  select count(*) into n from memories where owner_id = '${owner}' and status = 'active';
  if abs(n - ${expectActive}) > ${activeTolerance} then
    raise exception 'active memories: %, expected ${expectActive} +/- ${activeTolerance}; stopping', n;
  end if;
end $$;`);
out.push(
  `create temp table q (id text primary key, category text, msg text, msg_norm text, emb extensions.vector(384), expected uuid, xv_id text, live uuid, how text);`,
  `create temp table bridge (live uuid, xv text);`);
items.forEach((it, k) => out.push(`insert into q values (${lit(it.id)}, ${lit(it.category)}, ${lit(it.question)}, ${lit(normalizeText(it.question))}, ` +
  `'[${vectors[k].map(x => x.toFixed(7)).join(",")}]', null, ${lit(it.expected?.xv_memory_id ?? null)}, ${lit(it.expected?.smb_memory_id ?? null)}::uuid, null);`));
bridgeRowsFor(items, bridge).forEach(b => out.push(`insert into bridge values (${lit(b.memory_id)}::uuid, ${lit(b.source_id)});`));
out.push(`
-- Resolve each expected id to a memory in this copy: the same id, then the
-- copy's migration_map row for the question's xv id, then the bridge (live id
-- -> source id) and the copy's migration_map row for that source id.
update q set expected = q.live, how = 'same id' where category <> 'off_topic'
  and exists (select 1 from memories m where m.id = q.live and m.owner_id = '${owner}');
update q set expected = (select min(mm.memory_id::text)::uuid from migration_map mm
    where mm.owner_id = '${owner}' and mm.source_id = q.xv_id and mm.memory_id is not null), how = 'xv id'
  where category <> 'off_topic' and how is null and exists (select 1 from migration_map mm
    where mm.owner_id = '${owner}' and mm.source_id = q.xv_id and mm.memory_id is not null);
create temp table via_bridge as
  select q.id, count(distinct mm.memory_id) as n, min(mm.memory_id::text)::uuid as memory_id
  from q join bridge b on b.live = q.live
  join migration_map mm on mm.owner_id = '${owner}' and mm.source_id = b.xv and mm.memory_id is not null
  where q.category <> 'off_topic' and q.how is null
  group by q.id;
update q set expected = vb.memory_id, how = case when vb.n > 1 then 'bridge (ambiguous)' else 'bridge' end
  from via_bridge vb where vb.id = q.id;
update q set how = case
    when q.live is null and q.xv_id is null then 'unresolved: no expected id'
    when exists (select 1 from bridge b where b.live = q.live) then 'unresolved: source id not in this copy'
    when q.live is not null and ${bridgeFile ? "true" : "false"} then 'unresolved: live id not in the bridge'
    else 'unresolved' end
  where category <> 'off_topic' and how is null;

\\echo '== how expected ids resolved (counts)'
select coalesce(how, 'off_topic (none needed)') as how, count(*) as questions from q group by 1 order by 1;
${stopIfUnresolved ? `do $$ declare n bigint; begin
  select count(*) into n from q where category <> 'off_topic' and (expected is null or how = 'bridge (ambiguous)');
  if n > 0 then raise exception 'unresolved or ambiguous expected ids: %; stopping', n; end if;
end $$;` : ""}

-- The live matcher with the identifier penalty switched off, for this session only.
do $$ declare d text; begin
  d := pg_get_functiondef('public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text)'::regprocedure);
  if (length(d) - length(replace(d, 'else 0.8 end', ''))) / length('else 0.8 end') <> 1 then
    raise exception 'expected exactly one x0.8 identifier penalty in brain_match_cues';
  end if;
  d := replace(replace(d, 'else 0.8 end', 'else 1.0 end'), 'FUNCTION public.brain_match_cues(', 'FUNCTION pg_temp.match_no_penalty(');
  execute d;
end $$;

-- The sweep's own ranking (src/brain.ts): matcher rows, scored with strength and importance, top N.
create temp table r (variant text, id text, top uuid[]);
insert into r select 'meaning', q.id, (select array_agg(memory_id order by score desc, memory_id) from (
  select x.memory_id, x.activation * (0.85 + 0.15 * x.strength * power(0.5, greatest(0, extract(epoch from now() - coalesce(x.last_fired_at, x.created_at)) / 86400) / 90)) + 0.05 * x.salience as score
  from public.brain_match_cues('${owner}', q.emb, q.msg_norm, ${threshold}, ${sweepLimit * 3}, null, null) x) s) from q;
insert into r select 'words', q.id, (select array_agg(memory_id order by score desc, memory_id) from (
  select x.memory_id, x.activation * (0.85 + 0.15 * x.strength * power(0.5, greatest(0, extract(epoch from now() - coalesce(x.last_fired_at, x.created_at)) / 86400) / 90)) + 0.05 * x.salience as score
  from public.brain_match_cues('${owner}', q.emb, q.msg_norm, ${threshold}, ${sweepLimit * 3}, null, q.msg) x) s) from q;
insert into r select 'no_penalty', q.id, (select array_agg(memory_id order by score desc, memory_id) from (
  select x.memory_id, x.activation * (0.85 + 0.15 * x.strength * power(0.5, greatest(0, extract(epoch from now() - coalesce(x.last_fired_at, x.created_at)) / 86400) / 90)) + 0.05 * x.salience as score
  from pg_temp.match_no_penalty('${owner}', q.emb, q.msg_norm, ${threshold}, ${sweepLimit * 3}, null, q.msg) x) s) from q;
-- Every candidate the sweep scores, in order, kept for the miss diagnosis.
create temp table r_all as select variant, id, top from r;
update r set top = top[1:${sweepLimit}];

create temp view v as
  select r.variant, q.id, q.category, q.expected,
         case when q.category = 'off_topic' then coalesce(cardinality(r.top), 0) > 0
              else q.expected = any (coalesce(r.top, '{}')) end as hit, r.top
  from r join q using (id);

\\echo '== unresolved expected ids (should be 0)'
select count(*) as unresolved from q where category <> 'off_topic' and expected is null;
\\echo '== hits per variant (off_topic: messages that woke anything)'
select category, count(*) filter (where variant = 'meaning' and hit) as meaning,
       count(*) filter (where variant = 'words' and hit) as words_penalty_on,
       count(*) filter (where variant = 'no_penalty' and hit) as words_penalty_off,
       count(*) filter (where variant = 'words') as of_total
from v group by category order by category;
\\echo '== words vs meaning: wins and losses (question ids)'
select a.category, a.id, case when a.hit then 'win' else 'loss' end as words_vs_meaning
from v a join v b on b.id = a.id and b.variant = 'meaning'
where a.variant = 'words' and a.category <> 'off_topic' and a.hit <> b.hit order by 1, 2;
\\echo '== the penalty: questions where penalty on and off differ'
select a.category, a.id, case when a.hit then 'penalty helps' else 'penalty hurts' end as effect,
       (select m.hit from v m where m.id = a.id and m.variant = 'meaning') as meaning_hit
from v a join v b on b.id = a.id and b.variant = 'no_penalty'
where a.variant = 'words' and a.hit <> b.hit order by 1, 2;
\\echo '== words wins the penalty earns (keep x0.8 only if >= 2)'
select count(*) as wins_earned_by_penalty from v w
join v m on m.id = w.id and m.variant = 'meaning' join v n on n.id = w.id and n.variant = 'no_penalty'
where w.variant = 'words' and w.category <> 'off_topic' and w.hit and not m.hit and not n.hit;
\\echo '== top-5 slots that differ between penalty on and off'
select count(*) as questions_with_a_different_top5 from v a join v b on b.id = a.id and b.variant = 'no_penalty'
where a.variant = 'words' and a.top is distinct from b.top;

-- Miss diagnosis for the live sweep (words, penalty on). The matcher caps its
-- rows at 50; this session-only copy has no cap, so the expected memory's own
-- row can be read whatever its rank. With a threshold of -1 every memory that
-- has an embedded cue is a candidate; a memory's activation does not depend on
-- which others are candidates.
do $$ declare d text; begin
  d := pg_get_functiondef('public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text)'::regprocedure);
  if position('limit greatest(1, least(p_limit, 50))' in d) = 0 then
    raise exception 'expected the 50-row cap in brain_match_cues';
  end if;
  d := replace(replace(d, 'limit greatest(1, least(p_limit, 50))', 'limit greatest(1, p_limit)'),
               'FUNCTION public.brain_match_cues(', 'FUNCTION pg_temp.match_wide(');
  execute d;
end $$;

create temp table miss as
  select q.id, q.category, q.expected, q.emb, q.msg_norm, q.msg
  from v join q using (id)
  where v.variant = 'words' and v.category <> 'off_topic' and not v.hit;

create temp table miss_row as
  select m.id, x.exact, x.best_similarity, x.activation
  from miss m left join lateral (
    select w.exact, w.best_similarity, w.activation
    from pg_temp.match_wide('${owner}', m.emb, m.msg_norm, -1, 1000000, null, m.msg) w
    where w.memory_id = m.expected) x on true;

-- Rare terms as the matcher counts them: the question's terms that appear in at
-- most 10% of the account's active memories.
create temp table miss_terms as
  with n as (select count(*)::double precision as n from memories where owner_id = '${owner}' and status = 'active'),
  t as (select distinct m.id, m.expected, u.term from miss m cross join lateral unnest(public.brain_lex_terms(m.msg)) as u(term)),
  df as (
    select t.id, t.expected, t.term, count(distinct c.memory_id) as df
    from t join memory_cues c on c.owner_id = '${owner}' and c.kind = 'semantic' and t.term = any (c.lex_terms)
    join memories a on a.id = c.memory_id and a.owner_id = '${owner}' and a.status = 'active'
    group by t.id, t.expected, t.term)
  select df.id, df.term,
         exists (select 1 from memory_cues c where c.memory_id = df.expected and c.owner_id = '${owner}'
                 and c.kind = 'semantic' and df.term = any (c.lex_terms)) as shared
  from df cross join n where df.df <= 0.1 * n.n;

create temp view miss_v as
  select m.category, m.id,
    case
      when m.expected is null then 'unresolved'
      when not exists (select 1 from memories e where e.id = m.expected and e.owner_id = '${owner}' and e.status = 'active') then 'not active'
      when array_position(a.top, m.expected) between 1 and ${sweepLimit} then 'top ${sweepLimit} (check)'
      when array_position(a.top, m.expected) is not null then 'rank ${sweepLimit + 1}-${sweepLimit * 3}'
      when x.exact or x.best_similarity >= ${threshold} then 'woke, beyond ${sweepLimit * 3}'
      else 'never woke'
    end as rank_bucket,
    ${bucket("x.activation")} as activation_bucket,
    ${bucket("x.best_similarity")} as similarity_bucket,
    coalesce(x.exact, false) as exact_cue,
    (select count(*) from miss_terms t where t.id = m.id) as rare_terms_in_question,
    (select count(*) from miss_terms t where t.id = m.id and t.shared) as rare_terms_shared
  from miss m
  join r_all a on a.id = m.id and a.variant = 'words'
  left join miss_row x on x.id = m.id;

\\echo '== misses (live sweep: words, penalty on): count per category'
select category, count(*) as misses from miss_v group by category order by category;
\\echo '== misses by where the expected memory stood'
select category, rank_bucket, count(*) as misses from miss_v group by 1, 2 order by 1, 2;
\\echo '== misses by expected memory activation and best cue similarity (wake gate: similarity >= ${threshold.toFixed(2)} or an exact cue)'
select category, activation_bucket, similarity_bucket, count(*) as misses from miss_v group by 1, 2, 3 order by 1, 2, 3;
\\echo '== each miss (question id and category only)'
select category, id, rank_bucket, activation_bucket, similarity_bucket, exact_cue, rare_terms_in_question, rare_terms_shared
from miss_v order by category, id;
rollback;`);
process.stdout.write(out.join("\n") + "\n");
