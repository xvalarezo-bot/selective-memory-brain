// Migration rehearsal checks (phase 3): reads one account after an import and
// says, check by check, whether the import holds up. Run by hand with the
// service role (scripts/rehearsal.ts), in the rehearsal on a local copy and
// again against the live brain at cutover. It only reads: recall is tested
// with the dry-run sweep, the one the web app's POST /api/sweep runs, which
// changes no usage counts.
//
// The evaluation set (paraphrases, guardrail paraphrases and off-topic
// messages) is written from the owner's own memories, so it is private like
// the import file: this module never prints its text. A report holds counts,
// source ids, sha256s and the recall settings, nothing else.

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder } from "./embeddings.js";
import { Brain, type BrainOptions } from "./brain.js";
import { normalizeText } from "./text.js";
import { MigrationError, currentRun, type ParsedImport, type SourceMemory } from "./migration.js";
import { SYMMETRIC_LINK_TYPES } from "./neighbors.js";

const SYMMETRIC: ReadonlySet<string> = SYMMETRIC_LINK_TYPES;

export const EVAL_FORMAT = "selective-memory-brain/rehearsal-eval/v1";
export const REPORT_FORMAT = "selective-memory-brain/rehearsal-report/v1";
export const DIGEST_FORMAT = "selective-memory-brain/rehearsal-digest/v1";

/** The plan's bars. */
export const BARS = { paraphraseRate: 0.95, paraphrases: 200, offTopic: 50 } as const;

/** The claim kind whose memories are guardrails: each must wake on its cues and on one paraphrase. */
export const GUARDRAIL_KIND = "ERROR";

export interface EvalSet {
  guardrails: { source_id: string; paraphrase: string }[];
  paraphrases: { source_id: string; question: string }[];
  off_topic: string[];
}

const MAX_MESSAGE = 8000;
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** Active memories of the import, by source id: the ones recall must find. */
const activeOf = (input: ParsedImport) => new Map(input.memories.filter(m => m.status === "active").map(m => [m.source_id, m]));

/** Reads an evaluation set and checks it against the import it is for.
 *  Throws one MigrationError listing every problem; problems name ids and
 *  positions, never the set's text. */
