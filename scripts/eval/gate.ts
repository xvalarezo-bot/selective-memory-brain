// Pure helpers for gate-sweep.ts: which questions to load from which file,
// which thresholds to try, and which bridge rows the questions need. No
// database, no model, no question text in any error.

import type { BridgeRow } from "./bridge.js";

export const CATEGORIES = ["general", "guardrail", "off_topic"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface QuestionSpec { label: string; path: string; categories: Category[] | null }

export interface EvalItem {
  id: string; category: string; question: string;
  expected?: { smb_memory_id?: string | null; xv_memory_id?: string | null } | null;
}

/** "label=path" or "label=path:cat1,cat2". The label prefixes each question id
 *  in the output, so two files can share ids. */
export function parseQuestionSpec(spec: string): QuestionSpec {
  const eq = spec.indexOf("=");
  if (eq < 1) throw new Error("--questions must be label=path[:category,...]");
  const label = spec.slice(0, eq);
  if (!/^[a-z][a-z0-9_-]{0,15}$/.test(label)) throw new Error("--questions label must be 1-16 lower-case letters, digits, _ or -, starting with a letter");
  let path = spec.slice(eq + 1), categories: Category[] | null = null;
  const m = /^(.*):([a-z_,]+)$/.exec(path);
  if (m && m[2].split(",").every(c => (CATEGORIES as readonly string[]).includes(c))) {
    path = m[1];
    categories = [...new Set(m[2].split(","))] as Category[];
  }
  if (!path) throw new Error(`--questions ${label}: no file given`);
  return { label, path, categories };
}

/** The questions to load from one file: only the categories asked for, each id
 *  prefixed with the file's label. Errors name the question's place, never its text. */
export function selectItems(items: unknown, spec: QuestionSpec): EvalItem[] {
  if (!Array.isArray(items)) throw new Error(`${spec.label}: the file has no items list`);
  const out: EvalItem[] = [];
  items.forEach((raw, n) => {
    const it = raw as EvalItem;
    if (!it || typeof it.id !== "string" || !it.id || typeof it.question !== "string") throw new Error(`${spec.label}: item ${n + 1} needs an id and a question`);
    if (!(CATEGORIES as readonly string[]).includes(it.category)) throw new Error(`${spec.label}: item ${n + 1} has an unknown category`);
    if (spec.categories && !spec.categories.includes(it.category as Category)) return;
    out.push({ ...it, id: `${spec.label}:${it.id}` });
  });
  return out;
}

/** Thresholds to sweep, highest first. The gate (the live threshold) must be one of them. */
export function parseThresholds(list: string, gate: number): number[] {
  const t = [...new Set(list.split(",").map(s => Number(s.trim())))].sort((a, b) => b - a);
  if (!t.length || t.some(x => !(x > 0 && x < 1))) throw new Error("--thresholds must be numbers between 0 and 1");
  if (!t.some(x => Math.abs(x - gate) < 1e-9)) throw new Error("--thresholds must include the gate");
  return t;
}

/** "lo,hi": the band below the gate where a rare shared word would let a memory wake. */
export function parseBand(s: string): { lo: number; hi: number } {
  const [lo, hi, extra] = s.split(",").map(x => Number(x.trim()));
  if (extra !== undefined || !(lo > 0 && hi < 1 && lo < hi)) throw new Error("--band must be lo,hi with 0 < lo < hi < 1");
  return { lo, hi };
}

/** Bridge rows for the questions' xv ids. The fresh copy keeps live ids, so an
 *  xv id resolves straight to the bridge row's live memory id. */
export function bridgeRowsForXv(items: EvalItem[], bridge: BridgeRow[]): BridgeRow[] {
  const want = new Set(items.filter(i => i.category !== "off_topic").map(i => i.expected?.xv_memory_id).filter((x): x is string => !!x));
  return bridge.filter(b => want.has(b.source_id));
}

/** Labels for similarity buckets with the swept thresholds as edges. */
export function bucketEdges(thresholds: number[]): { edge: number; label: string }[] {
  const f = (x: number) => x.toFixed(2);
  const t = [...thresholds].sort((a, b) => b - a);
  return t.map((x, i) => ({ edge: x, label: i === 0 ? `>= ${f(x)}` : `${f(x)}-${f(t[i - 1])}` }));
}
