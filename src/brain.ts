// The brain: memories, cues, wake, sweep and recall for ONE account.
//
// Every method runs against the service-role client, so every query here
// filters by this.ownerId itself. Never add a query without that filter.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder, RecallEmbedder } from "./embeddings.js";
import { isRecallVector, toPgVector } from "./embeddings.js";
import { claimCues, embedAndSave, missingCues } from "./recall-fill.js";
import { mayUseOpenAI } from "./openai-consent.js";
import { reserveSpend, type SpendLimits } from "./openai-spend.js";
import { PROJECT_FENCE, TODO_FENCE, clampUnit, cueProblem, effectiveStrength, fence, humanGap, normalizeText, oneLine, quoteBody, quoted, safeLine } from "./text.js";
import {
  keptOutOfMerges, mergedValence, normalizePrefix,
  type ArchiveReason, type ClaimKind, type ConsolidationPlan, type ConsolidationResult,
  type DecayResult, type MissedMerge, type MissedRefutation, type SleepResult, type UnmergedStep,
} from "./maintenance.js";
import { capNeighbors, formatNeighbors, linkedNeighbors, type LinkedNeighbor } from "./neighbors.js";
import { wakeOrder } from "./todo-order.js";
import { counted, type Cue, type Match } from "./meaning-guard.js";
import { openTodoIndex, openTodosById, savedTodoOrder } from "./todo-index.js";
import {
  BrainError, CUE_COLUMNS, MAX_CUES, MEMORY_COLUMNS, MemoryChanged, ReauthRequired, WAKE_PROJECT_LIMIT, WAKE_TODO_LIMIT, brainFull, checkSeen, cleanCues, fail, isUuid, lineFull, memoryLimit, pageAll, pausedError, REVIEW_SHOWN,
  type BrainSettings, type Memory, type MemoryType, type RecallHit, type Reminder, type ReviewDuplicate, type ReviewTouches, type ReviewUpdate, type Seen,
  type WakeProject, type WakeResult, type WakeTodo,
} from "./brain-core.js";
import { BrainRestore } from "./brain-restore.js";
import { BrainReports } from "./brain-reports.js";
import { BrainWrite, cycleLost, type MergeStep } from "./brain-write.js";
export type { WriteHost, WriteOptions } from "./brain-write.js";
export {
  RESTORE_PIECE_BYTES, RESTORE_PIECE_CUES, RESTORE_PIECE_LINKS, RESTORE_PIECE_MEMORIES,
  type ImportPieceAnswer, type ImportRunStatus, type RestoreErrorCode, type RestoreFailure,
} from "./brain-restore.js";
export {
  BrainError, PAGE_SIZE, WAKE_PROJECT_LIMIT, WAKE_TODO_LIMIT, isUuid, pageAll,
  type BrainSettings, type Memory, type MemoryInput, type MemoryType, type RecallHit, type Reminder, type ReviewDuplicate,
  type SavedMemory, type WakeProject, type WakeResult, type WakeTodo,
} from "./brain-core.js";


export interface BrainOptions {
  semanticThreshold: number;
  sweepLimit: number;
  maxMemories?: number; // 0 or undefined = no limit
  /** What this account's plan lets it hold (src/billing.ts), read at each step
   *  that could add a memory. Left out: maxMemories, for everyone. */
  planLimit?: () => Promise<number>;
  /** Recall in the larger space (RECALL_EMBEDDER). Left out: the 384-number
   *  vectors and semanticThreshold, as before. */
  recall?: LargeRecall | null;
  /** Asked before a standing rule (a procedural memory the owner approved)
   *  takes effect or its text changes: whether the person proved who they are
   *  in the last few minutes. The web API sets it. Left out (apps, which can
   *  never approve a rule, and scripts), nothing is asked. */
  confirmRule?: () => Promise<boolean>;
}

/** The larger recall space and its wake rule: on meaning, a memory wakes only
 *  if its best cue scores at least `floor` and it is among the `top` best
 *  meaning scores (0 = no cap). Exact cues wake as before. */
export interface LargeRecall {
  embedder: RecallEmbedder; floor: number; top: number;
  /** No text goes to the larger space's provider before this time (ms since
   *  1970): the date the in-app notice announces. Left out: at once (tests). */
  startsAt?: number;
  /** What a day may cost at OpenAI, for the service and for this account.
   *  Left out: the defaults (openai-spend.ts), never no ceiling. */
  spend?: SpendLimits;
}

/** The larger matcher can't answer for this message: not migrated yet
 *  (PGRST202), or an active cue still has no larger vector (SMBRI). Either way
 *  the message is matched on the 384-number vectors. */
const largeUnavailable = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code;
  return code === "PGRST202" || code === "SMBRI";
};

/** Whether the larger space may be used now. */
export const recallStarted = (r: LargeRecall, now = Date.now()) => (r.startsAt ?? 0) <= now;

/** One account's backfill in this process, shared by concurrent requests. */
const fillsInFlight = new Map<string, Promise<FillResult>>();
export interface FillResult { saved: number; remaining: boolean }

/** Cues one sweep embeds into the larger space when they have no vector there
 *  yet (new since the last sweep, or missed by the re-embed). Kept small so one
 *  sweep never waits on a long backfill; `npm run reembed:large` does the bulk. */
export const BACKFILL_PER_SWEEP = 50;
/** Due reminders shown at once; more wait for the next message. */
const REMINDERS_SHOWN = 20;
/** Matches read on the built-in model, before those are dropped that only a cue
 *  in another language brings (meaning-guard.ts): the most that brain_match_cues
 *  returns. One behind so many can be missed, as it is behind fewer without. */
const GUARDED_MATCHES = 50;

/** A query vector and the space it belongs to. */
interface QueryVector { vec: number[] | null; large: boolean; error: string | null }

/** How far a consolidation plan got: each merge by its index in the plan, and
 *  the indexes of contradictions already applied. */
interface CycleProgress {
  merges: Record<number, MergeStep>;
  refuted: number[];
  /** Contradictions in `refuted` that archived nothing, by their index: one of
   *  the two memories was no longer active by then (20270115000000). */
  missed?: Record<number, MissedRefutation["gone"]>;
  /** Merges settled without being made, by their index: some of their memories
   *  could no longer be merged by then (20270116000000). */
  unmerged: Record<number, UnmergedStep>;
}

/** The memory a merge is saved as, apart from what it takes from its sources. */
const mergedMemory = (m: ConsolidationPlan["merges"][number]) =>
  ({ summary: m.summary, body: m.body, type: "semantic" as const, cues: m.cues, supersedes: m.ids });

/** Why a merge can't be saved as it is written, by the checks every write
 *  makes, or null. It depends on the plan alone, so a plan sent again gets
 *  the same answer and nothing about it needs recording. */
function mergeProblem(m: ConsolidationPlan["merges"][number]): string | null {
  try { BrainWrite.checkInput(mergedMemory(m)); return null; }
  catch (err) { if (err instanceof BrainError) return err.message; throw err; }
}

const REVIEW_REFUSES = "review is on, so a contradiction can't archive a memory without the owner's approval. ";
/** Refused in a cycle that already started: it takes no other plan, so the
 *  app is never told to change the one it sent. */
const REVIEW_REFUSES_STARTED = REVIEW_REFUSES + "This sleep cycle already started with this plan and takes no other, so don't change it: what is done stays done, " +
  "and the same plan finishes the rest if the owner turns review off. To go on without that, run brain_sleep for a new cycle and leave contradictions out; " +
  "the owner can archive the wrong memory in the web app.";

/** A memory read before the reminders and shown beside them, with what must
 *  still hold for it: the cue that woke it, the link that brought it, or that
 *  it is a standing rule the owner approved. */
interface ToShow { id: string; cue?: string; link?: string; rule?: true }
interface Due { paused: boolean; reminders: Reminder[]; now: Map<string, { id: string; summary: string; type: Memory["type"] }> }

/** What was found, as it is in the step that spent the reminders; as it was
 *  found when there was no such step. */
function asNow<T extends { id: string; summary: string }>(found: T[], due: Due | null): T[] {
  if (!due) return found;
  return found.flatMap(f => { const m = due.now.get(f.id); return m ? [{ ...f, summary: m.summary, ..."type" in f ? { type: m.type } : {} }] : []; });
}

const pausedWake = (now: Date): WakeResult => ({ session_id: null, now: now.toISOString(), last_session: null, memory_count: null,
  standing_rules: [], reminders: [], todos: { items: [], more: 0 }, projects: { items: [], more: 0 }, dreams_pending: 0, paused: true });
const pausedSweep = (now: Date) => ({ now: now.toISOString(), hits: [] as RecallHit[], linked: [] as LinkedNeighbor[], reminders: [] as Reminder[],
  embedding_error: null as string | null, paused: true });

/** JSON with object keys sorted, so a plan reads the same after a trip
 *  through jsonb (which reorders keys). */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
