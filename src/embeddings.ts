// Turns cue text and messages into 384-number vectors for meaning-based recall.
//
//  local  (default) all-MiniLM-L6-v2 running inside the server. No API key and
//         nothing leaves the server. The ~25 MB model downloads once and is cached.
//  openai text-embedding-3-small, shortened to 384 numbers. Needs OPENAI_API_KEY.
//         Only for scoring the made-up cases in scripts/calibrate-*.ts: the
//         server and the importer refuse it, because it would send every
//         account's text whether or not its owner agreed.
//  hash   a tiny word/letter hashing scheme with no model at all. Good for
//         tests and offline development; it matches shared words, not meaning.
//
// Recall can also run in a second, larger space (RECALL_EMBEDDER, see
// createRecallEmbedder below): OpenAI text-embedding-3-large at its full 3,072
// numbers, kept in memory_cues.embedding_large beside the 384-number vectors.
// The 384-number vectors are still made for every cue, so dreams keep working
// and turning the larger space off returns recall to them at once.

import { createHash } from "node:crypto";
import { seenAsForeign } from "./meaning-guard.js";
import { normalizeText } from "./text.js";
import type { EmbeddingLane, EmbeddingUsage } from "./admin-counters.js";

export const EMBEDDING_DIM = 384;
/** text-embedding-3-large at its default size, as the Dec 2026 benchmark measured it. */
export const RECALL_DIM = 3072;
export const RECALL_MODEL = "text-embedding-3-large";
/** USD per 1M tokens for text-embedding-3-large, as OpenAI's pricing page gave
 *  it on 2026-12-27. Used for estimates and for both caps, never for a bill. */
export const LARGE_PRICE_PER_M = 0.13;

export interface Embedder {
  readonly name: string;
  /** Only on a model that finds any two texts in other languages alike: whether
   *  it sees a cue, by its vector, as one of those (meaning-guard.ts). */
  readonly foreign?: (vec: number[]) => boolean;
  embedMany(texts: string[]): Promise<number[][]>;
}

export type RecallProvider = "openai-large" | "hash-large";

/** An embedder for the larger recall space. `lane` only labels the usage
 *  count (src/admin-counters.ts); it never changes what is sent. */
export interface RecallEmbedder {
  readonly name: string;
  readonly dims: number;
  embedMany(texts: string[], lane: EmbeddingLane, opts: EmbedOptions): Promise<number[][]>;
}

/** Options for one call.
 *  - `allowed` is asked right before every request, a later batch and a retry
 *    included: whether the owner of these texts has agreed to send them
 *    (mayUseOpenAI). It can't be left out. Anything but true, or an error,
 *    sends nothing and the call throws ConsentMissing.
 *  - `reserve` is asked before every request that could be billed (a retry
 *    too) for the most it could cost, and counts it (openai-spend.ts). It
 *    can't be left out either. Anything but true, or an error, means stop, and
 *    the call throws BudgetExceeded without sending anything more.
 *  - `beforeRetry` is asked before a batch is sent a second time, with where
 *    that batch starts in `texts` and how many it holds. Cue callers use it to
 *    read the cues again, so a cue whose memory was archived, sent back to
 *    review or edited after the first attempt is never sent again; false (or
 *    an error) leaves the batch for later, and the call throws RetryDeferred.
 *  - `onAttempt` hears every request sent, successful or not, with what the
 *    API confirmed, the same numbers the usage sink gets. */
export interface EmbedOptions {
  allowed: () => Promise<boolean> | boolean;
  reserve: (tokens: number) => Promise<boolean> | boolean;
  beforeRetry?: (start: number, count: number) => Promise<boolean> | boolean;
  onAttempt?: (u: EmbeddingUsage) => void;
}

export class BudgetExceeded extends Error {
  constructor() { super("the spend cap was reached, or the spending could not be counted; nothing more was sent"); this.name = "BudgetExceeded"; }
}

/** The owner of these texts has not agreed to send them, or it couldn't be
 *  checked. Nothing was sent. */
export class ConsentMissing extends Error {
  constructor() { super("the account has not agreed to OpenAI; nothing was sent"); this.name = "ConsentMissing"; }
}