export function parseEvalSet(bytes: string | Uint8Array, input: ParsedImport): { set: EvalSet; sha256: string } {
  const problems: string[] = [];
  let raw: unknown;
  try { raw = JSON.parse(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8")); }
  catch { throw new MigrationError("the evaluation set is not JSON"); }
  if (!isObj(raw)) throw new MigrationError("the evaluation set must be a JSON object");
  for (const k of Object.keys(raw)) if (!["format", "guardrails", "paraphrases", "off_topic"].includes(k))
    problems.push(`unknown field ${JSON.stringify(k)}`);
  if (raw.format !== EVAL_FORMAT) problems.push(`format must be ${EVAL_FORMAT}`);
  const active = activeOf(input);
  const text = (v: unknown, where: string) => {
    if (typeof v !== "string" || !v.trim()) { problems.push(`${where} must be non-empty text`); return null; }
    if (v.length > MAX_MESSAGE) { problems.push(`${where} is over ${MAX_MESSAGE} characters`); return null; }
    return v;
  };
  const list = (k: string) => {
    if (!Array.isArray(raw[k])) { problems.push(`${k} must be a list`); return [] as unknown[]; }
    return raw[k] as unknown[];
  };

  const guardrails: EvalSet["guardrails"] = [];
  const seenG = new Set<string>();
  for (const [i, g] of list("guardrails").entries()) {
    const where = `guardrails[${i}]`;
    if (!isObj(g)) { problems.push(`${where} must be an object`); continue; }
    for (const k of Object.keys(g)) if (k !== "source_id" && k !== "paraphrase") problems.push(`${where} has unknown field ${JSON.stringify(k)}`);
    const id = typeof g.source_id === "string" ? g.source_id : null;
    const p = text(g.paraphrase, `${where}.paraphrase`);
    if (!id) { problems.push(`${where} needs a source_id`); continue; }
    const m = active.get(id);
    if (!m) problems.push(`${where}: ${id} is not an active memory of this import`);
    else if (m.claim_kind !== GUARDRAIL_KIND) problems.push(`${where}: ${id} is not an ${GUARDRAIL_KIND} memory`);
    if (seenG.has(id)) problems.push(`${where}: ${id} is listed twice`);
    seenG.add(id);
    if (p !== null) guardrails.push({ source_id: id, paraphrase: p });
  }
  for (const m of active.values()) if (m.claim_kind === GUARDRAIL_KIND && !seenG.has(m.source_id))
    problems.push(`guardrails: ${m.source_id} has no paraphrase`);

  const paraphrases: EvalSet["paraphrases"] = [];
  const seenP = new Set<string>();
  for (const [i, q] of list("paraphrases").entries()) {
    const where = `paraphrases[${i}]`;
    if (!isObj(q)) { problems.push(`${where} must be an object`); continue; }
    for (const k of Object.keys(q)) if (k !== "source_id" && k !== "question") problems.push(`${where} has unknown field ${JSON.stringify(k)}`);
    const id = typeof q.source_id === "string" ? q.source_id : null;
    const t = text(q.question, `${where}.question`);
    if (!id) { problems.push(`${where} needs a source_id`); continue; }
    if (!active.has(id)) problems.push(`${where}: ${id} is not an active memory of this import`);
    if (seenP.has(id)) problems.push(`${where}: ${id} is listed twice`);
    seenP.add(id);
    if (t !== null) paraphrases.push({ source_id: id, question: t });
  }

  const offTopic: string[] = [];
  const seenO = new Set<string>();
  for (const [i, o] of list("off_topic").entries()) {
    const t = text(o, `off_topic[${i}]`);
    if (t === null) continue;
    if (seenO.has(t)) problems.push(`off_topic[${i}] repeats an earlier message`);
    seenO.add(t);
    offTopic.push(t);
  }
  if (problems.length) throw new MigrationError("the evaluation set was refused", problems);
  return { set: { guardrails, paraphrases, off_topic: offTopic }, sha256: sha(bytes) };
}

// ------------------------------------------------------------ reading state

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new MigrationError(`${context}: ${error.message}`);
}

async function pageAll<T>(fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, context: string) {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await fetchPage(from, from + 999);
    fail(context, error);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

interface MapRow { source_id: string; memory_id: string | null; outcome: string; original_actor: string | null; original_created_at: string | null; original_summary: string | null; reason: string | null }
interface MemRow {
  id: string; actor: string; type: string; summary: string; summary_norm: string; body: string | null; salience: number; strength: number;
  fire_count: number; status: string; created_at: string; valence: number; claim_kind: string | null; origin_body: string | null;
  evidence_count: number; archive_reason: string | null; archived_at: string | null; superseded_by: string | null;
  staged_supersedes: string[] | null; owner_approved: boolean;
}
interface CueRow { memory_id: string; kind: string; cue_text: string; auto: boolean; fires_after: string | null; fires_until: string | null; fired_at: string | null; has_embedding: boolean }
interface LinkRow { id: string; from_id: string; to_id: string; type: string; note: string | null; status: string }
interface TodoRow { id: string; text: string; due_on: string | null; status: string; added_by: string; completed_by: string | null; created_at: string; completed_at: string | null }

interface State {
  run: { id: string; status: string; source_revision: string; manifest_sha256: string; file_sha256: string; embedder: string };
  map: MapRow[];
  memories: Map<string, MemRow>;
  cues: Map<string, CueRow[]>;
  links: LinkRow[];
  runLinks: Set<string>;
  todos: Map<string, TodoRow>;
  runTodos: Map<string, string | null>;
}

// Supabase sets extra_float_digits to 0, so a real column comes back with six
// significant digits; read the reals as float8 to compare the stored value itself.
const MEMORY_COLUMNS = "id, actor, type, summary, summary_norm, body, salience::float8, strength::float8, fire_count, status, created_at, " +
  "valence::float8, " +
  "claim_kind, origin_body, evidence_count, archive_reason, archived_at, superseded_by, staged_supersedes, owner_approved";

async function readState(db: SupabaseClient, owner: string): Promise<State> {
  const run = await currentRun(db, owner);
  if (!run) throw new MigrationError("this account has no migration run");
  const map = await pageAll<MapRow>((f, t) => db.from("migration_map")
    .select("source_id, memory_id, outcome, original_actor, original_created_at, original_summary, reason")
    .eq("owner_id", owner).eq("migration_id", run.id).order("source_id").range(f, t), "read the migration map");
  const mems = await pageAll<MemRow>((f, t) => db.from("memories").select(MEMORY_COLUMNS)
    .eq("owner_id", owner).order("id").range(f, t) as unknown as PromiseLike<{ data: MemRow[] | null; error: { message: string } | null }>,
    "read memories");
  // The vector itself is not needed, only whether the cue has one.
  const cueRows = await pageAll<CueRow & { embedding?: unknown }>((f, t) => db.from("memory_cues")
    .select("id, memory_id, kind, cue_text, auto, fires_after, fires_until, fired_at, has_embedding:embedding")
    .eq("owner_id", owner).order("id").range(f, t), "read cues");
  const cues = new Map<string, CueRow[]>();
  for (const c of cueRows) {
    const row: CueRow = { memory_id: c.memory_id, kind: c.kind, cue_text: c.cue_text, auto: c.auto, fires_after: c.fires_after,
      fires_until: c.fires_until, fired_at: c.fired_at, has_embedding: c.has_embedding !== null && c.has_embedding !== undefined };
    (cues.get(c.memory_id) ?? cues.set(c.memory_id, []).get(c.memory_id)!).push(row);
  }
  const links = await pageAll<LinkRow>((f, t) => db.from("memory_links").select("id, from_id, to_id, type, note, status")
    .eq("owner_id", owner).order("id").range(f, t), "read links");
  const runLinks = new Set((await pageAll<{ link_id: string }>((f, t) => db.from("migration_links").select("link_id")
    .eq("owner_id", owner).eq("migration_id", run.id).order("link_id").range(f, t), "read the run's links")).map(r => r.link_id));
  const todos = new Map((await pageAll<TodoRow>((f, t) => db.from("todos")
    .select("id, text, due_on, status, added_by, completed_by, created_at, completed_at")
    .eq("owner_id", owner).order("id").range(f, t), "read to-dos")).map(r => [r.id, r]));
  const runTodos = new Map((await pageAll<{ source_id: string; todo_id: string | null }>((f, t) => db.from("migration_todos")
    .select("source_id, todo_id").eq("owner_id", owner).eq("migration_id", run.id).order("source_id").range(f, t),
    "read the run's to-dos")).map(r => [r.source_id, r.todo_id]));
  return { run, map, memories: new Map(mems.map(m => [m.id, m])), cues, links, runLinks, todos, runTodos };
}

// ------------------------------------------------------------ expectations

/** float4 in the database: compare as float4. */
const f4 = (v: number) => Math.fround(v);
const sameTime = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));
const sameDay = (a: string | null, b: string | null) => (a ?? null) === (b ?? null);
const cueKey = (kind: string, text: string, after: string | null, until: string | null, at: string | null) =>
  JSON.stringify([kind, text, after && Date.parse(after), until && Date.parse(until), at && Date.parse(at)]);

