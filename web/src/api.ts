import { createClient, isAuthRetryableFetchError, type Session } from "@supabase/supabase-js";
import { startAuth, type LinkProblem } from "./auth-url";
import { STRINGS, currentLang } from "./i18n";
import { clearInvite } from "./invite";

declare global {
  interface Window { __BRAIN_CONFIG__?: { supabaseUrl: string; supabaseAnonKey: string; publicUrl: string; disclaimerVersion?: string } }
}

const cfg = window.__BRAIN_CONFIG__;
export const configured = !!cfg?.supabaseUrl && !!cfg?.supabaseAnonKey;
export const publicUrl = cfg?.publicUrl ?? window.location.origin;
/** The version of the beta disclaimer the server asks people to accept now. */
export const disclaimerVersion = cfg?.disclaimerVersion ?? "";
const auth = startAuth(options => createClient(cfg?.supabaseUrl ?? "http://invalid.local", cfg?.supabaseAnonKey ?? "missing", { auth: options }));
export const supabase = auth.client;
/** What went wrong with the sign-in link this page was opened from, if anything. */
export const linkProblem: Promise<LinkProblem | null> = auth.linkProblem;
/** True when this page was opened from a password reset link this browser asked for, and it worked. */
export const recoveryLink: Promise<boolean> = auth.recovery;

/**
 * Whether `password` is the account's current password, checked on a separate,
 * throwaway client so the session this page runs on is left as it is. The
 * session the check makes is ended at once. Throws on anything but a clear
 * yes or no (a rate limit, the network).
 */
export async function checkPassword(email: string, password: string): Promise<boolean> {
  const items = new Map<string, string>();
  const probe = createClient(cfg?.supabaseUrl ?? "http://invalid.local", cfg?.supabaseAnonKey ?? "missing", { auth: {
    persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: `password-check-${Date.now()}`,
    storage: { getItem: k => items.get(k) ?? null, setItem: (k, v) => { items.set(k, v); }, removeItem: k => { items.delete(k); } },
  } });
  const { data, error } = await probe.auth.signInWithPassword({ email, password });
  if (data.session) { await probe.auth.signOut({ scope: "local" }); return true; }
  if (error && (error.code === "invalid_credentials" || /^Invalid login credentials$/i.test(error.message))) return false;
  throw error ?? new Error("no answer");
}

/** Why a request failed: the server said no (http), it never answered in time
 *  (timeout), it couldn't be reached (network), the sign-in couldn't be read
 *  (session), the sign-in has ended and this browser was signed out (signedOut),
 *  the server refused a freshly refreshed sign-in (service), or another account
 *  signed in while the request was under way, so it was stopped (changed). */
export type ApiFailure = "http" | "timeout" | "network" | "session" | "signedOut" | "service" | "changed";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly kind: ApiFailure = "http") { super(message); }
}

/** How long a request (or reading the sign-in) may take before the app says it failed. Tests shorten it. */
export const apiSettings = { timeoutMs: 20_000 };

const words = () => STRINGS[currentLang()].errors;

/** Waits for `p`, or fails once `ms` have passed. */
export function withTimeout<T>(p: Promise<T>, ms = apiSettings.timeoutMs): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => reject(new ApiError(words().timeout, 0, "timeout")), ms);
    p.then(v => { clearTimeout(id); resolve(v); }, e => { clearTimeout(id); reject(e); });
  });
}

/** Reads the sign-in this page runs on. A sign-in that can't be read (offline,
 *  the auth server down, no answer in time) is an error, never "signed out". */
export async function readSession(): Promise<Session | null> {
  let result: Awaited<ReturnType<typeof supabase.auth.getSession>>;
  try { result = await withTimeout(supabase.auth.getSession()); }
  catch (e) { throw e instanceof ApiError ? new ApiError(words().session, 0, e.kind) : new ApiError(words().session, 0, "session"); }
  if (result.error && isAuthRetryableFetchError(result.error)) throw new ApiError(words().session, 0, "network");
  return result.data.session;
}

let sessionEnded = false;
/** True once a request found the sign-in had ended and signed this browser out; the sign-in form says so. */
export const signInEnded = () => sessionEnded;
export const forgetSignInEnded = () => { sessionEnded = false; };

/**
 * Signs this browser out and forgets what was kept on this device for the
 * account, such as a friend's code waiting to be used. If the server can't be
 * told (offline), this device is still signed out.
 */
export async function signOut(scope: "global" | "local" | "others" = "global") {
  if (scope !== "others") clearInvite();
  const { error } = await supabase.auth.signOut({ scope }).catch((e: unknown) => ({ error: e }));
  if (error && scope !== "others") await supabase.auth.signOut({ scope: "local" }).catch(() => {});
}