/** A failed batch whose cues changed before its retry: nothing more was sent,
 *  and the cues wait for the next sweep or run. */
export class RetryDeferred extends Error {
  constructor() { super("a batch's cues changed before its retry; left for the next sweep"); this.name = "RetryDeferred"; }
}

/** The most tokens a text can be billed as: its UTF-8 bytes, plus one. The
 *  model's byte-level tokenizer never makes a token from less than one byte,
 *  so this holds for any language and any length; the extra one covers an
 *  empty input. Used for caps and high estimates, never for the bill. */
export const tokenBound = (text: string) => Buffer.byteLength(text, "utf8") + 1;

/** Where each API call's usage goes: AdminCounters.recordEmbeddingUsage. */
export type UsageSink = (lane: EmbeddingLane, usage: EmbeddingUsage) => void;

export function createRecallEmbedder(provider: RecallProvider, onUsage: UsageSink = () => {},
  env: NodeJS.ProcessEnv = process.env): RecallEmbedder {
  if (provider === "hash-large") return new HashLargeEmbedder();
  return new OpenAILargeEmbedder(env.OPENAI_API_KEY ?? "", onUsage);
}

export function createEmbedder(provider: "local" | "openai" | "hash"): Embedder {
  if (provider === "hash") return new HashEmbedder();
  if (provider === "openai") return new OpenAIEmbedder(process.env.OPENAI_API_KEY ?? "");
  return new LocalEmbedder();
}

class LocalEmbedder implements Embedder {
  readonly name = "local:all-MiniLM-L6-v2";
  readonly foreign = seenAsForeign;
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
          "). Run `npm run warmup` once with internet access.");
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

/** At most this many texts go in one API request (OpenAI takes up to 2,048). */
export const OPENAI_BATCH = 100;
const OPENAI_TIMEOUT_MS = 6_000;

/** OpenAI text-embedding-3-large at its full 3,072 numbers: no `dimensions`
 *  setting and no query or document mode, the way the Dec 2026 benchmark
 *  (embed-bench.mts, gate-bench.mts) embedded cues and questions. The key is
 *  read from the environment, which Cloud Run fills from Secret Manager; it is
 *  never logged, and an API error names only its status, never the answer's
 *  body, which can echo what was sent. */
/** One API call's usage, for the counter: input tokens as the API reported them (0 when it failed). */
const usage = (inputTokens: number, failed: boolean): EmbeddingUsage =>
  ({ provider: "openai", model: RECALL_MODEL, calls: 1, inputTokens, failures: failed ? 1 : 0 });

export class OpenAILargeEmbedder implements RecallEmbedder {
  readonly name = `openai:${RECALL_MODEL}`;
  readonly dims = RECALL_DIM;
  constructor(private key: string, private onUsage: UsageSink = () => {},
    private fetchImpl: typeof fetch = (...a) => fetch(...a), private retryDelayMs = 500) {
    if (!key) throw new Error("RECALL_EMBEDDER=openai-large needs OPENAI_API_KEY");
  }

  async embedMany(texts: string[], lane: EmbeddingLane, opts: EmbedOptions): Promise<number[][]> {
    const out: number[][] = [];
    for (let k = 0; k < texts.length; k += OPENAI_BATCH) out.push(...await this.batch(texts.slice(k, k + OPENAI_BATCH), k, lane, opts));
    return out;
  }

  /** Every request sent is counted once, as it ends: a call, the input tokens
   *  the API confirmed (0 when it failed or gave no count) and whether it
   *  failed. What is reserved against a cap is the caller's, never counted here. */
  private report(lane: EmbeddingLane, opts: EmbedOptions, u: EmbeddingUsage) {
    this.onUsage(lane, u);
    opts.onAttempt?.(u);
  }

