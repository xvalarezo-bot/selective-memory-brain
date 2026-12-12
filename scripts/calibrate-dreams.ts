// Measures how well a dream pass would judge the labelled pairs in
// dream-cases.ts, across a range of thresholds, with the embedder the server
// would use. A pair is proposed when the similarity of the two summaries
// reaches the threshold, the same rule the database uses.
//
// Runs as part of `npm run calibrate:recall` (so the recall check in CI also
// checks dreams), or on its own with `npm run calibrate:dreams`.
//
// Precision comes before recall: every wrong dream is something the owner
// has to read and reject.

import { createEmbedder, type Embedder } from "../src/embeddings.js";
import { defaultDreamThresholds } from "../src/config.js";
import { DREAM_CASES } from "./dream-cases.js";

const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

/** Bars the default thresholds must meet under --check. Precision is the
 *  real bar. Recall is a floor against regressions: MiniLM scores many short
 *  related sentences well below its unrelated ones, so no threshold with
 *  precision 0.9 reaches recall 0.4 on these cases (0.525 gives 0.89 and 0.33).
 *  A missed dream costs nothing; a wrong one costs the owner's time. */
export const DREAM_BARS = { precision: 0.9, recall: 0.25, duplicatePrecision: 0.75 };

export interface DreamCalibration { ok: boolean; lines: string[]; summary: string[] }

export async function calibrateDreams(embedder: Embedder, provider: "local" | "openai" | "hash",
  thresholds = defaultDreamThresholds(provider)): Promise<DreamCalibration> {
  const texts: string[] = [];
  const label = new Map<string, "related" | "duplicate">();
  const add = (t: string) => { texts.push(t); return texts.length - 1; };
  for (const [a, b] of DREAM_CASES.related) label.set(`${add(a)}:${add(b)}`, "related");
  for (const [a, b] of DREAM_CASES.duplicate) label.set(`${add(a)}:${add(b)}`, "duplicate");
  for (const [a, b] of DREAM_CASES.nearMiss) { add(a); add(b); }
  for (const t of DREAM_CASES.alone) add(t);

  const vecs = await embedder.embedMany(texts);
  const pairs: { i: number; j: number; s: number; label: "related" | "duplicate" | null }[] = [];
  for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++)
    pairs.push({ i, j, s: cos(vecs[i], vecs[j]), label: label.get(`${i}:${j}`) ?? null });
  const positives = pairs.filter(p => p.label).length;

  // A dream should be proposed for a related or duplicate pair, and for nothing else.
  const score = (t: number) => {
    const fired = pairs.filter(p => p.s >= t);
    const tp = fired.filter(p => p.label).length, fp = fired.length - tp, fn = positives - tp;
    const precision = fired.length ? tp / fired.length : 1, recall = positives ? tp / positives : 0;
    return { t, tp, fp, fn, precision, recall };
  };
  // A proposal is asked as a possible duplicate at or above the duplicate
  // threshold: how many of those are really duplicates, and how many are unrelated.
  const dup = (t: number) => {
    const fired = pairs.filter(p => p.s >= t);
    const real = fired.filter(p => p.label === "duplicate").length;
    const unrelated = fired.filter(p => !p.label).length;
    return { t, asked: fired.length, real, unrelated, of: DREAM_CASES.duplicate.length,
      precision: fired.length ? real / fired.length : 1 };
  };

  const rows = [];
  for (let t = 0.3; t <= 0.9501; t += 0.025) rows.push(score(Math.round(t * 1000) / 1000));
  const dupRows = [];
  for (let t = 0.6; t <= 0.9501; t += 0.025) dupRows.push(dup(Math.round(t * 1000) / 1000));
  const now = score(thresholds.related), dnow = dup(thresholds.duplicate);

  const lines = [
    "", `dreams with ${embedder.name}: ${texts.length} memories, ${pairs.length} pairs, ${positives} labelled related or duplicate`, "",
    "threshold  precision  recall  wrong-dreams  missed",
    ...rows.map(r => `${r.t.toFixed(3).padStart(9)}  ${r.precision.toFixed(2).padStart(9)}  ${r.recall.toFixed(2).padStart(6)}  ${String(r.fp).padStart(12)}  ${String(r.fn).padStart(6)}`),
    "", "duplicate threshold  asked  real duplicates  unrelated",
    ...dupRows.map(r => `${r.t.toFixed(3).padStart(19)}  ${String(r.asked).padStart(5)}  ${`${r.real} of ${r.of}`.padStart(15)}  ${String(r.unrelated).padStart(9)}`),
    "",
    `dream threshold ${thresholds.related}: precision ${now.precision.toFixed(2)}, recall ${now.recall.toFixed(2)} (${now.fp} wrong, ${now.fn} missed)`,
    `duplicate threshold ${thresholds.duplicate}: asks ${dnow.asked}, ${dnow.real} of ${dnow.of} real duplicates, ${dnow.unrelated} unrelated`,
  ];
  const fired = pairs.filter(p => p.s >= thresholds.related).sort((a, b) => b.s - a.s);
  const wrong = fired.filter(p => !p.label);
  if (wrong.length) lines.push("wrong dreams:", ...wrong.map(p => `  ${p.s.toFixed(3)}  "${texts[p.i]}"  <->  "${texts[p.j]}"`));
  const missed = pairs.filter(p => p.label && p.s < thresholds.related).sort((a, b) => b.s - a.s);
  if (missed.length) lines.push("missed:", ...missed.map(p => `  ${p.s.toFixed(3)}  "${texts[p.i]}"  <->  "${texts[p.j]}"`));

  const summary = [
    `### Dreams with ${embedder.name}`, "",
    `Dream threshold **${thresholds.related}**: precision ${now.precision.toFixed(2)}, recall ${now.recall.toFixed(2)} (${now.fp} wrong, ${now.fn} missed of ${positives}). ` +
    `Duplicate threshold **${thresholds.duplicate}**: ${dnow.asked} asked, ${dnow.real} of ${dnow.of} real duplicates, ${dnow.unrelated} unrelated.`, "",
    "| threshold | precision | recall | wrong dreams | missed |", "|---|---|---|---|---|",
    ...rows.map(r => `| ${r.t.toFixed(3)} | ${r.precision.toFixed(2)} | ${r.recall.toFixed(2)} | ${r.fp} | ${r.fn} |`), "",
    "| duplicate threshold | asked | real duplicates | unrelated |", "|---|---|---|---|",
    ...dupRows.map(r => `| ${r.t.toFixed(3)} | ${r.asked} | ${r.real} of ${r.of} | ${r.unrelated} |`), "",
  ];
  const ok = now.precision >= DREAM_BARS.precision && now.recall >= DREAM_BARS.recall &&
    dnow.unrelated === 0 && dnow.precision >= DREAM_BARS.duplicatePrecision;
  return { ok, lines, summary };
}

async function main() {
  const provider = (process.env.EMBED_PROVIDER ?? "local") as "local" | "openai" | "hash";
  const r = await calibrateDreams(createEmbedder(provider), provider);
  console.log(r.lines.join("\n"));
  if (process.argv.includes("--check") && !r.ok) {
    console.error(`\nthe dream thresholds score below the bar (precision >= ${DREAM_BARS.precision}, recall >= ${DREAM_BARS.recall}, no unrelated pair asked as a duplicate)`);
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith("calibrate-dreams.ts")) main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(2); });
