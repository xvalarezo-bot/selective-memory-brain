// Shared pieces of the brain: the memory types, BrainError, the paused
// refusal, column lists, paging, ids and cue cleaning. Moved out of brain.ts
// unchanged (split PR 3); brain.ts re-exports what it exported before.

import type { ArchiveReason, ClaimKind } from "./maintenance.js";
import { cueProblem, normalizeText, oneLine } from "./text.js";

export type MemoryType = "episodic" | "semantic" | "procedural";

export interface MemoryInput {
  summary: string;
  body?: string | null;
  type?: MemoryType;
  cues: string[];
  salience?: number;
  remind_at?: string | null;     // ISO time: also fire once, after this time
  remind_until?: string | null;  // optional end of that reminder window
  valence?: number;              // -1..1; painful lessons (<= -0.5) never fade below a floor
  claim_kind?: ClaimKind | null; // FACT, INFERENCE, DECISION, SPECULATION, TODO or ERROR
  supersedes?: string[];         // ids of memories this one corrects: they are archived
}

export interface Memory {
  id: string;
  actor: string;
  /** The owner wrote it in the web app, approved it in Review, or marked it as
   *  a standing rule. Only such procedural memories are standing rules at wake. */
  owner_approved: boolean;
  type: MemoryType;
  summary: string;
  body: string | null;
  salience: number;
  strength: number;
  fire_count: number;
  status: "active" | "archived" | "staged";
  created_at: string;
  updated_at: string;
  /** Moves when what it says changes, its cues included; not when it wakes or fades. */
  version: number;
  last_fired_at: string | null;
  valence: number;
  claim_kind: ClaimKind | null;
  evidence_count: number;
  archive_reason: ArchiveReason | null;
  archived_at: string | null;
  superseded_by: string | null;
  staged_supersedes: string[];
  staged_reason: "SUPERSEDED" | "MERGED" | null;
  cues?: { id: string; kind: "semantic" | "temporal"; cue_text: string; auto: boolean; fires_after: string | null; fires_until: string | null; fired_at: string | null }[];
}

export interface RecallHit {
  id: string;
  summary: string;
  type: MemoryType;
  actor: string;
  matched_cue: string;
  match: "exact" | "semantic";
  similarity: number | null;
  score: number;
}

export interface Reminder { id: string; summary: string; cue: string }

export interface BrainSettings {
  paused: boolean;
  onboarded: boolean;
  /** What AI apps write waits for the owner's approval before it can wake. */
  review_writes: boolean;
}

export interface SavedMemory {
  id: string; summary: string; merged: boolean; superseded: string[]; staged: boolean;
  /** Set when the owner wrote the same summary as an app's memory they never
   *  approved: theirs waits in Review beside that one instead of folding in. */
  held_beside?: string;
}

/** An active memory an app wrote that the owner never approved, with the same
 *  summary as a memory waiting in Review. Shown beside it there. */
export interface ReviewDuplicate {
  staged_id: string;
  memory: { id: string; actor: string; type: MemoryType; summary: string; body: string | null; salience: number; created_at: string };
}
/** An active memory the owner approved, with the same summary as a memory
 *  waiting in Review and with details of its own. Approving the waiting one
 *  puts its details, when it has any, in the place of these. */
export type ReviewUpdate = ReviewDuplicate;
/** What approving a waiting memory touches besides itself: the active one that
 *  says the same thing and the ones it replaces, as they are now. */
export type ReviewTouches = Record<string, Seen[]>;

/** How many memories approving one that waits can replace, all that follows from the ones it names included (20270130000000,
 *  memories_staged_supersedes_check). A save that would need more is refused. */
export const MAX_REPLACED = 200;
/** How many waiting memories Review shows at once, the newest first. */
export const REVIEW_SHOWN = 200;
/** What the database says when a list would be longer than that. */
export const lineFull = (error: { code?: string; message: string } | null) => {
  if (error?.code === "23514" && error.message.includes("memories_staged_supersedes_check"))
    throw new BrainError(`more than ${MAX_REPLACED} memories that correct each other would wait for review, so nothing was saved; the owner approves or rejects some of them in Review first`, 409);
};

/** Whether the owner never let this memory in: it waits for review, or it was
 *  replaced while it still waited (20270130000000). Apps can't read it. */
export const neverApproved = (m: { status: string; staged_reason: string | null }) =>
  m.status === "staged" || (m.status === "archived" && m.staged_reason !== null);

