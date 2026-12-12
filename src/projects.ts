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

/** Text limits, also enforced by the database. */
export const PROJECT_LIMITS = {
  title: 120,
  goal: 1000,
  step: 300,
  nextStep: 300,
  blocker: 300,
  decision: 500,
  note: 1000,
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

export const UPDATE_KINDS = ["note", "add_step", "step_done", "next_step", "add_blocker", "clear_blocker", "decision"] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];

export interface Step { n: number; text: string; done: boolean; done_by: string | null; done_at: string | null }
export interface Blocker { n: number; text: string; by: string; at: string }
export interface Decision { text: string; by: string; at: string }

export interface Project {
  id: string;
  title: string;
  goal: string | null;
  status: "active" | "closed" | "staged";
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

export interface ProjectChange { kind: UpdateKind; text?: unknown; n?: unknown }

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

/** entry is null when the change left the board as it was (a step already
 *  done): nothing is logged or staged then. */
export interface UpdateResult { project: Project; entry: LogEntry | null; staged: boolean }

export interface CloseReceipt {
  project: Project;
  memory_id: string | null;
  already_closed: boolean;
}

export interface ProjectOptions {
  /** Most active (and waiting) projects one account may hold; 0 = no cap. */
  maxActive: number;
}

export const PROJECT_COLUMNS = "id, title, goal, status, steps, next_step, blockers, decisions, last_step_n, last_blocker_n, version, opened_by, closed_by, outcome_memory_id, created_at, updated_at, closed_at";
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
export function parseChange(c: ProjectChange): { kind: UpdateKind; text: string | null; n: number | null } {
  const L = PROJECT_LIMITS;
  switch (c.kind) {
    case "note": return { kind: c.kind, text: cleanText(c.text, "a note", L.note), n: null };
    case "add_step": return { kind: c.kind, text: cleanLine(c.text, "a step", L.step), n: null };
    case "next_step": return { kind: c.kind, text: cleanLine(c.text, "the next step", L.nextStep), n: null };
    case "add_blocker": return { kind: c.kind, text: cleanLine(c.text, "a blocker", L.blocker), n: null };
    case "decision": return { kind: c.kind, text: cleanText(c.text, "a decision", L.decision), n: null };
    case "step_done": return { kind: c.kind, text: null, n: cleanNumber(c.n, "step") };
    case "clear_blocker": return { kind: c.kind, text: null, n: cleanNumber(c.n, "blocker") };
    default:
      throw new BrainError(`change must be one of ${UPDATE_KINDS.join(", ")}`);
  }
}

/** Apply one change to a board. Returns the fields to save, or null when the
 *  change leaves the board as it is (a note, or a step already done). */
export function applyChange(p: Project, ch: { kind: UpdateKind; text: string | null; n: number | null }, actor: string, at: string):
  Partial<Pick<Project, "steps" | "next_step" | "blockers" | "decisions" | "last_step_n" | "last_blocker_n">> | null {
  const L = PROJECT_LIMITS;
  switch (ch.kind) {
    case "note": return null;
    case "add_step": {
      if (p.steps.length >= L.steps || p.last_step_n >= L.steps)
        throw new BrainError(`a board holds at most ${L.steps} steps; close this project and open a new one for what is left`, 403);
      const n = p.last_step_n + 1;
      return { steps: [...p.steps, { n, text: ch.text!, done: false, done_by: null, done_at: null }], last_step_n: n };
    }
    case "step_done": {
      const step = p.steps.find(s => s.n === ch.n);
      if (!step) throw new BrainError(`there is no step ${ch.n} on this board`, 404);
      if (step.done) return null;
      return { steps: p.steps.map(s => s.n === ch.n ? { ...s, done: true, done_by: actor, done_at: at } : s) };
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
  }
}

/** The step an app is on: the first one not done. */
export function currentStep(p: Project): Step | null {
  return p.steps.find(s => !s.done) ?? null;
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
        .eq("owner_id", this.ownerId).in("status", ["active", "staged"]);
      fail("count projects", error);
      if ((count ?? 0) >= this.opts.maxActive)
        throw new BrainError(`this brain holds at most ${this.opts.maxActive} active projects; close one first`, 403);
    }
    const status = opts.fromApp && settings.review_writes ? "staged" : "active";
    const { data, error } = await this.db.from("projects")
      .insert({ owner_id: this.ownerId, title, goal, status, opened_by: actor.slice(0, 64) || "unknown" })
      .select(PROJECT_COLUMNS).single();
    fail("open project", error);
    await this.log(data!.id, actor, "opened", title, null, false);
    return data as Project;
  }