  private async batch(texts: string[], start: number, lane: EmbeddingLane, opts: EmbedOptions): Promise<number[][]> {
    if (!texts.length) return [];
    // A lost answer may still have been billed, so every attempt reserves the
    // batch's whole bound before it is sent.
    const bound = texts.reduce((a, t) => a + tokenBound(t), 0);
    let status = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) {
        await new Promise(r => setTimeout(r, this.retryDelayMs));
        // The texts may have stopped being sendable while the first attempt
        // ran: ask before sending them again.
        let again = true;
        if (opts.beforeRetry) {
          try { again = await opts.beforeRetry(start, texts.length); } catch { again = false; }
        }
        if (!again) throw new RetryDeferred();
      }
      let agreed = false;
      try { agreed = (await opts?.allowed?.()) === true; } catch { /* no clear yes is a no */ }
      if (!agreed) throw new ConsentMissing();
      let fits = false;
      try { fits = (await opts.reserve?.(bound)) === true; } catch { /* not counted, so not sent */ }
      if (!fits) throw new BudgetExceeded();
      let r: Response;
      try {
        r = await this.fetchImpl("https://api.openai.com/v1/embeddings", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.key}` },
          body: JSON.stringify({ model: RECALL_MODEL, input: texts }),
          signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
        });
      } catch (err) {
        status = 0;
        this.report(lane, opts, usage(0, true));
        if (attempt === 0) continue;
        throw new Error(`embedding API unreachable (${(err as Error)?.name === "TimeoutError" ? "timed out" : "network error"})`);
      }
      status = r.status;
      if (r.ok) {
        const data: any = await r.json().catch(() => null);
        const tokens = Number(data?.usage?.prompt_tokens ?? data?.usage?.total_tokens ?? 0);
        const vectors = orderedVectors(data, texts.length);
        this.report(lane, opts, usage(Number.isFinite(tokens) && tokens >= 0 ? tokens : 0, !vectors));
        if (!vectors) throw new Error("unexpected embedding API response");
        return vectors;
      }
      await r.body?.cancel().catch(() => {});
      this.report(lane, opts, usage(0, true));
      // Busy or failing on OpenAI's side: one more try. Anything else (a bad
      // key, a refused input) will not change on a retry.
      if (attempt === 0 && (status === 429 || status >= 500)) continue;
      break;
    }
    throw new Error(`embedding API error ${status}`);
  }
}

/** A usable vector in the larger space: exactly RECALL_DIM finite numbers and
 *  not all zero (a zero vector has no direction, so every cosine is undefined). */
export function isRecallVector(v: unknown): v is number[] {
  if (!Array.isArray(v) || v.length !== RECALL_DIM) return false;
  let norm = 0;
  for (const x of v) {
    if (typeof x !== "number" || !Number.isFinite(x)) return false;
    norm += x * x;
  }
  return norm > 1e-12;
}

/** The answer's vectors in input order, or null unless every input has exactly
 *  one answer (each index 0..n-1 once) holding a usable vector. */
function orderedVectors(data: any, n: number): number[][] | null {
  if (!Array.isArray(data?.data) || data.data.length !== n) return null;
  const out: (number[] | undefined)[] = new Array(n);
  for (const row of data.data) {
    const i = row?.index;
    if (!Number.isInteger(i) || i < 0 || i >= n || out[i] !== undefined || !isRecallVector(row?.embedding)) return null;
    out[i] = row.embedding;
  }
  return out as number[][];
}

/** Tests only: the hash scheme at 3,072 numbers, so the larger recall space can
 *  be exercised end to end with no key and no network. Refused in production. */
export class HashLargeEmbedder implements RecallEmbedder {
  readonly name = "hash-large";
  readonly dims = RECALL_DIM;
  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map(t => hashEmbed(t, RECALL_DIM));
  }
}

export class HashEmbedder implements Embedder {
  readonly name = "hash";
  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map(t => hashEmbed(t));
  }
}

function bucket(feature: string, dim: number): [number, number] {
  const h = createHash("sha1").update(feature).digest();
  return [h.readUInt32BE(0) % dim, h[4] & 1 ? 1 : -1];
}

export function hashEmbed(text: string, dim = EMBEDDING_DIM): number[] {
  const v = new Array<number>(dim).fill(0);
  const words = normalizeText(text).split(" ").filter(Boolean);
  for (const w of words) {
    const [i, s] = bucket("w:" + w, dim); v[i] += 2 * s;
    const padded = `#${w}#`;
    for (let k = 0; k + 3 <= padded.length; k++) { const [j, t] = bucket("g:" + padded.slice(k, k + 3), dim); v[j] += 0.5 * t; }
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
