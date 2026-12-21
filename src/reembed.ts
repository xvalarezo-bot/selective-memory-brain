// Gives every active memory's semantic cue a vector in the larger recall space
// (memory_cues.embedding_large), for `npm run reembed:large`. Only cues that
// have none are embedded, so a second run costs only what is new, and a run
// that stops part way can just be run again. Cues of archived memories and of
// memories waiting for review are never sent. The 384-number vectors are never
// touched. Reports counts, tokens and cost only: no text, ids or key.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BudgetExceeded, tokenBound, type RecallEmbedder } from "./embeddings.js";
import { claimCues, embedAndSave, missingCues } from "./recall-fill.js";

/** USD per 1M tokens for text-embedding-3-large, as OpenAI's model page gave
 *  it on 2026-12-20. Only used for estimates and the cap. */
export const LARGE_PRICE_PER_M = 0.13;

/** Cues per API call and per save. */
export const REEMBED_BATCH = 50;

export { tokenBound } from "./embeddings.js";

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

/** Embeds and saves missing cues a batch at a time, within maxUsd. Every
 *  request that could be billed, a retry included, first reserves the most it
 *  could cost (tokenBound of its texts); the run stops at the first one that
 *  doesn't fit, so the cap holds whatever the texts are and whether or not the
 *  API reports usage. `tokensSoFar` (the reported count) only raises what
 *  counts as spent, never lowers it. */
export async function runReembed(db: SupabaseClient, embedder: RecallEmbedder,
  opts: { maxUsd: number; tokensSoFar?: () => number; owner?: string }): Promise<ReembedReport> {
  const report: ReembedReport = { embedded: 0, saved: 0, calls: 0, tokens: 0, usd: 0, stoppedAtCap: false };
  const budget = opts.maxUsd / LARGE_PRICE_PER_M * 1e6 + 1e-6;
  let reserved = 0;
  const spent = () => Math.max(reserved, opts.tokensSoFar?.() ?? 0);
  const reserve = (tokens: number) => {
    if (spent() + tokens > budget) return false;
    reserved += tokens;
    return true;
  };
  let after: string | null = null;
  for (;;) {
    const rows = await missingCues(db, { owner: opts.owner, after, limit: REEMBED_BATCH });
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    // As many as fit in what is left for one attempt.
    const fit: typeof rows = [];
    let next = 0;
    for (const r of rows) {
      const b = tokenBound(r.cue_text);
      if (spent() + next + b > budget) break;
      fit.push(r); next += b;
    }
    if (!fit.length) { report.stoppedAtCap = true; break; }
    const held = await claimCues(db, fit);
    if (held.length) {
      report.calls++;
      // An embedder that never asks to reserve is charged its bound once.
      let asked = false;
      const reserveOnce = (tokens: number) => { asked = true; return reserve(tokens); };
      try {
        report.saved += await embedAndSave(db, embedder, held, "backfill", { reserve: reserveOnce });
        report.embedded += held.length;
      } catch (err) {
        if (err instanceof BudgetExceeded) { report.stoppedAtCap = true; break; }
        throw err;
      } finally {
        if (!asked) reserved += held.reduce((a, r) => a + tokenBound(r.cue_text), 0);
      }
    }
    if (fit.length < rows.length) { report.stoppedAtCap = true; break; }
  }
  report.tokens = spent();
  report.usd = usd(report.tokens);
  return report;
}
