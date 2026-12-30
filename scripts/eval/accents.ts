// The paired accent and language eval: how often a message wakes the memory it
// should, by language and direction, typed with and without accents, and how
// often a look-alike word (papá/papa, año/ano) or an unrelated message wakes
// one it shouldn't. Made-up cases only (scripts/accent-cases.ts).
//
//   npx tsx scripts/eval/accents.ts run --embedder hash --out before.json
//   npx tsx scripts/eval/accents.ts compare before.json after.json
//
// scripts/eval/accents.sh does both sides in one go on a local Supabase.
//
// Every number comes from the real Brain.sweep and Brain.search against the
// matchers in the database, so the wake rule, the scores and the limits are the
// server's own:
//   hash          the test embedder (shared letters, not meaning), base matcher
//   hash-large    the same in the larger space, larger matcher (top 2, floor 0.40)
//   local         MiniLM, base matcher: accounts that didn't agree to OpenAI
//   openai-large  text-embedding-3-large, larger matcher: live recall. Needs
//                 OPENAI_API_KEY; the vectors are kept in --cache, by hash, so
//                 a second run sends nothing. Stops before --max-usd (0.05).
//
// It writes to the database it is given (accounts of its own, removed at the
// end), so it refuses any that isn't local. Prints and saves case ids and
// numbers only, never text.

import { seenAsForeign } from "../../src/meaning-guard.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";
import { connect } from "../../src/db.js";
import { Brain, type RecallHit } from "../../src/brain.js";
import { LARGE_RECALL_DEFAULTS, defaultThreshold } from "../../src/config.js";
import { LARGE_PRICE_PER_M, OPENAI_BATCH, OpenAILargeEmbedder, RECALL_DIM, createEmbedder, createRecallEmbedder, toPgVector, tokenBound, type Embedder } from "../../src/embeddings.js";
import { checkAnswers, recordYes } from "../../src/openai-consent.js";
import { cueProblem, normalizeText } from "../../src/text.js";
import { ACCENTED, ACCENT_TWINS, CONCEPTS, ENYE_TWINS, FILLER, JAPANESE, LANGS, QUIET, WITH_ENYE, bare, type Exact } from "../accent-cases.js";

export const EMBEDDERS = ["hash", "hash-large", "local", "openai-large"] as const;
type Name = (typeof EMBEDDERS)[number];

export interface Memory { id: string; summary: string; cues: string[] }
export interface Case {
  id: string; section: string; group: string; brain: string; message: string;
  /** The memory that should wake, or the one that must not; none: nothing should wake. */
  want?: string; never?: string;
}

