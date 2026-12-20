import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

// Explicit response allowlist, including nested rows. No arbitrary labels or
// server error details cross the HTTP boundary, even on schema drift.
const n = z.number().int().nonnegative();
const operation = z.enum(["sweep", "recall", "write", "other", "web"]);
export type Operation = z.infer<typeof operation>;
const overview = z.object({
  accounts: n, active_1d: n, active_7d: n, active_30d: n, models: n, db_bytes: n,
  distribution: z.array(n).length(4),
  days: z.array(z.object({ day: z.iso.date(), signups: n, memories: n })).length(30),
  operations: z.array(z.object({ operation, calls: n, errors: n, elapsed_ms: n })).max(5),
});
export type AdminOverview = z.infer<typeof overview>;

export async function adminOverview(db: SupabaseClient): Promise<AdminOverview | null> {
  try {
    const { data, error } = await db.rpc("admin_overview");
    if (!error) return overview.parse(data);
  } catch { /* No raw database or validation errors in the response. */ }
  return null;
}

// Best effort. Never fail an app call or retry a counter increment on an
// ambiguous timeout. No owner, paths, payloads or error messages are passed.
export async function countCall(db: SupabaseClient, kind: Operation, failed: boolean, ms: number) {
  try {
    await db.rpc("admin_count", {
      p_operation: kind, p_failed: failed, p_ms: Math.max(0, Math.round(ms)),
    }).abortSignal(AbortSignal.timeout(750));
  } catch { /* Metrics cannot change the result of a tool. */ }
}
