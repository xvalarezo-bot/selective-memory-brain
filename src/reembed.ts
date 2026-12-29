// Gives every active memory's semantic cue a vector in the larger recall space
// (memory_cues.embedding_large), for `npm run reembed:large`. Only cues that
// have none are embedded, so a second run costs only what is new, and a run
// that stops part way can just be run again. Only accounts that agreed to
// OpenAI are looked at (openai-consent.ts), and each request checks again.
// Cues of archived memories and of memories waiting for review are never sent. The 384-number vectors are never
// touched. Reports counts, tokens and cost only: no text, ids or key.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BudgetExceeded, ConsentMissing, LARGE_PRICE_PER_M, RetryDeferred, tokenBound, type RecallEmbedder } from "./embeddings.js";
import { claimCues, embedAndSave, missingCues } from "./recall-fill.js";
import { agreedOwners } from "./openai-consent.js";

/** Cues per API call and per save. */
export const REEMBED_BATCH = 50;

export { LARGE_PRICE_PER_M, tokenBound } from "./embeddings.js";

export interface ReembedPlan {
  accounts: number;         // accounts in scope that agreed to OpenAI; no other one is counted below
  semanticCues: number;     // every semantic cue in scope
  missing: number;          // active memories' cues without a larger vector
  missingChars: number;
  tokensTypical: number;    // about 4 characters a token
  tokensHigh: number;       // the guaranteed bound (tokenBound)
  usdTypical: number;
  usdHigh: number;
}

/** What a run did. What was used (calls, tokens, usd) is only what the API
 *  confirmed; what was held back against the cap (reservedTokens,
 *  reservedUsd) is the worst case, which is never less. */
export interface ReembedReport {
  embedded: number;         // cues whose batch came back with vectors
  saved: number;            // vectors saved (a cue changed or removed meanwhile is skipped)
  deferred: number;         // cues of failed batches that changed before a retry, left for the next run
  withheld: number;         // cues not sent because their account no longer agrees, or that couldn't be checked
  batches: number;          // batches of claimed cues
  calls: number;            // API requests sent, every attempt counted, retries included
  failedCalls: number;      // of those, the ones that failed
  tokens: number;           // input tokens the API confirmed (0 for a request that failed or gave no count)
  usd: number;              // the cost of the confirmed tokens
  reservedTokens: number;   // the most the requests sent could have cost, held against the cap
  reservedUsd: number;
  stoppedAtCap: boolean;
  /** It stopped because the service's daily ceiling was reached, or couldn't be counted (openai-spend.ts). */
  stoppedForToday: boolean;
}

const usd = (tokens: number) => tokens / 1e6 * LARGE_PRICE_PER_M;

/** The accounts a run may touch: those that agreed, or just `owner` if it did. */
async function inScope(db: SupabaseClient, owner?: string): Promise<string[]> {
  const agreed = await agreedOwners(db);
  return owner ? agreed.filter(o => o === owner.toLowerCase()) : agreed;
}

/** What a run would embed and cost at most. Reads only; no API call. */
export async function planReembed(db: SupabaseClient, owner?: string): Promise<ReembedPlan> {
  const owners = await inScope(db, owner);
  let cues = 0, missing = 0, chars = 0, high = 0;
  for (const o of owners) {
    const { count, error } = await db.from("memory_cues").select("id", { count: "exact", head: true }).eq("kind", "semantic").eq("owner_id", o);
    if (error) throw new Error(`count cues: ${error.message}`);
    cues += count ?? 0;
    let after: string | null = null;
    for (;;) {
      const rows = await missingCues(db, { owner: o, after, limit: 1000 });
      for (const r of rows) { missing++; chars += r.cue_text.length; high += tokenBound(r.cue_text); }
      if (rows.length < 1000) break;
      after = rows[rows.length - 1].id;
    }
  }
  const tokensTypical = Math.ceil(chars / 4);
  return { accounts: owners.length, semanticCues: cues, missing, missingChars: chars, tokensTypical, tokensHigh: high, usdTypical: usd(tokensTypical), usdHigh: usd(high) };
}

