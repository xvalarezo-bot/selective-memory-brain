// Project whiteboards: where a piece of work stands, shared by every app
// connected to one account.
//
// A board holds a goal, an ordered list of steps, the next step, blockers and
// decisions. Each change is appended to the project's log with the actor and
// time. Projects are not memories: they have their own tables and no cues,
// and nothing that works on memories (sweep, recall, sleep, decay,
// consolidation) ever reads or changes them. Closing a project saves ONE
// summary memory, like closing a meeting room, then clears the board and log.
// Like the brain, every query here runs with the service role and filters by
// this.ownerId itself.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError, isUuid, type Brain } from "./brain.js";
import { ReviewCameOn } from "./brain-write.js";
import { PROJECT_FENCE, quoteBody, safeLine } from "./text.js";

/** Text limits, also enforced by the database. */
/** A close claimed this long ago and still not finished was cut short; the
 *  next close finishes it. Saving the summary takes seconds. */
export const CLOSE_RESUME_AFTER_MS = 60_000;

export const PROJECT_LIMITS = {
  title: 120,
  goal: 1000,
  step: 300,
  nextStep: 300,
  blocker: 300,
  decision: 4000,
  note: 4000,
  outcome: 2000,
  /** Steps on one board. */
  steps: 50,
  /** Blockers open at once on one board. */
  blockers: 20,
  /** Decisions on one board. */
  decisions: 50,
  /** Log entries one project may hold (applied and waiting for review). */
  logEntries: 1000,
  /** Log entries brain_project_read returns, newest last. */
  logShown: 20,
} as const;

export const UPDATE_KINDS = ["note", "add_step", "step_in_progress", "step_done", "reopen_step", "next_step", "add_blocker", "clear_blocker", "decision"] as const;
/** Fixes only the owner can make, from the web app. Apps keep UPDATE_KINDS. */
export const OWNER_KINDS = ["edit_step", "delete_step", "rename"] as const;
export type AppKind = (typeof UPDATE_KINDS)[number];
export type UpdateKind = AppKind | (typeof OWNER_KINDS)[number];

/** A step in progress also says who set it and when. No other step has these
 *  two fields, so a step that is to do or done looks as it did before they existed. */
export interface Step {
  n: number; text: string; done: boolean; done_by: string | null; done_at: string | null;
  started_by?: string; started_at?: string;
}
export const STEP_STATES = ["todo", "in_progress", "done"] as const;
export type StepState = (typeof STEP_STATES)[number];
/** The changes that set a step's state. Each names the state it wants, never
 *  "the next one", so sending it twice can't move a step two states on. */
export const STATE_KINDS = ["reopen_step", "step_in_progress", "step_done"] as const;
type StateKind = (typeof STATE_KINDS)[number];
const KIND_STATE: Record<StateKind, StepState> = { reopen_step: "todo", step_in_progress: "in_progress", step_done: "done" };
export const isStateKind = (kind: string): kind is StateKind => (STATE_KINDS as readonly string[]).includes(kind);

export function stepState(s: Step): StepState {
  return s.done ? "done" : s.started_at ? "in_progress" : "todo";
}

function withState(s: Step, state: StepState, actor: string, at: string): Step {
  const step: Step = { n: s.n, text: s.text, done: false, done_by: null, done_at: null };
  if (state === "done") return { ...step, done: true, done_by: actor, done_at: at };
  return state === "in_progress" ? { ...step, started_by: actor, started_at: at } : step;
}

/** How a step's state reads to an app. */
const mark = (s: Step) => ({ todo: "[ ]", in_progress: "[~]", done: "[x]" })[stepState(s)];

export interface Blocker { n: number; text: string; by: string; at: string }
export interface Decision { text: string; by: string; at: string }

export interface Project {
  id: string;
  title: string;
  goal: string | null;
  status: "active" | "closing" | "closed" | "staged";
  steps: Step[];
  next_step: string | null;
  blockers: Blocker[];
  decisions: Decision[];
  last_step_n: number;
  last_blocker_n: number;
  version: number;
  opened_by: string;
  closed_by: string | null;
  outcome_memory_id: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  /** While closing: when the close was claimed, and the outcome and cues it saves. */
  closing_at: string | null;
  closing_outcome: string | null;
  closing_cues: string[] | null;
}

export interface LogEntry {
  id: string;
  project_id: string;
  actor: string;
  kind: "opened" | UpdateKind;
  text: string | null;
  n: number | null;
  status: "applied" | "staged";
  created_at: string;
  applied_at: string | null;
}

/** `expect` is what the owner saw on the step: its text for an edit or a
 *  delete, its state (STEP_STATES) for a change of state. If another tab or
 *  app changed that since, nothing changes and the answer is 409. */
export interface ProjectChange { kind: UpdateKind; text?: unknown; n?: unknown; expect?: unknown }

export interface ProjectListing {
  active: Project[];
  active_total: number;
  active_more: boolean;
  /** Most recently closed, newest first. */
  closed: Project[];
  closed_more: boolean;
  /** Opened by an app while review is on, waiting for the owner. */
  staged: number;
}

export interface ProjectBoard {
  project: Project;
  /** The newest log entries, oldest first. */
  log: LogEntry[];
  /** How many older applied entries were left out. */
  log_earlier: number;
  /** Changes from apps waiting for the owner's review. */
  pending: number;
}

/** entry is null when the change left the board as it was (a step already in
 *  that state): nothing is logged or staged then. `same` is that step. */
export interface UpdateResult { project: Project; entry: LogEntry | null; staged: boolean; same?: Step }

export interface CloseReceipt {
  project: Project;
  memory_id: string | null;
  already_closed: boolean;
}

export interface ProjectOptions {
  /** Most active (and waiting) projects one account may hold; 0 = no cap. */
  maxActive: number;
}

