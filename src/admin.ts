import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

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
// Only the server that owns the buffer can report its flush status.
export type AdminOverview = z.infer<typeof overview> & { counters_pending: boolean };

export async function adminOverview(db: SupabaseClient, pending: boolean): Promise<AdminOverview | null> {
  try {
    const { data, error } = await db.rpc("admin_overview");
    if (!error) return { ...overview.parse(data), counters_pending: pending };
  } catch { /* No raw database or validation errors in the response. */ }
  return null;
}

export type Outcome = "ok" | "refused" | "failure";

export function outcomeFor(status: number): Outcome {
  return status >= 500 ? "failure" : status >= 400 ? "refused" : "ok";
}
