import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Operation, Outcome } from "./admin.js";

type Totals = {
  day: string; operation: Operation; calls: number; refused: number; failures: number; elapsed_ms: number;
};

/** Which part of the server an embedding API call was for. */
export type EmbeddingLane = "sweep" | "recall" | "write" | "backfill";
/** What one or more embedding API calls used: numbers and fixed labels only. */
export interface EmbeddingUsage { provider: string; model: string; calls: number; inputTokens: number; failures: number }
type EmbeddingTotals = {
  day: string; lane: EmbeddingLane; provider: string; model: string; calls: number; input_tokens: number; failures: number;
};
const LABEL = /^[a-z0-9][a-z0-9.:@-]{0,99}$/;

// Keep cumulative, immutable snapshots. The random key identifies one server
// process, never a user or session. PostgreSQL ignores older or repeated
// snapshots, so a lost acknowledgement can safely be retried.
export class AdminCounters {
  private readonly writer = randomUUID();
  private readonly totals = new Map<string, Totals>();
  private readonly dirty = new Set<string>();
  private readonly embeddings = new Map<string, EmbeddingTotals>();
  private readonly embeddingsDirty = new Set<string>();
  private timer?: NodeJS.Timeout;
  private pending?: Promise<boolean>;

  constructor(private db: SupabaseClient, private now = Date.now) {}

  // Synchronous and bounded. Neither a tool nor a web reply waits for I/O.
  readonly record = (operation: Operation, outcome: Outcome, ms: number) => {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const key = day + operation;
    const prev = this.totals.get(key);
    this.totals.set(key, {
      day, operation, calls: (prev?.calls ?? 0) + 1,
      refused: (prev?.refused ?? 0) + Number(outcome === "refused"),
      failures: (prev?.failures ?? 0) + Number(outcome === "failure"),
      elapsed_ms: (prev?.elapsed_ms ?? 0) + Math.max(0, Math.round(ms)),
    });
    this.dirty.add(key);
    if (!this.pending && !this.timer) this.schedule(2000);
  };

  // Paid embedding calls, by lane, provider and model, sent in the same batch
  // as the operation totals. Only fixed labels made by the server and counts.
  readonly recordEmbeddingUsage = (lane: EmbeddingLane, u: EmbeddingUsage) => {
    if (!LABEL.test(u.provider) || !LABEL.test(u.model)) return;
    const n = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.round(x)) : 0);
    const calls = n(u.calls);
    if (!calls) return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const key = [day, lane, u.provider, u.model].join("|");
    const prev = this.embeddings.get(key);
    this.embeddings.set(key, {
      day, lane, provider: u.provider, model: u.model,
      calls: (prev?.calls ?? 0) + calls,
      input_tokens: (prev?.input_tokens ?? 0) + n(u.inputTokens),
      failures: (prev?.failures ?? 0) + Math.min(calls, n(u.failures)),
    });
    this.embeddingsDirty.add(key);
    if (!this.pending && !this.timer) this.schedule(2000);
  };

  private schedule(delay: number) {
    this.timer = setTimeout(() => { void this.flush(); }, delay);
    this.timer.unref();
  }

  // A read or shutdown arriving mid-flush waits for that batch, then sends
  // anything recorded while it was in flight. Only one RPC runs at a time.
  async flush(): Promise<boolean> {
    if (this.pending) await this.pending;
    if (this.pending) return this.pending;
    clearTimeout(this.timer);
    this.timer = undefined;
    // Bound memory even through a prolonged outage. Only the seven days
    // visible in the report can have outstanding snapshots.
    const oldest = new Date(this.now() - 6 * 86400000).toISOString().slice(0, 10);
    for (const [key, row] of this.totals) {
      if (row.day < oldest) { this.totals.delete(key); this.dirty.delete(key); }
    }
    for (const [key, row] of this.embeddings) {
      if (row.day < oldest) { this.embeddings.delete(key); this.embeddingsDirty.delete(key); }
    }
    if (!this.dirty.size && !this.embeddingsDirty.size) return true;
    const rows = [...this.dirty].map(key => this.totals.get(key)!);
    const embeddingRows = [...this.embeddingsDirty].map(key => this.embeddings.get(key)!);
    this.pending = this.send(rows, embeddingRows).then(ok => {
      this.pending = undefined;
      if (this.dirty.size || this.embeddingsDirty.size) this.schedule(ok ? 2000 : 10000);
      return ok;
    });
    return this.pending;
  }

  private async send(rows: Totals[], embeddingRows: EmbeddingTotals[] = []) {
    try {
      const { error } = await this.db.rpc("admin_count", {
        p_writer: this.writer, p_rows: rows, ...(embeddingRows.length ? { p_embeddings: embeddingRows } : {}),
      }).abortSignal(AbortSignal.timeout(1500));
      if (error) return false;
      for (const row of rows) {
        const key = row.day + row.operation;
        if (this.totals.get(key) === row) this.dirty.delete(key);
      }
      for (const row of embeddingRows) {
        const key = [row.day, row.lane, row.provider, row.model].join("|");
        if (this.embeddings.get(key) === row) this.embeddingsDirty.delete(key);
      }
      return true;
    } catch { return false; }
  }
}
