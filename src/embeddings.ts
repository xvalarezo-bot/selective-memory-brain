// Turns cue text and messages into 384-number vectors for meaning-based recall.
//
//  local  (default) all-MiniLM-L6-v2 running inside the server. No API key and
//         nothing leaves the server. The ~25 MB model downloads once and is cached.
//  openai text-embedding-3-small, shortened to 384 numbers. Needs OPENAI_API_KEY.
//  hash   a tiny word/letter hashing scheme with no model at all. Good for
//         tests and offline development; it matches shared words, not meaning.

import { createHash } from "node:crypto";
import { normalizeText } from "./text.js";

export const EMBEDDING_DIM = 384;

export interface Embedder {
  readonly name: string;
  embedMany(texts: string[]): Promise<number[][]>;
}

export function createEmbedder(provider: "local" | "openai" | "hash"): Embedder {
  if (provider === "hash") return new HashEmbedder();
  if (provider === "openai") return new OpenAIEmbedder(process.env.OPENAI_API_KEY ?? "");
  return new LocalEmbedder();
}

class LocalEmbedder implements Embedder {
  readonly name = "local:all-MiniLM-L6-v2";
  private pipe: Promise<any> | null = null;

  private load(): Promise<any> {
    if (!this.pipe) {
      this.pipe = (async () => {
        const mod: any = await import("@huggingface/transformers");
        if (process.env.TRANSFORMERS_CACHE) mod.env.cacheDir = process.env.TRANSFORMERS_CACHE;
        return mod.pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
      })().catch(err => {
        this.pipe = null;
        throw new Error("local embedding model is not available (" + (err?.message ?? err) +
          "). Run `npm run warmup` once with internet access, or set EMBED_PROVIDER=openai or hash.");
      });
    }
    return this.pipe;
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const pipe = await this.load();
    const out: number[][] = [];
    for (const t of texts) {
      const r = await pipe(t, { pooling: "mean", normalize: true });
      out.push(Array.from(r.data as Float32Array));
    }
    return out;
  }
}

class OpenAIEmbedder implements Embedder {
  readonly name = "openai:text-embedding-3-small@384";
  constructor(private key: string) {}
  async embedMany(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const r = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.key}` },
      body: JSON.stringify({ model: "text-embedding-3-small", input: texts, dimensions: EMBEDDING_DIM }),
    });
    if (!r.ok) throw new Error(`embedding API error ${r.status}`);
    const data: any = await r.json();
    const rows = Array.isArray(data?.data) ? [...data.data].sort((a: any, b: any) => a.index - b.index) : [];
    if (rows.length !== texts.length || rows.some((x: any) => !Array.isArray(x?.embedding)))
      throw new Error("unexpected embedding API response");
    return rows.map((x: any) => x.embedding as number[]);
  }
}

export class HashEmbedder implements Embedder {
  readonly name = "hash";
  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map(t => hashEmbed(t));
  }
}

function bucket(feature: string): [number, number] {
  const h = createHash("sha1").update(feature).digest();
  return [h.readUInt32BE(0) % EMBEDDING_DIM, h[4] & 1 ? 1 : -1];
}

export function hashEmbed(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  const words = normalizeText(text).split(" ").filter(Boolean);
  for (const w of words) {
    const [i, s] = bucket("w:" + w); v[i] += 2 * s;
    const padded = `#${w}#`;
    for (let k = 0; k + 3 <= padded.length; k++) { const [j, t] = bucket("g:" + padded.slice(k, k + 3)); v[j] += 0.5 * t; }
  }
  const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
  return v.map(x => x / norm);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export function toPgVector(v: number[]): string {
  return `[${v.map(x => (Number.isFinite(x) ? x : 0).toFixed(6)).join(",")}]`;
}
