// The daily ceiling on what goes to OpenAI: a total for the whole service and a
// smaller share per account, both in dollars a UTC day.
//
// Every request asks here first (EmbedOptions.reserve, which the OpenAI client
// can't be called without), a later batch and a retry included. The most it
// could be billed as is counted in the database before it is sent, in one place
// for every server instance (20270123000000_openai_spend), and never given
// back. So requests at the same moment, lost answers and timeouts can't pass
// the ceiling together. A no, an error or a slow answer all mean the same:
// nothing is sent, and recall runs on the built-in model, as it does for an
// account that hasn't agreed to OpenAI.

import type { SupabaseClient } from "@supabase/supabase-js";
import { LARGE_PRICE_PER_M } from "./embeddings.js";

/** What one UTC day may cost, in dollars. */
export interface SpendLimits { serviceUsd: number; accountUsd: number }

/** $5 a day for the service, as its owner decided (Dec 28 2026), and a tenth of it per account. */
export const DEFAULT_SPEND: Readonly<SpendLimits> = Object.freeze({ serviceUsd: 5, accountUsd: 0.5 });

/** The most tokens those dollars buy, never rounded up. */
export const tokensFor = (usd: number) => Math.floor(usd / LARGE_PRICE_PER_M * 1e6 + 1e-6);

/** Counting is given up after this long, and then nothing is sent. The
 *  database may still count it, which only leaves the count too high. */
const RESERVE_MS = 2_000;

export type SpendAnswer = "ok" | "service" | "account" | "unknown";

/** Counts `tokens` against today, for an account, or for the service alone (null: the owner's own bulk re-embed). */
export async function reserveSpend(db: SupabaseClient, owner: string | null, tokens: number, limits: SpendLimits = DEFAULT_SPEND): Promise<SpendAnswer> {
  let answer: SpendAnswer = "unknown";
  try {
    const { data, error } = await db.rpc("openai_spend_reserve", {
      p_owner: owner, p_tokens: tokens, p_service_max: tokensFor(limits.serviceUsd),
      p_account_max: owner === null ? null : tokensFor(limits.accountUsd),
    }).abortSignal(AbortSignal.timeout(RESERVE_MS));
    if (!error && (data === "ok" || data === "service" || data === "account")) answer = data;
  } catch { /* not counted for certain, so it doesn't go */ }
  if (answer !== "ok") tell(answer);
  return answer;
}

const SAID: Record<Exclude<SpendAnswer, "ok">, string> = {
  service: "OpenAI daily ceiling reached for the service: recall runs on the built-in model until 00:00 UTC",
  account: "OpenAI daily share reached by an account: its recall runs on the built-in model until 00:00 UTC",
  unknown: "OpenAI spend could not be counted, so nothing was sent: recall runs on the built-in model",
};
const told = new Map<string, string>();
/** One line in the server's log per server, reason and day. It names no account. */
function tell(why: Exclude<SpendAnswer, "ok">) {
  const day = new Date().toISOString().slice(0, 10);
  if (told.get(why) === day) return;
  told.set(why, day);
  console.warn(SAID[why]);
}

/** Today in numbers, for the owner's telemetry; null when it can't be read. Also says whether the migration is there. */
export async function spendToday(db: SupabaseClient): Promise<{ tokens: number; serviceReached: boolean; accountsReached: number } | null> {
  try {
    const { data, error } = await db.rpc("openai_spend_today").abortSignal(AbortSignal.timeout(RESERVE_MS));
    const row = Array.isArray(data) ? data[0] : null;
    if (error || !Number.isSafeInteger(row?.tokens) || typeof row.service_reached !== "boolean" || !Number.isSafeInteger(row.accounts_reached)) return null;
    return { tokens: row.tokens, serviceReached: row.service_reached, accountsReached: row.accounts_reached };
  } catch { return null; }
}