export const PROJECT_COLUMNS = "id, title, goal, status, steps, next_step, blockers, decisions, last_step_n, last_blocker_n, version, opened_by, closed_by, outcome_memory_id, created_at, updated_at, closed_at, closing_at, closing_outcome, closing_cues";
const LOG_COLUMNS = "id, project_id, actor, kind, text, n, status, created_at, applied_at";

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

/** One line of text, whitespace collapsed, between 1 and max characters. */
export function cleanLine(v: unknown, what: string, max: number): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!s) throw new BrainError(`${what} is required`);
  if (s.length > max) throw new BrainError(`${what} is at most ${max} characters`);
  return s;
}

/** Longer text: line breaks kept, trimmed, between 1 and max characters. */
export function cleanText(v: unknown, what: string, max: number): string {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").trim();
  if (!s) throw new BrainError(`${what} is required`);
  if (s.length > max) throw new BrainError(`${what} is at most ${max} characters`);
  return s;
}

function cleanNumber(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (!Number.isInteger(n) || n < 1) throw new BrainError(`${what} must be a whole number from the board, such as 2`);
  return n;
}

/** Check one change and put it in the shape the log stores. */
export function parseChange(c: ProjectChange): { kind: UpdateKind; text: string | null; n: number | null; expect?: string } {
  const L = PROJECT_LIMITS;
  if (c.expect !== undefined && c.expect !== null && (c.kind === "delete_step" || c.kind === "edit_step")) {
    if (typeof c.expect !== "string") throw new BrainError("expect must be the step's text as you saw it");
    const base = parseChange({ kind: c.kind, text: c.text, n: c.n });
    return { ...base, expect: c.expect };
  }
  if (c.expect !== undefined && c.expect !== null && isStateKind(c.kind)) {
    if (!(STEP_STATES as readonly unknown[]).includes(c.expect)) throw new BrainError(`expect must be the step's state as you saw it: ${STEP_STATES.join(", ")}`);
    return { ...parseChange({ kind: c.kind, n: c.n }), expect: c.expect as StepState };
  }
  switch (c.kind) {
    case "note": return { kind: c.kind, text: cleanText(c.text, "a note", L.note), n: null };
    case "add_step": return { kind: c.kind, text: cleanLine(c.text, "a step", L.step), n: null };
    case "next_step": return { kind: c.kind, text: cleanLine(c.text, "the next step", L.nextStep), n: null };
    case "add_blocker": return { kind: c.kind, text: cleanLine(c.text, "a blocker", L.blocker), n: null };
    case "decision": return { kind: c.kind, text: cleanText(c.text, "a decision", L.decision), n: null };
    case "step_in_progress": case "step_done": case "reopen_step":
      return { kind: c.kind, text: null, n: cleanNumber(c.n, "step") };
    case "clear_blocker": return { kind: c.kind, text: null, n: cleanNumber(c.n, "blocker") };
    case "delete_step": return { kind: c.kind, text: null, n: cleanNumber(c.n, "step") };
    case "edit_step": return { kind: c.kind, text: cleanLine(c.text, "a step", L.step), n: cleanNumber(c.n, "step") };
    case "rename": return { kind: c.kind, text: cleanLine(c.text, "a title", L.title), n: null };
    default:
      throw new BrainError(`change must be one of ${UPDATE_KINDS.join(", ")}`);
  }
}

/** Apply one change to a board. Returns the fields to save, or null when the
 *  change leaves the board as it is (a note, or a step already in that state). */
export function applyChange(p: Project, ch: { kind: UpdateKind; text: string | null; n: number | null; expect?: string }, actor: string, at: string):
  Partial<Pick<Project, "title" | "steps" | "next_step" | "blockers" | "decisions" | "last_step_n" | "last_blocker_n">> | null {
  const L = PROJECT_LIMITS;
  switch (ch.kind) {
    case "note": return null;
    case "add_step": {
      if (p.steps.length >= L.steps || p.last_step_n >= L.steps)
        throw new BrainError(`a board holds at most ${L.steps} steps; close this project and open a new one for what is left`, 403);
      const n = p.last_step_n + 1;
      return { steps: [...p.steps, { n, text: ch.text!, done: false, done_by: null, done_at: null }], last_step_n: n };
    }
    case "step_in_progress": case "step_done": case "reopen_step": {
      const step = p.steps.find(s => s.n === ch.n);
      if (!step) throw new BrainError(`there is no step ${ch.n} on this board`, 404);
      const want = KIND_STATE[ch.kind], now = stepState(step);
      if (now === want) return null;
      if (ch.expect !== undefined && ch.expect !== now) throw staleStep(ch.n!);
      return { steps: p.steps.map(s => s.n === ch.n ? withState(s, want, actor, at) : s) };
    }
    case "next_step": return { next_step: ch.text! };
    case "add_blocker": {
      if (p.blockers.length >= L.blockers)
        throw new BrainError(`a board holds at most ${L.blockers} blockers at once; clear one first`, 403);
      const n = p.last_blocker_n + 1;
      return { blockers: [...p.blockers, { n, text: ch.text!, by: actor, at }], last_blocker_n: n };
    }
    case "clear_blocker": {
      if (!p.blockers.some(b => b.n === ch.n)) throw new BrainError(`there is no blocker ${ch.n} on this board`, 404);
      return { blockers: p.blockers.filter(b => b.n !== ch.n) };
    }
    case "decision": {
      if (p.decisions.length >= L.decisions)
        throw new BrainError(`a board holds at most ${L.decisions} decisions; close this project and open a new one`, 403);
      return { decisions: [...p.decisions, { text: ch.text!, by: actor, at }] };
    }
    case "edit_step": {
      const step = p.steps.find(s => s.n === ch.n);
      if (!step) throw new BrainError(`there is no step ${ch.n} on this board`, 404);
      if (step.text === ch.text) return null;
      if (ch.expect !== undefined && step.text !== ch.expect) throw staleStep(ch.n!);
      return { steps: p.steps.map(s => s.n === ch.n ? { ...s, text: ch.text! } : s) };
    }
    case "delete_step": {
      // The number is not given out again, so the log still points at the
      // step that was deleted and not at a new one.
      const step = p.steps.find(s => s.n === ch.n);
      if (!step) throw new BrainError(`there is no step ${ch.n} on this board`, 404);
      if (ch.expect !== undefined && step.text !== ch.expect) throw staleStep(ch.n!);
      return { steps: p.steps.filter(s => s.n !== ch.n) };
    }
    case "rename": return p.title === ch.text ? null : { title: ch.text! };
  }
}

