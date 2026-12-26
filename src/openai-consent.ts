// Who agreed that recall may send their text to OpenAI, and the one check
// everything that sends it goes through.
//
// Only a "yes" that was just read, to the wording the app shows now, is a yes.
// No row, a no, an older wording, a slow or failed read: all of them mean the
// account's recall stays on the built-in model and nothing leaves the server.
// The database keeps the other half (20270120000000_openai_consent): vectors
// from OpenAI are saved only for an account that has agreed.

import type { SupabaseClient } from "@supabase/supabase-js";

/** The wording web/src/i18n.ts shows (openai.what). Change it whenever that
 *  wording comes to say more is sent, or to someone else, so everyone is asked
 *  again and stays on the built-in model until they answer. */
export const OPENAI_CONSENT_VERSION = "2026-12-25";

export const CONSENT_SOURCES = ["notice", "settings"] as const;
export type ConsentSource = typeof CONSENT_SOURCES[number];
/** none: never answered. unknown: it couldn't be read, so it counts as no. */
export type ConsentState = "none" | "agreed" | "declined" | "withdrawn" | "unknown";

export interface OpenAIConsent {
  state: ConsentState;
  /** The wording that applies now. */
  version: string;
  /** Whether text may go to OpenAI for this account. */
  allowed: boolean;
  /** Whether the app should ask: never answered, or the yes was to an older wording. */
  ask: boolean;
  /** After a no: vectors made by OpenAI are still being removed. */
  clearing: boolean;
  /** How many tickets for a yes were handed out, so the number of the last one. */
  rev: number;
  /** Whether a yes could still be saved with that ticket. If not, and it is off, no yes given so far can turn it on. */
  open: boolean;
}

const READ_MS = 2000;
/** Saving an answer, or checking, is given up after this long. The database may
 *  still finish it later; the page then finds out by checking again. */
const RECORD_MS = 5000;
/** Whether every one of these accounts has agreed, read now. Anything but a
 *  clear yes for each of them is a no. Never cached: a withdrawal counts from
 *  the next request to OpenAI on. */
export async function mayUseOpenAI(db: SupabaseClient, owners: string | readonly string[]): Promise<boolean> {
  const ids = [...new Set(typeof owners === "string" ? [owners] : owners)];
  if (!ids.length) return false;
  try {
    const { data, error } = await db.from("openai_consent_now").select("owner_id, state, version")
      .in("owner_id", ids).abortSignal(AbortSignal.timeout(READ_MS));
    if (error || !Array.isArray(data)) return false;
    const yes = new Set(data.filter(r => r?.state === "agreed" && r.version === OPENAI_CONSENT_VERSION).map(r => String(r.owner_id)));
    return ids.every(id => yes.has(id));
  } catch { return false; }
}

/** Every account that has agreed to the current wording, for the bulk re-embed. */
export async function agreedOwners(db: SupabaseClient): Promise<string[]> {
  const out: string[] = [];
  for (;;) {
    let q = db.from("openai_consent_now").select("owner_id").eq("state", "agreed").eq("version", OPENAI_CONSENT_VERSION)
      .order("owner_id").limit(1000);
    if (out.length) q = q.gt("owner_id", out[out.length - 1]);
    const { data, error } = await q;
    if (error) throw new Error(`read who agreed to OpenAI: ${error.message}`);
    if (!data?.length) return out;
    out.push(...data.map(r => String(r.owner_id)));
  }
}

/** Whether the answers can be read at all (the migration is applied). */
export async function consentReadable(db: SupabaseClient): Promise<boolean> {
  try {
    const { data, error } = await db.from("openai_consent_now").select("owner_id").limit(1).abortSignal(AbortSignal.timeout(READ_MS));
    return !error && Array.isArray(data);
  } catch { return false; }
}

const unread: OpenAIConsent = { state: "unknown", version: OPENAI_CONSENT_VERSION, allowed: false, ask: false, clearing: false, rev: 0, open: false };
type Row = { state: ConsentState; version: string | null; clearing: boolean; rev: number; open: boolean };
/** A row of openai_consent_now, or none, as the web app is told it. */
function told(row: Row | undefined): OpenAIConsent {
  if (!row) return { ...unread, state: "none", ask: true };
  const agreed = row.state === "agreed", current = row.version === OPENAI_CONSENT_VERSION;
  return { state: row.state, version: OPENAI_CONSENT_VERSION, allowed: agreed && current, ask: row.state === "none" || (agreed && !current), clearing: !!row.clearing, rev: Number(row.rev), open: !!row.open };
}

