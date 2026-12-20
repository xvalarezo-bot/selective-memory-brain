// Gives every semantic cue a vector in the larger recall space
// (memory_cues.embedding_large), for `npm run reembed:large`. Only cues that
// have none are embedded, so a second run costs only what is new, and a run
// that stops part way can just be run again. The 384-number vectors are never
// touched. Reports counts, tokens and cost only: no text, ids or key.

import type { SupabaseClient } from "@supabase/supabase-js";
import { toPgVector, type RecallEmbedder } from "./embeddings.js";

/** USD per 1M tokens for text-embedding-3-large, as OpenAI's model page gave
 *  it on 2026-12-20. Only used for estimates and the cap. */
export const LARGE_PRICE_PER_M = 0.13;

/** Cues per API call and per save. */
export const REEMBED_BATCH = 50;

export interface ReembedPlan {
  semanticCues: number;     // every semantic cue, any account
  missing: number;          // without a larger vector
  missingChars: number;
  /** Estimated tokens: about 4 characters a token typically, 2 at worst. */
  tokensTypical: number;
  tokensHigh: number;
  usdTypical: number;
  usdHigh: number;
}

export interface ReembedReport {
  embedded: number;         // vectors made
  saved: number;            // vectors saved (a cue changed or removed meanwhile is skipped)
  calls: number;
  tokens: number;           // as the API reported them
  usd: number;
  stoppedAtCap: boolean;
}

const usd = (tokens: number) => tokens / 1e6 * LARGE_PRICE_PER_M;

type CueRow = { id: string; owner_id: string; cue_text: string };

async function missingPage(db: SupabaseClient, after: string | null, limit: number, owner?: string): Promise<CueRow[]> {
  let q = db.from("memory_cues").select("id, owner_id, cue_text")
    .eq("kind", "semantic").is("embedding_large", null).order("id").limit(limit);
  if (owner) q = q.eq("owner_id", owner);
  if (after) q = q.gt("id", after);
  const { data, error } = await q;
  if (error) throw new Error(`read cues: ${error.message}`);
  return (data ?? []) as CueRow[];
}

/** What a run would embed and roughly cost. Reads only; no API call. */
export async function planReembed(db: SupabaseClient, owner?: string): Promise<ReembedPlan> {
  let cq = db.from("memory_cues").select("id", { count: "exact", head: true }).eq("kind", "semantic");
  if (owner) cq = cq.eq("owner_id", owner);
  const { count, error } = await cq;
  if (error) throw new Error(`count cues: ${error.message}`);
  let missing = 0, chars = 0, after: string | null = null;
  for (;;) {
    const rows = await missingPage(db, after, 1000, owner);
    for (const r of rows) { missing++; chars += r.cue_text.length; }
    if (rows.length < 1000) break;
    after = rows[rows.length - 1].id;
  }
  const tokensTypical = Math.ceil(chars / 4), tokensHigh = Math.ceil(chars / 2);
  return { semanticCues: count ?? 0, missing, missingChars: chars, tokensTypical, tokensHigh, usdTypical: usd(tokensTypical), usdHigh: usd(tokensHigh) };
}

/** Embeds and saves every missing cue, a batch at a time, and stops before a
 *  batch whose worst case would take the reported spend past maxUsd. */
export async function runReembed(db: SupabaseClient, embedder: RecallEmbedder,
  opts: { maxUsd: number; tokensSoFar?: () => number; owner?: string }): Promise<ReembedReport> {
  const report: ReembedReport = { embedded: 0, saved: 0, calls: 0, tokens: 0, usd: 0, stoppedAtCap: false };
  let after: string | null = null;
  for (;;) {
    const rows = await missingPage(db, after, REEMBED_BATCH, opts.owner);
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    const highNext = usd(Math.ceil(rows.reduce((a, r) => a + r.cue_text.length, 0) / 2));
    const spent = usd(opts.tokensSoFar?.() ?? 0);
    if (spent + highNext > opts.maxUsd) { report.stoppedAtCap = true; break; }
    const vectors = await embedder.embedMany(rows.map(r => r.cue_text), "backfill");
    report.calls++;
    if (vectors.length !== rows.length) throw new Error("embedding returned the wrong number of vectors");
    report.embedded += vectors.length;
    const byOwner = new Map<string, { id: string; text: string; embedding: string }[]>();
    rows.forEach((r, i) => {
      const list = byOwner.get(r.owner_id) ?? [];
      list.push({ id: r.id, text: r.cue_text, embedding: toPgVector(vectors[i]) });
      byOwner.set(r.owner_id, list);
    });
    for (const [owner, list] of byOwner) {
      const { data, error } = await db.rpc("brain_cue_large_set", { p_owner: owner, p_rows: list });
      if (error) throw new Error(`save vectors: ${error.message}`);
      report.saved += Number(data ?? 0);
    }
  }
  report.tokens = opts.tokensSoFar?.() ?? 0;
  report.usd = usd(report.tokens);
  return report;
}
