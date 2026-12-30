// Measures how well meaning-based cue recall fires on the labelled cases in
// recall-cases.ts, across a range of thresholds, with the embedder the server
// would use (EMBED_PROVIDER, default local MiniLM).
//
//   npm run calibrate:recall                 # local MiniLM (downloads ~25 MB once)
//   EMBED_PROVIDER=openai npm run calibrate:recall
//   npm run calibrate:recall -- --check      # exit 1 if the default threshold scores poorly
//
// It also prints how much two-language cues help with this embedder, without
// and with the guard on cues in other languages (made-up cases, by meaning only;
// see eval/bilingual.ts and foreign-cues/check.ts). With --check the guard's
// rules and targets have to hold.
//
// It then checks the dream thresholds on the pairs in dream-cases.ts with the
// same embedder (see calibrate-dreams.ts), so the recall check in CI covers both.
//
// A message "fires" a memory when its similarity to any cue (or the summary)
// reaches the threshold, the same rule the database uses.

import { createEmbedder } from "../src/embeddings.js";
import { defaultThreshold } from "../src/config.js";
import { RECALL_CASES } from "./recall-cases.js";
import { brokenTargets, byMeaning, guardTable, tables } from "./eval/bilingual.js";
import { checkRules, RULE_SETS } from "./foreign-cues/check.js";
import { DREAM_BARS, calibrateDreams } from "./calibrate-dreams.js";

const provider = (process.env.EMBED_PROVIDER ?? "local") as "local" | "openai" | "hash";
const current = Number(process.env.SEMANTIC_THRESHOLD ?? defaultThreshold(provider));
const check = process.argv.includes("--check");

const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

async function main() {
  const embedder = createEmbedder(provider);
  // Score every message against every memory, so a message can also wrongly
  // wake a memory it was never written for.
  const memories = RECALL_CASES.map(c => ({ summary: c.summary, cueTexts: [c.summary, ...c.cues] }));
  const messages = RECALL_CASES.flatMap((c, i) => [
    ...c.fires.map(text => ({ text, target: i })),
    ...c.quiet.map(text => ({ text, target: -1 })),
  ]);
  const cueVecs = await Promise.all(memories.map(m => embedder.embedMany(m.cueTexts)));
  const msgVecs = await embedder.embedMany(messages.map(m => m.text));

  // best[m][k] = highest similarity of message m to any cue of memory k
  const best = msgVecs.map(v => cueVecs.map(cs => Math.max(...cs.map(c => cos(v, c)))));

  const score = (t: number) => {
    let tp = 0, fp = 0, fn = 0;
    messages.forEach((m, i) => best[i].forEach((s, k) => {
      const should = m.target === k, did = s >= t;
      if (should && did) tp++; else if (!should && did) fp++; else if (should && !did) fn++;
    }));
    const precision = tp + fp ? tp / (tp + fp) : 1;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    return { t, tp, fp, fn, precision, recall, f1 };
  };

  const rows = [];
  for (let t = 0.2; t <= 0.8001; t += 0.025) rows.push(score(Math.round(t * 1000) / 1000));
  const top = rows.reduce((a, b) => (b.f1 > a.f1 ? b : a));
  const now = score(current);

  console.log(`embedder: ${embedder.name}`);
  console.log(`cases: ${memories.length} memories, ${messages.length} messages\n`);
  console.log("threshold  precision  recall   f1     wrong-fires  missed");
  for (const r of rows)
    console.log(`${r.t.toFixed(3).padStart(9)}  ${r.precision.toFixed(2).padStart(9)}  ${r.recall.toFixed(2).padStart(6)}  ${r.f1.toFixed(3)}  ${String(r.fp).padStart(11)}  ${String(r.fn).padStart(6)}${r.t === top.t ? "  <- best" : ""}`);
  console.log(`\ncurrent threshold ${current}: precision ${now.precision.toFixed(2)}, recall ${now.recall.toFixed(2)}, f1 ${now.f1.toFixed(3)}`);
  console.log(`best threshold ${top.t}: precision ${top.precision.toFixed(2)}, recall ${top.recall.toFixed(2)}, f1 ${top.f1.toFixed(3)}`);

  if (process.argv.includes("--verbose")) {
    console.log(`\nmisses and wrong fires at ${current}:`);
    messages.forEach((m, i) => best[i].forEach((s, k) => {
      const should = m.target === k, did = s >= current;
      if (should !== did) console.log(`${did ? "WRONG" : "MISS "} ${s.toFixed(3)}  "${m.text}"  ->  ${memories[k].summary}`);
    }));
  }
  const { without, guarded } = await byMeaning(embedder, current, 5);
  const rules = embedder.foreign ? await Promise.all(RULE_SETS.map(set => checkRules(embedder, current, set))) : [];
  const broken = embedder.foreign ? [...brokenTargets(without, guarded), ...rules.flatMap(x => x.broken)] : [];
  const bilingual = [...(embedder.foreign ? [...rules.flatMap(x => [...x.lines, ""]), ...guardTable(without, guarded), ""] : []), ...tables(guarded)];
  console.log(["", "cues in one language against cues in two", ...bilingual].join("\n"));
  const dreams = await calibrateDreams(embedder, provider);
  console.log(dreams.lines.join("\n"));

  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `### Recall with ${embedder.name}`, "",
      `Current threshold **${current}**: precision ${now.precision.toFixed(2)}, recall ${now.recall.toFixed(2)}, F1 ${now.f1.toFixed(3)}. ` +
      `Best threshold **${top.t}**: precision ${top.precision.toFixed(2)}, recall ${top.recall.toFixed(2)}, F1 ${top.f1.toFixed(3)}.`, "",
      "| threshold | precision | recall | F1 | wrong fires | missed |", "|---|---|---|---|---|---|",
      ...rows.map(r => `| ${r.t.toFixed(3)} | ${r.precision.toFixed(2)} | ${r.recall.toFixed(2)} | ${r.f1.toFixed(3)} | ${r.fp} | ${r.fn} |`), "",
      "### Cues in one language against cues in two", "", "```", ...bilingual, "```", "",
      ...dreams.summary,
    ].join("\n"));
  }
  if (check && (now.precision < 0.8 || now.recall < 0.6)) {
    console.error(`\nthe current threshold scores below the bar (precision >= 0.8, recall >= 0.6)`);
    process.exit(1);
  }
  if (check && broken.length) {
    console.error(`\nthe guard on the built-in model misses its targets:\n${broken.join("\n")}`);
    process.exit(1);
  }
  if (check && !dreams.ok) {
    console.error(`\nthe dream thresholds score below the bar (precision >= ${DREAM_BARS.precision}, recall >= ${DREAM_BARS.recall}, no unrelated pair asked as a duplicate)`);
    process.exit(1);
  }
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(2); });