/** The links the importer saves, as it saves them: through the map, symmetric
 *  types ordered, a link whose ends meet or repeat an earlier one left out. */
function expectedLinks(input: ParsedImport, memoryOf: (s: string) => string | null) {
  const out = new Map<string, { from: string; to: string; type: string; note: string | null }>();
  for (const l of input.links) {
    const from = memoryOf(l.from), to = memoryOf(l.to);
    if (!from || !to || from === to) continue;
    const [a, b] = SYMMETRIC.has(l.type) && to < from ? [to, from] : [from, to];
    const key = `${a}|${b}|${l.type}`;
    if (!out.has(key)) out.set(key, { from: a, to: b, type: l.type, note: l.note });
  }
  return out;
}

/** The superseded_by the importer sets: the target's memory, unless it is
 *  gone or merged into the same memory. */
function expectedSupersededBy(m: SourceMemory, memoryOf: (s: string) => string | null) {
  if (!m.superseded_by) return null;
  const self = memoryOf(m.source_id), target = memoryOf(m.superseded_by);
  return self && target && self !== target ? target : null;
}

// ------------------------------------------------------------ the digest

/** The account's state as the run left it, by source id and with nothing
 *  that changes from one import to the next (new ids, updated_at, cue ids),
 *  so an import killed halfway and resumed can be compared with one that ran
 *  straight through. Holds real text: it stays private; only its sha256 is
 *  reported. */
