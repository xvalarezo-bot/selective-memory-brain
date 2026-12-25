// Upkeep for one brain: sleep (decay + consolidation), status, timeline, deep
// recall, cue coverage and archive receipts. This file holds the types, the
// input checks and the text the AI apps read; the queries live in brain.ts.
// Everything here is pure, so the unit tests cover it without a database.

import { fence, normalizeText, oneLine, quoteBody, safeLine } from "./text.js";

export const CLAIM_KINDS = ["FACT", "INFERENCE", "DECISION", "SPECULATION", "TODO", "ERROR"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

/** Why a memory is archived. FORGOTTEN: by hand (brain_forget or the web app).
 *  The others come from brain_memory_archive, supersedes on a write, and
 *  consolidation. Decay never archives: a faded memory stays active. */
export const ARCHIVE_REASONS = ["FORGOTTEN", "RETIRED", "SUPERSEDED", "MERGED", "REFUTED"] as const;
export type ArchiveReason = (typeof ARCHIVE_REASONS)[number];
/** Reasons an AI app may give brain_memory_archive. */
export const TOOL_ARCHIVE_REASONS = ["SUPERSEDED", "MERGED", "REFUTED", "RETIRED"] as const;

/** Grading for how long ago decay last ran. Decay runs only when the brain
 *  sleeps (brain_sleep, or Run sleep in the web app), so a week without sleep
 *  is worth a reminder and two weeks is overdue. */
export const DECAY_WARN_HOURS = 7 * 24;
export const DECAY_FAIL_HOURS = 14 * 24;

export interface DecayResult {
  weeks_elapsed: number;
  decayed: number;
  last_decay_at: string | null;
}

export interface SleepCandidate {
  id: string; type: string; claim_kind: string | null; summary: string; evidence_count: number; created_at: string;
}

export interface SleepResult { cycle_id: string; decay: DecayResult; candidates: SleepCandidate[] }

export interface ConsolidationPlan {
  cycle_id: string;
  merges: { ids: string[]; summary: string; body: string | null; cues: string[] }[];
  contradictions: { keep_id: string; drop_id: string }[];
}

export interface ConsolidationResult {
  merged: { id: string; summary: string; sources: string[]; staged?: boolean }[];
  /** The contradictions that were applied: drop_id was archived. */
  refuted: { drop_id: string; keep_id: string }[];
  /** The ones that changed nothing. */
  not_refuted?: MissedRefutation[];
  /** The merges that could not be made, so nothing was merged. */
  not_merged?: MissedMerge[];
}

/** A contradiction not applied because one of its memories was archived or
 *  deleted after the plan was checked: `gone` says which. */
export interface MissedRefutation { drop_id: string; keep_id: string; gone: "drop" | "keep" }

/** Why a merge was not made: some of its memories were archived or deleted
 *  after the plan was checked (`gone`), or became a DECISION or ERROR
 *  (`locked`). A merge is made from all of its memories or not at all. */
export interface UnmergedStep { gone: string[]; locked: string[] }
export interface MissedMerge extends UnmergedStep {
  summary: string; sources: string[];
  /** Set when the merge's own summary or cues are why: no memory may be saved
   *  with them. Only a plan started before those were checked first has one. */
  problem?: string;
}

/** Whether a memory of this kind is kept out of merges. */
export const keptOutOfMerges = (kind: unknown) => kind === "DECISION" || kind === "ERROR";

export interface CueAudit {
  active: number;
  /** How many hand-picked cues each active memory has: "0" .. "5+". */
  histogram: Record<string, number>;
  /** Active memories with no hand-picked cue: they wake only by the meaning of
   *  their own summary. Newest first, at most 50. */
  without_cues: { id: string; summary: string; type: string }[];
  without_cues_total: number;
  /** Active memories with exactly one hand-picked cue. */
  weak_cues: { id: string; summary: string; type: string }[];
  weak_cues_total: number;
}

export interface SleepCycle {
  id: string; actor: string; started_at: string; weeks_elapsed: number; decayed: number;
  consolidation: "pending" | "processing" | "done" | "skipped"; consolidated_at: string | null; merged: number; refuted: number;
}

export interface StatusReport {
  now: string;
  memories: { active: number; archived: number; staged: number; archived_by_reason: Record<string, number> };
  strength: { strong: number; steady: number; fading: number };
  decay: { level: Level; last_decay_at: string | null; hours_since: number | null; note: string };
  sleep: { last_cycle_at: string | null; pending_consolidation: number; last_cycle: SleepCycle | null };
  cues: { without_cues: number; weak_cues: number; histogram: Record<string, number> };
  /** Whether what AI apps write waits for the owner's approval. */
  review_writes: boolean;
  reminders_waiting: number;
  /** Dream proposals waiting for the owner's review in the web app. */
  dreams_pending: number;
  last_session: { at: string; actor: string } | null;
  paused: boolean;
}

export interface DeepMemory {
  id: string; summary: string; type: string; status: string; actor: string;
  body: string | null; origin_body: string | null;
  strength: number; salience: number; valence: number; fire_count: number; evidence_count: number;
  claim_kind: string | null; archive_reason: string | null; archived_at: string | null;
  created_at: string; last_fired_at: string | null;
  cues: string[];
  superseded_by: { id: string; summary: string } | null;
  replaces: { id: string; summary: string; reason: string | null }[];
}

export type Level = "OK" | "WARN" | "FAIL";

export class PlanError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function clampSigned(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(-1, Math.min(1, v));
}

/** Check a consolidation plan before anything changes: every id is a real id,
 *  no memory is used twice, and every merge is a real merge. */
export function parseConsolidationPlan(raw: unknown): ConsolidationPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PlanError("the plan must be an object");
  const r = raw as Record<string, unknown>;
  const cycleId = typeof r.cycle_id === "string" ? r.cycle_id.trim() : "";
  if (!UUID.test(cycleId)) throw new PlanError("cycle_id must be the id brain_sleep returned");
  const mergesIn = r.merges ?? [];
  const contraIn = r.contradictions ?? [];
  if (!Array.isArray(mergesIn) || !Array.isArray(contraIn)) throw new PlanError("merges and contradictions must be lists");
  if (mergesIn.length > 10) throw new PlanError("at most 10 merges per cycle");
  if (contraIn.length > 20) throw new PlanError("at most 20 contradictions per cycle");
  const used = new Set<string>();
  const take = (id: unknown, where: string) => {
    const v = typeof id === "string" ? id.trim().toLowerCase() : "";
    if (!UUID.test(v)) throw new PlanError(`${where}: ${JSON.stringify(id)} is not a memory id`);
    if (used.has(v)) throw new PlanError(`${where}: memory ${v} is used more than once in this plan`);
    used.add(v);
    return v;
  };
  const merges = mergesIn.map((m: any, i: number) => {
    const where = `merge ${i + 1}`;
    if (!m || typeof m !== "object" || !Array.isArray(m.ids)) throw new PlanError(`${where}: needs ids`);
    if (m.ids.length < 2 || m.ids.length > 12) throw new PlanError(`${where}: merge 2 to 12 memories`);
    const ids = m.ids.map((id: unknown) => take(id, where));
    const summary = typeof m.summary === "string" ? m.summary.trim() : "";
    if (!summary || summary.length > 500) throw new PlanError(`${where}: summary must be 1 to 500 characters`);
    const body = typeof m.body === "string" && m.body.trim() ? m.body.trim() : null;
    if (body && body.length > 20000) throw new PlanError(`${where}: body is longer than 20000 characters`);
    const cues = Array.isArray(m.cues) ? m.cues.map((c: unknown) => String(c).trim()).filter(Boolean) : [];
    const distinct = new Set(cues.map(normalizeText).filter(Boolean));
    if (distinct.size < 2 || distinct.size > 6) throw new PlanError(`${where}: give 2 to 6 distinct cues`);
    if (cues.some((c: string) => c.length > 200)) throw new PlanError(`${where}: each cue must be 200 characters or fewer`);
    return { ids, summary, body, cues };
  });
  const contradictions = contraIn.map((c: any, i: number) => {
    const where = `contradiction ${i + 1}`;
    if (!c || typeof c !== "object") throw new PlanError(`${where}: needs keep_id and drop_id`);
    return { keep_id: take(c.keep_id, where), drop_id: take(c.drop_id, where) };
  });
  return { cycle_id: cycleId.toLowerCase(), merges, contradictions };
}

