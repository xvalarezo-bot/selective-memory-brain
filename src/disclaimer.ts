import type { SupabaseClient } from "@supabase/supabase-js";

/** The version of the beta disclaimer the app shows now. Change it whenever
 *  the wording in web/src/i18n.ts changes, so everyone is asked to accept the
 *  new wording; older accepts stay on record. */
export const DISCLAIMER_VERSION = "2026-12-13";

export const DISCLAIMER_SCREENS = ["signin", "main", "mcp_consent"] as const;
export type DisclaimerScreen = typeof DISCLAIMER_SCREENS[number];
export const DISCLAIMER_LANGS = ["en", "es"] as const;
export type DisclaimerLang = typeof DISCLAIMER_LANGS[number];

export type AcceptInput = { screen?: unknown; version?: unknown; lang?: unknown };

/** Why an accept can't be recorded, or null when it can. */
export function acceptProblem(b: AcceptInput, allowed: readonly DisclaimerScreen[] = ["signin", "main"]): string | null {
  if (b.version !== DISCLAIMER_VERSION) return `accept the current disclaimer, version ${DISCLAIMER_VERSION}`;
  if (typeof b.screen !== "string" || !(allowed as readonly string[]).includes(b.screen)) return `screen must be one of ${allowed.join(", ")}`;
  if (typeof b.lang !== "string" || !(DISCLAIMER_LANGS as readonly string[]).includes(b.lang)) return "lang must be en or es";
  return null;
}

export async function recordAccept(db: SupabaseClient, ownerId: string,
  a: { screen: DisclaimerScreen; lang: DisclaimerLang; clientId?: string | null }) {
  const { data, error } = await db.from("disclaimer_acceptances").insert({
    owner_id: ownerId, version: DISCLAIMER_VERSION, screen: a.screen, lang: a.lang, client_id: a.clientId ?? null,
  }).select("id, version, screen, lang, client_id, accepted_at").single();
  if (error) throw new Error(`record disclaimer accept: ${error.message}`);
  return data;
}

/** Whether this owner has accepted the current version for the web app (on
 *  the sign-in or main screen), and when last. An accept on an app's consent
 *  screen covers that one connection, not the web app. */
export async function acceptStatus(db: SupabaseClient, ownerId: string) {
  const { data, error } = await db.from("disclaimer_acceptances").select("accepted_at")
    .eq("owner_id", ownerId).eq("version", DISCLAIMER_VERSION).in("screen", ["signin", "main"]).order("accepted_at", { ascending: false }).limit(1);
  if (error) throw new Error(`read disclaimer accepts: ${error.message}`);
  const last = data?.[0]?.accepted_at ?? null;
  return { version: DISCLAIMER_VERSION, accepted: !!last, accepted_at: last };
}