function unchanged(p: Project, n: number | null): UpdateResult {
  return { project: p, entry: null, staged: false, same: p.steps.find(s => s.n === n) };
}

function staleStep(n: number) {
  return new BrainError(`step ${n} was changed somewhere else since you saw it; nothing was changed. Reload the page and look at it again first.`, 409);
}

/** The step an app is on: the first one in progress, or else the first to do. */
export function currentStep(p: Project): Step | null {
  return p.steps.find(s => stepState(s) === "in_progress") ?? p.steps.find(s => !s.done) ?? null;
}

/** project_apply refused a waiting change because a change of the same step
 *  that was sent after it is on the board already: which step, and of which
 *  project. Null for any other error. */
export function overtaken(error: { code?: string; message: string; details?: string | null } | null): { step: string; title: string } | null {
  const m = error?.code === "PT409" ? /^(step \d+) was changed again after this was sent$/.exec(error.message) : null;
  return m && { step: m[1], title: error!.details ?? "" };
}

export class Projects {
  constructor(
    private db: SupabaseClient,
    readonly ownerId: string,
    private brain: Pick<Brain, "settings" | "write">,
    private opts: ProjectOptions,
  ) {}

  private async assertNotPaused(what: string) {
    if ((await this.brain.settings()).paused)
      throw new BrainError(`memory is paused by its owner, so ${what}. They can resume it in the web app.`, 423);
  }

  async get(id: string): Promise<Project | null> {
    if (!isUuid(String(id))) return null;
    const { data, error } = await this.db.from("projects").select(PROJECT_COLUMNS)
      .eq("owner_id", this.ownerId).eq("id", id).maybeSingle();
    fail("read project", error);
    return (data as Project | null) ?? null;
  }

  /** A project an app or the owner may work on: it exists, belongs to this
   *  account and is active. */
  private async active(id: string): Promise<Project> {
    const p = await this.get(id);
    if (!p) throw new BrainError("no project with that id", 404);
    if (p.status === "staged") throw new BrainError("that project waits for the owner's review; it isn't on the board yet", 409);
    if (p.status === "closed") throw new BrainError("that project is closed; its board was cleared when it closed", 409);
    if (p.status === "closing") throw new BrainError("that project is being closed; its board can't change now", 409);
    return p;
  }

  private async log(projectId: string, actor: string, kind: LogEntry["kind"], text: string | null, n: number | null, staged: boolean): Promise<LogEntry> {
    const now = new Date().toISOString();
    const { data, error } = await this.db.from("project_log").insert({
      project_id: projectId, owner_id: this.ownerId, actor: actor.slice(0, 64) || "unknown", kind, text, n,
      status: staged ? "staged" : "applied", applied_at: staged ? null : now,
    }).select(LOG_COLUMNS).single();
    fail("write project log", error);
    return data as LogEntry;
  }

  private async logCount(projectId: string): Promise<number> {
    const { count, error } = await this.db.from("project_log").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("project_id", projectId);
    fail("count project log", error);
    return count ?? 0;
  }

  /** Open a project. From an AI app while the owner has review on, it waits as
   *  staged and is not on the board until the owner approves it. */
  async open(actor: string, input: { title: unknown; goal: unknown }, opts: { fromApp?: boolean } = {}): Promise<Project> {
    const settings = await this.brain.settings();
    if (settings.paused)
      throw new BrainError("memory is paused by its owner, so no project was opened. They can resume it in the web app.", 423);
    const title = cleanLine(input.title, "a title", PROJECT_LIMITS.title);
    const goal = cleanText(input.goal, "a goal", PROJECT_LIMITS.goal);
    if (this.opts.maxActive) {
      const { count, error } = await this.db.from("projects").select("id", { count: "exact", head: true })
        .eq("owner_id", this.ownerId).in("status", ["active", "closing", "staged"]);
      fail("count projects", error);
      if ((count ?? 0) >= this.opts.maxActive)
        throw new BrainError(`this brain holds at most ${this.opts.maxActive} active projects; close one first`, 403);
    }
    const status = opts.fromApp && settings.review_writes ? "staged" : "active";
    // Counted and inserted under a per-account lock, so parallel opens can't
    // all pass the count and overshoot the cap.
    const { data: id, error } = await this.db.rpc("project_open_capped", {
      p_owner: this.ownerId, p_max: this.opts.maxActive ?? 0, p_title: title, p_goal: goal,
      p_status: status, p_opened_by: actor.slice(0, 64) || "unknown",
    });
    fail("open project", error);
    if (!id) throw new BrainError(`this brain holds at most ${this.opts.maxActive} active projects; close one first`, 403);
    const { data, error: readErr } = await this.db.from("projects").select(PROJECT_COLUMNS)
      .eq("owner_id", this.ownerId).eq("id", id as string).single();
    fail("read project", readErr);
    try { await this.log(data!.id, actor, "opened", title, null, false); }
    catch (err) {
      // A board with no "opened" entry would break its log: take it back.
      await this.db.from("projects").delete().eq("owner_id", this.ownerId).eq("id", data!.id);
      throw err;
    }
    return data as Project;
  }