/** The valence a merged memory keeps: the strongest feeling among its sources,
 *  so a painful lesson stays painful when it is folded into a summary. */
export function mergedValence(values: number[]): number {
  let best = 0;
  for (const v of values) if (Math.abs(v) > Math.abs(best)) best = v;
  return best;
}

export function cueHistogram(counts: number[]): Record<string, number> {
  const h: Record<string, number> = { "0": 0, "1": 0, "2": 0, "3": 0, "4": 0, "5+": 0 };
  for (const n of counts) h[n >= 5 ? "5+" : String(n)]++;
  return h;
}

export function gradeDecay(lastDecayAt: string | null, now: Date): StatusReport["decay"] {
  if (!lastDecayAt) return { level: "WARN", last_decay_at: null, hours_since: null,
    note: "decay has not run yet; the first brain_sleep (or Run sleep in the web app) starts its clock" };
  const hours = Math.round((now.getTime() - new Date(lastDecayAt).getTime()) / 36e5 * 10) / 10;
  const level: Level = hours > DECAY_FAIL_HOURS ? "FAIL" : hours > DECAY_WARN_HOURS ? "WARN" : "OK";
  const note = level === "OK" ? "decay is current"
    : level === "WARN" ? "the brain has not slept for over a week; brain_sleep (or Run sleep in the web app) runs decay"
    : "the brain has not slept for over two weeks; brain_sleep (or Run sleep in the web app) runs decay";
  return { level, last_decay_at: lastDecayAt, hours_since: hours, note };
}