/** Which sign-in a request was made with: the account, and the sign-in session
 *  of that account (it stays the same when the token is refreshed). */
interface SignIn { userId: string; sessionId: string | null; token: string }

function signInOf(session: Session | null): SignIn | null {
  if (!session) return null;
  return { userId: session.user.id, sessionId: sessionIdOf(session.access_token), token: session.access_token };
}

/** The session_id claim of an access token, if it can be read. */
function sessionIdOf(token: string): string | null {
  try {
    const part = token.split(".")[1] ?? "";
    const payload = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=")));
    return typeof payload.session_id === "string" ? payload.session_id : null;
  } catch { return null; }
}

/** Same account and same sign-in session (a refreshed token still counts as the same). */
const sameSignIn = (a: SignIn | null, b: SignIn | null) =>
  !!a && !!b && a.userId === b.userId && (a.sessionId === null || b.sessionId === null || a.sessionId === b.sessionId);

/** One refresh at a time per sign-in when several requests find it rejected together. */
let checking: { for: SignIn; result: Promise<"refreshed" | "ended" | "unreachable" | "changed"> } | null = null;
/** The server refused the sign-in a request was made with: refresh it once, but
 *  only while it is still the sign-in this page runs on. Only a sign-in the auth
 *  server itself rejects ends it; an auth server that can't be reached ends nothing. */
function recheckSignIn(original: SignIn): Promise<"refreshed" | "ended" | "unreachable" | "changed"> {
  if (checking && sameSignIn(checking.for, original)) return checking.result;
  const result = (async () => {
    // Another account (or none) signed in meanwhile: nothing of the old sign-in is refreshed or resent.
    if (!sameSignIn(signInOf(await readSession()), original)) return "changed" as const;
    try {
      const { data, error } = await withTimeout(supabase.auth.refreshSession());
      if (data.session && !error) return sameSignIn(signInOf(data.session), original) ? "refreshed" as const : "changed" as const;
      if (error && isAuthRetryableFetchError(error)) return "unreachable" as const;
      return "ended" as const;
    } catch { return "unreachable" as const; }
  })();
  const entry = { for: original, result };
  checking = entry;
  void result.finally(() => { if (checking === entry) checking = null; });
  return result;
}

/** The sign-in a request was made with has ended: sign this browser out, but only
 *  if it is still that sign-in. Another account signed in meanwhile stays signed in. */
async function endSignIn(original: SignIn): Promise<never> {
  const now = signInOf(await readSession().catch(() => null));
  if (now && !sameSignIn(now, original)) throw changedError();
  sessionEnded = true;
  await signOut("local");
  throw new ApiError(words().signedOut, 401, "signedOut");
}

const changedError = () => new ApiError(words().changed, 0, "changed");

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const original = signInOf(await readSession());
  const first = await send(path, init, original);
  if (first.status !== 401 || !original) return finish<T>(first);
  // The server didn't accept the sign-in: it may only need refreshing.
  const check = await recheckSignIn(original);
  if (check === "changed") throw changedError();
  if (check === "unreachable") throw new ApiError(words().session, 0, "network");
  if (check === "ended") return endSignIn(original);
  // Sent again only as the same account and sign-in session, with its refreshed token.
  const now = signInOf(await readSession());
  if (!sameSignIn(now, original)) throw changedError();
  const again = await send(path, init, now);
  // Refreshed, and still refused: the server is having trouble, not the sign-in. Nothing is signed out.
  if (again.status === 401) throw new ApiError(words().refused, 401, "service");
  return finish<T>(again);
}

interface Answer { status: number; json: any; unreadable: boolean }

