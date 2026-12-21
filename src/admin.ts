import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { EmbeddingLane } from "./admin-counters.js";
import { LARGE_PRICE_PER_M } from "./reembed.js";

// Explicit response allowlist, including nested rows. No arbitrary labels or
// server error details cross the HTTP boundary, even on schema drift.
const n = z.number().int().nonnegative();
const operation = z.enum(["sweep", "recall", "write", "other", "web"]);
export type Operation = z.infer<typeof operation>;
const overview = z.object({
  accounts: n, active_1d: n, active_7d: n, active_30d: n, connected_apps: n, db_bytes: n,
  distribution: z.array(n).length(4),
  days: z.array(z.object({ day: z.iso.date(), signups: n, memories: n })).length(30),
  operations: z.array(z.object({ operation, calls: n, refused: n, failures: n, elapsed_ms: n })).max(5),
});
const embeddingRow = z.object({
  lane: z.enum(["sweep", "recall", "write", "backfill"]),
  calls: n, input_tokens: n, failures: n,
});
const emptyLane = () => ({ calls: 0, input_tokens: 0, failures: 0, estimated_cost_usd: 0 });
type Embeddings = Record<EmbeddingLane, ReturnType<typeof emptyLane>>;
export type AdminOverview = z.infer<typeof overview> & { counters_pending: boolean; embeddings: Embeddings };

// Read only aggregate measures. Anchor both ends to the database's UTC calendar
// from admin_overview. Page in primary-key order even if PostgREST caps results.
async function embeddingTotals(db: SupabaseClient, days: AdminOverview["days"]): Promise<Embeddings> {
  const totals: Embeddings = {
    sweep: emptyLane(), recall: emptyLane(), write: emptyLane(), backfill: emptyLane(),
  };
  let offset = 0;
  let expected: number | undefined;
  do {
    const { data, error, count } = await db.from("admin_embedding_daily")
      .select("lane,calls,input_tokens,failures", { count: "exact" })
      .gte("day", days.at(-7)!.day).lte("day", days.at(-1)!.day)
      .order("day").order("writer").order("lane").order("provider").order("model")
      .range(offset, offset + 999);
    // Avoid returning partial or double-counted totals if the set of writers
    // changes between pages. Refreshing the report starts a new read.
    if (error || !data || count == null || (expected !== undefined && count !== expected)
        || offset + data.length > count || (!data.length && offset < count))
      throw new Error("Incomplete embedding counters");
    expected = count;
    for (const row of z.array(embeddingRow).parse(data)) {
      const total = totals[row.lane];
      total.calls += row.calls;
      total.input_tokens += row.input_tokens;
      total.failures += row.failures;
    }
    offset += data.length;
  } while (offset < expected);
  for (const total of Object.values(totals)) {
    total.estimated_cost_usd = Number((total.input_tokens * LARGE_PRICE_PER_M / 1e6).toFixed(8));
  }
  return totals;
}

export async function adminOverview(db: SupabaseClient, pending: boolean): Promise<AdminOverview | null> {
  try {
    const { data, error } = await db.rpc("admin_overview");
    if (!error) {
      const report = overview.parse(data);
      const embeddings = await embeddingTotals(db, report.days);
      return { ...report, embeddings, counters_pending: pending };
    }
  } catch { /* No raw database or validation errors in the response. */ }
  return null;
}

// MCP is deliberately narrower than the dashboard. All leaves are numbers,
// and every key is fixed, even when the database returns no rows for a lane.
export function telemetry(report: AdminOverview) {
  const operationTotals = (key: "sweep" | "recall" | "write") => {
    const row = report.operations.find(r => r.operation === key);
    return {
      calls: row?.calls ?? 0, failures: row?.failures ?? 0,
      avg_latency_ms: row?.calls ? row.elapsed_ms / row.calls : 0,
    };
  };
  return {
    accounts: report.accounts, db_bytes: report.db_bytes, counters_pending: Number(report.counters_pending),
    operations: { sweep: operationTotals("sweep"), recall: operationTotals("recall"), write: operationTotals("write") },
    embeddings: report.embeddings,
  };
}

export type Outcome = "ok" | "refused" | "failure";

export function outcomeFor(status: number): Outcome {
  return status >= 500 ? "failure" : status >= 400 ? "refused" : "ok";
}