  /** Active projects first (most recently changed), then the most recently
   *  closed. Both parts are bounded and say when there is more. */
  async list(opts: { activeLimit?: number; closedLimit?: number } = {}): Promise<ProjectListing> {
    const activeLimit = Math.min(Math.max(opts.activeLimit ?? 50, 1), 200);
    const closedLimit = Math.min(Math.max(opts.closedLimit ?? 10, 0), 50);
    const { data: active, error: aErr, count } = await this.db.from("projects")
      .select(PROJECT_COLUMNS, { count: "exact" }).eq("owner_id", this.ownerId).in("status", ["active", "closing"])
      .order("updated_at", { ascending: false }).order("id").limit(activeLimit);
    fail("list projects", aErr);
    let closed: Project[] = [];
    if (closedLimit) {
      const { data, error } = await this.db.from("projects").select(PROJECT_COLUMNS)
        .eq("owner_id", this.ownerId).eq("status", "closed")
        .order("closed_at", { ascending: false }).order("id").limit(closedLimit + 1);
      fail("list closed projects", error);
      closed = (data ?? []) as Project[];
    }
    return {
      active: (active ?? []) as Project[], active_total: count ?? 0, active_more: (count ?? 0) > (active ?? []).length,
      closed: closed.slice(0, closedLimit), closed_more: closed.length > closedLimit,
      staged: await this.stagedProjectCount(),
    };
  }

