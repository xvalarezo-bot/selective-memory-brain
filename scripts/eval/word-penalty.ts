// Paired recall check for word weighting: meaning only, words with the x0.8
// identifier penalty, and words without it. LOCAL COPIES ONLY.
//
// Prints a SQL script to stdout; pipe it into psql on a local database that
// holds an imported copy of the account. It changes nothing: it runs in one
// transaction that is rolled back, and the penalty-off matcher lives only in
// that session. It prints counts and question ids, never memory or question
// text.
//
//   EMBED_PROVIDER=local npx tsx scripts/eval/word-penalty.ts \
//     --questions questions.json --owner <account id> [--threshold 0.4] [--sweep-limit 5] \
//     | psql "$LOCAL_DB_URL" -X -q
//
// questions.json: { items: [{ id, category: general|guardrail|off_topic, question,
//   expected?: { smb_memory_id?, xv_memory_id? } }] }
import { readFileSync } from "node:fs";
import { createEmbedder } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
};
const owner = arg("owner");
if (!/^[0-9a-f-]{36}$/i.test(owner)) throw new Error("--owner must be an account id");
const threshold = Number(arg("threshold", "0.4"));
const sweepLimit = Number(arg("sweep-limit", "5"));
const provider = (process.env.EMBED_PROVIDER ?? "local") as "local" | "hash";
if (provider !== "local" && provider !== "hash") throw new Error("EMBED_PROVIDER must be local (or hash for a dry run)");

interface Item { id: string; category: string; question: string; expected?: { smb_memory_id?: string | null; xv_memory_id?: string | null } | null }
const items = (JSON.parse(readFileSync(arg("questions"), "utf8")).items ?? []) as Item[];
if (!items.length) throw new Error("no questions");

const lit = (s: string | null | undefined) => (s == null ? "null" : `'${String(s).replace(/'/g, "''")}'`);
const vectors = await createEmbedder(provider).embedMany(items.map(i => i.question));

const out: string[] = [];
out.push(`\\set ON_ERROR_STOP on`, `begin;`, `set local search_path = public, extensions;`,
  `create temp table q (id text primary key, category text, msg text, msg_norm text, emb extensions.vector(384), expected uuid, xv_id text);`);
items.forEach((it, k) => out.push(`insert into q values (${lit(it.id)}, ${lit(it.category)}, ${lit(it.question)}, ${lit(normalizeText(it.question))}, ` +
  `'[${vectors[k].map(x => x.toFixed(7)).join(",")}]', ${lit(it.expected?.smb_memory_id ?? null)}::uuid, ${lit(it.expected?.xv_memory_id ?? null)});`));
out.push(`
-- Fall back to the import's map when an expected id isn't in this copy.
update q set expected = coalesce((select m.id from memories m where m.id = q.expected and m.owner_id = '${owner}'),
  (select mm.memory_id from migration_map mm where mm.owner_id = '${owner}' and mm.source_id = q.xv_id order by mm.memory_id limit 1))
where category <> 'off_topic';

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
rollback;`);
process.stdout.write(out.join("\n") + "\n");
