// The bilingual cue eval: how often a message wakes the memory it should when
// the memory's cues are all in its own language, and when they are in two.
// Made-up cases only (scripts/bilingual-cases.ts).
//
//   npx tsx scripts/eval/bilingual.ts run --embedder hash-large --out r.json
//   npx tsx scripts/eval/bilingual.ts show r.json
//
// scripts/eval/bilingual.sh does it all on a local Supabase. Same embedders,
// same accounts, same Brain.sweep and Brain.search as accents.ts.
//
// This is what recall gains IF an app saves cues in two languages. Whether
// apps do as they are told is another question: see scripts/cue-cases.ts.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { connect } from "../../src/db.js";
import { type Embedder } from "../../src/embeddings.js";
import { cueProblem } from "../../src/text.js";
import { ARMS, ARM_NAMES, FILLER, OFF_TOPIC, SETS, type Arm, type Two } from "../bilingual-cases.js";
import { EMBEDDERS, run, type Case, type Memory, type Run } from "./accents.js";

const LANG: Record<Two, string> = { en: "English", es: "Spanish" };
export const GROUPS = [
  ...(["en", "es"] as const).flatMap(ask => (["en", "es"] as const).map(mem => `${LANG[ask]} asks, ${LANG[mem]} memory`)),
  ...(["en", "es"] as const).map(mem => `Spanglish asks, ${LANG[mem]} memory`),
];
/** The baseline the bilingual arms are measured against. */
export const BASE: Arm = "same 4";

/** One account per arm, set and memory language, and the same messages for each. */
export function buildArms(): { brains: Record<string, Memory[]>; cases: Case[] } {
  const brains: Record<string, Memory[]> = {}, cases: Case[] = [];
  for (const arm of ARM_NAMES) for (const [set, pairs] of Object.entries(SETS)) for (const mem of ["en", "es"] as const) {
    const brain = `${arm}|${set}|${mem}`, other = mem === "en" ? "es" : "en";
    brains[brain] = [
      ...pairs.map((p): Memory => ({ id: p.id, summary: p[mem].summary, cues: ARMS[arm](p[mem].cues, p[other].cues) })),
      ...FILLER.map((f, i): Memory => ({ id: `filler-${i}`, ...f })),
    ];
    const add = (group: string, id: string, message: string, want?: string) =>
      cases.push({ id: `${brain}|${group}|${id}`, section: brain, group, brain, message, want });
    for (const p of pairs) {
      for (const ask of ["en", "es"] as const) add(`${LANG[ask]} asks, ${LANG[mem]} memory`, p.id, p[ask].ask, p.id);
      if (p.sg) add(`Spanglish asks, ${LANG[mem]} memory`, p.id, p.sg, p.id);
    }
    for (const ask of ["en", "es"] as const) OFF_TOPIC[ask].forEach((m, i) => add(`${LANG[ask]} asks, ${LANG[mem]} memory, off topic`, String(i), m));
  }
  return { brains, cases };
}

/** What the tables count, for one arm: hits of the rows in a group. */
export function tables(r: Run): string[] {
  const out = [`embedder ${r.embedder}; ${r.matcher}`, `every arm but "two" has four cues a memory, so compare with "${BASE}"`];
  const pct = (n: number, of: number) => `${n}/${of} ${Math.round(100 * n / of)}%`;
  const rows = (arm: Arm, sets: string[], group: (g: string) => boolean) => r.rows.filter(x => { const [a, s] = x.id.split("|"); return a === arm && sets.includes(s) && group(x.group); });
  const swept = (x: Run["rows"][number]) => x.sweep !== null && x.sweep <= 2;
  const table = (title: string, lines: [string, (arm: Arm) => string][]) => {
    const w = Math.max(...lines.map(l => l[0].length), 10);
    out.push("", `== ${title}`, "".padEnd(w) + ARM_NAMES.map(a => a.padStart(13)).join(""));
    for (const [name, f] of lines) out.push(name.padEnd(w) + ARM_NAMES.map(a => f(a).padStart(13)).join(""));
  };
  for (const [name, sets] of [["both sets", ["pr111", "new"]], ["pr111", ["pr111"]], ["new", ["new"]]] as const) {
    const groups = GROUPS.filter(g => rows(BASE, [...sets], x => x === g).length);
    const count = (f: (x: Run["rows"][number]) => boolean) => groups.map((g): [string, (a: Arm) => string] => [g, a => { const x = rows(a, [...sets], y => y === g); return pct(x.filter(f).length, x.length); }]);
    table(`${name}: sweep hit@2`, count(swept));
    table(`${name}: recall hit@10`, count(x => x.recall !== null));
  }
  const all = ["pr111", "new"];
  // Split by language: cues in a second language can also draw messages in it.
  table("both sets: off-topic messages that woke something (fewer is better)", GROUPS.slice(0, 4).map((g): [string, (a: Arm) => string] => {
    const [ask, mem] = g.split(", "), name = `${ask.replace(" asks", "")} message, ${mem}`;
    return [name, a => { const x = rows(a, all, y => y === `${g}, off topic`); return pct(x.filter(y => y.woke > 0).length, x.length); }];
  }));
  table("both sets: wrong memories woken per message (fewer is better)", GROUPS.filter(g => rows(BASE, all, x => x === g).length).map((g): [string, (a: Arm) => string] =>
    [g, a => { const x = rows(a, all, y => y === g); return (x.reduce((n, y) => n + y.woke - (y.sweep === null ? 0 : 1), 0) / x.length).toFixed(2); }]));
  out.push("", `== both sets: sweep hits gained and lost against "${BASE}", message by message`);
  const base = new Map(r.rows.filter(x => x.id.startsWith(`${BASE}|`)).map(x => [x.id.slice(BASE.length), swept(x)]));
  for (const arm of ["3+1", "2+2"] as const) for (const g of GROUPS) {
    const x = rows(arm, all, y => y === g), was = (y: (typeof x)[number]) => base.get(y.id.slice(arm.length))!;
    out.push(`${arm}  ${g}: +${x.filter(y => swept(y) && !was(y)).length} -${x.filter(y => !swept(y) && was(y)).length} of ${x.length}`);
  }
  return out;
}