  /** One board: the snapshot first, then its newest log entries. */
  async read(id: string, opts: { logLimit?: number; includeStaged?: boolean } = {}): Promise<ProjectBoard> {
    const project = await this.get(id);
    // A project waiting for review is not on the board yet, for apps.
    if (!project || (project.status === "staged" && !opts.includeStaged)) throw new BrainError("no project with that id", 404);
    const limit = Math.min(Math.max(opts.logLimit ?? PROJECT_LIMITS.logShown, 1), 200);
    const { data, error, count } = await this.db.from("project_log").select(LOG_COLUMNS, { count: "exact" })
      .eq("owner_id", this.ownerId).eq("project_id", id).eq("status", "applied")
      .order("applied_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
    fail("read project log", error);
    const log = ((data ?? []) as LogEntry[]).reverse();
    const { count: pending, error: pErr } = await this.db.from("project_log").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("project_id", id).eq("status", "staged");
    fail("count pending changes", pErr);
    return { project, log, log_earlier: Math.max(0, (count ?? 0) - log.length), pending: pending ?? 0 };
  }

  /** Save fields on the board, but only if nobody changed it since it was
   *  read. Returns null when somebody did, so the caller reads it again. */
  /** Apply one change to an active board and log it, in one transaction.
   *  Two apps changing the same board at once both land: a change made
   *  against an old copy of the board is worked out again on the new one.
   *  `waiting` is the staged change the owner approved, if it is one: it is marked
   *  applied in the same transaction, so it can never be applied twice.
   *  entry is null when another change had already set the step to that state. */
  private async applyNow(id: string, actor: string, ch: ReturnType<typeof parseChange>, waiting?: LogEntry): Promise<UpdateResult> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const p = await this.active(id);
      const changed = applyChange(p, ch, actor, new Date().toISOString());
      if (!changed && !waiting && isStateKind(ch.kind)) return unchanged(p, ch.n);
      // A note, and a waiting change the board already shows, still count as
      // an update. The log says of the second only that it was asked.
      const fields = changed ?? {};
      const { data, error } = await this.db.rpc("project_apply", {
        p_owner: this.ownerId, p_id: id, p_version: p.version, p_fields: fields,
        p_actor: actor.slice(0, 64) || "unknown", p_kind: ch.kind, p_text: ch.text, p_n: ch.n, p_log_id: waiting?.id ?? null,
      });
      if (error && /no change waiting/.test(error.message)) throw new BrainError("no change waiting for review with that id", 404);
      const newer = overtaken(error);
      if (newer) throw new BrainError(`${newer.step} was changed again after this was sent`, 409);
      fail("update project", error);
      if (data) {
        const project = await this.get(id);
        if (!project) throw new BrainError("no project with that id", 404);
        return { project, entry: data as LogEntry, staged: false };
      }
    }
    throw new BrainError("the board kept changing while saving; try again", 409);
  }

  /** Does the newest change waiting for this step ask for another state than
   *  this one? Then this one takes it back, even if the board is already there. */
  private async takesBack(id: string, ch: { kind: UpdateKind; n: number | null }): Promise<boolean> {
    const { data, error } = await this.db.from("project_log").select("kind").eq("owner_id", this.ownerId).eq("project_id", id)
      .eq("status", "staged").eq("n", ch.n!).in("kind", STATE_KINDS).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1);
    fail("read waiting changes", error);
    return !!data!.length && data![0].kind !== ch.kind;
  }

  /** One change per call: a note, a step, a step's state, the next step, a
   *  blocker added or cleared, or a decision. From an AI app while review is
   *  on, the change waits for the owner and the board stays as it is. */
  async update(actor: string, id: string, change: ProjectChange, opts: { fromApp?: boolean } = {}): Promise<UpdateResult> {
    await this.assertNotPaused("the board was not changed");
    if (opts.fromApp && (OWNER_KINDS as readonly string[]).includes(String(change.kind)))
      throw new BrainError(`change must be one of ${UPDATE_KINDS.join(", ")}; only the owner can rename a project or edit or delete a step, in the web app`);
    const ch = parseChange(change);
    // A page from before there was an "in progress" says nothing of what it
    // showed. Its tick showed done or not done, and only a ticked step can be
    // unticked: a step in progress is not what it saw.
    if (!opts.fromApp && ch.kind === "reopen_step") ch.expect ??= "done";
    const settings = await this.brain.settings();
    const p = await this.active(id);
    if ((await this.logCount(id)) >= PROJECT_LIMITS.logEntries)
      throw new BrainError(`this project's log is full (${PROJECT_LIMITS.logEntries} entries); close it and open a new one`, 403);
    // Setting a step to the state it is in is harmless: nothing changes,
    // nothing is logged. But with a change waiting that the app now takes
    // back, this one waits after it.
    const review = !!opts.fromApp && settings.review_writes;
    if (isStateKind(ch.kind) && p.steps.some(st => st.n === ch.n && stepState(st) === KIND_STATE[ch.kind as StateKind])
      && !(review && await this.takesBack(id, ch))) return unchanged(p, ch.n);
    // The owner's fixes that change nothing (saving the same words) aren't
    // logged either.
    if ((OWNER_KINDS as readonly string[]).includes(ch.kind) && applyChange(p, ch, actor, new Date().toISOString()) === null)
      return { project: p, entry: null, staged: false };
    if (review) {
      // Check it against the board now, so a change that can't apply is refused
      // at once instead of waiting for review.
      applyChange(p, ch, actor, new Date().toISOString());
      const entry = await this.log(id, actor, ch.kind, ch.text, ch.n, true);
      return { project: p, entry, staged: true };
    }
    return this.applyNow(id, actor, ch);
  }

  /** Close a project with an outcome. Saves ONE summary memory with the given
   *  cues (with numbered parts after it only when the board holds more than
   *  one memory's body), then clears the board and its log. Closing again changes nothing.
   *  An app can't close a project while the owner has review on: the owner
   *  closes it from the web app. */
  async close(actor: string, id: string, input: { outcome: unknown; cues: unknown }, opts: { fromApp?: boolean } = {}): Promise<CloseReceipt> {
    const settings = await this.brain.settings();
    if (settings.paused)
      throw new BrainError("memory is paused by its owner, so the project was not closed. They can resume it in the web app.", 423);
    const current = await this.get(id);
    if (!current || current.status === "staged") throw new BrainError("no project with that id", 404);
    if (current.status === "closed") return this.alreadyClosed(current);
    if (opts.fromApp && settings.review_writes) throw reviewRefusesProjectClose();

    let board: Project;
    if (current.status === "closing") {
      // A close is under way. If it was cut short, finish it with the outcome
      // and cues it was started with, so it saves the same one memory.
      const since = Date.now() - Date.parse(current.closing_at ?? "");
      if (!(since >= CLOSE_RESUME_AFTER_MS))
        throw new BrainError("that project is being closed right now; try again in a minute", 409);
      const { data, error } = await this.db.from("projects").update({ closing_at: new Date().toISOString() })
        .eq("owner_id", this.ownerId).eq("id", id).eq("status", "closing").eq("closing_at", current.closing_at!)
        .select(PROJECT_COLUMNS);
      fail("resume project close", error);
      if (!data?.length) return this.afterLostClaim(id);
      board = data[0] as Project;
    } else {
      const outcome = cleanText(input.outcome, "an outcome", PROJECT_LIMITS.outcome);
      const cues = Array.isArray(input.cues) ? input.cues.map(c => String(c ?? "").trim()).filter(Boolean) : [];
      if (!cues.length) throw new BrainError("give at least one cue for the closing summary (2 to 6 work best)");
      if (cues.length > 12) throw new BrainError("give at most 12 cues");
      // Claim the close first, so two apps closing at once save one memory.
      const { data, error } = await this.db.from("projects").update({
        status: "closing", closing_at: new Date().toISOString(), closing_outcome: outcome, closing_cues: cues,
        closed_by: actor.slice(0, 64) || "unknown", version: current.version + 1,
      }).eq("owner_id", this.ownerId).eq("id", id).eq("status", "active").select(PROJECT_COLUMNS);
      fail("close project", error);
      if (!data?.length) return this.afterLostClaim(id);
      board = data[0] as Project;
    }

    const outcome = board.closing_outcome ?? "";
    let memoryId: string;
    // Summary parts this close saved itself: if it fails, they come out again.
    let made: string[] = [];
    try {
      // A board can hold more than one memory's body, so the summary may take
      // several memories; the first is the outcome, and says where the rest are.
      // The same board and outcome always make the same memories, so a close
      // finished again after a crash finds the ones it already saved. Saved
      // as distinct: another project with a similar name and outcome keeps its own.
      const bodies = closingBodies(board, outcome);
      const memory = (summary: string, body: string) => ({
        summary: summary.slice(0, 500), body, type: "episodic" as const, cues: board.closing_cues ?? [], salience: 0.7,
      });
      // The later parts are saved first, so the first part can name each one
      // by the summary and id it was actually saved with.
      const rest = bodies.length > 1 ? await this.brain.write(board.closed_by ?? actor,
        bodies.slice(1).map((body, i) => memory(closingPartSummary(board.title, i + 2, bodies.length), body)),
        { fromApp: opts.fromApp, distinct: true, refuseIfStaged: opts.fromApp }) : [];
      // Parts already here from an earlier attempt of this same close stay
      // for the next one; only the ones this attempt made would come out.
      made = rest.filter(r => !r.merged).map(r => r.id);
      const first = closingBodies(board, outcome, rest.map(r => ({ id: r.id, summary: r.summary })))[0];
      const [saved] = await this.brain.write(board.closed_by ?? actor,
        [memory(`Project "${board.title}" closed: ${outcome.split("\n")[0]}`, first)], { fromApp: opts.fromApp, distinct: true, refuseIfStaged: opts.fromApp });
      memoryId = saved.id;
    } catch (err) {
      // The summary could not be saved (the brain may be full, or Review came
      // on while it was saving): the later parts this close made would
      // describe a close that never happened, so they come out again, and the
      // board is put back as it was. Both happen in one transaction, and only
      // while this close still holds its claim: if its claim lapsed and
      // another close took it over (reusing those parts, and perhaps
      // finishing), nothing is deleted, and that close answers for the project.
      const { data: gaveBack, error: backErr } = await this.db.rpc("project_abandon_close", {
        p_owner: this.ownerId, p_id: id, p_closing_at: board.closing_at, p_parts: made,
      });
      if (backErr) console.error(`give back project close: ${backErr.message}`);
      if (gaveBack === "lost") return this.afterLostClaim(id);
      // Review came on while the summary was saving: nothing of this close
      // stays, and the board and its log are as they were.
      throw err instanceof ReviewCameOn ? reviewRefusesProjectClose() : err;
    }

    // Record the memory, clear the board and delete the log, all at once.
    const { data: finished, error } = await this.db.rpc("project_finish_close", { p_owner: this.ownerId, p_id: id, p_memory: memoryId });
    fail("finish closing project", error);
    const after = await this.get(id);
    if (!finished) {
      if (after?.status === "closed") return this.alreadyClosed(after);
      throw new BrainError("that project changed while closing it; try again", 409);
    }
    return { project: after!, memory_id: memoryId, already_closed: false };
  }

  /** Someone else claimed or finished the close between our read and our claim. */
  private async afterLostClaim(id: string): Promise<CloseReceipt> {
    const now = await this.get(id);
    if (now?.status === "closed") return this.alreadyClosed(now);
    if (now?.status === "closing") throw new BrainError("that project is being closed right now; try again in a minute", 409);
    throw new BrainError("that project changed while closing it; try again", 409);
  }

  /** Closing again changes nothing, except that any log left behind is cleared. */
  private async alreadyClosed(p: Project): Promise<CloseReceipt> {
    const { error } = await this.db.from("project_log").delete().eq("owner_id", this.ownerId).eq("project_id", p.id);
    fail("clear project log", error);
    return { project: p, memory_id: p.outcome_memory_id, already_closed: true };
  }

  // ---------------------------------------------------- review (web app only)
  /** Projects apps opened and changes apps sent while review is on. */
  async staged(): Promise<{ projects: Project[]; changes: (LogEntry & { project_title: string })[] }> {
    const { data: projects, error } = await this.db.from("projects").select(PROJECT_COLUMNS)
      .eq("owner_id", this.ownerId).eq("status", "staged").order("created_at", { ascending: true }).order("id").limit(200);
    fail("list staged projects", error);
    const { data: changes, error: cErr } = await this.db.from("project_log").select(`${LOG_COLUMNS}, projects(title)`)
      .eq("owner_id", this.ownerId).eq("status", "staged").order("created_at", { ascending: true }).order("id").limit(200);
    fail("list staged project changes", cErr);
    return {
      projects: (projects ?? []) as Project[],
      changes: (changes ?? []).map((c: any) => {
        const { projects: parent, ...entry } = c;
        return { ...(entry as LogEntry), project_title: (Array.isArray(parent) ? parent[0]?.title : parent?.title) ?? "" };
      }),
    };
  }

  private async stagedProjectCount(): Promise<number> {
    const { count, error } = await this.db.from("projects").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "staged");
    fail("count staged projects", error);
    return count ?? 0;
  }

  /** Projects and changes waiting for the owner's review. */
  async stagedCount(): Promise<number> {
    const { count, error } = await this.db.from("project_log").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).eq("status", "staged");
    fail("count staged project changes", error);
    return (await this.stagedProjectCount()) + (count ?? 0);
  }

  async activeCount(): Promise<number> {
    const { count, error } = await this.db.from("projects").select("id", { count: "exact", head: true })
      .eq("owner_id", this.ownerId).in("status", ["active", "closing"]);
    fail("count active projects", error);
    return count ?? 0;
  }

  /** The owner puts a project an app opened on the board. */
  async approveProject(id: string): Promise<Project> {
    if (!isUuid(String(id))) throw new BrainError("no project waiting for review with that id", 404);
    await this.assertNotPaused("the project was not approved");
    const { data, error } = await this.db.from("projects").update({ status: "active" })
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select(PROJECT_COLUMNS);
    fail("approve project", error);
    if (!data?.length) throw new BrainError("no project waiting for review with that id", 404);
    return data[0] as Project;
  }

  /** The owner turns down a project an app opened. It was never on the board, so it is deleted. */
  async rejectProject(id: string): Promise<boolean> {
    if (!isUuid(String(id))) return false;
    const { data, error } = await this.db.from("projects").delete()
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "staged").select("id");
    fail("reject project", error);
    return !!data?.length;
  }

  private async stagedChange(logId: string): Promise<LogEntry> {
    if (!isUuid(String(logId))) throw new BrainError("no change waiting for review with that id", 404);
    const { data, error } = await this.db.from("project_log").select(LOG_COLUMNS)
      .eq("owner_id", this.ownerId).eq("id", logId).eq("status", "staged").maybeSingle();
    fail("read staged change", error);
    if (!data) throw new BrainError("no change waiting for review with that id", 404);
    return data as LogEntry;
  }

  /** The owner lets a change an app sent onto the board. It is applied to the
   *  board as it is now; if it no longer fits (its blocker was cleared, say,
   *  or a change of the same step sent after it is on already), it is refused and
   *  stays waiting so the owner can turn it down. */
  async approveChange(logId: string): Promise<UpdateResult> {
    const entry = await this.stagedChange(logId);
    await this.assertNotPaused("the board was not changed");
    const ch = { kind: entry.kind as UpdateKind, text: entry.text, n: entry.n };
    try {
      return await this.applyNow(entry.project_id, entry.actor, ch, entry);
    } catch (err) {
      if (err instanceof BrainError && err.status !== 423 && err.status !== 404)
        throw new BrainError(`this change no longer fits the board (${err.message}); turn it down instead`, 409);
      throw err;
    }
  }

  async rejectChange(logId: string): Promise<boolean> {
    if (!isUuid(String(logId))) return false;
    const { data, error } = await this.db.from("project_log").delete()
      .eq("owner_id", this.ownerId).eq("id", logId).eq("status", "staged").select("id");
    fail("reject change", error);
    return !!data?.length;
  }

  // ------------------------------------------------------------ formatting
  // Everything on a board was written by apps (or by the owner, who can be
  // fooled into pasting). So single-line fields go through safeLine, the ones
  // that may hold lines (goal, decisions, notes) are quoted "| ", and what an
  // app reads back is inside the project fence: approved text can't forge a
  // "standing rules" block or any other line of the server's own output.
  static stateLine(p: Project): string {
    const cur = currentStep(p);
    const parts = [
      `next: ${p.next_step ? safeLine(p.next_step) : "(not set)"}`,
      cur ? `on step ${cur.n}: ${safeLine(cur.text)}` : p.steps.length ? "all steps done" : "no steps yet",
    ];
    if (p.blockers.length) parts.push(`${p.blockers.length} blocker${p.blockers.length === 1 ? "" : "s"}`);
    return parts.join(" | ");
  }

  static formatListing(l: ProjectListing): string {
    const lines: string[] = [];
    if (l.active.length) {
      lines.push(`active projects (${l.active_total}):`);
      lines.push(...PROJECT_FENCE.wrap(l.active.map(p => `- [${p.id}] ${safeLine(p.title)} | ${Projects.stateLine(p)}`)));
      if (l.active_more) lines.push(`(${l.active_total - l.active.length} more active; see them all in the web app)`);
    } else lines.push("no active projects");
    if (l.closed.length) {
      lines.push("recently closed:");
      lines.push(...PROJECT_FENCE.wrap(l.closed.map(p => `- [${p.id}] ${safeLine(p.title)}, closed ${p.closed_at} by ${safeLine(p.closed_by)}` +
        (p.outcome_memory_id ? `; outcome saved as memory [${p.outcome_memory_id}]` : ""))));
      if (l.closed_more) lines.push("(more closed projects in the web app)");
    }
    if (l.staged) lines.push(`${l.staged} project${l.staged === 1 ? "" : "s"} opened by apps wait${l.staged === 1 ? "s" : ""} for the owner's review in the web app`);
    return lines.join("\n");
  }

  static formatBoard(b: ProjectBoard): string {
    const p = b.project;
    if (p.status === "closed")
      return [`project [${p.id}] ${safeLine(p.title)} | closed ${p.closed_at} by ${safeLine(p.closed_by)}`,
        "Its board and log were cleared when it closed." +
        (p.outcome_memory_id ? ` The outcome is saved as memory ${p.outcome_memory_id}; read it with brain_recall.` : "")].join("\n");
    const head = `project [${p.id}] ${safeLine(p.title)} | ${p.status} | opened by ${safeLine(p.opened_by)} at ${p.created_at} | updated ${p.updated_at}`;
    const lines: string[] = [];
    if (p.goal) lines.push("goal:", ...quoteBody(p.goal)); else lines.push("goal: (not set)");
    lines.push(`next step: ${p.next_step ? safeLine(p.next_step) : "(not set)"}`);
    if (p.steps.length) {
      lines.push(`steps (${p.steps.filter(s => s.done).length} of ${p.steps.length} done):`);
      for (const s of p.steps) lines.push(`${s.n}. ${mark(s)} ${safeLine(s.text)}${stateNote(s)}`);
    } else lines.push("steps: none yet");
    if (p.blockers.length) {
      lines.push("blockers:");
      for (const bl of p.blockers) lines.push(`b${bl.n}. ${safeLine(bl.text)} (${safeLine(bl.by)})`);
    } else lines.push("blockers: none");
    if (p.decisions.length) {
      lines.push("decisions:");
      for (const d of p.decisions) lines.push(`- (${safeLine(d.by)}, ${d.at}):`, ...quoteBody(d.text));
    }
    lines.push("");
    lines.push(`log (newest last${b.log_earlier ? `; ${b.log_earlier} earlier entr${b.log_earlier === 1 ? "y" : "ies"} not shown` : ""}):`);
    for (const e of b.log) {
      if ((e.kind === "note" && !e.n) || e.kind === "decision") lines.push(`- ${e.applied_at} ${safeLine(e.actor)}: ${e.kind}:`, ...quoteBody(e.text));
      else lines.push(`- ${e.applied_at} ${safeLine(e.actor)}: ${describeEntry(e)}`);
    }
    const out = [head, ...PROJECT_FENCE.wrap(lines)];
    if (b.pending) out.push(`${b.pending} change${b.pending === 1 ? "" : "s"} from apps wait${b.pending === 1 ? "s" : ""} for the owner's review`);
    return out.join("\n");
  }

  static formatOpened(p: Project): string {
    return p.status === "staged"
      ? `staged for review [${p.id}] ${safeLine(p.title)}\nThe owner reviews what apps add: this project waits in the web app and is not on the board until they approve it.`
      : `opened project [${p.id}] ${safeLine(p.title)}\nAdd steps and set the next step with brain_project_update.`;
  }

  static formatUpdate(r: UpdateResult): string {
    if (!r.entry) return `nothing changed on [${r.project.id}] ${safeLine(r.project.title)}: that step is already ${r.same ? sameState(r.same) : "done"}\n${Projects.stateLine(r.project)}`;
    if (r.staged)
      return `staged for review: ${describeEntry(r.entry)}\nThe owner reviews what apps change: the board stays as it is until they approve it in the web app.`;
    return `updated [${r.project.id}] ${safeLine(r.project.title)}: ${describeEntry(r.entry)}\n${Projects.stateLine(r.project)}`;
  }

  static formatClose(r: CloseReceipt): string {
    const saved = r.memory_id ? ` Outcome saved as memory [${r.memory_id}].` : "";
    return r.already_closed
      ? `already closed [${r.project.id}] ${safeLine(r.project.title)}: closed ${r.project.closed_at} by ${safeLine(r.project.closed_by)}; nothing changed.${saved}`
      : `closed [${r.project.id}] ${safeLine(r.project.title)}.${saved} The board and its log were cleared.`;
  }
}

