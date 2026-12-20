// Gives every active memory's semantic cue a vector in the larger recall space
// (memory_cues.embedding_large), for `npm run reembed:large`. Only cues that
// have none are embedded, so a second run costs only what is new, and a run
// that stops part way can just be run again. Cues of archived memories and of
// memories waiting for review are never sent. The 384-number vectors are never
// touched. Reports counts, tokens and cost only: no text, ids or key.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { RecallEmbedder } from "./embeddings.js";
import { claimCues, embedAndSave, missingCues } from "./recall-fill.js";

/** USD per 1M tokens for text-embedding-3-large, as OpenAI's model page gave
 *  it on 2026-12-20. Only used for estimates and the cap. */
export const LARGE_PRICE_PER_M = 0.13;

/** Cues per API call and per save. */
export const REEMBED_BATCH = 50;

/** The most tokens a text can be billed as: its UTF-8 bytes, plus one. The
 *  model's byte-level tokenizer never makes a token from less than one byte,
 *  so this holds for any language and any length; the extra one covers an
 *  empty input. Used for the cap and the high estimate, never for the bill. */
export const tokenBound = (text: string) => Buffer.byteLength(text, "utf8") + 1;

export interface ReembedPlan {
  semanticCues: number;     // every semantic cue in scope
  missing: number;          // active memories' cues without a larger vector
  missingChars: number;
  tokensTypical: number;    // about 4 characters a token
  tokensHigh: number;       // the guaranteed bound (tokenBound)
  usdTypical: number;
  usdHigh: number;
}

export interface ReembedReport {
  embedded: number;         // cues sent
  saved: number;            // vectors saved (a cue changed or removed meanwhile is skipped)
  calls: number;
  tokens: number;           // as reported (tokensSoFar), or the bound when no count is given
  usd: number;
  stoppedAtCap: boolean;
}

const usd = (tokens: number) => tokens / 1e6 * LARGE_PRICE_PER_M;

/** What a run would embed and cost at most. Reads only; no API call. */
export async function planReembed(db: SupabaseClient, owner?: string): Promise<ReembedPlan> {
  let cq = db.from("memory_cues").select("id", { count: "exact", head: true }).eq("kind", "semantic");
  if (owner) cq = cq.eq("owner_id", owner);
  const { count, error } = await cq;
  if (error) throw new Error(`count cues: ${error.message}`);
  let missing = 0, chars = 0, high = 0, after: string | null = null;
  for (;;) {
    const rows = await missingCues(db, { owner, after, limit: 1000 });
    for (const r of rows) { missing++; chars += r.cue_text.length; high += tokenBound(r.cue_text); }
    if (rows.length < 1000) break;
    after = rows[rows.length - 1].id;
  }
  const tokensTypical = Math.ceil(chars / 4);
  return { semanticCues: count ?? 0, missing, missingChars: chars, tokensTypical, tokensHigh: high, usdTypical: usd(tokensTypical), usdHigh: usd(high) };
}

/** Embeds and saves missing cues a batch at a time. Each batch is cut so that
 *  what was spent plus the batch's guaranteed bound stays within maxUsd, so the
 *  cap holds whatever the texts are; the run stops when no cue fits. */
export async function runReembed(db: SupabaseClient, embedder: RecallEmbedder,
  opts: { maxUsd: number; tokensSoFar?: () => number; owner?: string }): Promise<ReembedReport> {
  const report: ReembedReport = { embedded: 0, saved: 0, calls: 0, tokens: 0, usd: 0, stoppedAtCap: false };
  const budget = opts.maxUsd / LARGE_PRICE_PER_M * 1e6;
  let bounded = 0;   // the bound of everything sent so far
  // What was spent: the reported count, or without one the bound of what was sent.
  const spent = () => (opts.tokensSoFar ? opts.tokensSoFar() : bounded);
  let after: string | null = null;
  for (;;) {
    const rows = await missingCues(db, { owner: opts.owner, after, limit: REEMBED_BATCH });
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    const fit: typeof rows = [];
    let next = 0;
    for (const r of rows) {
      const b = tokenBound(r.cue_text);
      if (spent() + next + b > budget + 1e-6) break;
      fit.push(r); next += b;
    }
    if (!fit.length) { report.stoppedAtCap = true; break; }
    const held = await claimCues(db, fit);
    if (held.length) {
      report.calls++;
      report.embedded += held.length;
      bounded += held.reduce((a, r) => a + tokenBound(r.cue_text), 0);
      report.saved += await embedAndSave(db, embedder, held, "backfill");
    }
    if (fit.length < rows.length) { report.stoppedAtCap = true; break; }
  }
  report.tokens = spent();
  report.usd = usd(report.tokens);
  return report;
}