async function send(path: string, init: { method?: string; body?: unknown }, as: SignIn | null): Promise<Answer> {
  const token = as?.token;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), apiSettings.timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(`/api${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });
    } catch {
      throw controller.signal.aborted ? new ApiError(words().timeout, 0, "timeout") : new ApiError(words().network, 0, "network");
    }
    if (res.status === 204) return { status: 204, json: undefined, unreadable: false };
    let json: any = {};
    let unreadable = false;
    try { json = await res.json(); }
    catch {
      // An answer cut off by the time limit is a failure, not an empty answer.
      if (controller.signal.aborted) throw new ApiError(words().timeout, 0, "timeout");
      unreadable = true;
    }
    return { status: res.status, json, unreadable };
  } finally { clearTimeout(timer); }
}

function finish<T>(a: Answer): T {
  if (a.status === 204) return undefined as T;
  if (a.status < 200 || a.status >= 300) {
    if (a.status === 401) throw new ApiError(words().signedOut, 401, "signedOut");
    throw new ApiError((!a.unreadable && a.json?.error) || `request failed (${a.status})`, a.status);
  }
  // Every successful answer with a body is JSON: one that can't be read (cut off, broken) is a failure, never an empty success.
  if (a.unreadable) throw new ApiError(words().badAnswer, a.status, "http");
  return a.json as T;
}

export type MemoryType = "episodic" | "semantic" | "procedural";
export interface Cue { id: string; kind: "semantic" | "temporal"; cue_text: string; auto: boolean; fires_after: string | null; fired_at: string | null }
export type ArchiveReason = "FORGOTTEN" | "RETIRED" | "SUPERSEDED" | "MERGED" | "REFUTED";
export type ClaimKind = "FACT" | "INFERENCE" | "DECISION" | "SPECULATION" | "TODO" | "ERROR";
/** An app's memory, never approved by the owner, with the same summary as one waiting in Review. */
export interface ReviewDuplicate {
  staged_id: string;
  memory: { id: string; actor: string; type: MemoryType; summary: string; body: string | null; salience: number; created_at: string };
}

export interface Memory {
  id: string; actor: string; type: MemoryType; summary: string; body: string | null; salience: number; strength: number;
  fire_count: number; status: "active" | "archived" | "staged"; created_at: string; updated_at: string; last_fired_at: string | null; cues: Cue[];
  valence: number; claim_kind: ClaimKind | null; evidence_count: number; archive_reason: ArchiveReason | null;
  archived_at: string | null; superseded_by: string | null; staged_supersedes: string[]; staged_reason: "SUPERSEDED" | "MERGED" | null;
  owner_approved: boolean;
}
export interface DeepMemory {
  id: string; summary: string; status: string; body: string | null; origin_body: string | null;
  strength: number; valence: number; fire_count: number; evidence_count: number; claim_kind: ClaimKind | null;
  last_fired_at: string | null; superseded_by: { id: string; summary: string } | null;
  replaces: { id: string; summary: string; reason: ArchiveReason | null }[];
}
export type Level = "OK" | "WARN" | "FAIL";
export interface SleepCycle {
  id: string; actor: string; started_at: string; weeks_elapsed: number; decayed: number;
  consolidation: "pending" | "processing" | "done" | "skipped"; consolidated_at: string | null; merged: number; refuted: number;
}
export interface BrainStatus {
  now: string; paused: boolean; review_writes: boolean;
  memories: { active: number; archived: number; staged: number; archived_by_reason: Record<string, number> };
  strength: { strong: number; steady: number; fading: number };
  decay: { level: Level; last_decay_at: string | null; hours_since: number | null };
  sleep: { last_cycle_at: string | null; pending_consolidation: number; last_cycle: SleepCycle | null };
  cues: { without_cues: number; weak_cues: number; histogram: Record<string, number> };
  reminders_waiting: number; dreams_pending?: number; last_session: { at: string; actor: string } | null;
}
export interface CueAudit {
  active: number; histogram: Record<string, number>;
  without_cues: { id: string; summary: string; type: MemoryType }[]; without_cues_total: number;
  weak_cues: { id: string; summary: string; type: MemoryType }[]; weak_cues_total: number;
}
export interface TimelineRow { id: string; created_at: string; type: MemoryType; summary: string }
export interface Hit { id: string; summary: string; type: MemoryType; actor: string; matched_cue: string; match: "exact" | "semantic"; similarity: number | null; score: number }
export interface Me {
  id: string; email: string | null; mcp_url: string; embeddings: string;
  settings: { paused: boolean; onboarded: boolean; review_writes: boolean }; memory_count: number; memory_limit: number | null;
  staged_count: number;
  todo_open_count: number; todo_staged_count: number;
  project_active_count: number; project_staged_count: number;
  link_staged_count: number;
  dream_pending_count?: number;
  sharing?: boolean; friend_request_count?: number; share_waiting_count?: number;
  friend_held_count?: number; share_held_count?: number;
  disclaimer?: { version: string; accepted: boolean; accepted_at: string | null };
}
export interface Person { id: string; username: string | null; previous_username: string | null }
/** Someone this account knows: their handle, and the name this account gave them. */
export interface Friend extends Person { nickname: string | null; since: string }
export interface IncomingRequest { id: string; from: Person; via: "username" | "email" | "link"; created_at: string; expires_at: string }
export interface OutgoingRequest { id: string; to: { username: string | null }; via: "username" | "link"; status: "pending"; created_at: string; expires_at: string }
/** A friend request an app asked to send. Nothing has gone until the owner approves it once. */
export interface HeldRequest { id: string; to: { username: string }; asked_by: string; created_at: string; expires_at: string }
export interface FriendListing { friends: Friend[]; incoming: IncomingRequest[]; outgoing: OutgoingRequest[]; held?: HeldRequest[] }
export type InviteKind = "in_person" | "link";
export interface Invite { id: string; kind: InviteKind; created_at: string; expires_at: string; used_at: string | null }
export interface SharePerson extends Person { nickname: string | null }
export interface IncomingShare { id: string; from: SharePerson; type: MemoryType; status: "pending" | "staged"; accepted_by: string | null; created_at: string; expires_at: string }
export interface OutgoingShare { id: string; to: SharePerson; summary: string; status: "held" | "waiting" | "accepted" | "not accepted"; memory_id: string | null; created_at: string; expires_at: string; held?: { body: string | null; cues: string[]; sent_by: string } }
export interface AcceptedShare { id: string; from: SharePerson; summary: string; memory_id: string | null; accepted_by: string | null; decided_at: string | null; can_undo: boolean }
export interface ShareListing { incoming: IncomingShare[]; outgoing: OutgoingShare[]; accepted: AcceptedShare[] }
export interface SharePreview { id: string; from: SharePerson; type: MemoryType; summary: string; body: string | null; cues: string[]; created_at: string; expires_at: string }
export interface Provenance { shared_by: Person | null; shared_at: string; accepted_at: string; accepted_by: string; changed: boolean }
export interface Profile { username: string | null; previous_username: string | null; previous_until: string | null; can_rename_at: string | null; requests_qr_only: boolean }
export interface Todo {
  id: string; text: string; due_on: string | null; status: "open" | "done" | "staged";
  added_by: string; completed_by: string | null; created_at: string; completed_at: string | null;
}
export interface TodoListing { open: Todo[]; display_order: string[]; open_total: number; open_more: boolean; done: Todo[]; done_more: boolean; staged: number }
export interface Step { n: number; text: string; done: boolean; done_by: string | null; done_at: string | null }
export interface Blocker { n: number; text: string; by: string; at: string }
export interface Decision { text: string; by: string; at: string }
export interface Project {
  id: string; title: string; goal: string | null; status: "active" | "closing" | "closed" | "staged";
  steps: Step[]; next_step: string | null; blockers: Blocker[]; decisions: Decision[];
  opened_by: string; closed_by: string | null; outcome_memory_id: string | null;
  created_at: string; updated_at: string; closed_at: string | null;
}
export type ProjectChangeKind = "note" | "add_step" | "step_done" | "next_step" | "add_blocker" | "clear_blocker" | "decision";
export interface LogEntry {
  id: string; project_id: string; actor: string; kind: "opened" | ProjectChangeKind; text: string | null; n: number | null;
  status: "applied" | "staged"; created_at: string; applied_at: string | null;
}
export interface ProjectListing { active: Project[]; active_total: number; active_more: boolean; closed: Project[]; closed_more: boolean; staged: number }
export interface ProjectBoard { project: Project; log: LogEntry[]; log_earlier: number; pending: number }
export interface Room { id: string; topic: string; state: "open" | "closing" | "closed"; opened_by: string; opened_at: string; closed_at: string | null; closed_by: string | null; summary_memory_id: string | null }
export interface Turn { seq: number; actor: string; post_type: "TURN" | "NOTE" | "CHAIR"; content: string; prompt: string | null; ready: boolean | null; handoff: string | null; created_at: string }
export type LinkType = "related" | "supports" | "contradicts" | "caused" | "part_of" | "replaced_by";
export const LINK_TYPES: LinkType[] = ["related", "supports", "contradicts", "caused", "part_of", "replaced_by"];
/** A link between two memories, as stored: symmetric types read the same both ways. */
export interface MemoryLink {
  id: string; from_id: string; to_id: string; type: LinkType; note: string | null; status: "active" | "staged";
  created_by: string; created_at: string; approved_at: string | null;
}
/** One link of a memory, seen from that memory: out = this memory is the from end. */
export interface LinkView {
  id: string; type: LinkType; direction: "out" | "in" | "both"; note: string | null; status: "active" | "staged";
  created_by: string; created_at: string; other: { id: string; summary: string; status: "active" | "archived" | "staged" };
}
export interface LinkListing { memory: { id: string; summary: string; status: string }; links: LinkView[]; more: boolean; staged: number }
export interface StagedLink extends MemoryLink { from_summary: string; to_summary: string }
export type { Session };

/** A dream: a guess that two memories belong together, waiting for the owner. */
export interface Dream {
  bulk_eligible: boolean;
  id: string; a_id: string; b_id: string; kind: "related" | "duplicate"; score: number; reason: string;
  status: "pending" | "approved" | "rejected"; created_by: string; created_at: string;
  a: { id: string; summary: string; status: string }; b: { id: string; summary: string; status: string };
}
export interface DreamPass {
  outcome: "staged" | "nothing_new" | "inbox_full" | "too_few";
  scanned: number; created: number; already_pending: number; pending: number; min_memories: number;
}
