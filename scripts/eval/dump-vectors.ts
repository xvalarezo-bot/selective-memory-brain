// TEMPORARY, removed in a later commit: prints the built-in model's vectors for
// the made-up texts, because the model can't be downloaded where the guard is built.
import { createHash } from "node:crypto";
import { type Embedder } from "../../src/embeddings.js";
import { HELD_OUT, WORD_ASKS } from "../bilingual-cases.js";
import { RECALL_CASES } from "../recall-cases.js";
import { build } from "./accents.js";
import { buildArms } from "./bilingual.js";

export async function dump(e: Embedder) {
  const texts = new Set<string>([...Object.values(HELD_OUT).flat(), ...Object.values(WORD_ASKS).flatMap(w => [w.en, w.es]), ...RECALL_CASES.flatMap(c => [c.summary, ...c.cues, ...c.fires, ...c.quiet])]);
  for (const b of [build(), buildArms()]) { for (const c of b.cases) texts.add(c.message); for (const m of Object.values(b.brains).flat()) for (const t of [m.summary, ...m.cues]) texts.add(t); }
  const list = [...texts];
  console.log(`VEC count ${list.length}`);
  for (let k = 0; k < list.length; k += 32) (await e.embedMany(list.slice(k, k + 32))).forEach((v, i) =>
    console.log(`VEC ${createHash("sha256").update(list[k + i]).digest("hex").slice(0, 16)} ${Buffer.from(new Float32Array(v).buffer).toString("base64")}`));
}
