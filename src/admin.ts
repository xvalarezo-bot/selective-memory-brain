import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { EmbeddingLane } from "./admin-counters.js";
import { LARGE_PRICE_PER_M } from "./embeddings.js";
import type { SpendLimits, spendToday } from "./openai-spend.js";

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
  // Only this pair has a known price. Never bill a new model at the old rate.
  provider: z.literal("openai"), model: z.literal("text-embedding-3-large"),
  calls: n, input_tokens: n, failures: n,
});
const emptyLane = () => ({ calls: 0, input_tokens: 0, failures: 0, estimated_cost_usd: 0 });
type Embeddings = Record<EmbeddingLane, ReturnType<typeof emptyLane>>;
export type AdminOverview = z.infer<typeof overview> & { counters_pending: boolean; embeddings: Embeddings | null };

const recallChanges = z.array(z.object({
  enabled: z.boolean(), changed_by: z.uuid(), changed_at: z.iso.datetime({ offset: true }),
})).max(1);

// Only a successful empty read means the environment default. Never reuse
// a previous "on" across requests or fall back to it on a database error.
export async function recallSetting(db: SupabaseClient) {
  try {
    const { data, error } = await db.from("admin_recall_changes")
      .select("enabled,changed_by,changed_at").order("revision", { ascending: false })
      .limit(1).abortSignal(AbortSignal.timeout(2000));
    if (error) return null;
    return recallChanges.parse(data)[0] ?? { enabled: true, changed_by: null, changed_at: null };
  } catch { return null; }
}

// Read only aggregate measures. Anchor both ends to the database's UTC calendar
// from admin_overview. Page in primary-key order even if PostgREST caps results.
async function embeddingTotals(db: SupabaseClient, days: AdminOverview["days"],
  signal: AbortSignal, retry = true): Promise<Embeddings | null> {
  const totals: Embeddings = {
    sweep: emptyLane(), recall: emptyLane(), write: emptyLane(), backfill: emptyLane(),
  };
  let offset = 0;
  let expected: number | undefined;
  do {
    const { data, error, count } = await db.from("admin_embedding_daily")
      .select("lane,calls,input_tokens,failures,provider,model", { count: "exact" })
      .gte("day", days.at(-7)!.day).lte("day", days.at(-1)!.day)
      .order("day").order("writer").order("lane").order("provider").order("model")
      .range(offset, offset + 999).abortSignal(signal);
    if (error || !data || count == null) return null;
    // A new writer can shift offsets. Discard the partial sum and restart
    // once with the same deadline, never combining pages from both attempts.
    if (expected !== undefined && count !== expected)
      return retry ? embeddingTotals(db, days, signal, false) : null;
    if (offset + data.length > count || (!data.length && offset < count)) return null;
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
      // The PR 77 report is still useful if the optional usage table is
      // unavailable. Never turn a failed read into a zero-cost estimate.
      const embeddings = await embeddingTotals(db, report.days, AbortSignal.timeout(5000)).catch(() => null);
      return { ...report, embeddings, counters_pending: pending };
    }
  } catch { /* No raw database or validation errors in the response. */ }
  return null;
}

// MCP is deliberately narrower than the dashboard. All leaves are numbers,
// and every key is fixed, even when the database returns no rows for a lane.
/** `ceiling`: what today's requests to OpenAI could cost at most, beside the
 *  limits they are held to. Left out when this server doesn't use OpenAI. */
export function telemetry(report: AdminOverview, ceiling?: { limits: SpendLimits; today: Awaited<ReturnType<typeof spendToday>> }) {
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
    embeddings_available: Number(report.embeddings !== null),
    ...(report.embeddings !== null ? { embeddings: report.embeddings } : {}),
    ...(ceiling ? { openai_today: {
      ceiling_usd: ceiling.limits.serviceUsd, ceiling_per_account_usd: ceiling.limits.accountUsd, available: Number(ceiling.today !== null),
      ...(ceiling.today ? { counted_usd: Number((ceiling.today.tokens * LARGE_PRICE_PER_M / 1e6).toFixed(6)),
        ceiling_reached: Number(ceiling.today.serviceReached), accounts_at_share: ceiling.today.accountsReached } : {}),
    } } : {}),
  };
}

export type Outcome = "ok" | "refused" | "failure";

export function outcomeFor(status: number): Outcome {
  return status >= 500 ? "failure" : status >= 400 ? "refused" : "ok";
}