export class Brain {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private embedder: Embedder,
    private opts: BrainOptions,
  ) {}

  // ------------------------------------------------------------- settings
  async settings(): Promise<BrainSettings> {
    const { data, error } = await this.db.from("brain_settings").select("paused, onboarded, review_writes")
      .eq("owner_id", this.ownerId).maybeSingle();
    fail("read settings", error);
    // A new account is made with a row that says review is off (20270129000000).
    // One without a row was made before that, and its review is on: the same
    // answer the column's default and the database's own functions give.
    return { paused: !!data?.paused, onboarded: !!data?.onboarded, review_writes: data ? !!data.review_writes : true };
  }

  async updateSettings(patch: Partial<BrainSettings>): Promise<BrainSettings> {
    const current = await this.settings();
    // Only what is being changed is written: another setting changed at the same
    // moment (Review turned on, say) is never put back to what it was read as.
    const { paused, onboarded, review_writes } = patch;
    const change = Object.fromEntries(Object.entries({ paused, onboarded, review_writes }).filter(([, v]) => typeof v === "boolean"));
    const next = { ...current, ...change };
    const { error } = await this.db.from("brain_settings").upsert({
      owner_id: this.ownerId, ...change, updated_at: new Date().toISOString(),
    }, { onConflict: "owner_id" });
    fail("save settings", error);
    return next;
  }

  /** Whether the short tour was finished or skipped. Read only where the web app
   *  needs it, not with the settings every request reads. */
  async tourDone(): Promise<boolean> {
    const { data, error } = await this.db.from("brain_settings").select("tour_done").eq("owner_id", this.ownerId).maybeSingle();
    fail("read tour", error);
    return !!data?.tour_done;
  }

  /** Only this is written: an account that had no row yet keeps Review on with its first one. */
  async finishTour(): Promise<void> {
    const { error } = await this.db.from("brain_settings").upsert(
      { owner_id: this.ownerId, tour_done: true, updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
    fail("save tour", error);
  }

  /** Refuses a step that makes or changes a standing rule without a recent sign-in. */
  private async confirmRule() {
    if (this.opts.confirmRule && !(await this.opts.confirmRule())) throw new ReauthRequired();
  }

  private async assertNotPaused() {
    if ((await this.settings()).paused) throw pausedError();
  }

  /** For AI apps: while paused, nothing is recalled or changed. The owner can
   *  still use the web app. */
  async assertAwake() {
    if ((await this.settings()).paused)
      throw new BrainError("memory is paused by its owner: nothing can be recalled or saved until they resume it in the web app.", 423);
  }

  // ------------------------------------------------------------- wake
  async wake(actor: string, now = new Date(), opts: { readOnly?: boolean } = {}): Promise<WakeResult> {
    // While paused, an app learns only that memory is paused: no count, no
    // last session, no rules or reminders, and no session is recorded.
    if ((await this.settings()).paused) return pausedWake(now);
    const { data: prev, error: prevErr } = await this.db.from("brain_sessions")
      .select("started_at, actor").eq("owner_id", this.ownerId)
      .order("started_at", { ascending: false }).limit(1);
    fail("read last session", prevErr);
    const { data: session, error } = await this.db.from("brain_sessions")
      .insert({ owner_id: this.ownerId, actor, started_at: now.toISOString() })
      .select("id").single();
    fail("start session", error);

    const { count, error: countErr } = await this.db.from("memories")
      .select("id", { count: "exact", head: true }).eq("owner_id", this.ownerId).eq("status", "active");
    fail("count memories", countErr);

    const { data: rules, error: rulesErr } = await this.db.from("memories")
      .select("id, summary").eq("owner_id", this.ownerId).eq("status", "active").eq("type", "procedural")
      .eq("owner_approved", true).gte("salience", 0.7).order("salience", { ascending: false }).limit(8);
    fail("read standing rules", rulesErr);

    // To-dos are not memories: they are listed, never woken by cues. Overdue
    // and due-soon ones first, then the order the owner saved in the web app,
    // ranked over every open to-do so a card they ranked is never lost behind
    // sooner due ones; text is read only for the ones shown.
    const [todoIndex, todoOrder] = await Promise.all([openTodoIndex(this.db, this.ownerId), savedTodoOrder(this.db, this.ownerId)]);
    const todos = await openTodosById<WakeTodo>(this.db, this.ownerId, "id, text, due_on",
      wakeOrder(todoIndex, todoOrder, now).slice(0, WAKE_TODO_LIMIT).map(t => t.id));
    // Projects are not memories either: wake lists what is in flight.
    const { data: projects, error: projErr, count: activeProjects } = await this.db.from("projects")
      .select("id, title, next_step", { count: "exact" }).eq("owner_id", this.ownerId).in("status", ["active", "closing"])
      .order("updated_at", { ascending: false }).order("id").limit(WAKE_PROJECT_LIMIT);
    fail("read active projects", projErr);
    const dreams = await this.dreamsPending();
    // A read-only app can't run a sleep, and an empty brain has nothing to weaken.
    const sleepDue = opts.readOnly || !count ? null : await this.sleepDue(now);
    // Last, because a reminder is used up by it: nothing after it may fail the wake.
    const due = await this.dueReminders(now, (rules ?? []).map(r => ({ id: r.id as string, rule: true })), !opts.readOnly);
    if (due?.paused) return pausedWake(now);
    const reminders = due?.reminders ?? [];
    // Not spent by a read-only app, but not repeated in this chat either.
    if (opts.readOnly) await this.noteSeen(session!.id as string, reminders.map(r => r.id));
    const last = prev?.[0];
    return {
      session_id: session!.id as string,
      now: now.toISOString(),
      last_session: last ? {
        at: last.started_at as string,
        actor: last.actor as string,
        gap_seconds: Math.max(0, (now.getTime() - new Date(last.started_at).getTime()) / 1000),
      } : null,
      memory_count: count ?? 0,
      standing_rules: asNow((rules ?? []) as { id: string; summary: string }[], due),
      reminders,
      todos: { items: todos, more: Math.max(0, todoIndex.length - todos.length) },
      projects: { items: (projects ?? []) as WakeProject[], more: Math.max(0, (activeProjects ?? 0) - (projects ?? []).length) },
      dreams_pending: dreams,
      sleep_due: sleepDue,
      paused: false,
    };
  }

  /** Whether to suggest a sleep: over a day since the last one or, for a brain
   *  that has never slept, since its first session. */
  private async sleepDue(now: Date): Promise<WakeResult["sleep_due"]> {
    const newest = await this.db.from("sleep_cycles").select("started_at").eq("owner_id", this.ownerId)
      .order("started_at", { ascending: false }).limit(1);
    fail("read last sleep", newest.error);
    const slept = newest.data?.[0]?.started_at as string | undefined;
    let since = slept;
    if (!since) {
      const first = await this.db.from("brain_sessions").select("started_at").eq("owner_id", this.ownerId)
        .order("started_at", { ascending: true }).limit(1);
      fail("read first session", first.error);
      since = first.data?.[0]?.started_at as string | undefined;
    }
    const gap = since ? (now.getTime() - new Date(since).getTime()) / 1000 : 0;
    return gap > 86_400 ? { last_at: slept ?? null, gap_seconds: gap } : null;
  }
  static formatWake(w: WakeResult, roomLine: string | null): string {
    if (w.paused)
      return [`now: ${w.now}`,
        "memory is PAUSED by its owner: nothing will be recalled or saved until they resume it in the web app."].join("\n");
    const lines = [`now: ${w.now}`, `session_id: ${w.session_id}`];
    lines.push(w.last_session
      ? `last session: ${humanGap(w.last_session.gap_seconds)} ago (${quoted(w.last_session.actor)})`
      : "last session: none, this is the first");
    lines.push(`memories: ${w.memory_count} active`);
    if (w.standing_rules.length) {
      lines.push("standing rules (approved by the owner):");
      lines.push(...fence(w.standing_rules.map(r => `- [${r.id}] ${safeLine(r.summary)}`)));
    }
    if (w.reminders.length) {
      lines.push("reminders due:");
      lines.push(...fence(w.reminders.map(r => `- [${r.id}] ${safeLine(r.summary)}`)));
    }
    if (w.todos.items.length) {
      // Apps write to-dos and boards too, so what they wrote is fenced as
      // data here, as brain_todo_list and brain_project_read fence it.
      lines.push("open to-dos:");
      lines.push(...TODO_FENCE.wrap(w.todos.items.map(t => `- [${t.id}] ${safeLine(t.text)}${t.due_on ? ` (due ${t.due_on})` : ""}`)));
      if (w.todos.more) lines.push(`(${w.todos.more} more open; brain_todo_list shows them, a page at a time)`);
    }
    if (w.projects.items.length) {
      lines.push("active projects (read one with brain_project_read before carrying on):");
      lines.push(...PROJECT_FENCE.wrap(w.projects.items.map(p => `- [${p.id}] ${safeLine(p.title)} | next: ${p.next_step ? safeLine(p.next_step) : "(not set)"}`)));
      if (w.projects.more) lines.push(`(${w.projects.more} more active; brain_project_list shows them)`);
    }
    if (w.dreams_pending)
      lines.push(`dreams waiting for the owner's review: ${w.dreams_pending} (guesses only the owner can approve, in the web app)`);
    if (w.sleep_due)
      lines.push(`sleep: ${w.sleep_due.last_at ? `last ran ${humanGap(w.sleep_due.gap_seconds)} ago` : "has never run"}. Suggest it to the user once in this chat, in plain words. Call brain_sleep only after they say yes, never on your own.`);
    if (roomLine) lines.push(roomLine);
    lines.push("Pass session_id to brain_sweep with each user message.");
    return lines.join("\n");
  }

  // ------------------------------------------------------------- write
  /** Write, its input checks and the write plan live in brain-write.ts. */
  private get writer(): BrainWrite {
    return new BrainWrite(this.db, this.ownerId, this.embedder, this.opts, { settings: () => this.settings() });
  }
  write(...args: Parameters<BrainWrite["write"]>) { return this.writer.write(...args); }

  // ------------------------------------------------------------- recall space
  /** The vector recall matches a message with. In the larger space only when
   *  it is on and has started (the notice date has passed), this account has
   *  agreed to it (mayUseOpenAI, read for this very message), the message
   *  embedded cleanly within today's ceiling (openai-spend.ts), and every active cue of this account has a larger
   *  vector once this request's backfill is done. Otherwise the 384-number
   *  vectors, which every cue always has, with the rule recall had before: a
   *  cue still waiting for its larger vector, or a failed backfill, never makes
   *  a memory unrecallable. With readOnly nothing is backfilled: while a cue
   *  waits, the text isn't sent at all and the 384-number vectors match it. */
  private async queryVector(text: string, lane: "sweep" | "recall", readOnly = false): Promise<QueryVector> {
    const recall = this.opts.recall;
    if (recall && recallStarted(recall) && await mayUseOpenAI(this.db, this.ownerId)) {
      // The answer was read just now, so it covers the first request; a retry
      // reads it again.
      let fresh = true;
      const allowed = () => fresh ? !(fresh = false) : mayUseOpenAI(this.db, this.ownerId);
      // Any doubt about what is missing counts as missing.
      if (readOnly && await missingCues(this.db, { owner: this.ownerId, limit: 1 }).then(c => c.length > 0, () => true)) return this.baseVector(text);
      const [query, fill] = await Promise.allSettled([
        recall.embedder.embedMany([text], lane, { allowed, reserve: tokens => this.withinCeiling(tokens) }),
        readOnly ? { saved: 0, remaining: false } : this.fillLargeVectors(BACKFILL_PER_SWEEP),
      ]);
      if (fill.status === "rejected")
        console.error(`recall backfill skipped: ${fill.reason instanceof Error ? fill.reason.message : String(fill.reason)}`);
      const vec = query.status === "fulfilled" ? query.value[0] : null;
      if (isRecallVector(vec) && vec.length === recall.embedder.dims && fill.status === "fulfilled" && !fill.value.remaining)
        return { vec, large: true, error: null };
    }
    return this.baseVector(text);
  }

  /** Counts what a request to OpenAI could cost against today, before it is sent. */
  private async withinCeiling(tokens: number): Promise<boolean> {
    return (await reserveSpend(this.db, this.ownerId, tokens, this.opts.recall?.spend)) === "ok";
  }

  private async baseVector(text: string): Promise<QueryVector> {
    try {
      const [vec] = await this.embedder.embedMany([text]);
      return { vec, large: false, error: null };
    } catch (err) {
      return { vec: null, large: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The cues of these memories, with the built-in model's vectors. */
  private async cuesOf(ids: string[]): Promise<Cue[]> {
    if (!ids.length) return [];
    const { data, error } = await this.db.from("memory_cues").select("memory_id, cue_text, auto, embedding")
      .eq("owner_id", this.ownerId).eq("kind", "semantic").in("memory_id", ids);
    fail("read cues", error);
    return (data ?? []).map(c => ({ memory_id: c.memory_id, cue_text: c.cue_text, auto: c.auto, vec: c.embedding ? JSON.parse(c.embedding) as number[] : null }));
  }

  private matchLarge(vec: number[], text: string, floor: number, limit: number, session: string | null, top: number) {
    return this.db.rpc("brain_match_cues_large", {
      p_owner: this.ownerId, p_embedding: toPgVector(vec), p_message_norm: normalizeText(text),
      p_threshold: floor, p_limit: limit, p_session: session, p_message: text,
      p_semantic_top: top > 0 ? top : null,
    });
  }

  /** Gives up to `max` of this account's active cues that lack a larger vector
   *  one. `remaining` is true while any active cue still lacks one afterwards
   *  (more than `max` were missing, another request holds some, or a cue
   *  changed meanwhile). Requests for one account in this process share one
   *  backfill; other processes are kept out by the claim in the database. */
  fillLargeVectors(max: number): Promise<FillResult> {
    const recall = this.opts.recall;
    if (!recall || max <= 0) return Promise.resolve({ saved: 0, remaining: false });
    const running = fillsInFlight.get(this.ownerId);
    if (running) return running;
    const run = (async (): Promise<FillResult> => {
      const candidates = await missingCues(this.db, { owner: this.ownerId, limit: max + 1 });
      if (!candidates.length) return { saved: 0, remaining: false };
      const held = await claimCues(this.db, candidates.slice(0, max));
      if (!held.rows.length) return { saved: 0, remaining: true };
      const saved = await embedAndSave(this.db, recall.embedder, held, "backfill", { reserve: tokens => this.withinCeiling(tokens) });
      // Read again: a memory made, restored or approved while this ran has
      // cues that the first read didn't see. (The matcher checks once more in
      // the snapshot it matches in.)
      const left = await missingCues(this.db, { owner: this.ownerId, limit: 1 });
      return { saved, remaining: left.length > 0 };
    })().finally(() => fillsInFlight.delete(this.ownerId));
    fillsInFlight.set(this.ownerId, run);
    return run;
  }

  // ------------------------------------------------------------- sweep
  /** Passive recall for one user message. Wakes only memories whose cues the
   *  message touches; returns nothing when nothing matches. */
  async sweep(message: string, sessionId: string | null, now = new Date(), opts: { dryRun?: boolean; readOnly?: boolean; includeLinked?: boolean } = {}) {
    if (!opts.dryRun && (await this.settings()).paused)
      return pausedSweep(now);
    const text = (message ?? "").slice(0, 8000);
    let q = await this.queryVector(text, "sweep");
    let embeddingError = q.error;
    // Inside one session, do not surface the same memory twice.
    let validSession: string | null = null;
    if (sessionId && isUuid(sessionId)) {
      const { data: s } = await this.db.from("brain_sessions").select("id")
        .eq("owner_id", this.ownerId).eq("id", sessionId).maybeSingle();
      validSession = s?.id ?? null;
    }
    // The matcher leaves out what this chat has already seen before its limit,
    // so a long chat keeps finding later matches once the top ones were shown.
    // The matcher also weighs the rare words the message shares with a memory.
    // On the built-in model some of the cues don't count for this message, so
    // more matches are read and judged below.
    const foreign = this.embedder.foreign, guarded = () => !!foreign && !q.large && q.vec !== null;
    const match = (session: string | null, words: boolean) => this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId,
      p_embedding: q.vec ? toPgVector(q.vec) : null,
      p_message_norm: normalizeText(text),
      p_threshold: this.opts.semanticThreshold,
      p_limit: guarded() ? GUARDED_MATCHES : this.opts.sweepLimit * 3,
      ...(session ? { p_session: session } : {}),
      ...(words ? { p_message: text } : {}),
    });
    let { data, error } = q.large
      ? await this.matchLarge(q.vec!, text, this.opts.recall!.floor, this.opts.sweepLimit * 3, validSession, this.opts.recall!.top)
      : await match(validSession, true);
    // A database without the larger space yet (the server deployed before its
    // migration): recall on the 384-number vectors as before.
    if (q.large && error && largeUnavailable(error)) {
      q = await this.baseVector(text);
      embeddingError = q.error;
      ({ data, error } = await match(validSession, true));
    }
    // A database not yet migrated has no p_message (and an older one no
    // p_session either): match as before. The filter below still keeps
    // repeats out.
    if (error && (error as { code?: string }).code === "PGRST202") ({ data, error } = await match(validSession, false));
    if (error && validSession && (error as { code?: string }).code === "PGRST202") ({ data, error } = await match(null, false));
    fail("match cues", error);
    if (guarded()) {
      const rows = (data ?? []) as Match[];
      data = counted(text, q.vec!, this.opts.semanticThreshold, rows, await this.cuesOf(rows.map(r => r.memory_id)), foreign!).slice(0, this.opts.sweepLimit * 3);
    }

    let hits: RecallHit[] = (data ?? []).map((r: any) => {
      const activation = Number(r.activation);
      const lastActive = new Date(r.last_fired_at ?? r.created_at);
      const eff = effectiveStrength(Number(r.strength), lastActive, now);
      return {
        id: r.memory_id, summary: r.summary, type: r.type, actor: r.actor,
        matched_cue: r.cue_text, match: r.exact ? "exact" : "semantic",
        similarity: r.similarity === null ? null : Number(Number(r.similarity).toFixed(3)),
        score: activation * (0.85 + 0.15 * eff) + 0.05 * Number(r.salience),
      } as RecallHit;
    });
    // One ranking for both kinds of match: the database scores an exact hit by how
    // much of the message its cue covers, so a short common phrase no longer
    // outranks a memory the message is really about.
    hits.sort((a, b) => b.score - a.score);

    if (validSession && hits.length) {
      const { data: seen, error: seenErr } = await this.db.from("session_recalls").select("memory_id")
        .eq("owner_id", this.ownerId).eq("session_id", validSession).in("memory_id", hits.map(h => h.id));
      fail("read session recalls", seenErr);
      const seenIds = new Set((seen ?? []).map(r => r.memory_id as string));
      hits = hits.filter(h => !seenIds.has(h.id));
    }
    hits = hits.slice(0, this.opts.sweepLimit);

    // Only when the app asks: each woken memory may bring the memories it is
    // linked to, one hop, bounded, and never one this chat has already seen.
    let linked: LinkedNeighbor[] = [];
    if (opts.includeLinked && hits.length) {
      const all = await linkedNeighbors(this.db, this.ownerId, hits.map(h => h.id));
      const skip = new Set(hits.map(h => h.id));
      if (validSession && all.length) {
        const { data: seenN, error: seenNErr } = await this.db.from("session_recalls").select("memory_id")
          .eq("owner_id", this.ownerId).eq("session_id", validSession).in("memory_id", all.map(n => n.id));
        fail("read session recalls", seenNErr);
        for (const r of seenN ?? []) skip.add(r.memory_id as string);
      }
      linked = capNeighbors(all, skip);
    }

    // A read-only connection leaves memories and reminders as they are: it does
    // not strengthen what it recalls or use up a reminder. It still notes what
    // this chat has seen, so the same thing isn't repeated on every message.
    const due = opts.dryRun ? null : await this.dueReminders(now, [...hits.map(h => ({ id: h.id, cue: h.matched_cue })), ...linked.map(n => ({ id: n.id, link: n.link_id }))],
      !opts.readOnly, validSession);
    if (due?.paused) return pausedSweep(now);
    hits = asNow(hits, due);
    const woken = new Set(hits.map(h => h.id));
    linked = asNow(linked, due).filter(n => woken.has(n.via));
    const reminders = due?.reminders ?? [];
    // From here on a reminder is used up, so what fails is logged and the
    // sweep still shows what it has: at worst the same is shown once more.
    // A linked neighbor counts as recalled only because it was returned here.
    const returned = [...hits.map(h => h.id), ...linked.map(n => n.id)];
    if (returned.length && !opts.dryRun && !opts.readOnly) {
      const { error: touchErr } = await this.db.rpc("brain_touch_memories", { p_owner: this.ownerId, p_ids: returned });
      if (touchErr) console.error(`strengthen memories: ${touchErr.message}`);
    }
    if (validSession && !opts.dryRun) await this.noteSeen(validSession, [...returned, ...(opts.readOnly ? reminders.map(r => r.id) : [])]);
    return { now: now.toISOString(), hits, linked, reminders, embedding_error: embeddingError, paused: false };
  }

  static formatSweep(s: Awaited<ReturnType<Brain["sweep"]>>, roomLine: string | null): string {
    const lines = [`now: ${s.now}`];
    if (s.paused) { lines.push("(memory is paused by its owner)"); return lines.join("\n"); }
    if (s.hits.length) {
      lines.push("recalled:");
      lines.push(...fence([
        ...s.hits.map(h => `- [${h.id}] ${safeLine(h.summary)} (${h.type}; cue "${safeLine(h.matched_cue)}", ${h.match === "exact" ? "exact cue" : `semantic ${h.similarity}`})`),
        ...formatNeighbors(s.linked ?? []),
      ]));
      lines.push("Use brain_recall with an id for the full memory.");
    }
    if (s.reminders.length) {
      lines.push("reminders due:");
      lines.push(...fence(s.reminders.map(r => `- [${r.id}] ${safeLine(r.summary)}`)));
    }
    if (!s.hits.length && !s.reminders.length) lines.push("(nothing woke)");
    if (s.embedding_error) lines.push("(meaning-based recall unavailable right now; exact cues still work)");
    if (roomLine) lines.push(roomLine);
    return lines.join("\n");
  }

  /** Temporal cues whose window has opened fire once and are then spent (not
   *  by a read-only app: `spend` false, and then not one that its chat,
   *  `session`, has seen). Null when none is due. `shown` is what
   *  was read before and will be shown beside them; `now` holds what of it
   *  still stands, as it is in the step that spends them. */
  private async dueReminders(now: Date, shown: ToShow[], spend: boolean, session: string | null = null): Promise<Due | null> {
    const iso = now.toISOString();
    // Only whether any is due. Which ones, and every text, come from the step
    // that spends them: what was read before it may have changed.
    const { data, error } = await this.db.from("memory_cues").select("id, memories!inner(status)")
      .eq("owner_id", this.ownerId).eq("kind", "temporal").is("fired_at", null)
      .lte("fires_after", iso).or(`fires_until.is.null,fires_until.gte.${iso}`).eq("memories.status", "active").limit(1);
    fail("read reminders", error);
    if (!data?.length) return null;
    const { data: r, error: fireErr } = await this.db.rpc("reminders_fire", {
      p_owner: this.ownerId, p_now: iso, p_limit: REMINDERS_SHOWN, p_spend: spend, p_session: spend ? null : session, p_shown: shown });
    fail("mark reminders fired", fireErr);
    const fired = r as { paused: boolean; reminders?: Reminder[]; shown?: { id: string; summary: string; type: Memory["type"] }[] };
    return { paused: fired.paused, reminders: fired.reminders ?? [], now: new Map((fired.shown ?? []).map(m => [m.id, m])) };
  }

  /** Notes what this chat was shown, so it isn't repeated on every message. */
  private async noteSeen(session: string, ids: string[]) {
    if (!ids.length) return;
    const { error } = await this.db.from("session_recalls").upsert(
      [...new Set(ids)].map(id => ({ session_id: session, memory_id: id, owner_id: this.ownerId })),
      { onConflict: "session_id,memory_id", ignoreDuplicates: true });
    if (error) console.error(`note session recalls: ${error.message}`);
  }

  // ------------------------------------------------------------- recall
  async get(id: string): Promise<Memory | null> {
    if (!isUuid(id)) return null;
    const { data, error } = await this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, version, memory_cues(${CUE_COLUMNS})`)
      .eq("owner_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read memory", error);
    if (!data) return null;
    const { memory_cues, ...rest } = data as any;
    return { ...rest, cues: memory_cues ?? [] } as Memory;
  }

  /** Deliberate search: exact words in summaries or cues, plus meaning. With
   *  readOnly it writes nothing of the account's (queryVector), as brain_recall
   *  says of itself: new cues get their larger vector at the next sweep. */
  async search(query: string, limit = 10, opts: { readOnly?: boolean } = {}): Promise<RecallHit[]> {
    const q = query.trim().slice(0, 500);
    if (!q) return [];
    const byId = new Map<string, RecallHit>();
    let qv = await this.queryVector(q, "recall", opts.readOnly);
    const searchCues = (words: boolean) => this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId, p_embedding: qv.vec ? toPgVector(qv.vec) : null,
      p_message_norm: normalizeText(q), p_threshold: Math.max(0.2, this.opts.semanticThreshold - 0.15), p_limit: limit,
      ...(words ? { p_message: q } : {}),
    });
    // A deliberate search reaches further than a sweep: a lower floor, and no
    // cap on how many memories may match on meaning.
    let { data, error } = qv.large
      ? await this.matchLarge(qv.vec!, q, Math.max(0.2, this.opts.recall!.floor - 0.15), limit, null, 0)
      : await searchCues(true);
    if (qv.large && error && largeUnavailable(error)) {
      qv = await this.baseVector(q);
      ({ data, error } = await searchCues(true));
    }
    // A database not yet migrated has no p_message: search on meaning and exact cues as before.
    if (error && (error as { code?: string }).code === "PGRST202") ({ data, error } = await searchCues(false));
    fail("search cues", error);
    for (const r of (data ?? []) as any[]) byId.set(r.memory_id, {
      id: r.memory_id, summary: r.summary, type: r.type, actor: r.actor, matched_cue: r.cue_text,
      match: r.exact ? "exact" : "semantic",
      similarity: r.similarity === null ? null : Number(Number(r.similarity).toFixed(3)),
      score: Number(r.activation),
    });
    const words = normalizeText(q).split(" ").filter(w => w.length > 2).slice(0, 6);
    if (words.length) {
      const pattern = `%${words.join("%")}%`;
      const { data: textRows, error: textErr } = await this.db.from("memories")
        .select("id, summary, type, actor").eq("owner_id", this.ownerId).eq("status", "active")
        .ilike("summary_norm", pattern).limit(limit);
      fail("search summaries", textErr);
      for (const r of textRows ?? []) if (!byId.has(r.id)) byId.set(r.id, {
        id: r.id, summary: r.summary, type: r.type, actor: r.actor, matched_cue: "(summary text)",
        match: "exact", similarity: null, score: 0.9,
      });
    }
    return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async list(opts: { status?: "active" | "archived" | "staged"; query?: string; limit?: number; offset?: number } = {}) {
    let q = this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, version, memory_cues(${CUE_COLUMNS})`, { count: "exact" })
      .eq("owner_id", this.ownerId).eq("status", opts.status ?? "active");
    const words = normalizeText(opts.query ?? "").split(" ").filter(Boolean).slice(0, 6);
    if (words.length) q = q.ilike("summary_norm", `%${words.join("%")}%`);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const { data, error, count } = await q.order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + limit - 1);
    fail("list memories", error);
    return {
      total: count ?? 0,
      memories: (data ?? []).map((d: any) => { const { memory_cues, ...rest } = d; return { ...rest, cues: memory_cues ?? [] }; }) as Memory[],
    };
  }

  async update(id: string, patch: { summary?: string; body?: string | null; type?: MemoryType; salience?: number; cues?: string[]; status?: "active" | "archived"; seen?: Seen }) {
    const current = await this.get(id);
    if (!current) throw new BrainError("memory not found", 404);
    // The version this change is made on: the one the person had on screen, or
    // else the one read here. memory_edit checks it again as it saves.
    const on = patch.seen ?? current;
    // An archived one may have been replaced meanwhile: memory_edit says by which.
    if (on.version > current.version || (on.version !== current.version && (current.status !== "archived" || on.status === "archived")))
      throw new MemoryChanged(id);
    if (patch.status !== undefined && current.status === "staged")
      throw new BrainError("this memory waits for review: approve or reject it", 409);
    if (patch.status !== undefined && patch.status !== "active" && patch.status !== "archived") throw new BrainError("unknown status");
    // Only a real change of status is made; asking for the status a memory
    // already has changes nothing, so no status is ever written for it.
    const status = patch.status !== undefined && patch.status !== current.status ? patch.status : undefined;
    const editing = patch.summary !== undefined || patch.body !== undefined || patch.type !== undefined
      || patch.salience !== undefined || patch.cues !== undefined;
    // Restoring is its own step: an edit sent with it is refused before
    // anything changes, so a failed edit can never leave the memory active.
    if (status === "active" && editing)
      throw new BrainError("restore the memory first, then edit it", 400);
    const row: Record<string, unknown> = {};
    let newSummary: string | null = null;
    if (patch.summary !== undefined) {
      const s = oneLine(patch.summary);
      if (!s || s.length > 500) throw new BrainError("summary must be 1 to 500 characters");
      if (cueProblem(s)) throw new BrainError("the summary is always a cue too, and it is only common words; say what the memory is about");
      row.summary = s; row.summary_norm = normalizeText(s);
      if (s !== current.summary) newSummary = s;
    }
    if (patch.body !== undefined) row.body = patch.body?.trim() || null;
    if (patch.type !== undefined) {
      if (!["episodic", "semantic", "procedural"].includes(patch.type)) throw new BrainError("unknown type");
      row.type = patch.type;
    }
    if (patch.salience !== undefined) row.salience = clampUnit(patch.salience, current.salience);
    // Cues are checked before anything is written, so a bad list changes nothing.
    const cues = patch.cues ? cleanCues(patch.cues) : null;
    if (cues) {
      if (!cues.length || cues.length > MAX_CUES) throw new BrainError(`a memory needs 1 to ${MAX_CUES} cues`);
      if (cues.some(c => c.length > 200)) throw new BrainError("each cue must be 200 characters or fewer");
    }
    // An approved procedural memory is a standing rule, sent to every app at the
    // start of a chat. Making this one a rule, bringing it back, raising its
    // importance or changing its text needs a recent sign-in. Taking it back,
    // archiving it or changing its cues doesn't. An archived one counts too,
    // so it can't be changed first and restored afterwards.
    if (current.owner_approved && (row.type ?? current.type) === "procedural" && (current.type !== "procedural" || status === "active"
      || (row.summary !== undefined && row.summary !== current.summary) || (row.body !== undefined && row.body !== current.body)
      || (row.salience !== undefined && Number(row.salience) > current.salience))) await this.confirmRule();
    if (status === "active") {
      // Every change to active goes through this one transaction: counted under
      // the same per-account lock new memories take, and made only while the
      // memory is still archived. A plain update never writes active.
      const max = await memoryLimit(this.opts);
      const { data, error } = await this.db.rpc("memory_restore_capped", {
        p_owner: this.ownerId, p_id: id, p_max: max, p_version: on.version,
      });
      if (error?.code === "23505") throw new BrainError("another active memory already has this summary", 409);
      lineFull(error);
      fail("restore memory", error);
      if (data === "changed") throw new MemoryChanged(id);
      if (data === "cap") throw new BrainError(brainFull(max), 403);
      if (data !== "restored") throw new BrainError("that memory changed a moment ago; reload and try again", 409);
      return (await this.get(id))!;
    }
    // Every cue is embedded before anything is written, so a failing embedder
    // leaves the memory exactly as it was. The summary cue is replaced
    // whenever it doesn't match the summary, not only when the summary text
    // changed now: an edit cut short after saving the summary is mended by
    // the retry, instead of leaving the old summary as a cue for good.
    const cueVectors = cues ? await this.embedder.embedMany(cues) : [];
    if (cues && cueVectors.length !== cues.length) throw new BrainError("embedding returned the wrong number of vectors", 502);
    let summaryCue: { text: string; vec: number[] } | null = null;
    if (typeof row.summary === "string") {
      const text = row.summary.slice(0, 200);
      const { data: autos, error: autoErr } = await this.db.from("memory_cues").select("cue_norm")
        .eq("owner_id", this.ownerId).eq("memory_id", id).eq("auto", true);
      fail("read summary cue", autoErr);
      const fresh = (autos ?? []).length === 1 && autos![0].cue_norm === normalizeText(text);
      if (newSummary || !fresh) {
        const [vec] = await this.embedder.embedMany([text]);
        if (!vec) throw new BrainError("embedding returned the wrong number of vectors", 502);
        summaryCue = { text, vec };
      }
    }
    if (status === "archived")
      Object.assign(row, { status: "archived", archive_reason: "FORGOTTEN", archived_at: new Date().toISOString() });
    // The memory and its cues in one step, or neither. Archiving alone changes
    // no words, so when nobody said which version they saw it always goes through.
    if (Object.keys(row).length || cues) await this.save(id, editing || patch.seen ? on : null, row,
      cues ? cues.map((c, i) => ({ cue_text: c, cue_norm: normalizeText(c), embedding: toPgVector(cueVectors[i]) })) : null,
      summaryCue ? { cue_text: summaryCue.text, cue_norm: normalizeText(summaryCue.text), embedding: toPgVector(summaryCue.vec) } : null);
    return (await this.get(id))!;
  }

  /** Writes `row` and the cues over the version `on` of a memory, in one
   *  transaction (memory_edit), or changes nothing and says what is there now. */
  private async save(id: string, on: { version: number; status: string } | null, row: Record<string, unknown>,
    cues: Record<string, unknown>[] | null = null, summaryCue: Record<string, unknown> | null = null) {
    const done = await this.decide("save memory", "memory_edit", {
      p_owner: this.ownerId, p_id: id, p_version: on?.version ?? null, p_status: on?.status ?? null, p_set: row, p_cues: cues, p_summary_cue: summaryCue,
    });
    if (done.outcome === "missing") throw new BrainError("memory not found", 404);
    if (done.outcome === "replaced") throw done.id === id ? new MemoryChanged(id) : new MemoryChanged(done.id!, "memory_replaced");
    if (done.outcome !== "saved") throw new BrainError("saving returned an unexpected answer", 502);
  }

  /** Calls one of the functions that check every version and then do all of it
   *  or nothing. One the database stopped to break a deadlock is sent again. */
  private async decide(what: string, fn: string, args: Record<string, unknown>): Promise<{ outcome: string; id?: string }> {
    for (let attempt = 0; ; attempt++) {
      const { data, error } = await this.db.rpc(fn, args);
      if (error?.code === "23505" && error.message.startsWith("memory_edit:")) {
        const other = isUuid(error.details) ? await this.get(error.details) : null;
        throw new BrainError(`another memory already has this summary${other ? `: "${other.summary}"` : ""}. One of the two waits for review: `
          + "write a different summary, or approve or reject the one that waits first", 409);
      }
      if (error?.code === "23505") throw new BrainError("another active memory already has this summary", 409);
      if (error && ["40001", "40P01"].includes(error.code) && attempt < 3) continue;
      fail(what, error);
      const done = data as { outcome: string; id?: string };
      if (done?.outcome === "changed") throw new MemoryChanged(done.id!);
      return done ?? { outcome: "" };
    }
  }

  async archive(id: string, reason: ArchiveReason = "FORGOTTEN"): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("memories")
      .update({ status: "archived", archive_reason: reason, archived_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).eq("id", id).neq("status", "staged").select("id");
    fail("archive memory", error);
    return (data ?? []).length > 0;
  }

  async remove(id: string, seen?: Seen): Promise<boolean> { return this.erase(id, "delete memory", seen); }

  /** Deletes a memory for good, only as it was seen when that is said: the
   *  version and the status, which the version doesn't count. One restored or
   *  archived meanwhile stays. One statement, so nothing fits in between. */
  private async erase(id: string, what: string, seen?: Seen, staged = false): Promise<boolean> {
    if (!isUuid(id)) return false;
    let q = this.db.from("memories").delete().eq("owner_id", this.ownerId).eq("id", id);
    if (staged) q = q.eq("status", "staged");
    if (seen) q = q.eq("version", seen.version).eq("status", seen.status);
    const { data, error } = await q.select("id");
    fail(what, error);
    if (data?.length) return true;
    const now = seen ? await this.get(id) : null;
    if (now && (!staged || now.status === "staged")) throw new MemoryChanged(id);
    return false;
  }

  // ------------------------------------------------------------- review
  /** The owner lets a staged memory into recall. If an active memory already
   *  says the same thing, the staged one is folded into it: its details, when
   *  it has any, take the place of the old ones. Then the memories it replaces
   *  (staged_supersedes) are archived, those still waiting too. Returns the
   *  memory now active.
   *  The database does all of it in one step (memory_approve), and only if
   *  every memory it touches is as it was seen: the version on the person's
   *  page when it says (`seen`), and in any case the one read here. If one
   *  changed, nothing does, and this one keeps waiting. */
  async approve(id: string, opts: { replaceDuplicate?: boolean; seen?: Seen[] } = {}): Promise<Memory> {
    const m = await this.get(id);
    if (!m || m.status !== "staged") throw new BrainError("no memory waiting for review with that id", 404);
    const norm = normalizeText(m.summary);
    const others = () => this.db.from("memories").select("id, version, status, type, owner_approved").eq("owner_id", this.ownerId).neq("id", id);
    const { data: same, error: dErr } = await others().eq("status", "active").eq("summary_norm", norm).limit(1);
    fail("look for duplicate", dErr);
    const old: Seen[] = [];
    for (let i = 0; i < m.staged_supersedes.length; i += 100) {
      const { data, error } = await others().in("id", m.staged_supersedes.slice(i, i + 100));
      fail("read replaced memories", error);
      old.push(...(data ?? []) as Seen[]);
    }
    const dup = same?.[0];
    const now: Seen[] = [m, ...(dup ? [dup] : []), ...old.filter(o => o.id !== dup?.id)]
      .map(o => ({ id: o.id as string, version: o.version as number, status: o.status as string }));
    if (opts.seen) checkSeen(opts.seen, now);
    // Approving a procedural memory makes it a standing rule, and folding one
    // into a rule can give that rule its text. Folded into any other memory, it
    // takes that one's kind. Review says which it will be (ruleNote, keepsKind).
    if ((dup?.owner_approved ? dup.type : m.type) === "procedural") await this.confirmRule();
    const done = await this.decide("approve memory", "memory_approve", {
      p_owner: this.ownerId, p_id: id, p_seen: now, p_norm: norm, p_replace: opts.replaceDuplicate === true, p_max_cues: MAX_CUES,
    });
    if (done.outcome === "gone") throw new BrainError("that memory was reviewed a moment ago", 409);
    // An app wrote the same summary earlier and the owner never approved it:
    // folding in would approve its text and importance unseen. Review shows
    // both; the owner replaces it with this one, or rejects this one.
    if (done.outcome === "unapproved")
      throw new BrainError("an app already saved a memory with this summary that you haven't approved. Review shows it beside this one: replace it with this one, or reject this one.", 409);
    if (done.outcome !== "approved") throw new BrainError("approving returned an unexpected answer", 502);
    return (await this.get(done.id!))!;
  }

  /** An unapproved active match needs the replace comparison (duplicates); an
   * approved one's details and kind are shown, since approving replaces the one
   * and keeps the other (updates). All active or staged matches require individual
   * decisions, even off-page; the rest is only about the ones Review shows. */
  async reviewDuplicates() {
    const staged = await pageAll<{ id: string; summary_norm: string }>((from, to) =>
      this.db.from("memories").select("id, summary_norm").eq("owner_id", this.ownerId)
        .eq("status", "staged").order("id").range(from, to), "read staged memories");
    const duplicates: ReviewDuplicate[] = [];
    const updates: ReviewUpdate[] = [];
    const individual: string[] = [];
    const touches: ReviewTouches = {};
    /** How many approving each one takes out of use: the ones it replaces that are there, and not in the archive already. */
    const replaces: Record<string, number> = {};
    if (!staged.length) return { duplicates, updates, individual, touches, replaces };
    // The same ones in the same order as list().
    const { data: page, error: pErr } = await this.db.from("memories").select("id, summary_norm, staged_supersedes").eq("owner_id", this.ownerId)
      .eq("status", "staged").order("created_at", { ascending: false }).order("id", { ascending: false }).limit(REVIEW_SHOWN);
    fail("read the memories shown", pErr);
    const shown = (page ?? []) as { id: string; summary_norm: string; staged_supersedes: string[] }[];
    const byNorm = new Map<string, string[]>();
    for (const row of staged) {
      const ids = byNorm.get(row.summary_norm) ?? [];
      ids.push(row.id);
      byNorm.set(row.summary_norm, ids);
    }
    // Keep normalized summaries out of PostgREST URLs. Only fetch comparison
    // bodies for active matches that belong beside a staged item.
    const active = await pageAll<Seen & { summary_norm: string; owner_approved: boolean }>((from, to) =>
      this.db.from("memories").select("id, version, status, summary_norm, owner_approved").eq("owner_id", this.ownerId)
        .eq("status", "active").order("id").range(from, to), "read active summaries");
    const matches = new Map(active.map(a => [a.summary_norm, a]));
    for (const [norm, ids] of byNorm) if (ids.length > 1 || matches.has(norm)) individual.push(...ids);
    const comparisons = [...new Set(shown.flatMap(m => matches.get(m.summary_norm)?.id ?? []))];
    // The versions a decision made on this page is about (approve's `seen`).
    const replaced = new Map<string, Seen>();
    const sources = [...new Set(shown.flatMap(m => m.staged_supersedes))];
    for (let i = 0; i < sources.length; i += 100) {
      const { data, error } = await this.db.from("memories").select("id, version, status").eq("owner_id", this.ownerId).in("id", sources.slice(i, i + 100));
      fail("read replaced memories", error);
      for (const o of (data ?? []) as Seen[]) replaced.set(o.id, o);
    }
    for (const m of shown) {
      const match = matches.get(m.summary_norm);
      const all = new Map([...(match ? [match] : []), ...m.staged_supersedes.map(v => replaced.get(v)).filter(o => !!o)].map(o => [o.id, o]));
      if (all.size) touches[m.id] = [...all.values()].map(({ id, version, status }) => ({ id, version, status }));
      replaces[m.id] = [...all.values()].filter(o => o.id !== match?.id && o.status !== "archived").length;
    }
    for (let i = 0; i < comparisons.length; i += 100) {
      const { data, error } = await this.db.from("memories")
        .select("id, version, status, actor, type, summary, summary_norm, body, salience, created_at, owner_approved")
        .eq("owner_id", this.ownerId).eq("status", "active")
        .in("id", comparisons.slice(i, i + 100));
      fail("read duplicates", error);
      for (const { summary_norm, version, status, owner_approved, ...memory } of data ?? []) {
        for (const { id: staged_id } of shown.filter(m => m.summary_norm === summary_norm)) {
          (owner_approved ? updates : duplicates).push({ staged_id, memory });
          // Shown word for word, so it is this very version that was seen.
          touches[staged_id] = [{ id: memory.id, version, status }, ...(touches[staged_id] ?? []).filter(o => o.id !== memory.id)];
        }
      }
    }
    return { duplicates, updates, individual, touches, replaces };
  }

  /** The owner turns a staged memory down. It never woke, so it is deleted. */
  async reject(id: string, seen?: Seen): Promise<boolean> { return this.erase(id, "reject memory", seen, true); }

  /** Dream proposals waiting for the owner (see dreams.ts). Only a count:
   *  what a dream proposes is shown to the owner alone. */
  /** The owner marks a procedural memory as a standing rule, or takes that
   *  back. Only the web app calls this; apps can never approve a rule. */
  async setOwnerApproved(id: string, approved: boolean, seen?: Seen): Promise<Memory> {
    const m = await this.get(id);
    if (!m || m.status === "staged") throw new BrainError("memory not found", 404);
    if (seen && seen.version !== m.version) throw new MemoryChanged(id);
    if (m.owner_approved === approved) return m;
    // Whatever its kind: an approved memory of another kind can become a rule later.
    if (approved) await this.confirmRule();
    // Only the words that were looked at are approved. Taking an approval back
    // gives nothing away, so when nobody said which version they saw it always goes through.
    await this.save(id, seen ?? (approved ? m : null), { owner_approved: approved });
    return (await this.get(id))!;
  }

  async dreamsPending(): Promise<number> {
    const { count, error } = await this.db.from("dream_proposals").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "pending");
    fail("count dreams", error);
    return count ?? 0;
  }

  async stagedCount(): Promise<number> {
    const { count, error } = await this.db.from("memories").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "staged");
    fail("count staged memories", error);
    return count ?? 0;
  }

  // ------------------------------------------------------------- import, restore, export
  /** Import, restore in pieces and export live in brain-restore.ts. */
  private get restorer(): BrainRestore {
    return new BrainRestore(this.db, this.ownerId, this.embedder, this.opts, {
      write: (actor, inputs, opts) => this.write(actor, inputs, opts),
      assertNotPaused: () => this.assertNotPaused(),
    });
  }
  importMemories(...args: Parameters<BrainRestore["importMemories"]>) { return this.restorer.importMemories(...args); }
  startImportRun(...args: Parameters<BrainRestore["startImportRun"]>) { return this.restorer.startImportRun(...args); }
  importRunStatus(...args: Parameters<BrainRestore["importRunStatus"]>) { return this.restorer.importRunStatus(...args); }
  importPiece(...args: Parameters<BrainRestore["importPiece"]>) { return this.restorer.importPiece(...args); }
  exportAll() { return this.restorer.exportAll(); }

  // ------------------------------------------------------------- upkeep
  /** Weaken memories unused for a week, by the time since decay last ran. It
   *  runs only at sleep, never archives, and never takes a memory below its
   *  floor. The database locks this account's maintenance row, so concurrent
   *  calls never decay the same stretch of time twice. */
  private async decay(now: Date): Promise<DecayResult> {
    const { data, error } = await this.db.rpc("brain_decay", { p_owner: this.ownerId, p_now: now.toISOString() });
    fail("decay", error);
    const r: any = (data ?? [])[0] ?? {};
    return { weeks_elapsed: Number(r.weeks_elapsed ?? 0), decayed: Number(r.decayed ?? 0), last_decay_at: r.last_decay_at ?? null };
  }

  /** Decay now, open a sleep cycle, and hand the AI the recent memories to
   *  consolidate. The AI sends its merges back with consolidate(). */
  async sleep(actor: string, now = new Date(), opts: { consolidate?: boolean } = {}): Promise<SleepResult> {
    await this.assertNotPaused();
    const decay = await this.decay(now);
    // From the web app there is no AI to consolidate, so that cycle only decays.
    const consolidate = opts.consolidate ?? true;
    const { data: cycle, error } = await this.db.from("sleep_cycles").insert({
      owner_id: this.ownerId, actor, started_at: now.toISOString(), weeks_elapsed: decay.weeks_elapsed,
      decayed: decay.decayed, ...(consolidate ? {} : { consolidation: "skipped" }),
    }).select("id").single();
    fail("start sleep cycle", error);
    const { data: recent, error: rErr } = await this.db.from("memories")
      .select("id, type, claim_kind, summary, evidence_count, created_at")
      .eq("owner_id", this.ownerId).eq("status", "active").in("type", ["episodic", "semantic"])
      .order("created_at", { ascending: false }).limit(60);
    fail("read recent memories", rErr);
    return { cycle_id: cycle!.id as string, decay, candidates: consolidate ? (recent ?? []) as SleepResult["candidates"] : [] };
  }

  /** Apply the AI's consolidation for one sleep cycle, once. The cycle is
   *  claimed as 'processing' with the plan saved, and each step is recorded as
   *  it is applied, so after a failure the same plan can be sent again and it
   *  finishes the steps that are left without repeating any. Only then is the
   *  cycle marked done, with its counts. A new plan is refused if any of its
   *  memories can't be used, or if any of its merges couldn't be saved as it is
   *  written; one that already started is never refused for that, since the
   *  owner may have archived a memory meanwhile, and an earlier server started
   *  plans without checking how their merges were written: the step is settled
   *  as not applied, changes nothing, and the receipt says why. */
  async consolidate(actor: string, plan: ConsolidationPlan): Promise<ConsolidationResult> {
    await this.assertNotPaused();
    const staging = (await this.settings()).review_writes;
    const body = { merges: plan.merges, contradictions: plan.contradictions };
    const { data: cycle, error: cErr } = await this.db.from("sleep_cycles").select("id, consolidation, plan, progress")
      .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).maybeSingle();
    fail("read sleep cycle", cErr);
    if (!cycle) throw new BrainError("no sleep cycle with that id in this brain; run brain_sleep first");
    if (cycle.consolidation === "done") throw new BrainError("that sleep cycle was already consolidated; run brain_sleep for a new one");
    if (cycle.consolidation === "skipped") throw new BrainError("that sleep cycle was run from the web app without merging; run brain_sleep for a new one");
    const resuming = cycle.consolidation === "processing";
    const stored = (resuming ? cycle.progress : {}) as Partial<CycleProgress>;
    const progress: CycleProgress = { merges: stored.merges ?? {}, refuted: stored.refuted ?? [], unmerged: stored.unmerged ?? {} };
    // The merges that haven't started and can never be saved as they are written.
    const problemsIn = (merges: ConsolidationPlan["merges"]) => new Map(merges.flatMap((m, i) => {
      const problem = progress.merges[i] || progress.unmerged[i] ? null : mergeProblem(m);
      return problem ? [[i, problem] as const] : [];
    }));
    if (resuming && canonicalJson(cycle.plan) !== canonicalJson(body))
      throw new BrainError("that sleep cycle is part-way through a different plan; send that same plan again to finish it" +
        (problemsIn((cycle.plan as ConsolidationPlan).merges).size
          ? ". A merge in it that can't be saved as written is then left out, and you can send it corrected in a new cycle" : "") +
        (staging && (cycle.plan as ConsolidationPlan).contradictions.length
          ? ". It has contradictions, so that works only once the owner turns review off; until then, run brain_sleep for a new cycle" : ""));
    // With review on, nothing an AI decides may archive a memory without the
    // owner: merges wait as staged memories, and contradictions are refused,
    // before anything changes. Only a plan that hasn't started can be sent
    // again without them.
    if (staging && plan.contradictions.length)
      throw new BrainError(resuming ? REVIEW_REFUSES_STARTED : REVIEW_REFUSES +
        "Send the plan again without contradictions (merges wait for the owner's review); the owner can archive the wrong memory in the web app.");
    const problems = problemsIn(plan.merges);

    // Check every step that hasn't started before anything changes. A step
    // that already started may have archived some of its own sources.
    const fresh = plan.merges.filter((_, i) => !progress.merges[i] && !progress.unmerged[i]);
    const ids = [...fresh.flatMap(m => m.ids),
      ...plan.contradictions.filter((_, j) => !progress.refuted.includes(j)).flatMap(c => [c.keep_id, c.drop_id])];
    const rows = new Map<string, any>();
    if (ids.length) {
      const { data, error } = await this.db.from("memories")
        .select("id, type, claim_kind, strength, salience, valence, fire_count, evidence_count, last_fired_at")
        .eq("owner_id", this.ownerId).eq("status", "active").in("id", ids);
      fail("read memories to consolidate", error);
      for (const r of data ?? []) rows.set(r.id, r);
      // A plan that already started passed these checks once. What no longer
      // passes is settled below, step by step, under the database's locks.
      const missing = resuming ? undefined : ids.find(id => !rows.has(id));
      if (missing) throw new BrainError(`${missing} is not an active memory in this brain`);
      for (const m of resuming ? [] : fresh) {
        const locked = m.ids.find(id => keptOutOfMerges(rows.get(id).claim_kind));
        if (locked) throw new BrainError(`memory ${locked} is a ${rows.get(locked).claim_kind}: keep it out of merges`);
      }
    }
    if (!resuming) {
      // Before the claim: a claimed cycle takes no other plan, so one of these
      // could never be corrected.
      for (const [i, problem] of problems)
        throw new BrainError(`merge ${i + 1}: ${problem}. Nothing was changed; correct it and send the plan again`);
      const { data: claimed, error: claimErr } = await this.db.from("sleep_cycles")
        .update({ consolidation: "processing", plan: body, progress })
        .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).eq("consolidation", "pending").select("id");
      fail("claim sleep cycle", claimErr);
      if (!claimed?.length) throw new BrainError("another app started consolidating that sleep cycle just now; send the same plan again to finish it");
    }
    const result: ConsolidationResult = { merged: [], refuted: [] };
    const leftOut = new Map<number, MissedMerge>();
    for (const [i, m] of plan.merges.entries()) {
      const sources = m.ids.map(id => rows.get(id));
      if (progress.unmerged[i]) {
        // An earlier try, or another app, found it could not be made.
      } else if (!progress.merges[i] && sources.every(r => r && !keptOutOfMerges(r.claim_kind))) {
        const problem = problems.get(i);
        if (problem) {
          // Only in a plan an earlier server started. Writing it would be
          // refused every time, and the cycle would never finish.
          leftOut.set(i, { summary: m.summary, sources: m.ids, gone: [], locked: [], problem });
          (result.not_merged ??= []).push(leftOut.get(i)!);
          continue;
        }
        // The merged memory, the folding of its sources and this step's record
        // are saved in one transaction, once: a plan sent again after a lost
        // answer, or by two apps at the same time, never counts any evidence
        // twice (20270114000000). With review on, the merged memory waits for
        // the owner and its sources stay active until it is approved, which
        // folds them into it. Which of the two happens is decided as the write
        // saves, with Review as it is then, not as it was when this
        // consolidation started (supersedesOnlyIfStaged). The same transaction
        // checks its sources again: if the owner archived one meanwhile,
        // nothing is saved (20270116000000).
        await this.write(actor, [{
          ...mergedMemory(m),
          salience: Math.max(...sources.map(r => Number(r.salience))),
          valence: mergedValence(sources.map(r => Number(r.valence))),
        }], { fromApp: true, stagedReason: "MERGED", supersedesOnlyIfStaged: true,
          merge: { cycle: plan.cycle_id, index: i, sources: m.ids, recorded: step => { progress.merges[i] = step; }, missed: step => { progress.unmerged[i] = step; } } });
      } else if (!progress.merges[i]?.done) {
        // An earlier server saved this merge but may not have folded its
        // sources; or some of its sources can't be merged any more.
        await this.settleMerge(actor, plan.cycle_id, i, m.ids, progress);
      }
      if (progress.unmerged[i]) {
        (result.not_merged ??= []).push({ summary: m.summary, sources: m.ids, ...progress.unmerged[i] });
        continue;
      }
      const step = progress.merges[i];
      result.merged.push({ id: step.id, summary: step.summary, sources: step.sources ?? m.ids, staged: step.staged });
    }
    for (const [j, c] of plan.contradictions.entries()) {
      if (!progress.refuted.includes(j)) {
        // Each refutation checks Pause and Review in its own transaction, under
        // a lock on the settings: once the owner pauses memory or turns review
        // on, even part-way through, no contradiction archives a memory. What
        // is done stays done; the same plan, sent again once memory is resumed
        // and review is off, finishes the rest. The same transaction records
        // the step in the cycle's progress, so a refutation whose answer was
        // lost is already recorded when the plan is sent again.
        const { data: refuted, error: rErr } = await this.db.rpc("memory_refute", {
          p_owner: this.ownerId, p_keep: c.keep_id, p_drop: c.drop_id, p_cycle: plan.cycle_id, p_index: j,
        });
        fail("refute memory", rErr);
        if (refuted === "paused") throw pausedError();
        if (refuted === "review")
          throw new BrainError(REVIEW_REFUSES_STARTED, 409);
        if (refuted === "lost") throw cycleLost();
        if (refuted !== "refuted") throw new BrainError("refuting a memory returned an unexpected answer", 502);
        progress.refuted.push(j);
      }
    }
    // What the refutations did, from the cycle's own record and not from the
    // plan: the owner may have archived or deleted one of the memories after
    // they were checked above, and then nothing was archived. The record also
    // covers the steps an earlier try, or another app, applied.
    if (plan.contradictions.length) {
      const { data: applied, error: aErr } = await this.db.from("sleep_cycles").select("progress")
        .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).maybeSingle();
      fail("read consolidation progress", aErr);
      const missed = (applied?.progress as Partial<CycleProgress> | undefined)?.missed ?? {};
      for (const [j, c] of plan.contradictions.entries()) {
        if (missed[j]) (result.not_refuted ??= []).push({ ...c, gone: missed[j] });
        else result.refuted.push(c);
      }
    }
    const { data: closed, error: doneErr } = await this.db.from("sleep_cycles")
      .update({ consolidation: "done", consolidated_at: new Date().toISOString(), merged: result.merged.length, refuted: result.refuted.length })
      .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).eq("consolidation", "processing").select("progress");
    fail("close sleep cycle", doneErr);
    // A merge left out for its wording may have been settled by another app
    // since, because the owner archived one of its memories: what the cycle
    // recorded is what every receipt says. Its record is final only once the
    // cycle is closed, so it is the one the closing gives back, or, if another
    // app closed it first, the one read now.
    if (leftOut.size) {
      let final = closed?.[0]?.progress as Partial<CycleProgress> | undefined;
      if (!closed?.length) {
        const { data: seen, error: sErr } = await this.db.from("sleep_cycles").select("progress")
          .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).maybeSingle();
        fail("read consolidation progress", sErr);
        final = seen?.progress as Partial<CycleProgress> | undefined;
      }
      for (const [i, missed] of leftOut) {
        const recorded = final?.unmerged?.[i];
        if (!recorded) continue;
        delete missed.problem;
        Object.assign(missed, recorded);
      }
    }
    return result;
  }

  /** Settle a merge without saving a new memory, in one transaction. If its
   *  step is recorded but not done, what is left of its sources is folded and
   *  recorded. If it was never made and a source can't be merged any more, it
   *  is recorded as not made. If another app made it meanwhile, that is what
   *  the record says. */
  private async settleMerge(actor: string, cycle: string, index: number, sources: string[], progress: CycleProgress) {
    const { data, error } = await this.db.rpc("consolidate_merge", {
      p_owner: this.ownerId, p_max: 0, p_actor: actor, p_ops: null, p_app_review: null, p_cycle: cycle, p_index: index, p_sources: sources, p_whole: true,
    });
    fail("finish merge", error);
    const r = data as { outcome?: string; step?: MergeStep; unmerged?: UnmergedStep } | null;
    if (r?.outcome === "paused") throw pausedError();
    if (r?.outcome === "lost") throw cycleLost();
    // The owner restored what was missing since it was read: the merge can be made after all.
    if (r?.outcome === "retry") throw new BrainError("a memory in that plan changed just now; send the same plan again to finish it", 409);
    if (r?.outcome === "missed" && r.unmerged) progress.unmerged[index] = r.unmerged;
    else if (r?.outcome === "recorded" && r.step) progress.merges[index] = r.step;
    else throw new BrainError("finishing a merge returned an unexpected answer", 502);
  }

  // ------------------------------------------------------------- reports
  /** The read-only reports live in brain-reports.ts. */
  private get reports(): BrainReports {
    return new BrainReports(this.db, this.ownerId, {
      settings: () => this.settings(),
      stagedCount: () => this.stagedCount(),
      dreamsPending: () => this.dreamsPending(),
      get: (id) => this.get(id),
    });
  }
  status(...args: Parameters<BrainReports["status"]>) { return this.reports.status(...args); }
  timeline(...args: Parameters<BrainReports["timeline"]>) { return this.reports.timeline(...args); }
  deep(...args: Parameters<BrainReports["deep"]>) { return this.reports.deep(...args); }
  cueAudit(...args: Parameters<BrainReports["cueAudit"]>) { return this.reports.cueAudit(...args); }

  /** Add cues to active memories. Cues a memory already has are skipped, so
   *  sending the same list twice adds nothing the second time. What is read
   *  here saves an embedding that would be refused; what counts is what
   *  memory_cues_add finds as it saves. An app's is refused while the owner
   *  has review on. */
  async addCues(updates: { memory_id: string; cues: string[] }[], opts: { fromApp?: boolean } = {}) {
    await this.assertNotPaused();
    if (!updates.length || updates.length > 25) throw new BrainError("send 1 to 25 memories at a time");
    const seen = new Set<string>();
    for (const u of updates) {
      if (!isUuid(u.memory_id)) throw new BrainError(`${JSON.stringify(u.memory_id)} is not a memory id`);
      if (seen.has(u.memory_id.toLowerCase())) throw new BrainError(`memory ${u.memory_id} is listed twice`);
      seen.add(u.memory_id.toLowerCase());
      const cues = cleanCues(u.cues, `memory ${u.memory_id}: `);
      if (cues.length < 1 || cues.length > 6) throw new BrainError(`memory ${u.memory_id}: give 1 to 6 cues`);
      if (cues.some(c => c.length > 200)) throw new BrainError("each cue must be 200 characters or fewer");
      u.cues = cues;
    }
    // Planned again when a cue that was there has gone by the time it saves.
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await this.addCuesOnce(updates, opts.fromApp !== false);
      if (saved) return saved;
    }
    throw new BrainError("other changes kept coming in for these memories, so no cue was added; try again", 409);
  }

  /** One try of addCues, or null when what it was planned on has changed. */
  private async addCuesOnce(updates: { memory_id: string; cues: string[] }[], fromApp: boolean) {
    const ids = updates.map(u => u.memory_id);
    const { data: rows, error } = await this.db.from("memories").select("id")
      .eq("owner_id", this.ownerId).eq("status", "active").in("id", ids);
    fail("read memories", error);
    const found = new Set((rows ?? []).map(r => r.id as string));
    const missing = ids.find(id => !found.has(id));
    const notActive = (id: string) => new BrainError(`${id} is not an active memory in this brain`);
    const isFull = (id: string) => new BrainError(`memory ${id} already has ${MAX_CUES} cues`);
    if (missing) throw notActive(missing);
    const { data: have, error: hErr } = await this.db.from("memory_cues").select("memory_id, cue_norm, auto")
      .eq("owner_id", this.ownerId).eq("kind", "semantic").in("memory_id", ids);
    fail("read cues", hErr);
    const there: { memory_id: string; text: string }[] = [], fresh: typeof there = [];
    for (const u of updates) {
      const mine = (have ?? []).filter(h => h.memory_id === u.memory_id);
      const norms = new Set(mine.map(h => h.cue_norm as string));
      let handPicked = mine.filter(h => !h.auto).length;
      for (const c of u.cues) {
        if (norms.has(normalizeText(c))) { there.push({ memory_id: u.memory_id, text: c }); continue; }
        if (handPicked >= MAX_CUES) throw isFull(u.memory_id);
        fresh.push({ memory_id: u.memory_id, text: c }); norms.add(normalizeText(c)); handPicked++;
      }
    }
    if (!fresh.length) return { added: 0, already_present: there.length, memories_updated: 0 };
    const vectors = await this.embedder.embedMany(fresh.map(f => f.text));
    const { data, error: addErr } = await this.db.rpc("memory_cues_add", {
      p_owner: this.ownerId, p_max: MAX_CUES, p_app: fromApp,
      p_rows: [...fresh, ...there].map((f, i) => ({ memory_id: f.memory_id, cue_text: f.text, cue_norm: normalizeText(f.text), embedding: i < fresh.length ? toPgVector(vectors[i]) : null })),
    });
    fail("save cues", addErr);
    const r = data as { outcome?: string; id?: string; added?: number; memories?: number } | null;
    if (r?.outcome === "retry") return null;
    if (r?.outcome === "paused") throw pausedError();
    if (r?.outcome === "review") throw new BrainError("the owner has review on, so apps can't add cues to memories. Tell the user; they add cues in the web app.", 409);
    if (r?.outcome === "gone") throw notActive(r.id!);
    if (r?.outcome === "full") throw isFull(r.id!);
    if (r?.outcome !== "saved") throw new BrainError("saving cues returned an unexpected answer", 502);
    return { added: r.added!, already_present: there.length + fresh.length - r.added!, memories_updated: r.memories! };
  }

  /** Find exactly one active memory by id or by the start of its summary. */
  async resolveActive(target: { id?: string; summary_prefix?: string }, what: string) {
    if (target.id) {
      if (!isUuid(target.id)) throw new BrainError(`${what}: ${JSON.stringify(target.id)} is not a memory id`);
      const { data, error } = await this.db.from("memories").select("id, summary, summary_norm")
        .eq("owner_id", this.ownerId).eq("status", "active").eq("id", target.id).maybeSingle();
      fail("find memory", error);
      if (!data) throw new BrainError(`${what}: no active memory with that id`);
      return data as { id: string; summary: string; summary_norm: string };
    }
    if (!target.summary_prefix) throw new BrainError(`${what}: give an id or a summary_prefix`);
    let prefix: string;
    try { prefix = normalizePrefix(target.summary_prefix); } catch (err) { throw new BrainError(`${what}: ${(err as Error).message}`); }
    const { data, error } = await this.db.from("memories").select("id, summary, summary_norm")
      .eq("owner_id", this.ownerId).eq("status", "active").like("summary_norm", `${prefix}%`).limit(2);
    fail("find memory", error);
    if (!data?.length) throw new BrainError(`${what}: no active memory starts with "${target.summary_prefix}"`);
    if (data.length > 1) throw new BrainError(`${what}: more than one active memory starts with "${target.summary_prefix}"; give more of the summary or the id`);
    return data[0] as { id: string; summary: string; summary_norm: string };
  }

  /** Archive one memory on purpose and return a receipt that shows it can no
   *  longer wake. Nothing changes unless both memories resolve to exactly one. */
  async archiveWithReceipt(target: { id?: string; summary_prefix?: string }, reason: ArchiveReason | undefined,
    successor: { id?: string; summary_prefix?: string } | null) {
    await this.assertNotPaused();
    const t = await this.resolveActive(target, "memory to archive");
    const s = successor && (successor.id || successor.summary_prefix) ? await this.resolveActive(successor, "replacement") : null;
    if (s && s.id === t.id) throw new BrainError("a memory can't replace itself");
    const why: ArchiveReason = reason ?? (s ? "SUPERSEDED" : "RETIRED");
    const { data, error } = await this.db.from("memories").update({
      status: "archived", archive_reason: why, archived_at: new Date().toISOString(), superseded_by: s?.id ?? null,
    }).eq("owner_id", this.ownerId).eq("id", t.id).eq("status", "active").select("id");
    fail("archive memory", error);
    if (!data?.length) throw new BrainError("that memory changed while archiving it; try again");
    const { data: still, error: mErr } = await this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId, p_embedding: null, p_message_norm: t.summary_norm, p_threshold: 1, p_limit: 50,
    });
    fail("check recall", mErr);
    return {
      archived_id: t.id, archived_summary: t.summary, reason: why,
      superseded_by: s ? { id: s.id, summary: s.summary } : null,
      verified_absent_from_recall: !(still ?? []).some((r: any) => r.memory_id === t.id),
      restorable: "the owner can restore it from Archived in the web app",
    };
  }

  static formatMemory(m: Memory): string {
    const lines = [
      `[${m.id}] ${safeLine(m.summary)}`,
      `type: ${m.type}${m.claim_kind ? ` (${m.claim_kind})` : ""} | written by: ${safeLine(m.actor)} | status: ${m.status}${m.archive_reason ? ` (${m.archive_reason.toLowerCase()})` : ""} | strength: ${m.strength.toFixed(2)} | recalled ${m.fire_count} times`,
      `created: ${m.created_at}${m.last_fired_at ? ` | last recalled: ${m.last_fired_at}` : ""}`,
    ];
    const sem = (m.cues ?? []).filter(c => c.kind === "semantic" && !c.auto).map(c => safeLine(c.cue_text));
    if (sem.length) lines.push(`cues: ${sem.join(" | ")}`);
    if (m.type === "procedural") lines.push(m.owner_approved
      ? "standing rule: approved by the owner"
      : "standing rule: not approved by the owner, so it is not shown at wake");
    for (const c of (m.cues ?? []).filter(c => c.kind === "temporal"))
      lines.push(`reminder: after ${c.fires_after}${c.fires_until ? ` until ${c.fires_until}` : ""}${c.fired_at ? " (already fired)" : ""}`);
    if (m.body) lines.push("", ...quoteBody(m.body));
    return fence(lines).join("\n");
  }
}
