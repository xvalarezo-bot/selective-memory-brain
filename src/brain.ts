// The brain: memories, cues, wake, sweep and recall for ONE account.
//
// Every method runs against the service-role client, so every query here
// filters by this.ownerId itself. Never add a query without that filter.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder } from "./embeddings.js";
import { toPgVector } from "./embeddings.js";
import { PROJECT_FENCE, TODO_FENCE, clampUnit, cueProblem, effectiveStrength, fence, humanGap, normalizeText, oneLine, quoteBody, quoted, safeLine } from "./text.js";
import {
  CLAIM_KINDS, clampSigned, cueHistogram, gradeDecay, mergedValence, normalizePrefix,
  type ArchiveReason, type ClaimKind, type ConsolidationPlan, type ConsolidationResult,
  type CueAudit, type DecayResult, type DeepMemory, type SleepResult, type StatusReport,
} from "./maintenance.js";
import { LINK_TYPES, LINKS_PER_MEMORY, SYMMETRIC_LINK_TYPES, capNeighbors, formatNeighbors, linkedNeighbors, type LinkedNeighbor } from "./neighbors.js";
import { wakeOrder } from "./todo-order.js";
import { openTodoIndex, openTodosById, savedTodoOrder } from "./todo-index.js";

const LINK_TYPE_SET: ReadonlySet<string> = new Set(LINK_TYPES);
const SYMMETRIC: ReadonlySet<string> = SYMMETRIC_LINK_TYPES;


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

export interface BrainOptions {
  semanticThreshold: number;
  sweepLimit: number;
  maxMemories?: number; // 0 or undefined = no limit (a hook for plan limits)
}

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

export interface WriteOptions {
  /** Written by an AI app (not by the owner in the web app or an import): held
   *  for review when the owner has review_writes on. */
  fromApp?: boolean;
  /** Why the memories in supersedes go, once a staged memory is approved. */
  stagedReason?: "SUPERSEDED" | "MERGED";
  /** Overrides who approved what this call writes. By default the owner's own
   *  writes are owner-approved and an app's are not; an import says false and
   *  restores the file's own flag afterwards. */
  ownerApproved?: boolean;
  /** Merge only into a memory with the same summary AND the same body: that
   *  is the same save made again (after a crash, or a retry), so it is handed
   *  back as it is, with no new evidence. A memory with the same summary but
   *  other text is never touched; this one is saved beside it. Closing
   *  summaries use it, so a project or meeting with a similar name can't
   *  overwrite an earlier one's outcome. */
  distinct?: boolean;
}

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

const MEMORY_COLUMNS = "id, actor, owner_approved, type, summary, body, salience, strength, fire_count, status, created_at, updated_at, last_fired_at, " +
  "valence, claim_kind, evidence_count, archive_reason, archived_at, superseded_by" + ", staged_supersedes, staged_reason";
const MAX_CUES = 12;

/** How far a consolidation plan got: each merge by its index in the plan, and
 *  the indexes of contradictions already applied. */
interface CycleProgress {
  merges: Record<number, { id: string; summary: string; staged: boolean; done: boolean }>;
  refuted: number[];
}

/** JSON with object keys sorted, so a plan reads the same after a trip
 *  through jsonb (which reorders keys). */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