  /** Active projects first (most recently changed), then the most recently
   *  closed. Both parts are bounded and say when there is more. */
  async list(opts: { activeLimit?: number; closedLimit?: number } = {}): Promise<ProjectListing> {
    const activeLimit = Math.min(Math.max(opts.activeLimit ?? 50, 1), 200);
    const closedLimit = Math.min(Math.max(opts.closedLimit ?? 10, 0), 50);
    const { data: active, error: aErr, count } = await this.db.from("projects")
      .select(PROJECT_COLUMNS, { count: "exact" }).eq("owner_id", this.ownerId).eq("status", "active")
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
  private async saveBoard(p: Project, fields: Record<string, unknown>): Promise<Project | null> {
    const { data, error } = await this.db.from("projects").update({ ...fields, version: p.version + 1 })
      .eq("owner_id", this.ownerId).eq("id", p.id).eq("status", "active").eq("version", p.version).select(PROJECT_COLUMNS);
    fail("update project", error);
    return ((data ?? [])[0] as Project | undefined) ?? null;
  }

  /** Apply one change to an active board and log it. Two apps changing the
   *  same board at once both land: a change made against an old copy of the
   *  board is applied again to the new one. */
  private async applyNow(id: string, actor: string, ch: ReturnType<typeof parseChange>): Promise<Project> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const p = await this.active(id);
      const fields = applyChange(p, ch, actor, new Date().toISOString());
      // A note and a step that was already done still count as an update, so
      // the board shows it changed.
      const saved = await this.saveBoard(p, fields ?? {});
      if (saved) return saved;
    }
    throw new BrainError("the board kept changing while saving; try again", 409);
  }

  /** One change per call: a note, a step, a step done, the next step, a
   *  blocker added or cleared, or a decision. From an AI app while review is
   *  on, the change waits for the owner and the board stays as it is. */
  async update(actor: string, id: string, change: ProjectChange, opts: { fromApp?: boolean } = {}): Promise<UpdateResult> {
    await this.assertNotPaused("the board was not changed");
    const ch = parseChange(change);
    const settings = await this.brain.settings();
    const p = await this.active(id);
    if ((await this.logCount(id)) >= PROJECT_LIMITS.logEntries)
      throw new BrainError(`this project's log is full (${PROJECT_LIMITS.logEntries} entries); close it and open a new one`, 403);
    // Marking a step done twice is harmless: nothing changes, nothing is logged.
    if (ch.kind === "step_done" && p.steps.some(st => st.n === ch.n && st.done))
      return { project: p, entry: null, staged: false };
    if (opts.fromApp && settings.review_writes) {
      // Check it against the board now, so a change that can't apply is refused
      // at once instead of waiting for review.
      applyChange(p, ch, actor, new Date().toISOString());
      const entry = await this.log(id, actor, ch.kind, ch.text, ch.n, true);
      return { project: p, entry, staged: true };
    }
    const project = await this.applyNow(id, actor, ch);
    const entry = await this.log(id, actor, ch.kind, ch.text, ch.n, false);
    return { project, entry, staged: false };
  }

  /** Close a project with an outcome. Saves ONE summary memory with the given
   *  cues, then clears the board and its log. Closing again changes nothing.
   *  An app can't close a project while the owner has review on: the owner
   *  closes it from the web app. */
  async close(actor: string, id: string, input: { outcome: unknown; cues: unknown }, opts: { fromApp?: boolean } = {}): Promise<CloseReceipt> {
    const settings = await this.brain.settings();
    if (settings.paused)
      throw new BrainError("memory is paused by its owner, so the project was not closed. They can resume it in the web app.", 423);
    const current = await this.get(id);
    if (!current || current.status === "staged") throw new BrainError("no project with that id", 404);
    if (current.status === "closed") return { project: current, memory_id: current.outcome_memory_id, already_closed: true };
    if (opts.fromApp && settings.review_writes)
      throw new BrainError("the owner has review on, so apps can't close projects: the closing summary would be a memory they haven't approved. " +
        "Tell the user the project is ready to close; they close it in the web app with the outcome.", 409);
    const outcome = cleanText(input.outcome, "an outcome", PROJECT_LIMITS.outcome);
    const cues = Array.isArray(input.cues) ? input.cues.map(c => String(c ?? "").trim()).filter(Boolean) : [];
    if (!cues.length) throw new BrainError("give 2 to 6 cues for the closing summary");
    if (cues.length > 12) throw new BrainError("give at most 12 cues");

    // Claim the close first, so two apps closing at once save one memory.
    const closedAt = new Date().toISOString();
    const { data: claimed, error: claimErr } = await this.db.from("projects")
      .update({ status: "closed", closed_at: closedAt, closed_by: actor.slice(0, 64) || "unknown", version: current.version + 1 })
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "active").select(PROJECT_COLUMNS);
    fail("close project", claimErr);
    const board = ((claimed ?? [])[0] as Project | undefined);
    if (!board) {
      const now = await this.get(id);
      if (now?.status === "closed") return { project: now, memory_id: now.outcome_memory_id, already_closed: true };
      throw new BrainError("that project changed while closing it; try again", 409);
    }

    let memoryId: string;
    try {
      const [saved] = await this.brain.write(actor, [{
        summary: `Project "${board.title}" closed: ${outcome.split("\n")[0]}`.slice(0, 500),
        body: closingBody(board, outcome),
        type: "episodic",
        cues,
        salience: 0.7,
      }], { fromApp: opts.fromApp });
      memoryId = saved.id;
    } catch (err) {
      // The summary could not be saved: put the board back as it was.
      await this.db.from("projects").update({ status: "active", closed_at: null, closed_by: null })
        .eq("owner_id", this.ownerId).eq("id", id).eq("status", "closed").is("outcome_memory_id", null);
      throw err;
    }

    const { data: cleared, error } = await this.db.from("projects").update({
      goal: null, steps: [], next_step: null, blockers: [], decisions: [], outcome_memory_id: memoryId,
    }).eq("owner_id", this.ownerId).eq("id", id).select(PROJECT_COLUMNS);
    fail("clear project board", error);
    const { error: delErr } = await this.db.from("project_log").delete().eq("owner_id", this.ownerId).eq("project_id", id);
    fail("clear project log", delErr);
    return { project: (cleared ?? [])[0] as Project, memory_id: memoryId, already_closed: false };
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
      .eq("owner_id", this.ownerId).eq("status", "active");
    fail("count active projects", error);
    return count ?? 0;
  }

  /** The owner puts a project an app opened on the board. */
  async approveProject(id: string): Promise<Project> {
    if (!isUuid(String(id))) throw new BrainError("no project waiting for review with that id", 404);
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
   *  board as it is now; if it no longer fits (its blocker was cleared, say),
   *  it is refused and stays waiting so the owner can turn it down. */
  async approveChange(logId: string): Promise<UpdateResult> {
    const entry = await this.stagedChange(logId);
    await this.assertNotPaused("the board was not changed");
    const ch = { kind: entry.kind as UpdateKind, text: entry.text, n: entry.n };
    let project: Project;
    try { project = await this.applyNow(entry.project_id, entry.actor, ch); }
    catch (err) {
      if (err instanceof BrainError && err.status !== 423)
        throw new BrainError(`this change no longer fits the board (${err.message}); turn it down instead`, 409);
      throw err;
    }
    const { data, error } = await this.db.from("project_log").update({ status: "applied", applied_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).eq("id", logId).eq("status", "staged").select(LOG_COLUMNS);
    fail("approve change", error);
    return { project, entry: (data ?? [])[0] as LogEntry, staged: false };
  }

  async rejectChange(logId: string): Promise<boolean> {
    if (!isUuid(String(logId))) return false;
    const { data, error } = await this.db.from("project_log").delete()
      .eq("owner_id", this.ownerId).eq("id", logId).eq("status", "staged").select("id");
    fail("reject change", error);
    return !!data?.length;
  }

  // ------------------------------------------------------------ formatting
  static stateLine(p: Project): string {
    const cur = currentStep(p);
    const parts = [
      `next: ${p.next_step ?? "(not set)"}`,
      cur ? `on step ${cur.n}: ${cur.text}` : p.steps.length ? "all steps done" : "no steps yet",
    ];
    if (p.blockers.length) parts.push(`${p.blockers.length} blocker${p.blockers.length === 1 ? "" : "s"}`);
    return parts.join(" | ");
  }

  static formatListing(l: ProjectListing): string {
    const lines: string[] = [];
    if (l.active.length) {
      lines.push(`active projects (${l.active_total}):`);
      for (const p of l.active) lines.push(`- [${p.id}] ${p.title} | ${Projects.stateLine(p)}`);
      if (l.active_more) lines.push(`(${l.active_total - l.active.length} more active; see them all in the web app)`);
    } else lines.push("no active projects");
    if (l.closed.length) {
      lines.push("recently closed:");
      for (const p of l.closed)
        lines.push(`- [${p.id}] ${p.title}, closed ${p.closed_at} by ${p.closed_by}` +
          (p.outcome_memory_id ? `; outcome saved as memory [${p.outcome_memory_id}]` : ""));
      if (l.closed_more) lines.push("(more closed projects in the web app)");
    }
    if (l.staged) lines.push(`${l.staged} project${l.staged === 1 ? "" : "s"} opened by apps wait${l.staged === 1 ? "s" : ""} for the owner's review in the web app`);
    return lines.join("\n");
  }

  static formatBoard(b: ProjectBoard): string {
    const p = b.project;
    if (p.status === "closed")
      return [`project [${p.id}] ${p.title} | closed ${p.closed_at} by ${p.closed_by}`,
        "Its board and log were cleared when it closed." +
        (p.outcome_memory_id ? ` The outcome is saved as memory ${p.outcome_memory_id}; read it with brain_recall.` : "")].join("\n");
    const lines = [`project [${p.id}] ${p.title} | active | opened by ${p.opened_by} at ${p.created_at} | updated ${p.updated_at}`,
      `goal: ${p.goal ?? "(not set)"}`];
    lines.push(`next step: ${p.next_step ?? "(not set)"}`);
    if (p.steps.length) {
      lines.push(`steps (${p.steps.filter(s => s.done).length} of ${p.steps.length} done):`);
      for (const s of p.steps) lines.push(`${s.n}. [${s.done ? "x" : " "}] ${s.text}${s.done ? ` (done by ${s.done_by})` : ""}`);
    } else lines.push("steps: none yet");
    if (p.blockers.length) {
      lines.push("blockers:");
      for (const bl of p.blockers) lines.push(`b${bl.n}. ${bl.text} (${bl.by})`);
    } else lines.push("blockers: none");
    if (p.decisions.length) {
      lines.push("decisions:");
      for (const d of p.decisions) lines.push(`- ${d.text} (${d.by}, ${d.at})`);
    }
    lines.push("");
    lines.push(`log (newest last${b.log_earlier ? `; ${b.log_earlier} earlier entr${b.log_earlier === 1 ? "y" : "ies"} not shown` : ""}):`);
    for (const e of b.log) lines.push(`- ${e.applied_at} ${e.actor}: ${describeEntry(e)}`);
    if (b.pending) lines.push(`${b.pending} change${b.pending === 1 ? "" : "s"} from apps wait${b.pending === 1 ? "s" : ""} for the owner's review`);
    return lines.join("\n");
  }

  static formatOpened(p: Project): string {
    return p.status === "staged"
      ? `staged for review [${p.id}] ${p.title}\nThe owner reviews what apps add: this project waits in the web app and is not on the board until they approve it.`
      : `opened project [${p.id}] ${p.title}\nAdd steps and set the next step with brain_project_update.`;
  }

  static formatUpdate(r: UpdateResult): string {
    if (!r.entry) return `nothing changed on [${r.project.id}] ${r.project.title}: that step is already done\n${Projects.stateLine(r.project)}`;
    if (r.staged)
      return `staged for review: ${describeEntry(r.entry)}\nThe owner reviews what apps change: the board stays as it is until they approve it in the web app.`;
    return `updated [${r.project.id}] ${r.project.title}: ${describeEntry(r.entry)}\n${Projects.stateLine(r.project)}`;
  }

  static formatClose(r: CloseReceipt): string {
    const saved = r.memory_id ? ` Outcome saved as memory [${r.memory_id}].` : "";
    return r.already_closed
      ? `already closed [${r.project.id}] ${r.project.title}: closed ${r.project.closed_at} by ${r.project.closed_by}; nothing changed.${saved}`
      : `closed [${r.project.id}] ${r.project.title}.${saved} The board and its log were cleared.`;
  }
}

export function describeEntry(e: Pick<LogEntry, "kind" | "text" | "n">): string {
  switch (e.kind) {
    case "opened": return `opened "${e.text}"`;
    case "note": return `note: ${e.text}`;
    case "add_step": return `added step: ${e.text}`;
    case "step_done": return `marked step ${e.n} done`;
    case "next_step": return `next step: ${e.text}`;
    case "add_blocker": return `blocker: ${e.text}`;
    case "clear_blocker": return `cleared blocker b${e.n}`;
    case "decision": return `decision: ${e.text}`;
  }
}

/** The closing summary's body: the outcome, then what the board held. */
export function closingBody(p: Project, outcome: string): string {
  const parts = [`Outcome: ${outcome}`, `Goal: ${p.goal ?? ""}`];
  if (p.steps.length)
    parts.push(`Steps:\n${p.steps.map(s => `${s.n}. [${s.done ? "x" : " "}] ${s.text}`).join("\n")}`);
  if (p.decisions.length) parts.push(`Decisions:\n${p.decisions.map(d => `- ${d.text} (${d.by})`).join("\n")}`);
  if (p.blockers.length) parts.push(`Open blockers at close:\n${p.blockers.map(b => `- ${b.text}`).join("\n")}`);
  parts.push(`Opened by ${p.opened_by} at ${p.created_at}; closed by ${p.closed_by ?? ""}.`);
  return parts.join("\n\n").slice(0, 20000);
}