export async function accountDigest(db: SupabaseClient, owner: string): Promise<{ digest: unknown; sha256: string }> {
  return digestOf(await readState(db, owner));
}

function digestOf(s: State) {
  const hostOf = new Map<string, string>();
  for (const r of s.map) if (r.outcome === "moved" && r.memory_id) hostOf.set(r.memory_id, r.source_id);
  const name = (id: string | null) => (id === null ? null : hostOf.get(id) ?? `outside:${id}`);
  const memories = [...s.memories.values()].map(m => ({
    source: name(m.id), actor: m.actor, type: m.type, summary: m.summary, summary_norm: m.summary_norm, body: m.body,
    salience: m.salience, strength: m.strength, fire_count: m.fire_count, status: m.status, created_at: Date.parse(m.created_at),
    valence: m.valence, claim_kind: m.claim_kind, origin_body: m.origin_body, evidence_count: m.evidence_count,
    archive_reason: m.archive_reason, archived_at: m.archived_at && Date.parse(m.archived_at), superseded_by: name(m.superseded_by),
    staged_supersedes: (m.staged_supersedes ?? []).map(name).sort(), owner_approved: m.owner_approved,
    cues: (s.cues.get(m.id) ?? []).map(c => cueKey(c.kind, c.cue_text, c.fires_after, c.fires_until, c.fired_at) +
      (c.auto ? "|auto" : "") + (c.has_embedding ? "|vec" : "")).sort(),
  })).sort((a, b) => ((a.source ?? "") < (b.source ?? "") ? -1 : 1));
  // A symmetric link is stored in id order, and ids differ between accounts, so name its ends in source order.
  const links = s.links.map(l => {
    let [from, to] = [name(l.from_id), name(l.to_id)];
    if (SYMMETRIC.has(l.type) && (to ?? "") < (from ?? "")) [from, to] = [to, from];
    return JSON.stringify([from, to, l.type, l.note, l.status, s.runLinks.has(l.id)]);
  }).sort();
  const todoSource = new Map([...s.runTodos].filter(([, t]) => t).map(([src, t]) => [t!, src]));
  const todos = [...s.todos.values()].map(t => JSON.stringify([todoSource.get(t.id) ?? `outside:${t.id}`, t.text, t.due_on, t.status,
    t.added_by, t.completed_by, Date.parse(t.created_at), t.completed_at && Date.parse(t.completed_at)])).sort();
  const map = s.map.map(r => JSON.stringify([r.source_id, r.outcome, name(r.memory_id), r.original_actor,
    r.original_created_at && Date.parse(r.original_created_at), r.original_summary, r.reason]));
  const digest = { format: DIGEST_FORMAT, run: { status: s.run.status, source_revision: s.run.source_revision,
    manifest_sha256: s.run.manifest_sha256, file_sha256: s.run.file_sha256, embedder: s.run.embedder }, memories, links, todos, map };
  return { digest, sha256: sha(JSON.stringify(digest)) };
}