const CUE_COLUMNS = "id, kind, cue_text, auto, fires_after, fires_until, fired_at";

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

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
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
    // A new account has no settings row yet: review starts on. Every account
    // that existed before this default got a row that keeps its old setting.
    return { paused: !!data?.paused, onboarded: !!data?.onboarded, review_writes: data ? !!data.review_writes : true };
  }

  async updateSettings(patch: Partial<BrainSettings>): Promise<BrainSettings> {
    const current = await this.settings();
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === "boolean")) };
    const { error } = await this.db.from("brain_settings").upsert({
      owner_id: this.ownerId, paused: next.paused, onboarded: next.onboarded, review_writes: next.review_writes,
      updated_at: new Date().toISOString(),
    }, { onConflict: "owner_id" });
    fail("save settings", error);
    return next;
  }

  private async assertNotPaused() {
    if ((await this.settings()).paused)
      throw new BrainError("memory is paused by its owner, so nothing was saved. They can resume it in the web app.", 423);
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
    if ((await this.settings()).paused)
      return { session_id: null, now: now.toISOString(), last_session: null, memory_count: null,
        standing_rules: [], reminders: [], todos: { items: [], more: 0 }, projects: { items: [], more: 0 }, dreams_pending: 0, paused: true };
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

    const reminders = await this.dueReminders(now, !opts.readOnly);
    if (opts.readOnly && reminders.length) {
      // Not spent by a read-only app, but not repeated in this chat either.
      const { error: recErr } = await this.db.from("session_recalls").upsert(
        reminders.map(r => ({ session_id: session!.id, memory_id: r.id, owner_id: this.ownerId })),
        { onConflict: "session_id,memory_id", ignoreDuplicates: true });
      fail("note session recalls", recErr);
    }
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
      standing_rules: (rules ?? []) as { id: string; summary: string }[],
      reminders,
      todos: { items: todos, more: Math.max(0, todoIndex.length - todos.length) },
      projects: { items: (projects ?? []) as WakeProject[], more: Math.max(0, (activeProjects ?? 0) - (projects ?? []).length) },
      dreams_pending: await this.dreamsPending(),
      paused: false,
    };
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
    if (roomLine) lines.push(roomLine);
    lines.push("Pass session_id to brain_sweep with each user message.");
    return lines.join("\n");
  }

  // ------------------------------------------------------------- write
  async write(actor: string, inputs: MemoryInput[], opts: WriteOptions = {}): Promise<SavedMemory[]> {
    if (!inputs.length) throw new BrainError("memories must hold at least one memory");
    if (inputs.length > 100) throw new BrainError("write at most 100 memories per call");
    const settings = await this.settings();
    if (settings.paused)
      throw new BrainError("memory is paused by its owner, so nothing was saved. They can resume it in the web app.", 423);
    // With review on, what an AI app writes waits as staged: it can't wake, it
    // changes no active memory, and the memories it replaces stay until approval.
    const reviewStaging = !!opts.fromApp && settings.review_writes;
    // The owner's own writes are approved; an app's wait for the owner before
    // a procedural one can become a standing rule.
    const ownerWrite = opts.ownerApproved ?? !opts.fromApp;
    const items = inputs.map(raw => this.checkInput(raw));
    // The whole write is saved in one transaction under the account's memory
    // lock, or not at all. Only memories it adds count against the cap: a
    // repeat that merges needs no new slot. If a competing save changed what
    // the plan rests on, the write is planned again from what is there now.
    for (let attempt = 0; attempt < 3; attempt++) {
      const plan = await this.planWrite(items, { reviewStaging, ownerWrite, distinct: !!opts.distinct, stagedReason: opts.stagedReason });
      let saved: { id: string; merged: boolean; superseded: string[] }[] = [];
      if (plan.ops.length) {
        const { data, error } = await this.db.rpc("memory_write_batch", {
          p_owner: this.ownerId, p_max: this.opts.maxMemories ?? 0, p_actor: actor, p_ops: plan.ops,
        });
        fail("save memories", error);
        const outcome = (data as { outcome?: string } | null)?.outcome;
        if (outcome === "retry") continue;
        if (outcome === "full")
          throw new BrainError(`this brain holds at most ${this.opts.maxMemories} active memories, so nothing in this write was saved; archive some first`, 403);
        if (outcome !== "saved") throw new BrainError("saving memories returned an unexpected answer", 502);
        saved = (data as { results: typeof saved }).results;
      }
      return plan.results.map(r => {
        if (r.op === undefined) return r.fixed!;
        const s = saved[r.op];
        const held = r.heldBeside ?? (r.heldBesideRef !== undefined ? saved[r.heldBesideRef].id : undefined);
        // A repeat of an earlier memory of this same write merged into it.
        const repeat = plan.ops[r.op] && r.fixed === undefined && plan.results.findIndex(x => x.op === r.op) !== plan.results.indexOf(r);
        return { id: s.id, summary: r.summary, merged: s.merged || repeat, superseded: repeat ? [] : s.superseded ?? [], staged: r.staged,
          ...(held ? { held_beside: held } : {}) };
      });
    }
    throw new BrainError("other saves kept changing these memories, so nothing was saved; try again", 409);
  }

  /** One memory of a write, checked before anything is read or saved. */
  private checkInput(raw: MemoryInput) {
    // One line: a newline in a summary could pass for a heading of the
    // server's own output in every other app's sweep.
    const summary = oneLine(raw.summary);
    if (!summary) throw new BrainError("every memory needs a summary");
    if (cueProblem(summary)) throw new BrainError(`memory "${summary.slice(0, 60)}": the summary is always a cue too, and it is only common words; say what the memory is about`);
    if (summary.length > 500) throw new BrainError("summary is longer than 500 characters; put detail in body");
    const body = raw.body?.trim() || null;
    if (body && body.length > 20000) throw new BrainError("body is longer than 20000 characters");
    const type: MemoryType = raw.type ?? "semantic";
    if (!["episodic", "semantic", "procedural"].includes(type)) throw new BrainError(`unknown type ${type}`);
    const cueTexts = cleanCues(raw.cues ?? []);
    if (!cueTexts.length) throw new BrainError(`memory "${summary.slice(0, 60)}" needs at least one cue`);
    if (cueTexts.length > MAX_CUES) throw new BrainError(`at most ${MAX_CUES} cues per memory`);
    if (cueTexts.some(c => c.length > 200)) throw new BrainError("each cue must be 200 characters or fewer");
    const remindAt = parseTime(raw.remind_at, "remind_at");
    const remindUntil = parseTime(raw.remind_until, "remind_until");
    if (remindUntil && !remindAt) throw new BrainError("remind_until needs remind_at");
    const salience = clampUnit(raw.salience, 0.5);
    const valence = raw.valence === undefined || raw.valence === null ? null : clampSigned(raw.valence);
    const claimKind = raw.claim_kind ?? null;
    if (claimKind !== null && !CLAIM_KINDS.includes(claimKind)) throw new BrainError(`claim_kind must be one of ${CLAIM_KINDS.join(", ")}`);
    const supersedes = [...new Set((raw.supersedes ?? []).map(v => String(v).trim()).filter(Boolean))];
    if (supersedes.length > 20) throw new BrainError("a memory can supersede at most 20 others");
    if (supersedes.some(v => !isUuid(v))) throw new BrainError("supersedes takes memory ids");
    return { summary, body, type, cueTexts, remindAt, remindUntil, salience, valence, claimKind, supersedes };
  }

  /** Works out what a write does, memory by memory, as the old one-at-a-time
   *  loop did: a later memory of the same write sees the earlier ones. Reads
   *  only; memory_write_batch saves the plan. */
  private async planWrite(items: ReturnType<Brain["checkInput"]>[],
    o: { reviewStaging: boolean; ownerWrite: boolean; distinct: boolean; stagedReason?: "SUPERSEDED" | "MERGED" }) {
    type Planned = { status: "active" | "staged"; norm: string; body: string | null; approved: boolean; cues: Set<string> };
    type Row = { id: string; body: string | null; owner_approved: boolean; ref?: number };
    const ops: Record<string, unknown>[] = [];
    const planned: Planned[] = []; // one per insert op, by op index (merges leave a hole)
    const archivedHere = new Set<string>();
    const results: { op?: number; fixed?: SavedMemory; summary: string; staged: boolean; heldBeside?: string; heldBesideRef?: number }[] = [];
    const fresh: { op: Record<string, unknown>; text: string; auto: boolean }[] = [];

    const findSame = async (status: "active" | "staged", norm: string, body: string | null): Promise<Row | null> => {
      // An earlier memory of this write that will be saved under this summary.
      for (let k = 0; k < planned.length; k++) {
        const p = planned[k];
        if (p && p.status === status && p.norm === norm && (!o.distinct || p.body === body))
          return { id: "", body: p.body, owner_approved: p.approved, ref: k };
      }
      const { data, error } = await this.db.from("memories")
        .select("id, body, owner_approved").eq("owner_id", this.ownerId)
        .eq("status", status).eq("summary_norm", norm).limit(o.distinct ? 50 : 1);
      fail("look for duplicate", error);
      // A distinct save is the same as another only when its body is the same too.
      const row = (data ?? []).find(r => !archivedHere.has(r.id as string) && (!o.distinct || (r.body ?? null) === body));
      return row ? { id: row.id as string, body: row.body ?? null, owner_approved: !!row.owner_approved } : null;
    };

    for (const it of items) {
      let summary = it.summary;
      // A distinct save never merges into other text, and an active summary
      // is unique, so one that another memory already uses gets a number:
      // "… (2)", "… (3)". The same save made again lands on the same number.
      if (o.distinct) summary = await this.distinctSummary(summary, it.body,
        planned.filter(Boolean).map(p => ({ norm: p.norm, body: p.body })));
      const norm = normalizeText(summary);
      let staging = o.reviewStaging;
      let approved = o.ownerWrite;
      let existing = await findSame(staging ? "staged" : "active", norm, it.body);
      // The owner writing the same summary as an app's memory they never
      // approved must not approve that memory's unseen text and importance.
      // Theirs waits in Review beside it, where they choose.
      let heldBeside: string | undefined;
      let heldBesideRef: number | undefined;
      if (o.ownerWrite && !staging && existing && !existing.owner_approved) {
        if (existing.ref === undefined) heldBeside = existing.id; else heldBesideRef = existing.ref;
        staging = true;
        approved = false;
        existing = await findSame("staged", norm, it.body);
      }
      // The same save made again: it is already here, exactly as it was saved.
      if (o.distinct && existing) {
        if (existing.ref === undefined)
          results.push({ fixed: { id: existing.id, summary, merged: true, superseded: [], staged: staging, ...(heldBeside ? { held_beside: heldBeside } : {}) }, summary, staged: staging });
        else results.push({ op: existing.ref, summary, staged: staging, heldBeside, heldBesideRef });
        continue;
      }
      // Only add cues the memory does not have yet. The summary itself is
      // always a cue too, so recall works by meaning even when the
      // hand-picked cues miss the words a future chat uses.
      let have: Set<string>;
      if (existing?.ref !== undefined) have = planned[existing.ref].cues;
      else if (existing) {
        const { data: haveRows, error: haveErr } = await this.db.from("memory_cues")
          .select("cue_norm").eq("owner_id", this.ownerId).eq("memory_id", existing.id).eq("kind", "semantic");
        fail("read cues", haveErr);
        have = new Set((haveRows ?? []).map(r => r.cue_norm as string));
      } else have = new Set();
      const op: Record<string, unknown> = {
        summary, summary_norm: norm, body: it.body, type: it.type, approved, salience: it.salience,
        strength: 0.4 + 0.4 * it.salience, valence: it.valence, claim_kind: it.claimKind,
        staging, supersedes: it.supersedes,
        staged_reason: staging && it.supersedes.length ? o.stagedReason ?? "SUPERSEDED" : null,
        cues: [] as Record<string, unknown>[],
      };
      if (!have.has(norm)) { fresh.push({ op, text: summary.slice(0, 200), auto: true }); have.add(norm); }
      for (const c of it.cueTexts) {
        const n = normalizeText(c);
        if (!have.has(n)) { fresh.push({ op, text: c, auto: false }); have.add(n); }
      }
      if (it.remindAt) (op.cues as Record<string, unknown>[]).push({
        kind: "temporal", cue_text: `reminder at ${it.remindAt}`, cue_norm: "",
        fires_after: it.remindAt, fires_until: it.remindUntil, auto: false, embedding: null,
      });
      const index = ops.length;
      if (existing) Object.assign(op, { op: "merge", status: staging ? "staged" : "active",
        ...(existing.ref !== undefined ? { ref: existing.ref } : { target: existing.id }) });
      else {
        Object.assign(op, { op: "insert", status: staging ? "staged" : "active" });
        planned[index] = { status: staging ? "staged" : "active", norm, body: it.body, approved, cues: have };
      }
      ops.push(op);
      if (!staging) for (const s of it.supersedes) archivedHere.add(s);
      // A memory held beside one this write adds gets that one's id once saved.
      results.push({ op: index, summary, staged: staging, heldBeside, heldBesideRef });
    }

    // Cues are embedded before anything is saved, all in one call, so a
    // failing embedder leaves nothing saved.
    const vectors = fresh.length ? await this.embedder.embedMany(fresh.map(f => f.text)) : [];
    if (vectors.length !== fresh.length) throw new BrainError("embedding returned the wrong number of vectors", 502);
    fresh.forEach((f, i) => (f.op.cues as Record<string, unknown>[]).unshift({
      kind: "semantic", auto: f.auto, cue_text: f.text, cue_norm: normalizeText(f.text), embedding: toPgVector(vectors[i]),
    }));
    return { ops, results };
  }

  /** The summary a distinct save uses: the first of "summary", "summary (2)",
   *  "summary (3)"… that no active or staged memory uses, or that one already
   *  holding exactly this body (the same save made again). */
  private async distinctSummary(summary: string, body: string | null,
    inWrite: { norm: string; body: string | null }[] = []): Promise<string> {
    for (let k = 1; k <= 100; k++) {
      const tag = k === 1 ? "" : ` (${k})`;
      const candidate = k === 1 ? summary : `${summary.slice(0, 500 - tag.length).trimEnd()}${tag}`;
      const norm = normalizeText(candidate);
      const { data, error } = await this.db.from("memories").select("body").eq("owner_id", this.ownerId)
        .in("status", ["active", "staged"]).eq("summary_norm", norm).limit(50);
      fail("look for duplicate", error);
      // Earlier memories of the same write count as already here.
      const rows = [...(data ?? []), ...inWrite.filter(p => p.norm === norm)];
      if (!rows.length || rows.some(r => (r.body ?? null) === body)) return candidate;
    }
    throw new BrainError("too many memories already have this summary; give it a more specific one", 409);
  }

  // ------------------------------------------------------------- sweep
  /** Passive recall for one user message. Wakes only memories whose cues the
   *  message touches; returns nothing when nothing matches. */
  async sweep(message: string, sessionId: string | null, now = new Date(), opts: { dryRun?: boolean; readOnly?: boolean; includeLinked?: boolean } = {}) {
    if (!opts.dryRun && (await this.settings()).paused)
      return { now: now.toISOString(), hits: [] as RecallHit[], linked: [] as LinkedNeighbor[], reminders: [] as Reminder[], embedding_error: null as string | null, paused: true };
    const text = (message ?? "").slice(0, 8000);
    let embedding: number[] | null = null;
    let embeddingError: string | null = null;
    try {
      [embedding] = await this.embedder.embedMany([text]);
    } catch (err) {
      embeddingError = err instanceof Error ? err.message : String(err);
    }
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
    const match = (session: string | null, words: boolean) => this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId,
      p_embedding: embedding ? toPgVector(embedding) : null,
      p_message_norm: normalizeText(text),
      p_threshold: this.opts.semanticThreshold,
      p_limit: this.opts.sweepLimit * 3,
      ...(session ? { p_session: session } : {}),
      ...(words ? { p_message: text } : {}),
    });
    let { data, error } = await match(validSession, true);
    // A database not yet migrated has no p_message (and an older one no
    // p_session either): match as before. The filter below still keeps
    // repeats out.
    if (error && (error as { code?: string }).code === "PGRST202") ({ data, error } = await match(validSession, false));
    if (error && validSession && (error as { code?: string }).code === "PGRST202") ({ data, error } = await match(null, false));
    fail("match cues", error);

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
    let reminders: Reminder[] = opts.dryRun ? [] : await this.dueReminders(now, !opts.readOnly);
    if (opts.readOnly && validSession && reminders.length) {
      const { data: seenR, error: seenRErr } = await this.db.from("session_recalls").select("memory_id")
        .eq("owner_id", this.ownerId).eq("session_id", validSession).in("memory_id", reminders.map(r => r.id));
      fail("read session recalls", seenRErr);
      const seenIds = new Set((seenR ?? []).map(r => r.memory_id as string));
      reminders = reminders.filter(r => !seenIds.has(r.id));
    }
    // A linked neighbor counts as recalled only because it was returned here.
    const returned = [...hits.map(h => h.id), ...linked.map(n => n.id)];
    const noted = [...returned, ...(opts.readOnly ? reminders.map(r => r.id) : [])];
    if (returned.length && !opts.dryRun && !opts.readOnly) {
      const { error: touchErr } = await this.db.rpc("brain_touch_memories", { p_owner: this.ownerId, p_ids: returned });
      fail("strengthen memories", touchErr);
    }
    if (noted.length && !opts.dryRun) {
      const ids = [...new Set(noted)];
      if (validSession) {
        const { error: recErr } = await this.db.from("session_recalls").upsert(
          ids.map(id => ({ session_id: validSession, memory_id: id, owner_id: this.ownerId })),
          { onConflict: "session_id,memory_id", ignoreDuplicates: true });
        fail("note session recalls", recErr);
      }
    }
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

  /** Temporal cues whose window has opened fire once and are then spent. */
  private async dueReminders(now: Date, claim = true): Promise<Reminder[]> {
    const iso = now.toISOString();
    const { data, error } = await this.db.from("memory_cues")
      .select("id, memory_id, cue_text, fires_until, memories!inner(summary, status)")
      .eq("owner_id", this.ownerId).eq("kind", "temporal").is("fired_at", null)
      .lte("fires_after", iso).eq("memories.status", "active").limit(20);
    fail("read reminders", error);
    const due = (data ?? []).filter((r: any) => !r.fires_until || r.fires_until >= iso);
    if (!due.length) return [];
    if (!claim) return due.map((r: any) => ({ id: r.memory_id, summary: r.memories.summary, cue: r.cue_text }));
    const { data: claimed, error: upErr } = await this.db.from("memory_cues").update({ fired_at: iso })
      .eq("owner_id", this.ownerId).in("id", due.map((r: any) => r.id)).is("fired_at", null).select("id");
    fail("mark reminders fired", upErr);
    const claimedIds = new Set((claimed ?? []).map(r => r.id as string));
    return due.filter((r: any) => claimedIds.has(r.id)).map((r: any) => ({
      id: r.memory_id, summary: r.memories.summary, cue: r.cue_text,
    }));
  }

  // ------------------------------------------------------------- recall
  async get(id: string): Promise<Memory | null> {
    if (!isUuid(id)) return null;
    const { data, error } = await this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, memory_cues(${CUE_COLUMNS})`)
      .eq("owner_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read memory", error);
    if (!data) return null;
    const { memory_cues, ...rest } = data as any;
    return { ...rest, cues: memory_cues ?? [] } as Memory;
  }

  /** Deliberate search: exact words in summaries or cues, plus meaning. */
  async search(query: string, limit = 10): Promise<RecallHit[]> {
    const q = query.trim().slice(0, 500);
    if (!q) return [];
    const byId = new Map<string, RecallHit>();
    const [vec] = await this.embedder.embedMany([q]).catch(() => [null as unknown as number[]]);
    const searchCues = (words: boolean) => this.db.rpc("brain_match_cues", {
      p_owner: this.ownerId, p_embedding: vec ? toPgVector(vec) : null,
      p_message_norm: normalizeText(q), p_threshold: Math.max(0.2, this.opts.semanticThreshold - 0.15), p_limit: limit,
      ...(words ? { p_message: q } : {}),
    });
    let { data, error } = await searchCues(true);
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
      .select(`${MEMORY_COLUMNS}, memory_cues(${CUE_COLUMNS})`, { count: "exact" })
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

  async update(id: string, patch: { summary?: string; body?: string | null; type?: MemoryType; salience?: number; cues?: string[]; status?: "active" | "archived" }) {
    const current = await this.get(id);
    if (!current) throw new BrainError("memory not found", 404);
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
    if (status === "active") {
      // Every change to active goes through this one transaction: counted under
      // the same per-account lock new memories take, and made only while the
      // memory is still archived. A plain update never writes active.
      const { data, error } = await this.db.rpc("memory_restore_capped", {
        p_owner: this.ownerId, p_id: id, p_max: this.opts.maxMemories ?? 0,
      });
      if (error?.code === "23505") throw new BrainError("another active memory already has this summary", 409);
      fail("restore memory", error);
      if (data === "cap") throw new BrainError(`this brain holds at most ${this.opts.maxMemories} active memories; archive some first`, 403);
      if (data !== "restored") throw new BrainError("that memory changed a moment ago; reload and try again", 409);
      return (await this.get(id))!;
    }
    if (status === "archived")
      Object.assign(row, { status: "archived", archive_reason: "FORGOTTEN", archived_at: new Date().toISOString() });
    if (Object.keys(row).length) {
      const { error } = await this.db.from("memories").update(row).eq("owner_id", this.ownerId).eq("id", id);
      if (error?.code === "23505") throw new BrainError("another active memory already has this summary", 409);
      fail("update memory", error);
    }
    if (cues) {
      const vectors = await this.embedder.embedMany(cues);
      const { error: delErr } = await this.db.from("memory_cues").delete()
        .eq("owner_id", this.ownerId).eq("memory_id", id).eq("kind", "semantic").eq("auto", false);
      fail("replace cues", delErr);
      const { error: insErr } = await this.db.from("memory_cues").insert(cues.map((c, i) => ({
        memory_id: id, owner_id: this.ownerId, kind: "semantic", cue_text: c, cue_norm: normalizeText(c),
        embedding: toPgVector(vectors[i]),
      })));
      fail("save cues", insErr);
    }
    if (newSummary) {
      const [vec] = await this.embedder.embedMany([newSummary.slice(0, 200)]);
      const { error: delErr } = await this.db.from("memory_cues").delete()
        .eq("owner_id", this.ownerId).eq("memory_id", id).eq("auto", true);
      fail("replace summary cue", delErr);
      const { error: insErr } = await this.db.from("memory_cues").insert({
        memory_id: id, owner_id: this.ownerId, kind: "semantic", auto: true, cue_text: newSummary.slice(0, 200),
        cue_norm: normalizeText(newSummary.slice(0, 200)), embedding: toPgVector(vec),
      });
      fail("save summary cue", insErr);
    }
    return (await this.get(id))!;
  }

  async archive(id: string, reason: ArchiveReason = "FORGOTTEN"): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("memories")
      .update({ status: "archived", archive_reason: reason, archived_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).eq("id", id).neq("status", "staged").select("id");
    fail("archive memory", error);
    return (data ?? []).length > 0;
  }

  async remove(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("memories").delete()
      .eq("owner_id", this.ownerId).eq("id", id).select("id");
    fail("delete memory", error);
    return (data ?? []).length > 0;
  }

  // ------------------------------------------------------------- review
  /** The owner lets a staged memory into recall. If an active memory already
   *  says the same thing, the staged one is folded into it. Then the memories
   *  it was written to replace are archived. Returns the memory now active. */
  async approve(id: string, opts: { replaceDuplicate?: boolean } = {}): Promise<Memory> {
    const m = await this.get(id);
    if (!m || m.status !== "staged") throw new BrainError("no memory waiting for review with that id", 404);
    const { data: dup, error: dErr } = await this.db.from("memories")
      .select("id, body, strength, evidence_count, owner_approved").eq("owner_id", this.ownerId).eq("status", "active")
      .eq("summary_norm", normalizeText(m.summary)).neq("id", id).limit(1);
    fail("look for duplicate", dErr);
    let liveId = id;
    // An app wrote the same summary earlier and the owner never approved it:
    // folding in would approve its text and importance unseen. Review shows
    // both; the owner replaces it with this one, or rejects this one.
    if (dup?.length && !dup[0].owner_approved) {
      if (!opts.replaceDuplicate)
        throw new BrainError("an app already saved a memory with this summary that you haven't approved. Review shows it beside this one: replace it with this one, or reject this one.", 409);
      await this.supersede([dup[0].id], id, "SUPERSEDED");
      dup.length = 0;
    }
    if (dup?.length) {
      liveId = dup[0].id;
      const strength = Number(dup[0].strength);
      const { error: upErr } = await this.db.from("memories").update({
        body: dup[0].body ?? m.body, strength: Math.min(1, strength + 0.1 * (1 - strength)), owner_approved: true,
        evidence_count: Number(dup[0].evidence_count) + m.evidence_count,
      }).eq("owner_id", this.ownerId).eq("id", liveId);
      fail("merge approved memory", upErr);
      const { data: have, error: hErr } = await this.db.from("memory_cues").select("cue_norm")
        .eq("owner_id", this.ownerId).eq("memory_id", liveId).eq("kind", "semantic");
      fail("read cues", hErr);
      const norms = new Set((have ?? []).map(r => r.cue_norm as string));
      const move = (m.cues ?? []).filter(c => c.kind === "temporal" || (!c.auto && !norms.has(normalizeText(c.cue_text))))
        .slice(0, MAX_CUES).map(c => c.id);
      if (move.length) {
        const { error: mvErr } = await this.db.from("memory_cues").update({ memory_id: liveId })
          .eq("owner_id", this.ownerId).in("id", move);
        fail("move cues", mvErr);
      }
      const { error: delErr } = await this.db.from("memories").delete().eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged");
      fail("remove folded memory", delErr);
    } else {
      const { data, error } = await this.db.from("memories")
        .update({ status: "active", staged_supersedes: [], staged_reason: null, owner_approved: true })
        .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select("id");
      if (error?.code === "23505") throw new BrainError("another active memory already has this summary", 409);
      fail("approve memory", error);
      if (!data?.length) throw new BrainError("that memory was reviewed a moment ago", 409);
    }
    const replaced = m.staged_supersedes.filter(v => v !== liveId);
    if (replaced.length) {
      if (m.staged_reason === "MERGED") await this.foldSources(liveId, replaced);
      else await this.supersede(replaced, liveId, "SUPERSEDED");
    }
    return (await this.get(liveId))!;
  }

  /** Only an unapproved active match needs the replace comparison. All
   * active or staged matches require individual decisions, even off-page. */
  async reviewDuplicates() {
    const staged = await pageAll<{ id: string; summary_norm: string }>((from, to) =>
      this.db.from("memories").select("id, summary_norm").eq("owner_id", this.ownerId)
        .eq("status", "staged").order("id").range(from, to), "read staged memories");
    const duplicates: ReviewDuplicate[] = [];
    const individual: string[] = [];
    if (!staged.length) return { duplicates, individual };
    const byNorm = new Map<string, string[]>();
    for (const row of staged) {
      const ids = byNorm.get(row.summary_norm) ?? [];
      ids.push(row.id);
      byNorm.set(row.summary_norm, ids);
    }
    // Keep normalized summaries out of PostgREST URLs. Only fetch comparison
    // bodies for active matches that belong beside a staged item.
    const active = await pageAll<{ id: string; summary_norm: string; owner_approved: boolean }>((from, to) =>
      this.db.from("memories").select("id, summary_norm, owner_approved").eq("owner_id", this.ownerId)
        .eq("status", "active").order("id").range(from, to), "read active summaries");
    const matches = new Map(active.map(a => [a.summary_norm, a]));
    const comparisons: string[] = [];
    for (const [norm, ids] of byNorm) {
      const match = matches.get(norm);
      if (ids.length > 1 || match) individual.push(...ids);
      if (match && !match.owner_approved) comparisons.push(match.id);
    }
    for (let i = 0; i < comparisons.length; i += 100) {
      const { data, error } = await this.db.from("memories")
        .select("id, actor, type, summary, summary_norm, body, salience, created_at")
        .eq("owner_id", this.ownerId).eq("status", "active").eq("owner_approved", false)
        .in("id", comparisons.slice(i, i + 100));
      fail("read duplicates", error);
      for (const { summary_norm, ...memory } of data ?? []) {
        for (const staged_id of byNorm.get(summary_norm) ?? []) duplicates.push({ staged_id, memory });
      }
    }
    return { duplicates, individual };
  }

  /** The owner turns a staged memory down. It never woke, so it is deleted. */
  async reject(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.from("memories").delete()
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select("id");
    fail("reject memory", error);
    return (data ?? []).length > 0;
  }

  /** Dream proposals waiting for the owner (see dreams.ts). Only a count:
   *  what a dream proposes is shown to the owner alone. */
  /** The owner marks a procedural memory as a standing rule, or takes that
   *  back. Only the web app calls this; apps can never approve a rule. */
  async setOwnerApproved(id: string, approved: boolean): Promise<Memory> {
    const m = await this.get(id);
    if (!m || m.status === "staged") throw new BrainError("memory not found", 404);
    const { error } = await this.db.from("memories").update({ owner_approved: approved })
      .eq("owner_id", this.ownerId).eq("id", id);
    fail("save approval", error);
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

  /** A merged memory starts as strong and as well-used as its strongest
   *  source and carries the evidence of all of them; the sources are archived. */
  private async foldSources(survivorId: string, sourceIds: string[]) {
    const { data: sources, error } = await this.db.from("memories")
      .select("id, strength, fire_count, evidence_count").eq("owner_id", this.ownerId).eq("status", "active")
      .in("id", sourceIds.filter(v => v !== survivorId));
    fail("read merged sources", error);
    const others = sources ?? [];
    if (!others.length) return;
    const { data: survivor, error: sErr } = await this.db.from("memories")
      .select("strength, fire_count, evidence_count").eq("owner_id", this.ownerId).eq("id", survivorId).single();
    fail("read merged memory", sErr);
    const { error: upErr } = await this.db.from("memories").update({
      strength: Math.max(Number(survivor!.strength), ...others.map(r => Number(r.strength))),
      fire_count: Number(survivor!.fire_count) + others.reduce((n, r) => n + Number(r.fire_count), 0),
      evidence_count: Number(survivor!.evidence_count) + others.reduce((n, r) => n + Number(r.evidence_count), 0),
    }).eq("owner_id", this.ownerId).eq("id", survivorId);
    fail("update merged memory", upErr);
    await this.supersede(others.map(r => r.id), survivorId, "MERGED");
  }

  /** Bring back memories from a file made by exportAll (or a hand-written list). */
  async importMemories(data: unknown, opts: { maxLinks?: number } = {}): Promise<{ imported: number; merged: number; skipped: number; links: number; links_skipped: number; dream_rejections: number }> {
    const list: any[] = Array.isArray(data) ? data : Array.isArray((data as any)?.memories) ? (data as any).memories : [];
    if (!list.length) throw new BrainError("the file holds no memories");
    if (list.length > 5000) throw new BrainError("import at most 5000 memories at a time");
    const inputs: MemoryInput[] = [];
    /** The id each imported memory had in the file, by its place in inputs. */
    const oldIds: (string | null)[] = [];
    let skipped = 0;
    for (const m of list) {
      const summary = typeof m?.summary === "string" ? m.summary.trim() : "";
      const cueSource: any[] = Array.isArray(m?.cues) ? m.cues : Array.isArray(m?.memory_cues) ? m.memory_cues : [];
      const cues = cueSource
        .filter(c => typeof c === "string" || (c?.kind !== "temporal" && !c?.auto))
        .map(c => (typeof c === "string" ? c : c?.cue_text)).filter((c): c is string => typeof c === "string" && !!c.trim());
      if (!summary || summary.length > 500 || (m?.status && m.status !== "active")) { skipped++; continue; }
      // Checked before anything is saved, so a bad cue leaves nothing half imported.
      const label = `memory "${oneLine(summary).slice(0, 60)}" in the file: `;
      if (cueProblem(oneLine(summary))) throw new BrainError(`${label}the summary is only common words, and the summary is always a cue too`);
      for (const c of cues) { const problem = cueProblem(c); if (problem) throw new BrainError(label + problem); }
      inputs.push({
        summary, body: typeof m.body === "string" ? m.body : null,
        type: ["episodic", "semantic", "procedural"].includes(m.type) ? m.type : "semantic",
        cues: cues.length ? cues.slice(0, MAX_CUES) : [summary.slice(0, 200)],
        salience: typeof m.salience === "number" ? m.salience : 0.5,
      });
      oldIds.push(typeof m?.id === "string" ? m.id : null);
    }
    let imported = 0, merged = 0;
    // The file's ids mean nothing here: each memory gets a new id, or the id
    // of the memory it merged into. Links are restored through that map.
    const newId = new Map<string, string>();
    for (let i = 0; i < inputs.length; i += 50) {
      // A file's owner_approved is ignored: anyone can write that flag into a
      // file, and it would make a procedural memory a standing rule at wake.
      // The owner approves imported memories again in the web app.
      const saved = await this.write("import", inputs.slice(i, i + 50), { ownerApproved: false });
      saved.forEach((r, k) => {
        r.merged ? merged++ : imported++;
        const old = oldIds[i + k];
        if (old) newId.set(old, r.id);
      });
    }
    const { links, links_skipped } = await this.importLinks(data, newId, opts.maxLinks ?? 0);
    const dream_rejections = await this.importDreamRejections(data, newId);
    return { imported, merged, skipped, links, links_skipped, dream_rejections };
  }

  /** Restore the file's links whose two memories were just imported, under
   *  their new ids, as the owner's own (approved) links. A link to a memory
   *  that was not imported (archived, or not in the file), one that would join
   *  a memory to itself after a merge, or one past a cap is skipped. */
  private async importLinks(data: unknown, newId: Map<string, string>, maxLinks: number) {
    const raw: any[] = Array.isArray((data as any)?.memory_links) ? (data as any).memory_links : [];
    let links = 0, links_skipped = 0;
    for (const l of raw.slice(0, 20000)) {
      if (l?.status && l.status !== "active") { links_skipped++; continue; }
      const from = newId.get(String(l?.from_id)), to = newId.get(String(l?.to_id));
      const type = String(l?.type ?? "");
      if (!from || !to || from === to || !LINK_TYPE_SET.has(type)) { links_skipped++; continue; }
      const note = typeof l?.note === "string" && l.note.trim() ? l.note.replace(/\s+/g, " ").trim().slice(0, 300) : null;
      const [a, b] = SYMMETRIC.has(type) && to < from ? [to, from] : [from, to];
      const { data: r, error } = await this.db.rpc("memory_link_add", {
        p_owner: this.ownerId, p_from: a, p_to: b, p_type: type, p_note: note, p_actor: "import", p_staged: false,
        p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: maxLinks,
      });
      fail("restore link", error);
      (r as any)?.outcome === "created" ? links++ : links_skipped++;
    }
    return { links, links_skipped };
  }

  /** Restore the file's rejected dreams between two imported memories, so a
   *  later dream pass does not propose a pair the owner already turned down.
   *  Waiting and approved proposals are not restored: a new pass finds the
   *  waiting ones again, and an approved one came back as its link. */
  private async importDreamRejections(data: unknown, newId: Map<string, string>): Promise<number> {
    const raw: any[] = Array.isArray((data as any)?.dream_proposals) ? (data as any).dream_proposals : [];
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const d of raw.slice(0, 20000)) {
      if (d?.status !== "rejected") continue;
      const x = newId.get(String(d?.a_id)), y = newId.get(String(d?.b_id));
      if (!x || !y || x === y) continue;
      const [a, b] = x < y ? [x, y] : [y, x];
      if (seen.has(a + b)) continue;
      seen.add(a + b);
      const score = Number(d?.score);
      rows.push({
        owner_id: this.ownerId, a_id: a, b_id: b, kind: d?.kind === "duplicate" ? "duplicate" : "related",
        score: Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : 0, reason: "rejected before an import",
        status: "rejected", created_by: "import", decided_at: new Date().toISOString(),
      });
    }
    let n = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const { data: ins, error } = await this.db.from("dream_proposals")
        .upsert(rows.slice(i, i + 500), { onConflict: "owner_id,a_id,b_id", ignoreDuplicates: true }).select("id");
      fail("restore rejected dreams", error);
      n += ins?.length ?? 0;
    }
    return n;
  }

  async exportAll() {
    const memories = await pageAll<Record<string, unknown>>((from, to) => this.db.from("memories")
      .select(`${MEMORY_COLUMNS}, memory_cues(kind, cue_text, auto, fires_after, fires_until, fired_at)`)
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export memories");
    // To-dos are not memories, but they are the owner's data too.
    const todos = await pageAll<Record<string, unknown>>((from, to) => this.db.from("todos")
      .select("id, text, due_on, status, added_by, completed_by, created_at, completed_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export to-dos");
    // Project boards and their logs too. Import does not restore them.
    const projects = await pageAll<Record<string, unknown>>((from, to) => this.db.from("projects")
      .select("id, title, goal, status, steps, next_step, blockers, decisions, opened_by, closed_by, outcome_memory_id, created_at, updated_at, closed_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export projects");
    const project_log = await pageAll<Record<string, unknown>>((from, to) => this.db.from("project_log")
      .select("id, project_id, actor, kind, text, n, status, created_at, applied_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export project log");
    // Links between memories. Import restores those whose two memories it brings back.
    const memory_links = await pageAll<Record<string, unknown>>((from, to) => this.db.from("memory_links")
      .select("id, from_id, to_id, type, note, status, created_by, created_at, approved_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export memory links");
    // Dream proposals: those waiting, approved and rejected. Import restores
    // only the rejections, so a pair the owner turned down stays turned down.
    const dream_proposals = await pageAll<Record<string, unknown>>((from, to) => this.db.from("dream_proposals")
      .select("id, a_id, b_id, kind, score, reason, status, created_by, created_at, decided_at, link_id")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export dream proposals");
    // Which memories a friend shared, and who. Import ignores this: a file
    // can claim anything, so "shared by" is never restored as if verified.
    const { data: prov, error: provErr } = await this.db.from("memory_provenance")
      .select("memory_id, sender_id, shared_at, accepted_at, changed_at").eq("owner_id", this.ownerId).order("accepted_at", { ascending: true }).limit(100_000);
    fail("export provenance", provErr);
    const senders = [...new Set((prov ?? []).map(r => r.sender_id).filter(Boolean))] as string[];
    const { data: names, error: nameErr } = senders.length
      ? await this.db.from("profiles").select("owner_id, username").in("owner_id", senders) : { data: [], error: null };
    fail("export provenance names", nameErr);
    const handle = new Map((names ?? []).map(n => [n.owner_id as string, n.username as string]));
    const shared = (prov ?? []).map(r => ({
      memory_id: r.memory_id, shared_by: r.sender_id && handle.get(r.sender_id) ? `@${handle.get(r.sender_id)}` : "deleted account",
      shared_at: r.shared_at, accepted_at: r.accepted_at, changed_since: !!r.changed_at,
    }));
    // Each time they accepted the beta disclaimer: which version, where and in which language.
    const disclaimer_acceptances = await pageAll<Record<string, unknown>>((from, to) => this.db.from("disclaimer_acceptances")
      .select("id, version, screen, lang, client_id, accepted_at")
      .eq("owner_id", this.ownerId).order("accepted_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export disclaimer acceptances");
    // Meeting rooms and every turn in them. Import does not restore them.
    const rooms = await pageAll<Record<string, unknown>>((from, to) => this.db.from("rooms")
      .select("id, topic, state, opened_by, opened_at, chair_approved_at, closed_at, closed_by, summary_memory_id")
      .eq("owner_id", this.ownerId).order("opened_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to), "export rooms");
    const room_turns = await pageAll<Record<string, unknown>>((from, to) => this.db.from("room_turns")
      .select("id, room_id, seq, actor, post_type, content, prompt, ready, handoff, created_at")
      .eq("owner_id", this.ownerId).order("room_id", { ascending: true }).order("seq", { ascending: true })
      .range(from, to), "export room turns");
    // The account's settings and its username profile: at most one row each.
    // Import keeps the new account's own settings and never copies a username.
    const { data: settings, error: settingsErr } = await this.db.from("brain_settings")
      .select("paused, onboarded, review_writes, updated_at").eq("owner_id", this.ownerId);
    fail("export settings", settingsErr);
    const { data: profile, error: profileErr } = await this.db.from("profiles")
      .select("username, username_changed_at, previous_username, previous_until, requests_qr_only, created_at, updated_at").eq("owner_id", this.ownerId);
    fail("export profile", profileErr);
    return {
      exported_at: new Date().toISOString(), format: "selective-memory-brain/v2", count: memories.length, memories, todos, projects, project_log,
      memory_links, dream_proposals, shared, disclaimer_acceptances, rooms, room_turns, brain_settings: settings ?? [], profiles: profile ?? [],
    };
  }

  // ------------------------------------------------------------- upkeep
  /** Archive these active memories of this account in favour of `by`. */
  private async supersede(ids: string[], by: string, reason: ArchiveReason): Promise<string[]> {
    if (!ids.length) return [];
    const { data, error } = await this.db.from("memories")
      .update({ status: "archived", archive_reason: reason, archived_at: new Date().toISOString(), superseded_by: by })
      .eq("owner_id", this.ownerId).eq("status", "active").in("id", ids).select("id");
    fail("archive replaced memories", error);
    return (data ?? []).map(r => r.id as string);
  }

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
   *  cycle marked done, with its counts. */
  async consolidate(actor: string, plan: ConsolidationPlan): Promise<ConsolidationResult> {
    await this.assertNotPaused();
    const staging = (await this.settings()).review_writes;
    // With review on, nothing an AI decides may archive a memory without the
    // owner: merges wait as staged memories, and contradictions are refused.
    if (staging && plan.contradictions.length)
      throw new BrainError("review is on, so a contradiction can't archive a memory without the owner's approval. " +
        "Send the plan again without contradictions (merges wait for the owner's review); the owner can archive the wrong memory in the web app.");
    const body = { merges: plan.merges, contradictions: plan.contradictions };
    const { data: cycle, error: cErr } = await this.db.from("sleep_cycles").select("id, consolidation, plan, progress")
      .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).maybeSingle();
    fail("read sleep cycle", cErr);
    if (!cycle) throw new BrainError("no sleep cycle with that id in this brain; run brain_sleep first");
    if (cycle.consolidation === "done") throw new BrainError("that sleep cycle was already consolidated; run brain_sleep for a new one");
    if (cycle.consolidation === "skipped") throw new BrainError("that sleep cycle was run from the web app without merging; run brain_sleep for a new one");
    const resuming = cycle.consolidation === "processing";
    if (resuming && canonicalJson(cycle.plan) !== canonicalJson(body))
      throw new BrainError("that sleep cycle is part-way through a different plan; send that same plan again to finish it");
    const stored = (resuming ? cycle.progress : {}) as Partial<CycleProgress>;
    const progress: CycleProgress = { merges: stored.merges ?? {}, refuted: stored.refuted ?? [] };

    // Check every step that hasn't started before anything changes. A step
    // that already started may have archived some of its own sources.
    const fresh = plan.merges.filter((_, i) => !progress.merges[i]);
    const ids = [...fresh.flatMap(m => m.ids),
      ...plan.contradictions.filter((_, j) => !progress.refuted.includes(j)).flatMap(c => [c.keep_id, c.drop_id])];
    const rows = new Map<string, any>();
    if (ids.length) {
      const { data, error } = await this.db.from("memories")
        .select("id, type, claim_kind, strength, salience, valence, fire_count, evidence_count, last_fired_at")
        .eq("owner_id", this.ownerId).eq("status", "active").in("id", ids);
      fail("read memories to consolidate", error);
      for (const r of data ?? []) rows.set(r.id, r);
      const missing = ids.find(id => !rows.has(id));
      if (missing) throw new BrainError(`${missing} is not an active memory in this brain`);
      for (const m of fresh) {
        const locked = m.ids.find(id => ["DECISION", "ERROR"].includes(rows.get(id).claim_kind));
        if (locked) throw new BrainError(`memory ${locked} is a ${rows.get(locked).claim_kind}: keep it out of merges`);
      }
    }
    if (!resuming) {
      const { data: claimed, error: claimErr } = await this.db.from("sleep_cycles")
        .update({ consolidation: "processing", plan: body, progress })
        .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).eq("consolidation", "pending").select("id");
      fail("claim sleep cycle", claimErr);
      if (!claimed?.length) throw new BrainError("another app started consolidating that sleep cycle just now; send the same plan again to finish it");
    }
    const save = async () => {
      const { error } = await this.db.from("sleep_cycles").update({ progress })
        .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).eq("consolidation", "processing");
      fail("record consolidation progress", error);
    };

    const result: ConsolidationResult = { merged: [], refuted: [] };
    for (const [i, m] of plan.merges.entries()) {
      let step = progress.merges[i];
      if (!step) {
        const sources = m.ids.map(id => rows.get(id));
        // With review on, the merged memory waits for the owner and its sources
        // stay active until it is approved.
        const [saved] = await this.write(actor, [{
          summary: m.summary, body: m.body, type: "semantic", cues: m.cues,
          salience: Math.max(...sources.map(r => Number(r.salience))),
          valence: mergedValence(sources.map(r => Number(r.valence))),
          supersedes: staging ? m.ids : undefined,
        }], { fromApp: true, stagedReason: "MERGED" });
        step = progress.merges[i] = { id: saved.id, summary: saved.summary, staged: saved.staged, done: false };
        await save();
      }
      if (!step.done) {
        if (!step.staged) await this.foldSources(step.id, m.ids);
        step.done = true;
        await save();
      }
      result.merged.push({ id: step.id, summary: step.summary, sources: m.ids, staged: step.staged });
    }
    for (const [j, c] of plan.contradictions.entries()) {
      if (!progress.refuted.includes(j)) {
        await this.supersede([c.drop_id], c.keep_id, "REFUTED");
        progress.refuted.push(j);
        await save();
      }
      result.refuted.push(c);
    }
    const { error: doneErr } = await this.db.from("sleep_cycles")
      .update({ consolidation: "done", consolidated_at: new Date().toISOString(), merged: result.merged.length, refuted: result.refuted.length })
      .eq("owner_id", this.ownerId).eq("id", plan.cycle_id).eq("consolidation", "processing");
    fail("close sleep cycle", doneErr);
    return result;
  }

  async status(now = new Date()): Promise<StatusReport> {
    const settings = await this.settings();
    const empty = { now: now.toISOString(), memories: { active: 0, archived: 0, staged: 0, archived_by_reason: {} },
      strength: { strong: 0, steady: 0, fading: 0 }, decay: gradeDecay(null, now),
      sleep: { last_cycle_at: null, pending_consolidation: 0, last_cycle: null },
      cues: { without_cues: 0, weak_cues: 0, histogram: cueHistogram([]) }, review_writes: settings.review_writes,
      reminders_waiting: 0, dreams_pending: 0, last_session: null, paused: true } as StatusReport;
    if (settings.paused) return empty;
    const strengths = await pageAll<{ strength: number }>((from, to) => this.db.from("memories").select("strength")
      .eq("owner_id", this.ownerId).eq("status", "active").order("id").range(from, to), "read strengths");
    const archived = await pageAll<{ archive_reason: string | null }>((from, to) => this.db.from("memories").select("archive_reason")
      .eq("owner_id", this.ownerId).eq("status", "archived").order("id").range(from, to), "read archive reasons");
    const byReason: Record<string, number> = {};
    for (const a of archived) { const k = a.archive_reason ?? "FORGOTTEN"; byReason[k] = (byReason[k] ?? 0) + 1; }
    const { data: maint, error: mErr } = await this.db.from("brain_maintenance").select("last_decay_at")
      .eq("owner_id", this.ownerId).maybeSingle();
    fail("read maintenance", mErr);
    const { data: cycles, error: cErr } = await this.db.from("sleep_cycles")
      .select("id, actor, started_at, weeks_elapsed, decayed, consolidation, consolidated_at, merged, refuted")
      .eq("owner_id", this.ownerId).order("started_at", { ascending: false }).limit(1);
    fail("read sleep cycles", cErr);
    const { count: pending, error: pErr } = await this.db.from("sleep_cycles").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).in("consolidation", ["pending", "processing"]);
    fail("count pending cycles", pErr);
    const { count: reminders, error: rErr } = await this.db.from("memory_cues").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("kind", "temporal").is("fired_at", null);
    fail("count reminders", rErr);
    const { data: sessions, error: sErr } = await this.db.from("brain_sessions").select("started_at, actor")
      .eq("owner_id", this.ownerId).order("started_at", { ascending: false }).limit(1);
    fail("read last session", sErr);
    const audit = await this.cueAudit(0);
    const staged = await this.stagedCount();
    const dreams = await this.dreamsPending();
    const last = cycles?.[0] as any;
    return {
      now: now.toISOString(),
      memories: { active: strengths.length, archived: archived.length, staged, archived_by_reason: byReason },
      strength: {
        strong: strengths.filter(r => Number(r.strength) >= 0.7).length,
        steady: strengths.filter(r => Number(r.strength) >= 0.3 && Number(r.strength) < 0.7).length,
        fading: strengths.filter(r => Number(r.strength) < 0.3).length,
      },
      decay: gradeDecay((maint?.last_decay_at as string | null) ?? null, now),
      sleep: {
        last_cycle_at: (last?.started_at as string | undefined) ?? null, pending_consolidation: pending ?? 0,
        last_cycle: last ? {
          id: last.id, actor: last.actor, started_at: last.started_at, weeks_elapsed: Number(last.weeks_elapsed),
          decayed: last.decayed, consolidation: last.consolidation,
          consolidated_at: last.consolidated_at, merged: last.merged, refuted: last.refuted,
        } : null,
      },
      cues: { without_cues: audit.without_cues_total, weak_cues: audit.weak_cues_total, histogram: audit.histogram },
      review_writes: settings.review_writes,
      reminders_waiting: reminders ?? 0,
      dreams_pending: dreams,
      last_session: sessions?.[0] ? { at: sessions[0].started_at as string, actor: sessions[0].actor as string } : null,
      paused: false,
    };
  }

  /** Active memories made within windowDays either side of a date, oldest first. */
  async timeline(around: Date, windowDays: number, limit = 100) {
    const lo = new Date(around.getTime() - windowDays * 864e5).toISOString();
    const hi = new Date(around.getTime() + windowDays * 864e5).toISOString();
    const { data, error, count } = await this.db.from("memories").select("id, created_at, type, summary", { count: "exact" })
      .eq("owner_id", this.ownerId).eq("status", "active").gte("created_at", lo).lte("created_at", hi)
      .order("created_at", { ascending: true }).order("id", { ascending: true }).limit(limit + 1);
    fail("read timeline", error);
    const rows = (data ?? []) as { id: string; created_at: string; type: string; summary: string }[];
    // total: every active memory made in the window, not only the ones listed.
    return { rows: rows.slice(0, limit), more: rows.length > limit, total: count ?? rows.length };
  }

  /** One memory with everything about it: its first version, what replaced it
   *  and what it replaced. Reading it does not strengthen it. */
  async deep(id: string): Promise<DeepMemory | null> {
    const m = await this.get(id);
    if (!m) return null;
    const { data: extra, error } = await this.db.from("memories").select("origin_body")
      .eq("owner_id", this.ownerId).eq("id", id).single();
    fail("read first version", error);
    let supersededBy: DeepMemory["superseded_by"] = null;
    if (m.superseded_by) {
      const { data: s } = await this.db.from("memories").select("id, summary")
        .eq("owner_id", this.ownerId).eq("id", m.superseded_by).maybeSingle();
      if (s) supersededBy = { id: s.id, summary: s.summary };
    }
    const { data: replaces, error: rErr } = await this.db.from("memories").select("id, summary, archive_reason")
      .eq("owner_id", this.ownerId).eq("superseded_by", id).order("created_at").limit(50);
    fail("read replaced memories", rErr);
    return {
      id: m.id, summary: m.summary, type: m.type, status: m.status, actor: m.actor, body: m.body,
      origin_body: (extra?.origin_body as string | null) ?? null,
      strength: Number(m.strength), salience: Number(m.salience), valence: Number(m.valence), fire_count: m.fire_count,
      evidence_count: m.evidence_count, claim_kind: m.claim_kind, archive_reason: m.archive_reason, archived_at: m.archived_at,
      created_at: m.created_at, last_fired_at: m.last_fired_at,
      cues: (m.cues ?? []).filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text),
      superseded_by: supersededBy,
      replaces: (replaces ?? []).map(r => ({ id: r.id, summary: r.summary, reason: r.archive_reason })),
    };
  }

  /** How well cued the active memories are. */
  async cueAudit(listLimit = 50): Promise<CueAudit> {
    const memories = await pageAll<{ id: string; summary: string; type: string }>((from, to) => this.db.from("memories")
      .select("id, summary, type").eq("owner_id", this.ownerId).eq("status", "active")
      .order("created_at", { ascending: false }).order("id").range(from, to), "read memories for cue audit");
    const cues = await pageAll<{ memory_id: string }>((from, to) => this.db.from("memory_cues").select("memory_id")
      .eq("owner_id", this.ownerId).eq("kind", "semantic").eq("auto", false).order("id").range(from, to), "read cues for audit");
    const counts = new Map<string, number>();
    for (const c of cues) counts.set(c.memory_id, (counts.get(c.memory_id) ?? 0) + 1);
    const without = memories.filter(m => !counts.get(m.id));
    const weak = memories.filter(m => counts.get(m.id) === 1);
    return {
      active: memories.length,
      histogram: cueHistogram(memories.map(m => counts.get(m.id) ?? 0)),
      without_cues: without.slice(0, listLimit),
      without_cues_total: without.length,
      weak_cues: weak.slice(0, listLimit),
      weak_cues_total: weak.length,
    };
  }

  /** Add cues to active memories. Cues a memory already has are skipped, so
   *  sending the same list twice adds nothing the second time. */
  async addCues(updates: { memory_id: string; cues: string[] }[]) {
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
    const ids = updates.map(u => u.memory_id);
    const { data: rows, error } = await this.db.from("memories").select("id")
      .eq("owner_id", this.ownerId).eq("status", "active").in("id", ids);
    fail("read memories", error);
    const found = new Set((rows ?? []).map(r => r.id as string));
    const missing = ids.find(id => !found.has(id));
    if (missing) throw new BrainError(`${missing} is not an active memory in this brain`);
    const { data: have, error: hErr } = await this.db.from("memory_cues").select("memory_id, cue_norm, auto")
      .eq("owner_id", this.ownerId).eq("kind", "semantic").in("memory_id", ids);
    fail("read cues", hErr);
    let added = 0, already = 0;
    const touched = new Set<string>();
    const fresh: { memory_id: string; text: string }[] = [];
    for (const u of updates) {
      const mine = (have ?? []).filter(h => h.memory_id === u.memory_id);
      const norms = new Set(mine.map(h => h.cue_norm as string));
      let handPicked = mine.filter(h => !h.auto).length;
      for (const c of u.cues) {
        if (norms.has(normalizeText(c))) { already++; continue; }
        if (handPicked >= MAX_CUES) throw new BrainError(`memory ${u.memory_id} already has ${MAX_CUES} cues`);
        fresh.push({ memory_id: u.memory_id, text: c }); norms.add(normalizeText(c)); handPicked++; added++; touched.add(u.memory_id);
      }
    }
    if (fresh.length) {
      const vectors = await this.embedder.embedMany(fresh.map(f => f.text));
      const { error: insErr } = await this.db.from("memory_cues").insert(fresh.map((f, i) => ({
        memory_id: f.memory_id, owner_id: this.ownerId, kind: "semantic", auto: false,
        cue_text: f.text, cue_norm: normalizeText(f.text), embedding: toPgVector(vectors[i]),
      })));
      fail("save cues", insErr);
    }
    return { added, already_present: already, memories_updated: touched.size };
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

export function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const i of items) { const k = normalizeText(i); if (k && !seen.has(k)) { seen.add(k); out.push(i); } }
  return out;
}

/** Cues as stored: one line each, without repeats, and never only common
 *  words, which would wake the memory on almost every message. */
function cleanCues(raw: unknown[], where = ""): string[] {
  const cues = dedupe(raw.map(c => oneLine(c)).filter(Boolean));
  for (const c of cues) {
    const problem = cueProblem(c);
    if (problem) throw new BrainError(where + problem);
  }
  return cues;
}

function parseTime(v: string | null | undefined, name: string): string | null {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new BrainError(`${name} must be an ISO date-time such as 2027-01-31T09:00:00Z`);
  return d.toISOString();
}
