// Learns the direction in src/foreign-direction.ts: logistic regression on the
// built-in model's vectors of texts.ts, English against ten other languages.
//
//   npx tsx scripts/foreign-cues/train.ts          prints the constant to paste
//
// Only needed again if the model or the texts change. The numbers come out the
// same on every run; another processor may differ in the last digits.
import { createEmbedder } from "../../src/embeddings.js";
import { ENGLISH, FOREIGN } from "./texts.js";

const DECAY = 3e-4, STEPS = 400, RATE = 4;

/** The weights, then the bias. Above 0 is another language. */
export function fit(foreign: number[][], english: number[][]): number[] {
  const x = [...foreign, ...english], dim = x[0].length, w = new Float64Array(dim + 1), speed = new Float64Array(dim + 1);
  const score = (v: number[]) => { let s = w[dim]; for (let i = 0; i < dim; i++) s += w[i] * v[i]; return s; };
  for (let step = 0; step < STEPS; step++) {
    const slope = new Float64Array(dim + 1);
    x.forEach((v, k) => {
      const off = (1 / (1 + Math.exp(-score(v))) - (k < foreign.length ? 1 : 0)) / x.length;
      for (let i = 0; i < dim; i++) slope[i] += off * v[i];
      slope[dim] += off;
    });
    for (let i = 0; i <= dim; i++) { speed[i] = 0.9 * speed[i] + slope[i] + (i < dim ? DECAY * w[i] : 0); w[i] -= RATE * speed[i]; }
  }
  return [...w];
}

/** One signed byte a number, with the scale beside them. */
export function pack(w: number[]): { scale: number; bytes: string } {
  const scale = Math.max(...w.map(Math.abs)) / 127;
  return { scale: Number(scale.toPrecision(6)), bytes: Buffer.from(Int8Array.from(w, v => Math.round(v / scale)).buffer).toString("base64") };
}

async function main() {
  const e = createEmbedder("local");
  const { scale, bytes } = pack(fit(await e.embedMany([...new Set(FOREIGN)]), await e.embedMany([...new Set(ENGLISH)])));
  console.log(`export const SCALE = ${scale};\nexport const BYTES = "${bytes}";`);
}

if (process.argv[1]?.endsWith("train.ts")) main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
