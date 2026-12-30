// Shared by the eval scripts that read a local copy through the live matcher
// (gate-sweep.ts, rank-why.ts): reading the common flags and questions, and
// the SQL that loads the questions, resolves each expected id to a memory in
// the copy, and builds a session-only copy of the matcher without its cap.
// Nothing here prints question or memory text.

import { readFileSync } from "node:fs";
import { createEmbedder } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";
import { parseBridge, type BridgeRow } from "./bridge.js";
import { bridgeRowsForXv, parseQuestionSpec, selectItems, type EvalItem } from "./gate.js";

export interface Common {
  owner: string;
  sweepLimit: number;
  expectActive: number | null;
  activeTolerance: number;
  stopIfUnresolved: boolean;
  items: EvalItem[];
  xb: BridgeRow[];
  arg: (name: string, fallback?: string) => string;
}

export function readCommon(argv: string[]): Common {
  const arg = (name: string, fallback?: string) => {
    const i = argv.indexOf(`--${name}`);
    const v = i >= 0 ? argv[i + 1] : fallback;
    if (v === undefined) throw new Error(`--${name} is required`);
    return v;
  };
  const all = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] !== undefined ? [argv[i + 1]] : []));

  const owner = arg("owner");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner)) throw new Error("--owner must be an account id");
  const sweepLimit = Number(arg("sweep-limit", "5"));
  if (!Number.isInteger(sweepLimit) || sweepLimit < 1 || sweepLimit > 16) throw new Error("--sweep-limit must be a whole number from 1 to 16");
  const expectActive = argv.includes("--expect-active") ? Number(arg("expect-active")) : null;
  const activeTolerance = Number(arg("active-tolerance", "0"));
  if (expectActive !== null && !(Number.isInteger(expectActive) && expectActive > 0)) throw new Error("--expect-active must be a whole number");
  if (!(Number.isInteger(activeTolerance) && activeTolerance >= 0)) throw new Error("--active-tolerance must be a whole number");
  const stopIfUnresolved = argv.includes("--stop-if-unresolved");

  const specs = all("questions").map(parseQuestionSpec);
  if (!specs.length) throw new Error("--questions is required");
  if (new Set(specs.map(s => s.label)).size !== specs.length) throw new Error("--questions labels must differ");
  const items: EvalItem[] = specs.flatMap(s => selectItems(JSON.parse(readFileSync(s.path, "utf8")).items, s));
  if (!items.length) throw new Error("no questions selected");
  if (new Set(items.map(i => i.id)).size !== items.length) throw new Error("question ids repeat within a file");
  const bridgeFile = argv.includes("--bridge") ? arg("bridge") : null;
  const xb = bridgeFile ? bridgeRowsForXv(items, parseBridge(readFileSync(bridgeFile, "utf8"), bridgeFile)) : [];
  return { owner, sweepLimit, expectActive, activeTolerance, stopIfUnresolved, items, xb, arg };
}

export async function embedQuestions(items: EvalItem[]): Promise<number[][]> {
  const provider = (process.env.EMBED_PROVIDER ?? "local") as "local" | "hash";
  if (provider !== "local" && provider !== "hash") throw new Error("EMBED_PROVIDER must be local (or hash for a dry run)");
  return createEmbedder(provider).embedMany(items.map(i => i.question));
}

export const lit = (s: string | null | undefined) => (s == null ? "null" : `'${String(s).replace(/'/g, "''")}'`);

// The sweep's score for a matcher row x (as in src/brain.ts sweep()).
export const SCORE = `x.activation * (0.85 + 0.15 * x.strength * power(0.5, greatest(0, extract(epoch from now() - coalesce(x.last_fired_at, x.created_at)) / 86400) / 90)) + 0.05 * x.salience`;

// begin; the active-count stop; the questions (q) and bridge rows (xb); how
// each expected id resolved; the unresolved stop. Leaves the transaction open.
export function setupSql(c: Common, vectors: number[][]): string[] {
  const { owner, expectActive, activeTolerance, stopIfUnresolved, items, xb } = c;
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
`);
  return out;
}

// pg_temp.match_wide: the live matcher with its 50-row cap lifted, for this
// session only. With parts, it also returns exact_cover (the exact-hit weight,
// null without an exact cue) and penalized (the x0.8 identifier conflict), so
// a row's activation can be taken apart. Ordering and activation are untouched.
// The exact-hit weight is read from the live matcher: 0.5 + 0.5 * cover before
// 20261231000000_sweep_exact_half, 0.25 + 0.25 * cover after it.
const EXACT_WEIGHTS = ["0.25 + 0.25", "0.5 + 0.5"];
export const wideSql = (parts: boolean) => `do $$ declare d text; w text; begin
  d := pg_get_functiondef('public.brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text)'::regprocedure);
  -- With accents ignored (20270127000000_accent_folding) or before it.
  if position('brain_stay_behind' in d) > 0 then
${wideSteps(parts, true)}
  else
${wideSteps(parts, false)}
  end if;
  execute d;
end $$;`;
function wideSteps(parts: boolean, folding: boolean): string {
  const words = folding ? "typed_words" : "exact_words";
  const swaps: [string, string][] = [
    ["limit greatest(1, least(p_limit, 50))", "limit greatest(1, p_limit)"],
    ["FUNCTION public.brain_match_cues(", "FUNCTION pg_temp.match_wide("],
  ];
  if (parts) swaps.push(
    ["lexical double precision, activation double precision)",
     "lexical double precision, activation double precision, exact_cover double precision, penalized boolean)"],
    // With accents ignored, a memory that is held behind another one ends below
    // what its parts add up to, and only a cue spelled as typed counts here.
    ...(folding ? [
      ["* w.fit as score,", "* w.fit as score, (case when c.typed_words is not null then __EXACT_WEIGHT__ * least(1.0, c.typed_words::double precision / msg.words) end) as exact_cover, w.fit < 1 as penalized,"],
      ["o.score) end as activation", "o.score) end as activation, s.exact_cover, s.penalized"],
    ] as [string, string][] : [
      ["* (case when x.memory_id is null then 1.0 else 0.8 end) as activation",
       "* (case when x.memory_id is null then 1.0 else 0.8 end) as activation, " +
       "(case when c.any_exact then __EXACT_WEIGHT__ * least(1.0, c.exact_words::double precision / msg.words) end) as exact_cover, " +
       "x.memory_id is not null as penalized"],
    ] as [string, string][]),
    ["r.best_similarity, r.lexical, r.activation", "r.best_similarity, r.lexical, r.activation, r.exact_cover, r.penalized"],
  );
  const checks = swaps.map(([from]) => `  if position(${lit(from)} in d) = 0 then
    raise exception 'brain_match_cues is not the version this script reads; stopping';
  end if;`).join("\n");
  const applied = swaps.reduce((d, [from, to]) => `replace(${d}, ${lit(from)}, ${lit(to)})`, "d");
  const weight = parts ? `  w := case
${EXACT_WEIGHTS.map(x => `    when position(${lit(`(${x} * least(1.0, c.${words}::double precision / msg.words))`)} in d) > 0 then ${lit(x)}`).join("\n")}
  end;
  if w is null then
    raise exception 'brain_match_cues is not the version this script reads; stopping';
  end if;
` : "";
  return `${checks}
${weight}  d := ${applied};${parts ? "\n  d := replace(d, '__EXACT_WEIGHT__', w);" : ""}`;
}
