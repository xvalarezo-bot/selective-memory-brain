// Temporary: prints MiniLM's vectors for made-up texts, since its weights can't be downloaded where the guard is written.
import { createHash } from "node:crypto";
import type { Embedder } from "../../src/embeddings.js";
import { ENGLISH, FOREIGN } from "../foreign-cues/texts.js";
import { EN_PAIRS, FOREIGN_CUES, HARD_ENGLISH_CUES, PROBES, QUIET2 } from "./dev-pool.js";
export const texts = () => { const old = new Set([...Object.values(PROBES).flat(), ...Object.values(QUIET2).flat(), ...EN_PAIRS.flat(), ...FOREIGN_CUES, ...HARD_ENGLISH_CUES]); return [...new Set([...ENGLISH, ...FOREIGN])].filter(t => !old.has(t)); };
export async function dump(e: Embedder) {
  const all = texts();
  (await e.embedMany(all)).forEach((v, i) => console.log(`VEC ${createHash("sha256").update(all[i]).digest("hex").slice(0, 16)} ${Buffer.from(new Float32Array(v).buffer).toString("base64")}`));
}