/** After a step's text on the board an app reads: who set its state. */
function stateNote(s: Step): string {
  if (stepState(s) === "todo") return "";
  return s.done ? ` (done by ${safeLine(s.done_by)})` : ` (in progress, ${safeLine(s.started_by)} since ${s.started_at})`;
}

/** For the receipt of a change that changed nothing. An app that wanted to
 *  start a step learns here that another one already has. */
function sameState(s: Step): string {
  const state = stepState(s);
  return state === "done" ? "done" : state === "todo" ? "to do" : `in progress, marked by ${safeLine(s.started_by)} at ${s.started_at}`;
}

/** Why an app can't close a project while the owner has review on. */
function reviewRefusesProjectClose() {
  return new BrainError("the owner has review on, so apps can't close projects: the closing summary would be a memory they haven't approved. " +
    "Tell the user the project is ready to close; they close it in the web app with the outcome.", 409);
}

/** One line on a change, for receipts and the log; its text is one safe line. */
export function describeEntry(e: Pick<LogEntry, "kind" | "text" | "n">): string {
  const text = safeLine(e.text);
  switch (e.kind) {
    case "opened": return `opened "${text}"`;
    // The one note that names a step is the log's own: an approved change that
    // found the step in that state already (project_apply).
    case "note": return e.n ? text : `note: ${text}`;
    case "add_step": return `added step: ${text}`;
    case "step_in_progress": return `marked step ${e.n} in progress`;
    case "step_done": return `marked step ${e.n} done`;
    case "next_step": return `next step: ${text}`;
    case "add_blocker": return `blocker: ${text}`;
    case "clear_blocker": return `cleared blocker b${e.n}`;
    case "decision": return `decision: ${text}`;
    case "reopen_step": return `put step ${e.n} back to to do`;
    case "edit_step": return `changed step ${e.n} to: ${text}`;
    case "delete_step": return `deleted step ${e.n}`;
    case "rename": return `renamed the project to "${text}"`;
  }
}