/** What the web app is told with everything else. It waits for nothing, so a yes that is being saved doesn't show yet. */
export async function consentStatus(db: SupabaseClient, ownerId: string): Promise<OpenAIConsent> {
  try {
    const { data, error } = await db.from("openai_consent_now").select("owner_id, state, version, clearing, rev, open")
      .eq("owner_id", ownerId).limit(1).abortSignal(AbortSignal.timeout(READ_MS));
    if (error || !Array.isArray(data) || (data[0] && data[0].owner_id !== ownerId)) return unread;
    return told(data[0] as Row | undefined);
  } catch { return unread; }
}

const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
type Sent = { account?: unknown; agree?: unknown; version?: unknown; source?: unknown; lang?: unknown; ticket?: unknown; id?: unknown; seen?: unknown };
/** Why an answer can't be recorded, or null when it can. */
export function answerProblem(b: Sent): string | null {
  if (typeof b.account !== "string" || !b.account) return "send account: the id of the account that was asked";
  if (typeof b.agree !== "boolean") return "send agree: true or false";
  // A no is taken whatever wording it was given to; a yes only to the current one.
  if (b.agree && b.version !== OPENAI_CONSENT_VERSION) return `agree to the current wording, version ${OPENAI_CONSENT_VERSION}`;
  if (typeof b.source !== "string" || !(CONSENT_SOURCES as readonly string[]).includes(b.source)) return `source must be one of ${CONSENT_SOURCES.join(", ")}`;
  if (b.lang !== "en" && b.lang !== "es") return "lang must be en or es";
  if (b.agree && !isId(b.ticket)) return "send ticket: the one this page was given when it checked";
  if (!b.agree && !isId(b.id)) return "send id: a new uuid for this no";
  if (!b.agree && b.seen !== undefined && !(Number.isSafeInteger(b.seen) && (b.seen as number) >= 0)) return "seen must be a whole number, or left out";
  return null;
}

export interface Answer { source: ConsentSource; lang: "en" | "es" }
async function call(db: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<{ data: unknown; code?: string }> {
  const { data, error } = await db.rpc(fn, args).abortSignal(AbortSignal.timeout(RECORD_MS));
  if (error && error.code !== "SMBLA") throw new Error(`${fn}: ${error.message}`);
  return { data, code: error?.code };
}
/** Saves a yes. False if its ticket is no longer good (a newer one, or a no, came since): then nothing was saved. */
export const recordYes = async (db: SupabaseClient, ownerId: string, a: Answer & { ticket: string }): Promise<boolean> =>
  !(await call(db, "openai_consent_agree", { p_owner: ownerId, p_ticket: a.ticket, p_version: OPENAI_CONSENT_VERSION, p_source: a.source, p_lang: a.lang })).code;
/** Saves a no. It waits for no yes, and the same `id` counts once. `seen`: only when a page finishes a no whose
 *  reply was lost, the last ticket it knew of; a yes given with a newer one stays. */
export async function recordNo(db: SupabaseClient, ownerId: string, a: Answer & { id: string; seen?: number }): Promise<void> {
  await call(db, "openai_consent_refuse", { p_owner: ownerId, p_id: a.id, p_version: OPENAI_CONSENT_VERSION, p_source: a.source, p_lang: a.lang, ...(a.seen === undefined ? {} : { p_seen: a.seen }) });
}
/** How it is once whatever yes is being saved is over, for a page that keeps showing it. Throws if that takes too long. */
export async function lookAtAnswers(db: SupabaseClient, ownerId: string): Promise<OpenAIConsent> {
  const { data } = await call(db, "openai_consent_look", { p_owner: ownerId });
  if (!Array.isArray(data)) throw new Error("openai_consent_look: no answer");
  return told(data[0] as Row | undefined);
}
/** How it is, with a new ticket if it isn't on: no other yes given before this can be saved any more, and one that
 *  was being saved was waited for. Throws if the database couldn't do it in time. */
export async function checkAnswers(db: SupabaseClient, ownerId: string): Promise<OpenAIConsent & { ticket: string | null }> {
  const { data } = await call(db, "openai_consent_check", { p_owner: ownerId, p_version: OPENAI_CONSENT_VERSION });
  const row = Array.isArray(data) ? data[0] as Row & { ticket: string | null } : undefined;
  if (!row) throw new Error("openai_consent_check: no answer");
  return { ...told(row), ticket: row.ticket };
}

/** Removes the vectors OpenAI made for an account that has not agreed, a
 *  batch at a time. True once none are left; false if it stopped early (an
 *  error, or `forMs` ran out), and asking again carries on. The vectors are
 *  not used meanwhile either way: recall needs a yes to look at them. */
export async function clearOpenAIVectors(db: SupabaseClient, ownerId: string, forMs = 20_000): Promise<boolean> {
  const until = Date.now() + forMs;
  while (Date.now() < until) {
    const { data, error } = await db.rpc("openai_consent_clear", { p_owner: ownerId, p_limit: 500 });
    if (error) return false;
    if (Number(data) === 0) return true;
  }
  return false;
}