/** The accounts and the cases, from the lists in accent-cases.ts. */
export function build(): { brains: Record<string, Memory[]>; cases: Case[] } {
  const filler = FILLER.map((f, i): Memory => ({ id: `filler-${i}`, ...f }));
  const exact = (kind: string, list: Exact[], write = (s: string) => s) =>
    list.map((e, i): Memory => ({ id: `${kind}-${i}`, summary: write(e.summary), cues: [write(e.cue)] }));
  const twins = [...ACCENT_TWINS.map((p, i) => ({ ...p, id: `accent-${i}`, kind: "accent" })), ...ENYE_TWINS.map((p, i) => ({ ...p, id: `enye-${i}`, kind: "ñ" }))];
  const side = (s: "marked" | "plain") => twins.map((p): Memory => ({ id: `${p.id}-${s}`, summary: p[s].summary, cues: [p[s].cue] }));
  const brains: Record<string, Memory[]> = {
    ...Object.fromEntries(LANGS.map(l => [l, CONCEPTS.map((c): Memory => ({ id: c.id, summary: c[l].summary, cues: c[l].cues }))])),
    accented: [...exact("accent", ACCENTED), ...exact("enye", WITH_ENYE)],
    unaccented: [...exact("accent", ACCENTED, bare), ...exact("enye", WITH_ENYE, bare)],
    marked: side("marked"), plain: side("plain"), both: [...side("marked"), ...side("plain")],
  };
  brains.ja.push(...exact("japanese", JAPANESE));
  for (const list of Object.values(brains)) list.push(...filler);

  const cases: Case[] = [];
  const add = (section: string, group: string, brain: string, id: string, message: string, on: { want?: string; never?: string } = {}) =>
    cases.push({ id: `${section}/${group}/${id}`, section, group, brain, message, ...on });
  for (const from of LANGS) for (const c of CONCEPTS) for (const to of LANGS) {
    add("language", `${from} asks, ${to} saved`, to, c.id, c[from].ask, { want: c.id });
    if ((from === "es" || from === "sg") && bare(c[from].ask) !== c[from].ask)
      add("language, typed bare", `${from} asks, ${to} saved`, to, c.id, bare(c[from].ask), { want: c.id });
  }
  for (const [kind, name, list] of [["accent", "accent", ACCENTED], ["enye", "ñ", WITH_ENYE]] as const) list.forEach((e, i) => {
    const want = `${kind}-${i}`;
    add("cue in the message", `${name}: saved with, typed with`, "accented", want, e.message, { want });
    add("cue in the message", `${name}: saved with, typed bare`, "accented", want, bare(e.message), { want });
    add("cue in the message", `${name}: saved bare, typed with`, "unaccented", want, e.message, { want });
    add("cue in the message", `${name}: saved bare, typed bare`, "unaccented", want, bare(e.message), { want });
  });
  JAPANESE.forEach((e, i) => add("cue in the message", "Japanese: cue inside the sentence", "ja", `japanese-${i}`, e.message, { want: `japanese-${i}` }));
  for (const p of twins) {
    const m = `${p.id}-marked`, q = `${p.id}-plain`;
    add("look-alike must stay quiet", `${p.kind}: plain word typed, marked saved`, "marked", p.id, p.plain.message, { never: m });
    add("look-alike must stay quiet", `${p.kind}: marked word typed, plain saved`, "plain", p.id, p.marked.message, { never: q });
    add("both saved, right one first", `${p.kind}: marked word typed`, "both", p.id, p.marked.message, { want: m, never: q });
    add("both saved, right one first", `${p.kind}: plain word typed`, "both", p.id, p.plain.message, { want: q, never: m });
    add("both saved, right one first", `${p.kind}: marked word typed bare`, "both", p.id, bare(p.marked.message), { want: m, never: q });
  }
  for (const l of LANGS) QUIET[l].forEach((message, i) => {
    add("unrelated, nothing should wake", `${l} message`, l, String(i), message);
    if (l === "es" || l === "sg") add("unrelated, nothing should wake", `${l} message, typed bare`, l, String(i), bare(message));
  });
  return { brains, cases };
}

export interface Row {
  id: string; section: string; group: string;
  /** Memories the sweep woke, and the place (from 1) and score of the wanted
   *  one and of the one that must not wake; null when it isn't there. */
  woke: number;
  sweep: number | null; sweepScore: number | null; recall: number | null; recallScore: number | null;
  never: number | null;
  /** Cosine similarity of the cue each of the two was woken by. */
  sweepSim: number | null; neverSim: number | null;
}
export interface Run { embedder: Name; matcher: string; rows: Row[] }

const place = (hits: RecallHit[], id: string | undefined) => { const k = hits.findIndex(h => h.id === id); return k < 0 ? null : k + 1; };

async function vectorsFor(name: Name, texts: string[], cache: string | undefined, maxUsd: number): Promise<Map<string, number[]>> {
  const list = [...new Set(texts)];
  if (name !== "openai-large") {
    const e = name === "hash-large" ? createRecallEmbedder("hash-large") : createEmbedder(name);
    const v = await (e as Embedder).embedMany(list);
    return new Map(list.map((t, i) => [t, v[i]]));
  }
  const key = (s: string) => createHash("sha256").update(s).digest("hex");
  const kept: Record<string, string> = cache && existsSync(cache) ? JSON.parse(readFileSync(cache, "utf8")) : {};
  const missing = list.filter(s => !kept[key(s)]);
  let tokens = 0, held = 0;
  const embedder = new OpenAILargeEmbedder(process.env.OPENAI_API_KEY ?? "", (_, u) => { tokens += u.inputTokens; });
  for (let k = 0; k < missing.length; k += OPENAI_BATCH) {
    const part = missing.slice(k, k + OPENAI_BATCH);
    // Only made-up text is ever here, so there is no owner to ask; the cap
    // counts the most a request could cost before it is sent.
    const v = await embedder.embedMany(part, "backfill", { allowed: () => true, reserve: n => (held += n) * LARGE_PRICE_PER_M / 1e6 <= maxUsd });
    part.forEach((s, i) => { kept[key(s)] = Buffer.from(new Float32Array(v[i]).buffer).toString("base64"); });
    if (cache) { mkdirSync(dirname(cache), { recursive: true }); writeFileSync(cache, JSON.stringify(kept)); }
  }
  console.error(`openai: ${missing.length} of ${list.length} texts sent, ${tokens} tokens, $${(tokens * LARGE_PRICE_PER_M / 1e6).toFixed(4)}`);
  return new Map(list.map(s => { const b = Buffer.from(kept[key(s)], "base64"); return [s, [...new Float32Array(b.buffer, b.byteOffset, RECALL_DIM)]]; }));
}

