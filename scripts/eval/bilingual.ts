// The bilingual cue eval: how often a message wakes the memory it should when
// the memory's cues are all in its own language, and when they are in two.
// Made-up cases only (scripts/bilingual-cases.ts).
//
//   npx tsx scripts/eval/bilingual.ts run --embedder hash-large --out r.json
//   npx tsx scripts/eval/bilingual.ts show r.json
//   npx tsx scripts/eval/bilingual.ts guard without.json with.json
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
import { sharesWord } from "../../src/meaning-guard.js";
import { cueProblem } from "../../src/text.js";
import { ARMS, ARM_NAMES, FILLER, HELD_OUT, OFF_TOPIC, SETS, WORD_ASKS, type Arm, type Two } from "../bilingual-cases.js";
import { EMBEDDERS, run, type Case, type Memory, type Run } from "./accents.js";

const LANG: Record<Two, string> = { en: "English", es: "Spanish" };
const TWO = ["en", "es"] as const;
export const GROUPS = [
  ...TWO.flatMap(ask => TWO.map(mem => `${LANG[ask]} asks, ${LANG[mem]} memory`)),
  ...TWO.map(mem => `Spanglish asks, ${LANG[mem]} memory`),
];
/** The new facts asked about with one word of a cue. */
export const WORD_GROUPS = TWO.flatMap(ask => TWO.map(mem => `${LANG[ask]} asks with a cue's word, ${LANG[mem]} memory`));
/** Off topic: first the messages that were there before the guard, then the ones held out. */
export const QUIET_GROUPS = [
  ...TWO.flatMap(ask => TWO.map(mem => `${LANG[ask]} message, ${LANG[mem]} memory`)),
  ...["English", "Spanish", "Spanglish", "other"].flatMap(ask => TWO.map(mem => `held out: ${ask} message, ${LANG[mem]} memory`)),
];
/** The baseline the bilingual arms are measured against. */
export const BASE: Arm = "same 4";

