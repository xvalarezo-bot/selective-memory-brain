// The token counter for paid embedding calls (RECALL_EMBEDDER=openai-large).
//
// Every OpenAI call adds its token count, as the API reported it, to a running
// total in memory, by day (UTC), model and purpose:
//   query     a message or search embedded for recall
//   backfill  cues the server embedded because they had no larger vector yet
//   reembed   cues embedded by `npm run reembed:large`
// Every few seconds, and when the server stops, the totals are added to
// public.embedding_usage (one row per day, model and purpose). Only counts are
// kept: no text, no account, no key.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmbeddingCall, UsagePurpose } from "./embeddings.js";

/** USD per 1M tokens for text-embedding-3-large, as OpenAI's model page gave
 *  it on 2026-12-20. Only used to print estimates; the counter keeps tokens. */
export const LARGE_PRICE_PER_M = 0.13;

export interface UsageTotals { calls: number; errors: number; inputs: number; tokens: number }
type Key = string; // day|model|purpose

export class EmbeddingUsage {
  private pending = new Map<Key, UsageTotals>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  /** Everything counted since this process started, by purpose. */
  readonly sinceStart = new Map<UsagePurpose, UsageTotals>();

  constructor(private db: SupabaseClient | null, private flushMs = 10_000, private now = () => new Date()) {}

  record = (purpose: UsagePurpose, call: EmbeddingCall): void => {
    const day = this.now().toISOString().slice(0, 10);
    const key = `${day}|${call.model}|${purpose}`;
    for (const [map, k] of [[this.pending, key], [this.sinceStart, purpose]] as const) {
      const t = (map as Map<string, UsageTotals>).get(k) ?? { calls: 0, errors: 0, inputs: 0, tokens: 0 };
      t.calls += 1; t.errors += call.ok ? 0 : 1; t.inputs += call.inputs; t.tokens += Math.max(0, Math.round(call.tokens));
      (map as Map<string, UsageTotals>).set(k, t);
    }
    if (this.db && !this.timer) {
      this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.flushMs);
      this.timer.unref?.();
    }
  };

  /** Adds what was counted to the table. A failed add keeps the counts for the
   *  next try, so a short database outage loses nothing. */
  flush(): Promise<void> {
    if (!this.db) return Promise.resolve();
    if (this.flushing) return this.flushing.then(() => this.flush());
    const batch = [...this.pending.entries()];
    if (!batch.length) return Promise.resolve();
    this.pending.clear();
    const db = this.db;
    this.flushing = (async () => {
      for (const [key, t] of batch) {
        const [day, model, purpose] = key.split("|");
        const { error } = await db.rpc("embedding_usage_add", {
          p_day: day, p_model: model, p_purpose: purpose,
          p_calls: t.calls, p_errors: t.errors, p_inputs: t.inputs, p_tokens: t.tokens,
        });
        if (error) {
          const back = this.pending.get(key) ?? { calls: 0, errors: 0, inputs: 0, tokens: 0 };
          this.pending.set(key, { calls: back.calls + t.calls, errors: back.errors + t.errors, inputs: back.inputs + t.inputs, tokens: back.tokens + t.tokens });
          console.error(`embedding usage: could not save counts (${error.message}); kept for the next try`);
        }
      }
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /** Stops the timer and saves what is left: call when the server stops. */
  async close(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.flush();
  }
}