/** A made-up account that has agreed to the larger space, holding `list`.
 *  Each memory's summary is a cue of its own, as when an app saves one. */
async function account(db: SupabaseClient, list: Memory[], vec: Map<string, number[]>, large: boolean): Promise<{ owner: string; ids: Map<string, string> }> {
  const { data, error } = await db.auth.admin.createUser({ email: `accents-${randomUUID()}@example.com`, password: randomUUID(), email_confirm: true });
  if (error) throw new Error(`account: ${error.message}`);
  const owner = data.user.id;
  if (large) {
    const { ticket } = await checkAnswers(db, owner);
    if (ticket) await recordYes(db, owner, { ticket, source: "settings", lang: "en" });
  }
  const rows = list.map(m => ({ id: randomUUID(), m }));
  const { error: e } = await db.from("memories").insert(rows.map(({ id, m }) => ({ id, owner_id: owner, actor: "eval", summary: m.summary, summary_norm: normalizeText(m.summary) })));
  if (e) throw new Error(`memories: ${e.message}`);
  const cues = rows.flatMap(({ id, m }) => [{ text: m.summary, auto: true }, ...m.cues.map(text => ({ text, auto: false }))].filter(c => !cueProblem(c.text)).map(c => ({
    memory_id: id, owner_id: owner, kind: "semantic", auto: c.auto, cue_text: c.text, cue_norm: normalizeText(c.text),
    [large ? "embedding_large" : "embedding"]: toPgVector(vec.get(c.text)!),
  })));
  for (let k = 0; k < cues.length; k += 50) {
    const { error: ce } = await db.from("memory_cues").insert(cues.slice(k, k + 50));
    if (ce) throw new Error(`cues: ${ce.message}`);
  }
  return { owner, ids: new Map(rows.map(r => [r.m.id, r.id])) };
}

export async function run(db: SupabaseClient, name: Name, opts: { cache?: string; maxUsd?: number; built?: ReturnType<typeof build>; vectors?: Map<string, number[]>; guard?: boolean } = {}): Promise<Run> {
  const large = name.endsWith("-large");
  const { brains, cases } = opts.built ?? build();
  const vec = opts.vectors ?? await vectorsFor(name, [...cases.map(c => c.message), ...Object.values(brains).flat().flatMap(m => [m.summary, ...m.cues])], opts.cache, opts.maxUsd ?? 0.05);
  // The built-in model's sweeps judge cues in other languages (src/meaning-guard.ts), as in the server.
  const ready = { name, dims: RECALL_DIM, foreign: name === "local" && opts.guard !== false ? seenAsForeign : undefined, embedMany: async (texts: string[]) => texts.map(t => vec.get(t)!) };
  const floor = large ? LARGE_RECALL_DEFAULTS.floor : defaultThreshold(name as "hash" | "local");
  const rows: Row[] = [];
  const owners: string[] = [];
  try {
    for (const [brainName, list] of Object.entries(brains)) {
      const { owner, ids } = await account(db, list, vec, large);
      owners.push(owner);
      const brain = new Brain(db, owner, ready, { semanticThreshold: floor, sweepLimit: 5, recall: large ? { embedder: ready, ...LARGE_RECALL_DEFAULTS } : null });
      const mine = cases.filter(c => c.brain === brainName);
      for (let k = 0; k < mine.length; k += 8) rows.push(...await Promise.all(mine.slice(k, k + 8).map(async (c): Promise<Row> => {
        const [sweep, found] = await Promise.all([brain.sweep(c.message, null, new Date(), { dryRun: true }), brain.search(c.message, 10)]);
        if (sweep.embedding_error) throw new Error(sweep.embedding_error);
        const want = c.want && ids.get(c.want), never = c.never && ids.get(c.never);
        const s = place(sweep.hits, want), r = place(found, want), n = place(sweep.hits, never);
        return { id: c.id, section: c.section, group: c.group, woke: sweep.hits.length, sweep: s, sweepScore: s && sweep.hits[s - 1].score, recall: r, recallScore: r && found[r - 1].score, never: n, sweepSim: s && sweep.hits[s - 1].similarity, neverSim: n && sweep.hits[n - 1].similarity };
      })));
    }
  } finally {
    for (const o of owners) await db.auth.admin.deleteUser(o);
  }
  return { embedder: name, matcher: large ? "brain_match_cues_large, top 2, floor 0.40" : `brain_match_cues, floor ${floor.toFixed(2)}`, rows };
}