// ------------------------------------------------------------ the checks

export interface CheckResult {
  check: string;
  /** true or false; null when the check only measures, for the owner to accept. */
  pass: boolean | null;
  counts: Record<string, number>;
  /** Source ids (or positions in the evaluation set) with the reason, never text. */
  failures: string[];
}

export interface AcceptanceReport {
  format: string;
  migration_id: string;
  source_revision: string;
  file_sha256: string;
  manifest_sha256: string;
  eval_sha256: string;
  settings: { embedder: string; semantic_threshold: number; sweep_limit: number };
  digest_sha256: string;
  /** Memories each off-topic message woke, in the set's order; the cutover run compares against these. */
  off_topic_levels: number[];
  checks: CheckResult[];
  /** Every check passed; a measuring check (pass null) does not count against it. */
  ok: boolean;
  duration_ms: number;
}

export interface CheckOptions extends BrainOptions {
  /** A rehearsal report: each off-topic message may wake no more memories than it did there. */
  baseline?: Pick<AcceptanceReport, "eval_sha256" | "off_topic_levels" | "settings">;
  /** Called after each sweep, for progress. */
  onSweep?: (done: number) => void;
}

/** Runs every check of the plan that can be run from the new brain. */
export async function runChecks(db: SupabaseClient, embedder: Embedder, owner: string, input: ParsedImport,
  evalSet: { set: EvalSet; sha256: string }, opts: CheckOptions): Promise<AcceptanceReport> {
  const started = Date.now();
  const s = await readState(db, owner);
  const checks: CheckResult[] = [];
  const add = (check: string, pass: boolean | null, counts: Record<string, number>, failures: string[]) =>
    checks.push({ check, pass, counts, failures });
  const mapBy = new Map(s.map.map(r => [r.source_id, r]));
  const memoryOf = (src: string) => mapBy.get(src)?.memory_id ?? null;

  // 1. The import file and manifest are the ones the run was made from, and it finished.
  {
    const f: string[] = [];
    if (s.run.file_sha256 !== input.file_sha256) f.push("the run's import file sha256 differs from this file's");
    if (s.run.manifest_sha256 !== input.manifest_sha256) f.push("the run's manifest sha256 differs from this manifest's");
    if (s.run.source_revision !== input.source_revision) f.push("the run's source revision differs");
    if (s.run.status !== "done") f.push(`the run is ${s.run.status}, not done`);
    add("import file", f.length === 0, {}, f);
  }

  // 2. Record integrity: one map row per source id, as the manifest says.
  {
    const f: string[] = [];
    const counts = { moved: 0, merged: 0, excluded: 0 };
    const excluded = new Set(input.excluded.map(e => e.source_id));
    for (const [id, outcome] of input.manifest) {
      const r = mapBy.get(id);
      if (!r) { f.push(`${id}: no map row`); continue; }
      if (r.outcome !== outcome) { f.push(`${id}: the manifest says ${outcome}, the map ${r.outcome}`); continue; }
      if (outcome === "excluded") { if (!excluded.has(id)) { f.push(`${id}: excluded without an approved exclusion`); continue; } }
      else if (!r.memory_id || !s.memories.has(r.memory_id)) { f.push(`${id}: its memory is missing`); continue; }
      counts[outcome as keyof typeof counts]++;
    }
    for (const r of s.map) if (!input.manifest.has(r.source_id)) f.push(`${r.source_id}: a map row the manifest does not list`);
    add("record integrity", f.length === 0, { ...counts, source_ids: input.manifest.size }, f);
  }

  // 3. Field by field, through the map.
  {
    const f: string[] = [];
    let compared = 0;
    for (const m of input.memories) {
      const id = memoryOf(m.source_id), row = id ? s.memories.get(id) : undefined;
      if (!row) { f.push(`${m.source_id}: no memory`); continue; }
      compared++;
      const bad = (field: string) => f.push(`${m.source_id}: ${field}`);
      if (row.summary !== m.summary) bad("summary");
      if (row.body !== m.body) bad("body");
      if (row.type !== m.type) bad("type");
      if (f4(row.salience) !== f4(m.salience)) bad("salience");
      if (f4(row.valence) !== f4(m.valence)) bad("valence");
      if (row.claim_kind !== m.claim_kind) bad("claim_kind");
      if (row.status !== m.status) bad("status");
      if (row.archive_reason !== m.archive_reason) bad("archive_reason");
      if (!sameTime(row.archived_at, m.archived_at)) bad("archived_at");
      if (row.actor !== m.actor) bad("actor");
      if (!sameTime(row.created_at, m.created_at)) bad("created_at");
      if (row.owner_approved !== m.owner_approved) bad("owner_approved");
      if (row.evidence_count !== m.evidence_count) bad("evidence_count");
      if (row.superseded_by !== expectedSupersededBy(m, memoryOf)) bad("superseded_by");
      const own = mapBy.get(m.source_id)!;
      if (own.original_actor !== m.actor) bad("map original_actor");
      if (!sameTime(own.original_created_at, m.created_at)) bad("map original_created_at");
      if (own.original_summary !== (m.original_summary ?? m.summary)) bad("map original_summary");
      for (const g of m.merged_from) {
        const gr = mapBy.get(g.source_id);
        if (!gr || gr.outcome !== "merged" || gr.memory_id !== id) { f.push(`${g.source_id}: not merged into ${m.source_id}`); continue; }
        if (gr.original_actor !== g.actor || !sameTime(gr.original_created_at, g.created_at) || gr.original_summary !== g.summary)
          f.push(`${g.source_id}: map originals`);
      }
      const want = [cueKey("semantic", m.summary.slice(0, 200), null, null, null) + "|auto",
        ...m.cues.map(c => cueKey(c.kind, c.text, c.kind === "temporal" ? c.fires_after : null, c.kind === "temporal" ? c.fires_until : null,
          c.kind === "temporal" ? c.fired_at : null))].sort();
      const have = (s.cues.get(row.id) ?? []).map(c => cueKey(c.kind, c.cue_text, c.fires_after, c.fires_until, c.fired_at) + (c.auto ? "|auto" : "")).sort();
      if (JSON.stringify(want) !== JSON.stringify(have)) bad("cues");
    }
    const wantLinks = expectedLinks(input, memoryOf);
    const haveLinks = new Map(s.links.map(l => [`${l.from_id}|${l.to_id}|${l.type}`, l]));
    for (const [k, l] of wantLinks) {
      const h = haveLinks.get(k);
      if (!h) f.push(`link ${k}: missing`);
      else if (h.note !== l.note) f.push(`link ${k}: note`);
    }
    let todos = 0;
    for (const t of input.todos) {
      const tid = s.runTodos.get(t.source_id), row = tid ? s.todos.get(tid) : undefined;
      if (!row) { f.push(`to-do ${t.source_id}: missing`); continue; }
      todos++;
      if (row.text !== t.text || !sameDay(row.due_on, t.due_on) || row.status !== t.status || row.added_by !== t.added_by ||
        row.completed_by !== t.completed_by || !sameTime(row.created_at, t.created_at) || !sameTime(row.completed_at, t.completed_at))
        f.push(`to-do ${t.source_id}: fields`);
    }
    add("field by field", f.length === 0, { memories: compared, links: wantLinks.size, todos }, f);
  }

  // 4. Summary collisions among active memories.
  {
    const seen = new Map<string, string>();
    const f: string[] = [];
    for (const m of s.memories.values()) {
      if (m.status !== "active") continue;
      const n = normalizeText(m.summary);
      if (n !== m.summary_norm) f.push(`${m.id}: summary_norm is stale`);
      const other = seen.get(n);
      if (other) f.push(`${m.id}: same summary as ${other}`);
      else seen.set(n, m.id);
    }
    add("summary collisions", f.length === 0, { active: seen.size }, f);
  }

  // Recall, through the dry-run sweep.
  const brain = new Brain(db, owner, embedder, { semanticThreshold: opts.semanticThreshold, sweepLimit: opts.sweepLimit, maxMemories: opts.maxMemories });
  let sweeps = 0, embedErrors = 0;
  const woken = new Set<string>();
  const sweep = async (message: string) => {
    const r = await brain.sweep(message, null, new Date(), { dryRun: true });
    sweeps++;
    if (r.embedding_error) embedErrors++;
    const ids = r.hits.map(h => h.id);
    for (const id of ids) woken.add(id);
    opts.onSweep?.(sweeps);
    return ids;
  };
  const active = activeOf(input);

  // 5. Exact-cue recall: every active memory wakes on one of its own cues.
  const cueWakes = new Map<string, boolean>();
  {
    const f: string[] = [];
    for (const m of active.values()) {
      const id = memoryOf(m.source_id);
      if (!id) { f.push(`${m.source_id}: no memory`); cueWakes.set(m.source_id, false); continue; }
      const own = (s.cues.get(id) ?? []).filter(c => c.kind === "semantic").sort((a, b) => Number(a.auto) - Number(b.auto));
      let ok = false;
      for (const c of own) if ((await sweep(c.cue_text)).includes(id)) { ok = true; break; }
      cueWakes.set(m.source_id, ok);
      if (!ok) f.push(`${m.source_id}: wakes on none of its ${own.length} cues`);
    }
    add("exact-cue recall", f.length === 0, { active: active.size, woke: [...cueWakes.values()].filter(Boolean).length }, f);
  }

  // 6. Guardrails: every ERROR memory wakes on its cues and on its paraphrase.
  {
    const f: string[] = [];
    let both = 0;
    for (const g of evalSet.set.guardrails) {
      const id = memoryOf(g.source_id);
      const onCue = cueWakes.get(g.source_id) === true;
      const onParaphrase = !!id && (await sweep(g.paraphrase)).includes(id);
      if (!onCue) f.push(`${g.source_id}: not on its cues`);
      if (!onParaphrase) f.push(`${g.source_id}: not on its paraphrase`);
      if (onCue && onParaphrase) both++;
    }
    add("guardrails", f.length === 0, { guardrails: evalSet.set.guardrails.length, woke_both: both }, f);
  }

  // 7. Paraphrase recall.
  {
    const f: string[] = [];
    let hit = 0;
    for (const q of evalSet.set.paraphrases) {
      const id = memoryOf(q.source_id);
      if (id && (await sweep(q.question)).includes(id)) hit++;
      else f.push(`${q.source_id}: not woken`);
    }
    const n = evalSet.set.paraphrases.length;
    const rateBp = n ? Math.floor((hit * 10000) / n) : 0;
    add("paraphrase recall", n >= BARS.paraphrases && hit >= Math.ceil(n * BARS.paraphraseRate),
      { sampled: n, woke: hit, rate_basis_points: rateBp, required_sample: BARS.paraphrases }, f);
  }

  // 8. Off-topic messages: measured in the rehearsal; at cutover each wakes no more than it did then.
  const levels: number[] = [];
  {
    for (const o of evalSet.set.off_topic) levels.push((await sweep(o)).length);
    const f: string[] = [];
    let pass: boolean | null = null;
    if (evalSet.set.off_topic.length < BARS.offTopic) { f.push(`only ${evalSet.set.off_topic.length} messages; the plan needs ${BARS.offTopic}`); pass = false; }
    const b = opts.baseline;
    if (b) {
      if (b.eval_sha256 !== evalSet.sha256) f.push("the baseline used another evaluation set");
      if (b.settings.semantic_threshold !== opts.semanticThreshold || b.settings.sweep_limit !== opts.sweepLimit || b.settings.embedder !== embedder.name)
        f.push("the baseline used other recall settings");
      levels.forEach((n, i) => { if (n > (b.off_topic_levels[i] ?? -1)) f.push(`off_topic[${i}]: woke ${n}, the baseline ${b.off_topic_levels[i]}`); });
      pass = f.length === 0;
    }
    add("off-topic messages", pass, { messages: levels.length, woke_total: levels.reduce((a, b) => a + b, 0),
      woke_max: Math.max(0, ...levels), messages_waking_any: levels.filter(n => n > 0).length }, f);
  }

  // 9. Archived memories in normal recall.
  {
    const f = [...woken].filter(id => s.memories.get(id)?.status !== "active").map(id => `${id}: woke but is not active`);
    add("archived in recall", f.length === 0, { memories_woken: woken.size }, f);
  }

  // 10. Embedding errors: none in the sweeps, and every semantic cue has its vector.
  {
    const f: string[] = [];
    let missing = 0;
    for (const list of s.cues.values()) for (const c of list) if (c.kind === "semantic" && !c.has_embedding) missing++;
    if (missing) f.push(`${missing} semantic cues have no vector`);
    if (embedErrors) f.push(`${embedErrors} sweeps failed to embed`);
    add("embedding errors", f.length === 0, { sweeps, sweep_errors: embedErrors, cues_without_vector: missing }, f);
  }

  // 11. Links: the related pairs the file holds, less those a merge made impossible.
  {
    const want = expectedLinks(input, memoryOf).size;
    const runMade = s.links.filter(l => s.runLinks.has(l.id)).length;
    const f: string[] = [];
    if (runMade !== want) f.push(`the run made ${runMade} links; the file gives ${want}`);
    add("links", f.length === 0, { in_file: input.links.length, expected: want, made: runMade }, f);
  }

  // 12. Sharing: none created.
  {
    const count = async (table: string, filter: string) => {
      const { count: n, error } = await db.from(table).select("*", { count: "exact", head: true }).or(filter);
      fail(`count ${table}`, error);
      return n ?? 0;
    };
    const counts = {
      shares: await count("memory_shares", `sender_id.eq.${owner},recipient_id.eq.${owner}`),
      friendships: await count("friendships", `owner_id.eq.${owner},friend_id.eq.${owner}`),
      friend_requests: await count("friend_requests", `sender_id.eq.${owner},recipient_id.eq.${owner}`),
      friend_invites: await count("friend_invites", `owner_id.eq.${owner}`),
      shared_copies: await count("memory_provenance", `owner_id.eq.${owner}`),
    };
    const f = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
    add("sharing", f.length === 0, counts, f);
  }

  // 13. Writers: nothing but the import wrote to this account.
  {
    const ours = new Set(s.map.map(r => r.memory_id).filter(Boolean) as string[]);
    const outsideMemories = [...s.memories.keys()].filter(id => !ours.has(id)).length;
    const outsideLinks = s.links.filter(l => !s.runLinks.has(l.id)).length;
    const runTodoIds = new Set([...s.runTodos.values()].filter(Boolean) as string[]);
    const outsideTodos = [...s.todos.keys()].filter(id => !runTodoIds.has(id)).length;
    const counts = { outside_memories: outsideMemories, outside_links: outsideLinks, outside_todos: outsideTodos };
    const f = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k.replace("_", " ")}`);
    add("writers", f.length === 0, counts, f);
  }

  const { sha256: digestSha } = digestOf(s);
  return {
    format: REPORT_FORMAT, migration_id: s.run.id, source_revision: s.run.source_revision, file_sha256: input.file_sha256,
    manifest_sha256: input.manifest_sha256, eval_sha256: evalSet.sha256,
    settings: { embedder: embedder.name, semantic_threshold: opts.semanticThreshold, sweep_limit: opts.sweepLimit },
    digest_sha256: digestSha, off_topic_levels: levels, checks,
    ok: checks.every(c => c.pass !== false), duration_ms: Date.now() - started,
  };
}