/** One account per arm, set and memory language, and the same messages for each. */
export function buildArms(): { brains: Record<string, Memory[]>; cases: Case[] } {
  const brains: Record<string, Memory[]> = {}, cases: Case[] = [];
  for (const arm of ARM_NAMES) for (const [set, pairs] of Object.entries(SETS)) for (const mem of TWO) {
    const brain = `${arm}|${set}|${mem}`, other = mem === "en" ? "es" : "en";
    brains[brain] = [
      ...pairs.map((p): Memory => ({ id: p.id, summary: p[mem].summary, cues: ARMS[arm](p[mem].cues, p[other].cues) })),
      ...FILLER.map((f, i): Memory => ({ id: `filler-${i}`, ...f })),
    ];
    const add = (group: string, id: string, message: string, want?: string) =>
      cases.push({ id: `${brain}|${group}|${id}`, section: brain, group, brain, message, want });
    for (const p of pairs) {
      for (const ask of TWO) add(`${LANG[ask]} asks, ${LANG[mem]} memory`, p.id, p[ask].ask, p.id);
      if (p.sg) add(`Spanglish asks, ${LANG[mem]} memory`, p.id, p.sg, p.id);
      if (set === "new") for (const ask of TWO) add(`${LANG[ask]} asks with a cue's word, ${LANG[mem]} memory`, p.id, WORD_ASKS[p.id][ask], p.id);
    }
    const quiet = (who: string, list: string[]) => list.forEach((m, i) => add(`${who} message, ${LANG[mem]} memory`, String(i), m));
    for (const ask of TWO) quiet(LANG[ask], OFF_TOPIC[ask]);
    for (const [who, list] of [["English", HELD_OUT.en], ["Spanish", HELD_OUT.es], ["Spanglish", HELD_OUT.sg], ["other", HELD_OUT.other]] as const) quiet(`held out: ${who}`, list);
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
    const groups = [...GROUPS, ...WORD_GROUPS].filter(g => rows(BASE, [...sets], x => x === g).length);
    const count = (f: (x: Run["rows"][number]) => boolean) => groups.map((g): [string, (a: Arm) => string] => [g, a => { const x = rows(a, [...sets], y => y === g); return pct(x.filter(f).length, x.length); }]);
    table(`${name}: sweep hit@2`, count(swept));
    table(`${name}: recall hit@10`, count(x => x.recall !== null));
  }
  const all = ["pr111", "new"];
  // Split by language: cues in a second language can also draw messages in it.
  table("both sets: off-topic messages that woke something (fewer is better)", QUIET_GROUPS.filter(g => rows(BASE, all, x => x === g).length).map((g): [string, (a: Arm) => string] =>
    [g, a => { const x = rows(a, all, y => y === g); return pct(x.filter(y => y.woke > 0).length, x.length); }]));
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

/** The arm the instructions ask for, before and after the guard. */
export function guardTable(without: Run, guarded: Run, arm: Arm = "3+1"): string[] {
  const line = (g: string, f: (x: Run["rows"][number]) => boolean) => {
    const [b, a] = [without, guarded].map(r => r.rows.filter(x => x.id.startsWith(`${arm}|`) && x.group === g));
    return `${g}: ${b.filter(f).length} -> ${a.filter(f).length} of ${b.length}`;
  };
  const has = (g: string) => without.rows.some(x => x.id.startsWith(`${arm}|`) && x.group === g);
  return [`== the guard on the built-in model, cues ${arm}: without -> with`,
    "sweep hit@2", ...[...GROUPS, ...WORD_GROUPS].filter(has).map(g => "  " + line(g, x => x.sweep !== null && x.sweep <= 2)),
    "off topic, woke something (fewer is better)", ...QUIET_GROUPS.filter(has).map(g => "  " + line(g, x => x.woke > 0))];
}

/** What has to hold for two-language cues on the built-in model, as set when PR
 *  112 was held: near 1 in 30 off-topic Spanish messages wake an English
 *  memory, an English message finds English memories as before the guard, and a
 *  Spanish message with a word of a cue still wakes its memory. Nothing when
 *  all of it holds. */
export function brokenTargets(without: Run, guarded: Run): string[] {
  const count = (r: Run, g: string, f: (x: Run["rows"][number]) => boolean) => { const x = r.rows.filter(y => y.id.startsWith("3+1|") && y.group === g); return [x.filter(f).length, x.length]; };
  const woke = (x: Run["rows"][number]) => x.woke > 0, hit = (x: Run["rows"][number]) => x.sweep !== null && x.sweep <= 2;
  const out: string[] = [];
  for (const g of ["Spanish message, English memory", "held out: Spanish message, English memory"]) {
    const [n, of] = count(guarded, g, woke);
    if (n > of / 15) out.push(`${g}: ${n} of ${of} woke something, more than 1 in 15`);
  }
  for (const g of GROUPS.concat(WORD_GROUPS).filter(g => g.startsWith("English") && g.endsWith("English memory"))) {
    const [b] = count(without, g, hit), [a] = count(guarded, g, hit);
    if (a !== b) out.push(`${g}: ${b} -> ${a} hits, and the guard may not touch English`);
  }
  for (const g of WORD_GROUPS.filter(g => g.startsWith("Spanish"))) {
    const [n, of] = count(guarded, g, hit);
    if (n < 0.9 * of) out.push(`${g}: ${n} of ${of} hits, fewer than 9 in 10`);
  }
  return out;
}

/** The same arms scored without a database, by meaning alone: the closest cue
 *  of each memory, the server's floors and limit, and the guard on or off. CI
 *  has the built-in model but no database in the same job, so
 *  calibrate-recall.ts prints this there. */
export async function byMeaning(embedder: Embedder, floor: number, limit: number): Promise<{ without: Run; guarded: Run }> {
  const { brains, cases } = buildArms();
  const texts = [...new Set([...cases.map(c => c.message), ...Object.values(brains).flat().flatMap(m => [m.summary, ...m.cues])])];
  const vec = new Map<string, number[]>();
  for (let k = 0; k < texts.length; k += 64) (await embedder.embedMany(texts.slice(k, k + 64))).forEach((v, i) => vec.set(texts[k + i], v));
  // The arms share most messages and cues, so each pair is worked out once.
  const seen = new Map<string, Map<string, number>>();
  const cos = (message: string, cue: string) => {
    let of = seen.get(message);
    if (!of) seen.set(message, of = new Map());
    let s = of.get(cue);
    if (s === undefined) { const a = vec.get(message)!, b = vec.get(cue)!; s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; of.set(cue, s); }
    return s;
  };
  const refused = new Set(texts.filter(t => cueProblem(t))), foreign = new Set(embedder.foreign ? texts.filter(t => embedder.foreign!(vec.get(t)!)) : []);
  const matched = Object.fromEntries(Object.entries(brains).map(([name, list]) => [name, list.map(m => ({
    id: m.id, given: m.cues.length ? m.cues : [m.summary], cues: [m.summary, ...m.cues].filter(t => !refused.has(t)) }))]));
  /** The cues that count for a message: src/meaning-guard.ts, on these texts. */
  const counts = (message: string, m: { given: string[]; cues: string[] }) => m.cues.filter(t => !foreign.has(t) || (m.given.includes(t) && sharesWord(message, [t])));
  const score = (guard: boolean): Run => ({
    embedder: embedder.name as Run["embedder"], matcher: `meaning only, no database; floor ${floor.toFixed(2)}, at most ${limit} wake; guard ${guard ? "on" : "off"}`,
    rows: cases.map(c => {
      const rank = (guarded: boolean) => matched[c.brain].map(m => ({ id: m.id, sim: Math.max(-1, ...(guarded ? counts(c.message, m) : m.cues).map(t => cos(c.message, t))) })).sort((a, b) => b.sim - a.sim);
      const ranked = rank(false), woke = rank(guard).filter(m => m.sim >= floor).slice(0, limit);
      // A search has a floor too: Brain.search takes the sweep's, less 0.15.
      const found = ranked.filter(m => m.sim >= Math.max(0.2, floor - 0.15)).slice(0, 10);
      const place = (list: typeof ranked) => { const k = list.findIndex(m => m.id === c.want); return k < 0 ? null : k + 1; };
      return { id: c.id, section: c.section, group: c.group, woke: woke.length, sweep: place(woke), recall: place(found), sweepScore: null, recallScore: null, never: null, sweepSim: null, neverSim: null };
    }),
  });
  return { without: score(false), guarded: score(true) };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { embedder: { type: "string" }, out: { type: "string" }, cache: { type: "string" }, "max-usd": { type: "string" }, "no-guard": { type: "boolean" } } });
  if (positionals[0] === "guard" && positionals[2]) return console.log(guardTable(JSON.parse(readFileSync(positionals[1], "utf8")), JSON.parse(readFileSync(positionals[2], "utf8"))).join("\n"));
  if (positionals[0] === "show" && positionals[1]) return console.log(tables(JSON.parse(readFileSync(positionals[1], "utf8"))).join("\n"));
  const name = values.embedder as (typeof EMBEDDERS)[number];
  if (positionals[0] !== "run" || !EMBEDDERS.includes(name) || !values.out) throw new Error(`usage: bilingual.ts run --embedder ${EMBEDDERS.join("|")} --out <file> [--no-guard] | show <file> | guard <without> <with>`);
  const url = process.env.SUPABASE_URL ?? "";
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(url)) throw new Error("SUPABASE_URL must be a local Supabase: this writes to it");
  const maxUsd = Number(values["max-usd"] ?? 0.02);
  if (!(maxUsd > 0 && maxUsd <= 1)) throw new Error("--max-usd must be above 0 and at most 1");
  writeFileSync(values.out, JSON.stringify(await run(connect(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""), name, { cache: values.cache, maxUsd, built: buildArms(), guard: !values["no-guard"] })));
}

if (process.argv[1]?.endsWith("bilingual.ts")) main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
