// Accepting the Terms and the Privacy Policy: the two versions that apply now,
// the record of who accepted them, and the check that a new account did.
import { isIP } from "node:net";
import type { SupabaseClient } from "@supabase/supabase-js";

/** The "Last updated" dates in docs/TERMS.md and docs/PRIVACY.md (a test holds
 *  them equal). Changing one asks everyone again, with a note nobody has to
 *  answer; it blocks no account that accepted an earlier version. */
export const TERMS_VERSION = "2026-12-26";
export const PRIVACY_VERSION = "2026-12-26";

export const LEGAL_SCREENS = ["signup", "gate", "notice"] as const;
export type LegalScreen = typeof LEGAL_SCREENS[number];

export interface LegalStatus { blocked: boolean; ask: boolean; terms: string; privacy: string }

/** blocked: a new account that never accepted; nothing works but accepting,
 *  exporting and deleting. ask: the current versions aren't accepted yet.
 *  Throws if it can't be read: then nobody is let through unasked. */
export async function legalStatus(db: SupabaseClient, ownerId: string): Promise<LegalStatus> {
  const { data, error } = await db.rpc("legal_status", { p_owner: ownerId, p_terms: TERMS_VERSION, p_privacy: PRIVACY_VERSION });
  const row = (Array.isArray(data) ? data[0] : null) as { blocked?: unknown; ask?: unknown } | null;
  if (error || typeof row?.blocked !== "boolean") throw new Error(`read legal acceptance: ${error?.message ?? "no answer"}`);
  return { blocked: row.blocked, ask: row.ask !== false, terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
}

type Sent = { account?: unknown; terms?: unknown; privacy?: unknown; age_ok?: unknown; screen?: unknown; lang?: unknown };
/** Why an acceptance can't be recorded, or null when it can. */
export function legalProblem(b: Sent): string | null {
  if (typeof b.account !== "string" || !b.account) return "send account: the id of the account that accepts";
  if (b.terms !== TERMS_VERSION) return `accept the current Terms, version ${TERMS_VERSION}`;
  if (b.privacy !== PRIVACY_VERSION) return `accept the current Privacy Policy, version ${PRIVACY_VERSION}`;
  if (b.age_ok !== true) return "send age_ok: true, only if the person is 13 or older";
  if (typeof b.screen !== "string" || !(LEGAL_SCREENS as readonly string[]).includes(b.screen)) return `screen must be one of ${LEGAL_SCREENS.join(", ")}`;
  if (b.lang !== "en" && b.lang !== "es") return "lang must be en or es";
  return null;
}

/** The address to keep, or null when it isn't one. */
export function plainAddress(ip: string | undefined): string | null {
  const v = (ip ?? "").replace(/^::ffff:(?=\d+\.)/i, "").replace(/%.*$/, "");
  return isIP(v) ? v : null;
}

export async function recordLegal(db: SupabaseClient, ownerId: string, a: { screen: LegalScreen; lang: "en" | "es"; ip: string | undefined }): Promise<void> {
  const { error } = await db.rpc("legal_accept", { p_owner: ownerId, p_terms: TERMS_VERSION, p_privacy: PRIVACY_VERSION,
    p_age: true, p_screen: a.screen, p_lang: a.lang, p_ip: plainAddress(a.ip) });
  if (error) throw new Error(`record legal acceptance: ${error.message}`);
}

/** Remembers for a few minutes which accounts aren't blocked, so each request
 *  doesn't read the database. An account can't become blocked again, so only
 *  that answer is kept; a blocked one is looked up every time. */
export class LegalCache {
  private open = new Map<string, number>();
  constructor(private db: SupabaseClient, private ttlMs = 5 * 60 * 1000) {}
  async allowed(ownerId: string): Promise<boolean> {
    const now = Date.now();
    if ((this.open.get(ownerId) ?? 0) > now) return true;
    if ((await legalStatus(this.db, ownerId)).blocked) return false;
    if (this.open.size > 10_000) this.open.clear();
    this.open.set(ownerId, now + this.ttlMs);
    return true;
  }
}

export const LEGAL_REQUIRED = "Accept the Terms and the Privacy Policy in the web app first.";
