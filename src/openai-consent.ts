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
  /** What this was read at; null when there is nothing yet, or it couldn't be read.
   *  A yes sends back the one its page showed, and is refused once it has changed. */
  mark: string | null;
}

const READ_MS = 2000;
/** Saving an answer, or settling, is given up after this long. The database may
 *  still finish it later; the page then has it settled (openai_consent_settle). */
const RECORD_MS = 5000;
/** Whether every one of these accounts has agreed, read now. Anything but a
 *  clear yes for each of them is a no. Never cached: a withdrawal counts from
 *  the next request to OpenAI on. */
export async function mayUseOpenAI(db: SupabaseClient, owners: string | readonly string[]): Promise<boolean> {
  const ids = [...new Set(typeof owners === "string" ? [owners] : owners)];
  if (!ids.length) return false;
  try {
    const { data, error } = await db.from("openai_consent").select("owner_id, state, version")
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
    let q = db.from("openai_consent").select("owner_id").eq("state", "agreed").eq("version", OPENAI_CONSENT_VERSION)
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
    const { data, error } = await db.from("openai_consent").select("owner_id").limit(1).abortSignal(AbortSignal.timeout(READ_MS));
    return !error && Array.isArray(data);
  } catch { return false; }
}

/** What the web app shows about it. */
export async function consentStatus(db: SupabaseClient, ownerId: string): Promise<OpenAIConsent> {
  const none = { version: OPENAI_CONSENT_VERSION, allowed: false, clearing: false, mark: null };
  try {
    const { data, error } = await db.from("openai_consent").select("owner_id, state, version, clearing, mark")
      .eq("owner_id", ownerId).limit(1).abortSignal(AbortSignal.timeout(READ_MS));
    if (error || !Array.isArray(data)) return { ...none, state: "unknown", ask: false };
    const row = data[0];
    if (row && row.owner_id !== ownerId) return { ...none, state: "unknown", ask: false };
    if (!row || row.state === "none") return { ...none, state: "none", ask: true, mark: row?.mark ?? null };
    const agreed = row.state === "agreed", current = row.version === OPENAI_CONSENT_VERSION;
    return { ...none, state: row.state as ConsentState, allowed: agreed && current, ask: agreed && !current, clearing: !!row.clearing, mark: row.mark };
  } catch { return { ...none, state: "unknown", ask: false }; }
}

const isMark = (v: unknown) => v === null || (typeof v === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v));
type Sent = { account?: unknown; agree?: unknown; version?: unknown; source?: unknown; lang?: unknown; mark?: unknown };
/** Why an answer can't be recorded, or null when it can. */
export function answerProblem(b: Sent): string | null {
  if (typeof b.account !== "string" || !b.account) return "send account: the id of the account that was asked";
  if (typeof b.agree !== "boolean") return "send agree: true or false";
  // A no is taken whatever wording it was given to; a yes only to the current one.
  if (b.agree && b.version !== OPENAI_CONSENT_VERSION) return `agree to the current wording, version ${OPENAI_CONSENT_VERSION}`;
  if (typeof b.source !== "string" || !(CONSENT_SOURCES as readonly string[]).includes(b.source)) return `source must be one of ${CONSENT_SOURCES.join(", ")}`;
  if (b.lang !== "en" && b.lang !== "es") return "lang must be en or es";
  if (!isMark(b.mark)) return "send mark: the one the page showed, or null if there was none";
  return null;
}
/** The same for settling: `stop` is a no whose reply was lost, with all that came with it, or left out. */
export function settleProblem(b: { account?: unknown; stop?: unknown }): string | null {
  if (typeof b.account !== "string" || !b.account) return "send account: the id of the account on the page";
  if (b.stop === undefined) return null;
  if (typeof b.stop !== "object" || b.stop === null) return "stop must be the answer that was lost";
  return answerProblem({ ...b.stop, account: b.account, agree: false });
}

export interface Answer { source: ConsentSource; lang: "en" | "es"; mark: string | null }
/** Saves one answer. False if it was a yes and something changed since its page showed the mark: then nothing was saved. */
export async function recordAnswer(db: SupabaseClient, ownerId: string, a: Answer & { agree: boolean }): Promise<boolean> {
  const { error } = await db.rpc("openai_consent_set", {
    p_owner: ownerId, p_agree: a.agree, p_version: OPENAI_CONSENT_VERSION, p_source: a.source, p_lang: a.lang, p_mark: a.mark,
  }).abortSignal(AbortSignal.timeout(RECORD_MS));
  if (error?.code === "SMBLA") return false;
  if (error) throw new Error(`record the answer about OpenAI: ${error.message}`);
  return true;
}

/** Once this is done, no yes given before it can be saved any more, so what is
 *  read after it can be told as it is. `stop`: a no whose reply was lost, saved
 *  now if nothing happened since. Throws if the database couldn't do it in time. */
export async function settleAnswers(db: SupabaseClient, ownerId: string, stop?: Answer): Promise<void> {
  const { error } = await db.rpc("openai_consent_settle", {
    p_owner: ownerId, p_version: OPENAI_CONSENT_VERSION, p_stop: !!stop, p_mark: stop?.mark ?? null, p_source: stop?.source ?? null, p_lang: stop?.lang ?? null,
  }).abortSignal(AbortSignal.timeout(RECORD_MS));
  if (error) throw new Error(`settle the answers about OpenAI: ${error.message}`);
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