/** Split a summary prefix into the normalised form summaries are stored in.
 *  Three characters at least, so a stray letter can't pick a memory. */
export function normalizePrefix(prefix: string): string {
  const p = normalizeText(prefix);
  if (p.length < 3) throw new PlanError("summary_prefix needs at least 3 letters or digits");
  return p;
}

// ------------------------------------------------------------------- text
export function formatSleep(s: SleepResult): string {
  const d = s.decay;
  const decayLine = d.weeks_elapsed > 0
    ? `decay: ${d.decayed} memor${d.decayed === 1 ? "y" : "ies"} weakened over ${d.weeks_elapsed.toFixed(1)} week(s) since the last decay. Nothing was archived: a faded memory stays active and can still wake.`
    : "decay: started the clock (no time has passed since the last decay), nothing weakened.";
  const list = s.candidates.map(c => ({ id: c.id, type: c.type, kind: c.claim_kind, summary: oneLine(c.summary), evidence: c.evidence_count, at: c.created_at.slice(0, 10) }));
  return [
    `sleep cycle ${s.cycle_id}`,
    decayLine,
    "",
    `Now consolidate, then call brain_consolidate_commit with cycle_id ${s.cycle_id}. Look at the memories below:`,
    "- Merge memories that say the same thing into one durable semantic memory (2 to 12 ids, a new summary, 2 to 6 distinctive cues). Leave DECISION and ERROR memories out of merges: their exact reasoning matters.",
    "- When two memories cannot both be true and you can tell which is right, list them as a contradiction: keep_id stays, drop_id is archived. Read both with brain_recall_deep first. If you can't tell, leave both.",
    "- Topical overlap is not a reason to merge. Send empty lists if nothing needs doing.",
    `Shape: {"cycle_id":"${s.cycle_id}","merges":[{"ids":["..."],"summary":"","body":"","cues":["..."]}],"contradictions":[{"keep_id":"","drop_id":""}]}`,
    "",
    list.length ? JSON.stringify(list) : "(no episodic or semantic memories yet)",
  ].join("\n");
}