/** The same arms scored without a database, by meaning alone: the closest cue
 *  of each memory, the server's floor, its limit. CI has the built-in model but
 *  no database in the same job, so calibrate-recall.ts prints this there. */
export async function byMeaning(embedder: Embedder, floor: number, limit: number): Promise<string[]> {
  const { brains, cases } = buildArms();
  const texts = [...new Set([...cases.map(c => c.message), ...Object.values(brains).flat().flatMap(m => [m.summary, ...m.cues])])];
  const vec = new Map<string, number[]>();
  for (let k = 0; k < texts.length; k += 64) (await embedder.embedMany(texts.slice(k, k + 64))).forEach((v, i) => vec.set(texts[k + i], v));
  const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
  const rows = cases.map(c => {
    const v = vec.get(c.message)!;
    const ranked = brains[c.brain].map(m => ({ id: m.id, sim: Math.max(...[m.summary, ...m.cues].filter(t => !cueProblem(t)).map(t => cos(v, vec.get(t)!))) })).sort((a, b) => b.sim - a.sim);
    // A search has a floor too: Brain.search takes the sweep's, less 0.15.
    const searched = ranked.filter(m => m.sim >= Math.max(0.2, floor - 0.15)).slice(0, 10);
    const place = (list: typeof ranked) => { const k = list.findIndex(m => m.id === c.want); return k < 0 ? null : k + 1; };
    const woke = ranked.filter(m => m.sim >= floor).slice(0, limit);
    return { id: c.id, section: c.section, group: c.group, woke: woke.length, sweep: place(woke), recall: place(searched), sweepScore: null, recallScore: null, never: null, sweepSim: null, neverSim: null };
  });
  return tables({ embedder: embedder.name as Run["embedder"], matcher: `meaning only, no database; floor ${floor.toFixed(2)}, at most ${limit} wake`, rows });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { embedder: { type: "string" }, out: { type: "string" }, cache: { type: "string" }, "max-usd": { type: "string" } } });
  if (positionals[0] === "show" && positionals[1]) return console.log(tables(JSON.parse(readFileSync(positionals[1], "utf8"))).join("\n"));
  const name = values.embedder as (typeof EMBEDDERS)[number];
  if (positionals[0] !== "run" || !EMBEDDERS.includes(name) || !values.out) throw new Error(`usage: bilingual.ts run --embedder ${EMBEDDERS.join("|")} --out <file> | show <file>`);
  const url = process.env.SUPABASE_URL ?? "";
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(url)) throw new Error("SUPABASE_URL must be a local Supabase: this writes to it");
  const maxUsd = Number(values["max-usd"] ?? 0.02);
  if (!(maxUsd > 0 && maxUsd <= 1)) throw new Error("--max-usd must be above 0 and at most 1");
  writeFileSync(values.out, JSON.stringify(await run(connect(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""), name, { cache: values.cache, maxUsd, built: buildArms() })));
}

if (process.argv[1]?.endsWith("bilingual.ts")) main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
