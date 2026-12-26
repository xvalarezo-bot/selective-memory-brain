// Carrying over the accounts whose owners were told about OpenAI before there
// was anything to agree to, for `npm run openai:carry-over`. It never decides
// who they are: it lists the accounts, and the person running it names them.

import type { SupabaseClient } from "@supabase/supabase-js";
import { OPENAI_CONSENT_VERSION, clearOpenAIVectors } from "./openai-consent.js";

export interface AccountLine {
  id: string;
  /** Enough to recognize someone you know, and safe to have in a screenshot. */
  email: string;
  made: string;
  memories: number;
  /** Their answer so far, or "none". */
  answer: string;
  /** Whether vectors made by OpenAI are stored for them. */
  vectors: boolean;
}

/** "maria.lopez@example.com" as "ma…@example.com". */
export function maskEmail(email: string | null | undefined): string {
  const at = (email ?? "").lastIndexOf("@");
  if (at < 1) return "(no email)";
  return `${email!.slice(0, Math.min(2, at))}…${email!.slice(at)}`;
}

/** Every account, oldest first. */
export async function listAccounts(db: SupabaseClient): Promise<AccountLine[]> {
  const out: AccountLine[] = [];
  const perPage = 200;
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error(`list accounts: ${error.message}`);
    for (const u of data.users) {
      const [memories, answer, vectors] = await Promise.all([
        db.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id).eq("status", "active"),
        db.from("openai_consent_now").select("state, source, version").eq("owner_id", u.id).limit(1),
        db.from("memory_cues").select("id").eq("owner_id", u.id).not("embedding_large", "is", null).limit(1),
      ]);
      const failed = memories.error ?? answer.error ?? vectors.error;
      if (failed) throw new Error(`read an account: ${failed.message}`);
      const a = answer.data?.[0];
      out.push({
        id: u.id, email: maskEmail(u.email), made: u.created_at, memories: memories.count ?? 0,
        answer: a?.state !== "agreed" ? a?.state ?? "none" : `agreed${a.source === "carried_over" ? " (carried over)" : ""}${a.version === OPENAI_CONSENT_VERSION ? "" : ", to an older wording"}`,
        vectors: !!vectors.data?.length,
      });
    }
    if (data.users.length < perPage) break;
  }
  return out.sort((x, y) => x.made.localeCompare(y.made));
}

export type CarryResult = "carried_over" | "already_answered" | "too_new" | "no_account";

export async function carryOver(db: SupabaseClient, ownerId: string): Promise<CarryResult> {
  const { data, error } = await db.rpc("openai_consent_carry_over", { p_owner: ownerId, p_version: OPENAI_CONSENT_VERSION });
  if (error) throw new Error(`carry over an account: ${error.message}`);
  return data as CarryResult;
}

/** Removes the vectors OpenAI made for every account without a yes. Returns
 *  how many accounts it finished, and how many it could not. */
export async function clearWithoutYes(db: SupabaseClient, accounts: AccountLine[]): Promise<{ cleared: number; left: number }> {
  let cleared = 0, left = 0;
  for (const a of accounts) {
    if (!a.vectors || a.answer.startsWith("agreed")) continue;
    if (await clearOpenAIVectors(db, a.id, 120_000)) cleared++; else left++;
  }
  return { cleared, left };
}