export interface WakeResult {
  /** null while memory is paused: no session is recorded. */
  session_id: string | null;
  now: string;
  last_session: { at: string; actor: string; gap_seconds: number } | null;
  /** null while memory is paused. */
  memory_count: number | null;
  standing_rules: { id: string; summary: string }[];
  reminders: Reminder[];
  /** Open to-dos: overdue and due-soon first (soonest due), then the owner's
   *  saved order, then the rest soonest due, then oldest; and how many more
   *  are open. Empty while paused. */
  todos: { items: WakeTodo[]; more: number };
  /** Active projects, most recently changed first, and how many more are active. Empty while paused. */
  projects: { items: WakeProject[]; more: number };
  /** Dream proposals waiting for the owner's review. 0 while paused. */
  dreams_pending: number;
  /** Set when it is time to suggest a sleep: the last one was over a day ago
   *  (last_at null: it has never slept, and is over a day old). Only a
   *  suggestion; nothing sleeps by itself. */
  sleep_due?: { last_at: string | null; gap_seconds: number } | null;
  paused: boolean;
}

export interface WakeTodo { id: string; text: string; due_on: string | null }
/** How many open to-dos brain_wake shows. */
export const WAKE_TODO_LIMIT = 10;

export interface WakeProject { id: string; title: string; next_step: string | null }
/** How many active projects brain_wake shows. */
export const WAKE_PROJECT_LIMIT = 10;

export class BrainError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = "BrainError"; }
}

/** The most active and waiting memories the account may hold now; 0 = no limit. */
export async function memoryLimit(o: { maxMemories?: number; planLimit?: () => Promise<number> }): Promise<number> {
  return o.planLimit ? o.planLimit() : o.maxMemories ?? 0;
}
/** Apps show this in their chats, so it never speaks of plans or prices (docs/STORE-LISTING.md). */
export const brainFull = (max: number, what = "") =>
  `this brain holds at most ${max} active memories${what}; archive some first (ones that wait for review count too)`;

/** The step needs a recent sign-in, and this request has none. */
export class ReauthRequired extends BrainError {
  readonly code = "reauth_required";
  constructor() { super("Confirm it's you: enter your password, or sign in again, then try once more.", 403); }
}

/** The version of a memory a decision or an edit was made on. `version` counts
 *  changes to its words, kind, importance, approval and cues, not wakes or
 *  fading; the database keeps it (20270119000000). */
export interface Seen { id: string; version: number; status: string }

/** A memory isn't as it was seen, so nothing was saved: the person looks at
 *  memoryId as it is now and decides again. "memory_replaced": the one they
 *  were editing was merged into, or replaced by, that one. "memory_exists":
 *  a new memory would write over that one's details. */
export class MemoryChanged extends BrainError {
  constructor(readonly memoryId: string, readonly code: "memory_changed" | "memory_replaced" | "memory_exists" = "memory_changed") {
    super(code === "memory_exists" ? "you already have a memory with this summary, and saving would change it; look at it first"
      : code === "memory_replaced" ? "that memory was merged into or replaced by another one a moment ago, so nothing was saved; edit that one instead"
        : "that memory changed a moment ago; reload and try again", 409);
  }
}

/** Refuses unless `seen` names exactly these memories, each as it is now. */
export function checkSeen(seen: Seen[], now: Seen[]) {
  for (const m of now) if (!seen.some(s => s.id === m.id && s.version === m.version && s.status === m.status)) throw new MemoryChanged(m.id);
  const gone = seen.find(s => !now.some(m => m.id === s.id));
  if (gone) throw new MemoryChanged(gone.id);
}

export const pausedError = () => new BrainError("memory is paused by its owner, so nothing was saved. They can resume it in the web app.", 423);

export const MEMORY_COLUMNS = "id, actor, owner_approved, type, summary, body, salience, strength, fire_count, status, created_at, updated_at, last_fired_at, " +
  "valence, claim_kind, evidence_count, archive_reason, archived_at, superseded_by" + ", staged_supersedes, staged_reason";
export const MAX_CUES = 12;

export const CUE_COLUMNS = "id, kind, cue_text, auto, fires_after, fires_until, fired_at";

/** PostgREST returns at most max_rows (1000 by default) rows per request, and
 *  cuts the rest off silently. Read every page so nothing is lost. The query
 *  must have a stable order. */
export const PAGE_SIZE = 1000;
export async function pageAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  context: string,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    fail(context, error);
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) return all;
  }
}

export function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

export function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

export function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const i of items) { const k = normalizeText(i); if (k && !seen.has(k)) { seen.add(k); out.push(i); } }
  return out;
}

/** Cues as stored: one line each, without repeats, and never only common
 *  words, which would wake the memory on almost every message. */
export function cleanCues(raw: unknown[], where = ""): string[] {
  const cues = dedupe(raw.map(c => oneLine(c)).filter(Boolean));
  for (const c of cues) {
    const problem = cueProblem(c);
    if (problem) throw new BrainError(where + problem);
  }
  return cues;
}