/** Most text one memory's body holds (the database checks it too). */
const BODY_MAX = 20000;

/** The closing summary's body: the outcome, then what the board held. A board
 *  can hold more than one body's worth, so this is the first part only when
 *  it all fits; closingBodies gives every part. */
export function closingBody(p: Project, outcome: string): string {
  return closingBodies(p, outcome)[0];
}

/** The summary line of each part after the first. */
export function closingPartSummary(title: string, part: number, of: number): string {
  return `Project "${title}" closed (part ${part} of ${of})`;
}

/** The closing summary as one or more bodies, each within one memory's limit.
 *  Nothing the board held is cut: what doesn't fit goes on in the next part,
 *  and the first part names the others. Each part ends with when the project
 *  was opened and by whom, so two projects never make the same part. */
export function closingBodies(p: Project, outcome: string, saved?: { id: string; summary: string }[]): string[] {
  const footer = `Opened by ${p.opened_by} at ${p.created_at}; closed by ${p.closed_by ?? ""}.`;
  const blocks: { head: string; items: string[] }[] = [
    { head: "", items: [`Outcome: ${outcome}`] },
    { head: "", items: [`Goal: ${p.goal ?? ""}`] },
  ];
  if (p.steps.length) blocks.push({ head: "Steps:", items: p.steps.map(s => `${s.n}. ${mark(s)} ${s.text}${stepState(s) === "in_progress" ? " (in progress)" : ""}`) });
  if (p.decisions.length) blocks.push({ head: "Decisions:", items: p.decisions.map(d => `- ${d.text} (${d.by})`) });
  if (p.blockers.length) blocks.push({ head: "Open blockers at close:", items: p.blockers.map(b => `- ${b.text}`) });

  // Room for the paragraphs of one part, leaving space for its footer and the
  // line that says which part it is. The first part names every other one, at
  // up to about 225 characters each (a title is at most 120), and a board full
  // of the longest decisions fills about 14, so it leaves more.
  const room = () => BODY_MAX - footer.length - (parts.length ? 500 : 4000);
  const parts: string[][] = [];
  let paras: string[] = [];
  let size = 0;
  let open: { head: string; lines: string[] } | null = null;
  const flush = () => {
    if (open) paras.push([open.head, ...open.lines].filter(Boolean).join("\n"));
    open = null;
  };
  const nextPart = () => { flush(); parts.push(paras); paras = []; size = 0; };
  for (const b of blocks) {
    b.items.forEach((item, i) => {
      if (open && size + item.length + 1 > room()) nextPart();
      if (!open) {
        const head = !b.head ? "" : i === 0 ? b.head : `${b.head.slice(0, -1)} (continued):`;
        const cost = 2 + (head ? head.length + 1 : 0);
        if (paras.length && size + cost + item.length > room()) nextPart();
        open = { head, lines: [] };
        size += cost;
      }
      open!.lines.push(item);
      size += item.length + 1;
    });
    flush();
  }
  nextPart();

  const n = parts.length;
  if (n === 1) return [[...parts[0], footer].join("\n\n")];
  // The other parts by the summaries and ids they were saved with: a part's
  // summary can get a number if an earlier project of the same name used it.
  const rest = saved?.length === n - 1
    ? saved.map(m => `"${m.summary}" (memory ${m.id})`).join(", ")
    : n === 2 ? `"${closingPartSummary(p.title, 2, 2)}"`
    : `"${closingPartSummary(p.title, 2, n)}" to "${closingPartSummary(p.title, n, n)}"`;
  return parts.map((paras, i) => (i === 0
    ? [...paras, `Continued in ${n - 1} more memor${n === 2 ? "y" : "ies"} saved with this one: ${rest}.`, footer]
    : [`Part ${i + 1} of ${n} of the closing summary of project "${p.title}".`, ...paras, footer]).join("\n\n"));
}