/** Embeds and saves missing cues a batch at a time, within maxUsd. Every
 *  request that could be billed, a retry included, first reserves the most it
 *  could cost (tokenBound of its texts); the run stops at the first one that
 *  doesn't fit, so the cap holds whatever the texts are and whether or not the
 *  API reports usage. `tokensSoFar` (the reported count) only raises what
 *  counts as spent, never lowers it. The report keeps the two apart: what the
 *  API confirmed, attempt by attempt, and what was reserved. A failed batch
 *  whose cues changed before its retry is not sent again; its cues are counted
 *  as deferred and the run goes on. An account that took its agreement back
 *  since the run began is left there and then, its cues counted as withheld.
 *  `today` counts each request against the service's daily ceiling too, the one
 *  live recall is held to; the first one it refuses ends the run. */
export async function runReembed(db: SupabaseClient, embedder: RecallEmbedder,
  opts: { maxUsd: number; tokensSoFar?: () => number; owner?: string; today?: (tokens: number) => Promise<boolean> }): Promise<ReembedReport> {
  const report: ReembedReport = { embedded: 0, saved: 0, deferred: 0, withheld: 0, batches: 0, calls: 0, failedCalls: 0,
    tokens: 0, usd: 0, reservedTokens: 0, reservedUsd: 0, stoppedAtCap: false, stoppedForToday: false };
  const budget = opts.maxUsd / LARGE_PRICE_PER_M * 1e6 + 1e-6;
  let reserved = 0;
  const spent = () => Math.max(reserved, report.tokens, opts.tokensSoFar?.() ?? 0);
  const reserve = (tokens: number) => {
    if (spent() + tokens > budget) return false;
    reserved += tokens;
    return true;
  };
  accounts: for (const owner of await inScope(db, opts.owner)) {
    let after: string | null = null;
    for (;;) {
      const rows = await missingCues(db, { owner, after, limit: REEMBED_BATCH });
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
      if (!fit.length) { report.stoppedAtCap = true; break accounts; }
      const held = await claimCues(db, fit);
      if (held.rows.length) {
        report.batches++;
        // An embedder that never asks to reserve is charged its bound once, and
        // one that never reports its requests is counted as one request.
        let asked = false, heard = false, refused = false;
        const reserveOnce = async (tokens: number) => {
          asked = true;
          if (!reserve(tokens)) return false;
          if (!opts.today || await opts.today(tokens).catch(() => false)) return true;
          reserved -= tokens;   // refused for today, so it is never sent
          report.stoppedForToday = true;
          return false;
        };
        const onAttempt = (u: { calls: number; inputTokens: number; failures: number }) => {
          heard = true;
          report.calls += u.calls;
          report.failedCalls += u.failures;
          report.tokens += u.inputTokens;
        };
        try {
          report.saved += await embedAndSave(db, embedder, held, "backfill", { reserve: reserveOnce, onAttempt });
          report.embedded += held.rows.length;
        } catch (err) {
          if (err instanceof BudgetExceeded) { report.stoppedAtCap = !report.stoppedForToday; refused = !heard; break accounts; }
          // Taken back since the run began: nothing more of this account's is sent.
          if (err instanceof ConsentMissing) { refused = !heard; report.withheld += held.rows.length; break; }
          if (err instanceof RetryDeferred) { report.deferred += held.rows.length; continue; }
          throw err;
        } finally {
          if (!asked && !refused) reserved += held.rows.reduce((a, r) => a + tokenBound(r.cue_text), 0);
          if (!heard && !refused) report.calls++;
        }
      }
      if (fit.length < rows.length) { report.stoppedAtCap = true; break accounts; }
    }
  }
  report.usd = usd(report.tokens);
  report.reservedTokens = Math.max(reserved, report.tokens);
  report.reservedUsd = usd(report.reservedTokens);
  return report;
}