/** One line per group: before, after, and the mean change in score of the
 *  wanted memory over the cases where both sides found it. */
export function compare(before: Run, after: Run | null): string[] {
  const out = [`embedder ${before.embedder}; ${before.matcher}`];
  const other = new Map((after ?? before).rows.map(r => [r.id, r]));
  const n = (rows: Row[], f: (r: Row) => boolean) => rows.filter(f).length;
  const pair = (rows: Row[], f: (r: Row) => boolean) => {
    const b = n(rows, f), a = n(rows.map(r => other.get(r.id)!), f), pct = (x: number) => `${Math.round(100 * x / rows.length)}%`;
    return after ? `${b} -> ${a} of ${rows.length} (${pct(b)} -> ${pct(a)})` : `${b} of ${rows.length} (${pct(b)})`;
  };
  const delta = (rows: Row[], k: "sweepScore" | "recallScore") => {
    const d = rows.flatMap(r => { const a = other.get(r.id)![k], b = r[k]; return a !== null && b !== null ? [a - b] : []; });
    return !after ? "" : d.length ? ` ${(x => (x < 0 ? "-" : "+") + Math.abs(x).toFixed(3))(d.reduce((x, y) => x + y, 0) / d.length)}` : " n/a";
  };
  for (const section of new Set(before.rows.map(r => r.section))) {
    out.push("", `== ${section}`);
    for (const group of new Set(before.rows.filter(r => r.section === section).map(r => r.group))) {
      const rows = before.rows.filter(r => r.section === section && r.group === group);
      out.push(`${group}: ` + (section.startsWith("look-alike") ? `woke the wrong one ${pair(rows, r => r.never !== null)}`
        : section.startsWith("unrelated") ? `woke something ${pair(rows, r => r.woke > 0)}`
        : section.startsWith("both") ? `right one first ${pair(rows, r => r.sweep !== null && (r.never === null || r.sweep < r.never))}; in the top two ${pair(rows, r => r.sweep !== null && r.sweep <= 2)}; wrong one woke too ${pair(rows, r => r.never !== null)}`
        : `sweep hit@2 ${pair(rows, r => r.sweep !== null && r.sweep <= 2)}${delta(rows, "sweepScore")}; recall hit@10 ${pair(rows, r => r.recall !== null)}${delta(rows, "recallScore")}`));
    }
  }
  if (after) out.push("", ...gates(before, after));
  return out;
}

/** What the folding newly woke, right and wrong, and how much of each would be
 *  left if a cue matched without its accents also had to be this close in
 *  meaning. For deciding whether look-alikes are worth a rule of their own. */
function gates(before: Run, after: Run): string[] {
  const old = new Map(before.rows.map(r => [r.id, r]));
  const right = after.rows.flatMap(r => r.sweep !== null && old.get(r.id)!.sweep === null ? [r.sweepSim ?? -1] : []);
  const wrong = after.rows.flatMap(r => r.never !== null && old.get(r.id)!.never === null ? [r.neverSim ?? -1] : []);
  return [`== newly woken: ${right.length} right, ${wrong.length} look-alikes; left if the matched cue's similarity also had to reach`,
    ...[0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4].map(g => `${g.toFixed(2)}: right ${right.filter(x => x >= g).length}, look-alikes ${wrong.filter(x => x >= g).length}`)];
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { embedder: { type: "string" }, out: { type: "string" }, cache: { type: "string" }, "max-usd": { type: "string" } } });
  const load = (f: string) => JSON.parse(readFileSync(f, "utf8")) as Run;
  if (positionals[0] === "compare") return console.log(compare(load(positionals[1]), positionals[2] ? load(positionals[2]) : null).join("\n"));
  const name = values.embedder as Name;
  if (positionals[0] !== "run" || !EMBEDDERS.includes(name) || !values.out) throw new Error(`usage: accents.ts run --embedder ${EMBEDDERS.join("|")} --out <file> | compare <before> [<after>]`);
  const url = process.env.SUPABASE_URL ?? "";
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(url)) throw new Error("SUPABASE_URL must be a local Supabase: this writes to it");
  const maxUsd = Number(values["max-usd"] ?? 0.05);
  if (!(maxUsd > 0 && maxUsd <= 1)) throw new Error("--max-usd must be above 0 and at most 1");
  writeFileSync(values.out, JSON.stringify(await run(connect(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""), name, { cache: values.cache, maxUsd })));
}

if (process.argv[1]?.endsWith("accents.ts")) main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