export function formatConsolidation(r: ConsolidationResult): string {
  const missed = r.not_refuted ?? [];
  const unmerged = r.not_merged ?? [];
  const notApplied = missed.length + unmerged.length;
  if (!r.merged.length && !r.refuted.length && !notApplied) return "consolidated: nothing to merge or resolve. The sleep cycle is done.";
  const lines = [`consolidated: ${r.merged.length} merge(s), ${r.refuted.length} contradiction(s) resolved${notApplied ? `, ${notApplied} not applied` : ""}. The sleep cycle is done.`];
  for (const m of r.merged) lines.push(m.staged
    ? `- staged a merge of ${m.sources.length} as [${m.id}] ${safeLine(m.summary)}: it waits for the owner's review, and the ${m.sources.length} stay active until then`
    : `- merged ${m.sources.length} into [${m.id}] ${safeLine(m.summary)}`);
  for (const m of unmerged) {
    const ids = (list: string[]) => list.map(id => `[${id}]`).join(", ");
    // Only what this merge did, never that its memories are unchanged: another
    // merge of the same plan may have been saved into one of them, when its
    // summary says the same as that memory.
    if (m.problem) {
      lines.push(`- not merged: ${safeLine(m.summary)}: it can't be saved as written (${safeLine(m.problem)}), so this merge saved nothing. To merge ${ids(m.sources)}, run brain_sleep and send that merge corrected in the new cycle`);
      continue;
    }
    const why = [
      ...(m.gone.length ? [`${ids(m.gone)} ${m.gone.length === 1 ? "was" : "were"} archived or deleted before this step`] : []),
      ...(m.locked.length ? [`${ids(m.locked)} became a DECISION or ERROR, which merges leave out`] : []),
    ].join(", and ");
    lines.push(`- not merged: ${safeLine(m.summary)}: ${why}, so this merge saved nothing`);
  }
  for (const c of r.refuted) lines.push(`- archived [${c.drop_id}], kept [${c.keep_id}]`);
  for (const c of missed) lines.push(c.gone === "drop"
    ? `- not applied: [${c.drop_id}] was archived or deleted before this step, so nothing changed`
    : `- not applied: [${c.keep_id}], the one to keep, was archived or deleted before this step, so [${c.drop_id}] was left active`);
  return lines.join("\n");
}

export function formatStatus(s: StatusReport): string {
  if (s.paused) return `now: ${s.now}\nmemory is PAUSED by its owner: status is unavailable until they resume it in the web app.`;
  const reasons = Object.entries(s.memories.archived_by_reason).filter(([, n]) => n > 0)
    .map(([k, n]) => `${k.toLowerCase()} ${n}`).join(", ");
  const h = s.cues.histogram;
  return [
    `now: ${s.now}`,
    `memories: ${s.memories.active} active, ${s.memories.archived} archived${reasons ? ` (${reasons})` : ""}` +
      (s.review_writes || s.memories.staged ? `, ${s.memories.staged} waiting for the owner's review` : ""),
    `strength: ${s.strength.strong} strong (0.7 or more), ${s.strength.steady} steady, ${s.strength.fading} fading (under 0.3)`,
    `decay: ${s.decay.level}, ${s.decay.last_decay_at ? `last ran ${s.decay.last_decay_at} (${s.decay.hours_since} h ago)` : "never ran"}. ${s.decay.note}`,
    `sleep: ${s.sleep.last_cycle ? `last cycle ${s.sleep.last_cycle.started_at} by ${safeLine(s.sleep.last_cycle.actor)}: ${s.sleep.last_cycle.decayed} weakened, consolidation ${s.sleep.last_cycle.consolidation}` : "no sleep cycle yet"}; ${s.sleep.pending_consolidation} cycle(s) waiting for consolidation`,
    `cues: ${s.cues.without_cues} active memor${s.cues.without_cues === 1 ? "y has" : "ies have"} no hand-picked cue, ${s.cues.weak_cues} only one; hand-picked cues per memory: 0:${h["0"]} 1:${h["1"]} 2:${h["2"]} 3:${h["3"]} 4:${h["4"]} 5+:${h["5+"]}`,
    `reminders waiting: ${s.reminders_waiting}`,
    `dreams waiting for the owner's review: ${s.dreams_pending} (guesses about memories that may belong together; only the owner approves them, in the web app)`,
    `last session: ${s.last_session ? `${s.last_session.at} (${safeLine(s.last_session.actor)})` : "none"}`,
  ].join("\n");
}

export function formatTimeline(around: Date, windowDays: number, rows: { id: string; created_at: string; type: string; summary: string }[], more: boolean): string {
  const head = `memories made from ${new Date(around.getTime() - windowDays * 864e5).toISOString().slice(0, 10)} to ${new Date(around.getTime() + windowDays * 864e5).toISOString().slice(0, 10)}:`;
  if (!rows.length) return `${head}\n(empty window)`;
  return [head, ...fence(rows.map(r => `${r.created_at.slice(0, 10)} [${r.type}] ${safeLine(r.summary)} [${r.id}]`)),
    ...(more ? ["(more in this window; narrow window_days to see them)"] : [])].join("\n");
}

export function formatDeep(m: DeepMemory): string {
  const lines = [
    `[${m.id}] ${safeLine(m.summary)}`,
    `type: ${m.type}${m.claim_kind ? ` (${m.claim_kind})` : ""} | status: ${m.status}${m.archive_reason ? ` (${m.archive_reason.toLowerCase()})` : ""} | written by: ${safeLine(m.actor)}`,
    `strength: ${m.strength.toFixed(2)} | salience: ${m.salience.toFixed(2)} | valence: ${m.valence.toFixed(2)} | recalled ${m.fire_count} times | evidence: ${m.evidence_count}`,
    `created: ${m.created_at}${m.last_fired_at ? ` | last recalled: ${m.last_fired_at}` : ""}${m.archived_at ? ` | archived: ${m.archived_at}` : ""}`,
  ];
  if (m.cues.length) lines.push(`cues: ${m.cues.map(safeLine).join(" | ")}`);
  if (m.superseded_by) lines.push(`replaced by: [${m.superseded_by.id}] ${safeLine(m.superseded_by.summary)}`);
  for (const r of m.replaces) lines.push(`replaces: [${r.id}] ${safeLine(r.summary)}${r.reason ? ` (${r.reason.toLowerCase()})` : ""}`);
  lines.push("", ...(m.body ? quoteBody(m.body) : ["(no body: the summary is the whole memory)"]));
  if (m.origin_body !== null && m.origin_body !== m.body) lines.push("", "first version (kept as written):", ...quoteBody(m.origin_body));
  return fence(lines).join("\n");
}

export function formatCueAudit(a: CueAudit): string {
  const h = a.histogram;
  const lines = [
    `active memories: ${a.active}`,
    `hand-picked cues per memory: 0:${h["0"]} 1:${h["1"]} 2:${h["2"]} 3:${h["3"]} 4:${h["4"]} 5+:${h["5+"]}`,
    `${a.without_cues_total} memor${a.without_cues_total === 1 ? "y wakes" : "ies wake"} only by the meaning of its summary (no hand-picked cue).`,
  ];
  if (a.without_cues.length) {
    lines.push("Add 2 to 6 distinctive cues to these with brain_memory_cues_commit:");
    for (const m of a.without_cues) lines.push(`- [${m.id}] ${safeLine(m.summary)} (${m.type})`);
    if (a.without_cues_total > a.without_cues.length) lines.push(`(and ${a.without_cues_total - a.without_cues.length} more)`);
  }
  if (a.weak_cues_total) lines.push(`${a.weak_cues_total} more ${a.weak_cues_total === 1 ? "has" : "have"} only one hand-picked cue.`);
  return lines.join("\n");
}
