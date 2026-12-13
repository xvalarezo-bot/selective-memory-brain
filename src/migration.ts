// Migration importer (phase 1): moves memories in from another brain, one
// import file at a time, for one account. Development only: it is run by hand
// with the service role (scripts/migrate.ts), never by an app, and it has no
// MCP tool or web endpoint.
//
// The import file and its manifest are made by a conversion step (phase 2),
// which is not here. What this module guarantees:
//   - A run is bound to the source revision, the manifest's sha256 and the
//     file's sha256. It resumes only when all three match; another input is
//     refused until the run is cleaned up.
//   - Nothing is saved until the whole file passes preflight: every problem is
//     listed at once and nothing is skipped quietly.
//   - Each memory is saved with its cues and its map row in one transaction,
//     after its cues are embedded. A failure leaves nothing half saved, and a
//     resumed run skips what is already mapped. Import never merges: an active
//     summary that is taken is refused.
//   - A second pass sets superseded_by and links through the map. A reference
//     to a record that did not move is listed in the report, never dropped.
//   - Every source record ends in the map (moved, merged or excluded), and the
//     report lists every row that was not saved, with its reason. The run is
//     marked done only when nothing is left unexplained.

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Embedder } from "./embeddings.js";
import { toPgVector } from "./embeddings.js";
import { cueProblem, normalizeText, oneLine } from "./text.js";
import { ARCHIVE_REASONS, CLAIM_KINDS } from "./maintenance.js";
import { LINK_TYPES, LINKS_PER_MEMORY, SYMMETRIC_LINK_TYPES } from "./neighbors.js";

export const IMPORT_FORMAT = "selective-memory-brain/migration-import/v1";
export const MANIFEST_FORMAT = "selective-memory-brain/migration-manifest/v1";
/** An export from this brain (exportAll) is accepted too, with a migration header. */
export const EXPORT_FORMAT = "selective-memory-brain/v2";

const MAX_CUES = 12;
const MEMORY_TYPES = ["episodic", "semantic", "procedural"] as const;
const LINK_TYPE_SET: ReadonlySet<string> = new Set(LINK_TYPES);
const SYMMETRIC: ReadonlySet<string> = SYMMETRIC_LINK_TYPES;
/** Tags the old brain kept inside the text. The conversion must move them to
 *  their own fields; the importer refuses text that still carries them. */
const CLAIM_TAG = new RegExp(`^\\s*\\[(?:${CLAIM_KINDS.join("|")})\\]`, "i");
const ARCHIVED_TAG = /\[ARCHIVED_AS:/i;

export class MigrationError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(problems.length ? `${message}:\n- ${problems.join("\n- ")}` : message);
    this.name = "MigrationError";
  }
}

export const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// ------------------------------------------------------------------ input
export type Outcome = "moved" | "merged" | "excluded";

export interface SourceCue {
  kind: "semantic" | "temporal";
  text: string;
  fires_after: string | null;
  fires_until: string | null;
  fired_at: string | null;
}

export interface MergedSource { source_id: string; actor: string | null; created_at: string | null; summary: string | null }

export interface SourceMemory {
  source_id: string;
  original_summary: string | null;
  summary: string;
  body: string | null;
  type: (typeof MEMORY_TYPES)[number];
  salience: number;
  valence: number;
  claim_kind: string | null;
  status: "active" | "archived";
  archive_reason: string | null;
  archived_at: string | null;
  actor: string;
  created_at: string;
  owner_approved: boolean;
  cues: SourceCue[];
  superseded_by: string | null;
  merged_from: MergedSource[];
}

export interface ExcludedSource { source_id: string; reason: string; actor: string | null; created_at: string | null; summary: string | null }

export interface SourceLink { from: string; to: string; type: string; note: string | null }

export interface SourceTodo {
  source_id: string; text: string; due_on: string | null; status: "open" | "done";
  added_by: string; completed_by: string | null; created_at: string; completed_at: string | null;
}

export interface ParsedImport {
  source_revision: string;
  manifest_sha256: string;
  file_sha256: string;
  memories: SourceMemory[];
  excluded: ExcludedSource[];
  links: SourceLink[];
  todos: SourceTodo[];
  manifest: Map<string, Outcome>;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);

function isoOrNull(v: unknown): string | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Reads the file and manifest and checks everything that can be checked
 *  without the database. Throws one MigrationError listing every problem. */
export function parseImport(fileBytes: string | Uint8Array, manifestBytes: string | Uint8Array, sourceRevision: string): ParsedImport {
  const problems: string[] = [];
  const file_sha256 = sha256(fileBytes), manifest_sha256 = sha256(manifestBytes);
  let file: any, manifest: any;
  try { file = JSON.parse(Buffer.from(fileBytes).toString("utf8")); } catch { throw new MigrationError("the import file is not JSON"); }
  try { manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8")); } catch { throw new MigrationError("the manifest is not JSON"); }
  if (!isObj(file) || !isObj(manifest)) throw new MigrationError("the import file and the manifest must each be a JSON object");

  if (typeof sourceRevision !== "string" || !sourceRevision.trim() || sourceRevision.length > 200)
    problems.push("the source revision must be 1 to 200 characters");
  if (file.format !== IMPORT_FORMAT && file.format !== EXPORT_FORMAT)
    problems.push(`the import file's format must be ${IMPORT_FORMAT} (or an export, ${EXPORT_FORMAT})`);
  if (manifest.format !== MANIFEST_FORMAT) problems.push(`the manifest's format must be ${MANIFEST_FORMAT}`);
  const head = isObj(file.migration) ? file.migration : {};
  if (head.source_revision !== sourceRevision) problems.push("the import file was made from another source revision");
  if (manifest.source_revision !== sourceRevision) problems.push("the manifest was made from another source revision");
  if (head.manifest_sha256 !== manifest_sha256) problems.push("the import file was made for another manifest (its manifest_sha256 does not match)");

  // ---------------------------------------------------------------- manifest
  const manifestMap = new Map<string, Outcome>();
  const entries: unknown[] = Array.isArray(manifest.entries) ? manifest.entries : [];
  if (!Array.isArray(manifest.entries)) problems.push("the manifest has no entries list");
  for (const [i, e] of entries.entries()) {
    const id = isObj(e) ? str(e.source_id) : null;
    const outcome = isObj(e) ? e.outcome : null;
    if (!id || id.length > 200) { problems.push(`manifest entry ${i + 1}: source_id must be 1 to 200 characters`); continue; }
    if (!["moved", "merged", "excluded"].includes(outcome)) { problems.push(`manifest entry ${id}: outcome must be moved, merged or excluded`); continue; }
    if (manifestMap.has(id)) { problems.push(`manifest entry ${id}: listed twice`); continue; }
    manifestMap.set(id, outcome as Outcome);
  }

  // ---------------------------------------------------------------- memories
  const seen = new Map<string, Outcome>();
  const claim = (id: string, outcome: Outcome, where: string) => {
    if (seen.has(id)) { problems.push(`${where}: source id ${id} appears more than once in the file`); return false; }
    seen.set(id, outcome);
    return true;
  };
  const rawMemories: unknown[] = Array.isArray(file.memories) ? file.memories : [];
  if (!Array.isArray(file.memories)) problems.push("the import file has no memories list");
  if (rawMemories.length > 20000) problems.push("an import file holds at most 20000 memories");
  const memories: SourceMemory[] = [];
  const activeSummaries = new Map<string, string>();
  for (const [i, raw] of rawMemories.entries()) {
    const m = isObj(raw) ? raw : {};
    const source_id = str(m.source_id) ?? str(m.id);
    const at = `memory ${source_id ?? `#${i + 1}`}`;
    const p = (msg: string) => problems.push(`${at}: ${msg}`);
    if (!source_id || source_id.length > 200) { p("source_id must be 1 to 200 characters"); continue; }
    claim(source_id, "moved", at);

    const summary = str(m.summary);
    if (summary === null || !summary) p("needs a summary");
    else {
      if (oneLine(summary) !== summary) p("the summary must be one line with no hidden characters or extra spaces");
      if (summary.length > 500) p(`the summary is ${summary.length} characters; the limit is 500`);
      const cp = cueProblem(summary);
      if (cp) p(`the summary is always a cue too, and ${cp}`);
      if (CLAIM_TAG.test(summary)) p("the summary still starts with a claim tag like [FACT]; put it in claim_kind");
      if (ARCHIVED_TAG.test(summary)) p("the summary still carries an [ARCHIVED_AS:...] tag; put it in status and archive_reason");
    }
    const body = m.body === undefined || m.body === null || m.body === "" ? null : str(m.body);
    if (m.body !== undefined && m.body !== null && body === null) p("body must be text");
    if (body !== null) {
      if (body.length > 20000) p(`the body is ${body.length} characters; the limit is 20000`);
      if (CLAIM_TAG.test(body)) p("the body still starts with a claim tag like [FACT]; put it in claim_kind");
      if (ARCHIVED_TAG.test(body)) p("the body still carries an [ARCHIVED_AS:...] tag; put it in status and archive_reason");
    }
    const type = m.type;
    if (!MEMORY_TYPES.includes(type)) p("type must be episodic, semantic or procedural");
    if (typeof m.salience !== "number" || !(m.salience >= 0 && m.salience <= 1)) p("salience must be a number from 0 to 1");
    if (typeof m.valence !== "number" || !(m.valence >= -1 && m.valence <= 1)) p("valence must be a number from -1 to 1");
    const claim_kind = m.claim_kind === undefined || m.claim_kind === null ? null : m.claim_kind;
    if (claim_kind !== null && !CLAIM_KINDS.includes(claim_kind)) p(`claim_kind must be one of ${CLAIM_KINDS.join(", ")} or empty`);
    const status = m.status;
    if (status !== "active" && status !== "archived") p("status must be active or archived");
    const archive_reason = m.archive_reason === undefined || m.archive_reason === null || m.archive_reason === "" ? null : m.archive_reason;
    const archived_at = isoOrNull(m.archived_at);
    if (archived_at === undefined) p("archived_at must be a date and time, or empty");
    if (status === "archived" && archive_reason !== null && !ARCHIVE_REASONS.includes(archive_reason))
      p(`archive_reason must be one of ${ARCHIVE_REASONS.join(", ")}, or empty when none was recorded`);
    if (status === "active" && (archive_reason !== null || archived_at)) p("an active memory can't have archive_reason or archived_at");
    const actor = str(m.actor);
    if (!actor || actor.length > 64 || oneLine(actor) !== actor) p("actor (the original author) must be one line of 1 to 64 characters");
    const created_at = isoOrNull(m.created_at);
    if (!created_at) p("created_at must be the original date and time");
    if (m.owner_approved !== undefined && typeof m.owner_approved !== "boolean") p("owner_approved must be true or false");

    // Cues: semantic and temporal. The summary cue (auto) is made again from
    // the summary, so an export's auto cue is not a cue of its own here.
    const cueSource: unknown[] = Array.isArray(m.cues) ? m.cues : Array.isArray(m.memory_cues) ? m.memory_cues : [];
    if (m.cues !== undefined && !Array.isArray(m.cues)) p("cues must be a list");
    const cues: SourceCue[] = [];
    const cueNorms = new Set<string>(summary ? [normalizeText(summary)] : []);
    for (const c of cueSource) {
      const o = typeof c === "string" ? { kind: "semantic", cue_text: c } : isObj(c) ? c : null;
      if (!o) { p("every cue must be text or a cue object"); continue; }
      if (o.auto === true) continue;
      const text = str(o.cue_text) ?? str(o.text);
      const kind = o.kind ?? "semantic";
      if (kind === "temporal") {
        const fa = isoOrNull(o.fires_after), fu = isoOrNull(o.fires_until), fd = isoOrNull(o.fired_at);
        if (!fa) { p("a temporal cue needs fires_after"); continue; }
        if (fu === undefined || fd === undefined) { p("a temporal cue's fires_until and fired_at must be dates or empty"); continue; }
        if (!text || text.length > 200) { p("a temporal cue's text must be 1 to 200 characters"); continue; }
        cues.push({ kind: "temporal", text, fires_after: fa, fires_until: fu, fired_at: fd });
        continue;
      }
      if (kind !== "semantic") { p(`cue kind ${String(kind)} is not semantic or temporal`); continue; }
      if (!text) { p("a cue has no text"); continue; }
      if (oneLine(text) !== text) { p(`cue "${oneLine(text).slice(0, 60)}" must be one line with no hidden characters or extra spaces`); continue; }
      if (text.length > 200) { p(`cue "${text.slice(0, 60)}" is ${text.length} characters; the limit is 200`); continue; }
      const cp = cueProblem(text);
      if (cp) { p(cp); continue; }
      const norm = normalizeText(text);
      if (cueNorms.has(norm)) { p(`cue "${text.slice(0, 60)}" repeats the summary or another cue`); continue; }
      cueNorms.add(norm);
      cues.push({ kind: "semantic", text, fires_after: null, fires_until: null, fired_at: null });
    }
    const semantic = cues.filter(c => c.kind === "semantic").length;
    if (semantic > MAX_CUES) p(`has ${semantic} cues besides the summary; the limit is ${MAX_CUES}`);

    const superseded_by = m.superseded_by === undefined || m.superseded_by === null ? null : str(m.superseded_by);
    if (m.superseded_by !== undefined && m.superseded_by !== null && !superseded_by) p("superseded_by must be a source id");

    const merged_from: MergedSource[] = [];
    if (m.merged_from !== undefined && !Array.isArray(m.merged_from)) p("merged_from must be a list");
    for (const g of Array.isArray(m.merged_from) ? m.merged_from : []) {
      const gid = isObj(g) ? str(g.source_id) : null;
      if (!gid || gid.length > 200) { p("every merged_from entry needs a source_id of 1 to 200 characters"); continue; }
      claim(gid, "merged", `merged record ${gid}`);
      const ga = g.actor === undefined || g.actor === null ? null : str(g.actor);
      if (g.actor != null && (!ga || ga.length > 64)) p(`merged record ${gid}: actor must be 1 to 64 characters`);
      const gc = isoOrNull(g.created_at);
      if (gc === undefined) p(`merged record ${gid}: created_at must be a date and time`);
      const gs = g.summary === undefined || g.summary === null ? null : str(g.summary);
      if (g.summary != null && (!gs || gs.length > 20000)) p(`merged record ${gid}: summary must be 1 to 20000 characters`);
      merged_from.push({ source_id: gid, actor: ga, created_at: gc ?? null, summary: gs });
    }
    const original_summary = m.original_summary === undefined || m.original_summary === null ? null : str(m.original_summary);
    if (m.original_summary != null && (!original_summary || original_summary.length > 20000)) p("original_summary must be 1 to 20000 characters");

    if (summary && status === "active") {
      const norm = normalizeText(summary);
      const other = activeSummaries.get(norm);
      if (other) p(`its summary is the same as active memory ${other}'s; the import never merges, so the conversion must decide`);
      else activeSummaries.set(norm, source_id);
    }
    memories.push({
      source_id, original_summary, summary: summary ?? "", body, type, salience: m.salience, valence: m.valence,
      claim_kind, status, archive_reason: status === "archived" ? archive_reason : null,
      archived_at: status === "archived" ? archived_at ?? null : null, actor: actor ?? "", created_at: created_at ?? "",
      owner_approved: m.owner_approved === true, cues, superseded_by, merged_from,
    });
  }

  // ---------------------------------------------------------------- excluded
  const excluded: ExcludedSource[] = [];
  if (file.excluded !== undefined && !Array.isArray(file.excluded)) problems.push("excluded must be a list");
  for (const raw of Array.isArray(file.excluded) ? file.excluded : []) {
    const id = isObj(raw) ? str(raw.source_id) : null;
    if (!id || id.length > 200) { problems.push("every excluded record needs a source_id of 1 to 200 characters"); continue; }
    const at = `excluded record ${id}`;
    claim(id, "excluded", at);
    const reason = str(raw.reason);
    if (!reason || !reason.trim() || reason.length > 500) problems.push(`${at}: needs a reason of 1 to 500 characters`);
    const actor = raw.actor == null ? null : str(raw.actor);
    if (raw.actor != null && (!actor || actor.length > 64)) problems.push(`${at}: actor must be 1 to 64 characters`);
    const created_at = isoOrNull(raw.created_at);
    if (created_at === undefined) problems.push(`${at}: created_at must be a date and time`);
    const summary = raw.summary == null ? null : str(raw.summary);
    if (raw.summary != null && (!summary || summary.length > 20000)) problems.push(`${at}: summary must be 1 to 20000 characters`);
    excluded.push({ source_id: id, reason: reason ?? "", actor, created_at: created_at ?? null, summary });
  }

  // -------------------------------------------------------- manifest coverage
  for (const [id, outcome] of manifestMap) {
    const got = seen.get(id);
    if (!got) problems.push(`manifest entry ${id} (${outcome}) is not in the import file`);
    else if (got !== outcome) problems.push(`manifest entry ${id} says ${outcome}, but the import file has it as ${got}`);
  }
  for (const [id, got] of seen) if (!manifestMap.has(id)) problems.push(`${got} record ${id} in the import file is not in the manifest`);

  // ------------------------------------------------------------------- links
  // This brain's links (from_id/to_id) and the old brain's (from_node/to_node,
  // with a strength and no type) are both read. No type means related.
  const rawLinks: unknown[] = Array.isArray(file.links) ? file.links : Array.isArray(file.memory_links) ? file.memory_links : [];
  if (rawLinks.length > 50000) problems.push("an import file holds at most 50000 links");
  const links: SourceLink[] = [];
  for (const [i, raw] of rawLinks.entries()) {
    const l = isObj(raw) ? raw : {};
    const at = `link ${i + 1}`;
    if (l.status !== undefined && l.status !== "active") { problems.push(`${at}: only active links can be imported (this one is ${String(l.status)})`); continue; }
    const from = str(l.from) ?? str(l.from_id) ?? str(l.from_node);
    const to = str(l.to) ?? str(l.to_id) ?? str(l.to_node);
    if (!from || !to) { problems.push(`${at}: needs both ends`); continue; }
    const type = l.type === undefined || l.type === null ? "related" : String(l.type);
    if (!LINK_TYPE_SET.has(type)) { problems.push(`${at}: type ${type} is not one of ${LINK_TYPES.join(", ")}`); continue; }
    const parts: string[] = [];
    if (l.note != null) {
      const n = typeof l.note === "string" ? oneLine(l.note) : "";
      if (!n) { problems.push(`${at}: note must be text`); continue; }
      parts.push(n);
    }
    if (l.strength !== undefined && l.strength !== null) {
      if (typeof l.strength !== "number" || !Number.isFinite(l.strength)) { problems.push(`${at}: strength must be a number`); continue; }
      parts.push(`old strength ${l.strength}`);
    }
    const note = parts.length ? parts.join("; ") : null;
    if (note && note.length > 300) { problems.push(`${at}: the note with the old strength is longer than 300 characters`); continue; }
    links.push({ from, to, type, note });
  }

  // ------------------------------------------------------------------- to-dos
  const todos: SourceTodo[] = [];
  const todoIds = new Set<string>();
  if (file.todos !== undefined && !Array.isArray(file.todos)) problems.push("todos must be a list");
  for (const [i, raw] of (Array.isArray(file.todos) ? file.todos : []).entries()) {
    const t = isObj(raw) ? raw : {};
    const id = str(t.source_id) ?? str(t.id);
    const at = `to-do ${id ?? `#${i + 1}`}`;
    if (!id || id.length > 200) { problems.push(`${at}: source_id must be 1 to 200 characters`); continue; }
    if (todoIds.has(id)) { problems.push(`${at}: appears more than once`); continue; }
    todoIds.add(id);
    const text = str(t.text);
    if (!text || text.length > 500 || oneLine(text) !== text) problems.push(`${at}: text must be one line of 1 to 500 characters`);
    if (t.status !== "open" && t.status !== "done") problems.push(`${at}: status must be open or done`);
    const due = t.due_on == null ? null : str(t.due_on);
    if (t.due_on != null && (!due || !/^\d{4}-\d{2}-\d{2}$/.test(due) || Number.isNaN(Date.parse(due)))) problems.push(`${at}: due_on must be a date like 2027-01-31`);
    const added_by = str(t.added_by);
    if (!added_by || added_by.length > 64) problems.push(`${at}: added_by must be 1 to 64 characters`);
    const completed_by = t.completed_by == null ? null : str(t.completed_by);
    if (t.completed_by != null && (!completed_by || completed_by.length > 64)) problems.push(`${at}: completed_by must be 1 to 64 characters`);
    const created_at = isoOrNull(t.created_at);
    if (!created_at) problems.push(`${at}: created_at must be the original date and time`);
    const completed_at = isoOrNull(t.completed_at);
    if (completed_at === undefined) problems.push(`${at}: completed_at must be a date and time`);
    if (t.status === "done" && !completed_at) problems.push(`${at}: a done to-do needs completed_at`);
    if (t.status === "open" && (completed_at || completed_by)) problems.push(`${at}: an open to-do can't have completed_at or completed_by`);
    todos.push({ source_id: id, text: text ?? "", due_on: due, status: t.status, added_by: added_by ?? "", completed_by, created_at: created_at ?? "", completed_at: completed_at ?? null });
  }

  if (problems.length) throw new MigrationError("the import was refused before anything was saved", problems);
  return { source_revision: sourceRevision, manifest_sha256, file_sha256, memories, excluded, links, todos, manifest: manifestMap };
}

// ------------------------------------------------------------------- run
export interface SkippedRow { kind: "memory" | "link" | "supersession" | "todo"; ref: string; reason: string }

export interface MigrationReport {
  migration_id: string;
  source_revision: string;
  manifest_sha256: string;
  file_sha256: string;
  resumed: boolean;
  moved: number;
  merged: number;
  excluded: number;
  archived: number;
  todos: number;
  links: number;
  supersessions: number;
  /** Every source row that was not saved as itself, with why. */
  skipped: SkippedRow[];
  /** Source ids the manifest lists that have no map row. Must be empty. */
  unexplained: string[];
  ok: boolean;
}

export interface ImportOptions {
  /** The account's memory cap (MAX_MEMORIES_PER_ACCOUNT); 0 = none. */
  maxMemories?: number;
  /** The account's link cap (MAX_LINKS_PER_ACCOUNT); 0 = none. */
  maxLinks?: number;
}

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

type MapRow = { source_id: string; memory_id: string | null; outcome: Outcome };

async function finishedReport(db: SupabaseClient, owner: string, run: string): Promise<MigrationReport> {
  const { data, error } = await db.from("migration_runs").select("report").eq("owner_id", owner).eq("id", run).single();
  fail("read the finished run", error);
  return data!.report as MigrationReport;
}

/** The run's map: source id -> memory id (null when excluded). */
async function readMap(db: SupabaseClient, owner: string, run: string) {
  const rows = await pageAll<MapRow>((f, t) =>
    db.from("migration_map").select("source_id, memory_id, outcome").eq("owner_id", owner).eq("migration_id", run)
      .order("source_id").range(f, t), "read the migration map");
  return new Map<string, MapRow>(rows.map(r => [r.source_id, r]));
}

/** Imports one parsed file into one account. Throws on any failure; running
 *  it again with the same input resumes where it stopped. */
export async function runImport(db: SupabaseClient, embedder: Embedder, owner: string, input: ParsedImport, opts: ImportOptions = {}): Promise<MigrationReport> {
  // Preflight against the account comes before the run is opened, so a file
  // the account refuses leaves no run behind. A run already open for this
  // same input is a resume: its own memories don't count as taken.
  const existing = await currentRun(db, owner);
  const same = !!existing && existing.source_revision === input.source_revision &&
    existing.manifest_sha256 === input.manifest_sha256 && existing.file_sha256 === input.file_sha256;
  if (existing && !same)
    throw new MigrationError(`this account already has migration run ${existing.id} for another input; clean it up before importing a changed file`);
  if (existing?.status === "done") return await finishedReport(db, owner, existing.id);
  let map = existing ? await readMap(db, owner, existing.id) : new Map<string, MapRow>();

  const ours = new Set([...map.values()].map(r => r.memory_id).filter(Boolean) as string[]);
  const active = await pageAll<{ id: string; summary_norm: string }>((f, t) =>
    db.from("memories").select("id, summary_norm").eq("owner_id", owner).eq("status", "active").order("id").range(f, t), "read active memories");
  const taken = new Map(active.filter(r => !ours.has(r.id)).map(r => [r.summary_norm, r.id]));
  const problems: string[] = [];
  const todo = input.memories.filter(m => !map.has(m.source_id));
  for (const m of todo) if (m.status === "active" && taken.has(normalizeText(m.summary)))
    problems.push(`memory ${m.source_id}: an active memory with the same summary is already in this account; the import never merges`);
  if (opts.maxMemories) {
    const { count, error } = await db.from("memories").select("id", { count: "exact", head: true })
      .eq("owner_id", owner).in("status", ["active", "staged"]);
    fail("count memories", error);
    const adding = todo.filter(m => m.status === "active").length;
    if ((count ?? 0) + adding > opts.maxMemories)
      problems.push(`the account holds at most ${opts.maxMemories} active memories; this import would make ${(count ?? 0) + adding}`);
  }
  if (problems.length) throw new MigrationError("the import was refused before anything was saved", problems);

  const { data: opened, error: openErr } = await db.rpc("migration_run_open", {
    p_owner: owner, p_source_revision: input.source_revision,
    p_manifest_sha256: input.manifest_sha256, p_file_sha256: input.file_sha256,
  });
  fail("open the migration run", openErr);
  const o = (opened as { outcome: string; run_id: string }[])[0];
  if (o.outcome === "mismatch")
    throw new MigrationError(`this account already has migration run ${o.run_id} for another input; clean it up before importing a changed file`);
  const run = o.run_id;
  if (o.outcome === "done") return await finishedReport(db, owner, run);
  const resumed = o.outcome === "resume";

  // Excluded records first: they are only map rows.
  const excludedRows = input.excluded.filter(e => !map.has(e.source_id)).map(e => ({
    owner_id: owner, migration_id: run, source_id: e.source_id, memory_id: null, outcome: "excluded",
    original_actor: e.actor, original_created_at: e.created_at, original_summary: e.summary, reason: e.reason,
  }));
  for (let i = 0; i < excludedRows.length; i += 500) {
    const { error } = await db.from("migration_map")
      .upsert(excludedRows.slice(i, i + 500), { onConflict: "migration_id,source_id", ignoreDuplicates: true });
    fail("save excluded records", error);
  }

  // One memory at a time: embed its cues (archived ones too), then save the
  // memory, its cues and its map rows in one transaction.
  for (const m of todo) {
    const semantic = [{ text: m.summary.slice(0, 200), auto: true }, ...m.cues.filter(c => c.kind === "semantic").map(c => ({ text: c.text, auto: false }))];
    const vectors = await embedder.embedMany(semantic.map(c => c.text));
    const cues = [
      ...semantic.map((c, i) => ({ kind: "semantic", text: c.text, norm: normalizeText(c.text), auto: c.auto, embedding: toPgVector(vectors[i]) })),
      ...m.cues.filter(c => c.kind === "temporal").map(c => ({
        kind: "temporal", text: c.text, norm: "", auto: false, embedding: null,
        fires_after: c.fires_after, fires_until: c.fires_until, fired_at: c.fired_at,
      })),
    ];
    const { data, error } = await db.rpc("migration_import_memory", {
      p_owner: owner, p_run: run, p_source_id: m.source_id, p_original_summary: m.original_summary,
      p_actor: m.actor, p_created_at: m.created_at, p_type: m.type, p_summary: m.summary,
      p_summary_norm: normalizeText(m.summary), p_body: m.body, p_salience: m.salience, p_valence: m.valence,
      p_claim_kind: m.claim_kind, p_status: m.status, p_archived_at: m.archived_at, p_archive_reason: m.archive_reason,
      p_owner_approved: m.owner_approved, p_cues: cues, p_merged: m.merged_from, p_max: opts.maxMemories ?? 0,
    });
    fail(`save memory ${m.source_id}`, error);
    const r = (data as { outcome: string; memory_id: string | null }[])[0];
    if (r.outcome === "collision") throw new MigrationError(`memory ${m.source_id}: an active memory with the same summary appeared during the import; nothing was merged`);
    if (r.outcome === "full") throw new MigrationError(`memory ${m.source_id}: the account reached its memory cap during the import`);
    if (r.outcome === "not_found") throw new MigrationError("the migration run was cleaned up during the import");
  }
  map = await readMap(db, owner, run);
  const memoryOf = (sourceId: string) => map.get(sourceId)?.memory_id ?? null;
  const skipped: SkippedRow[] = input.excluded.map(e => ({ kind: "memory", ref: e.source_id, reason: `excluded: ${e.reason}` }));
  const whyNot = (ref: string) => {
    const row = map.get(ref);
    if (row?.outcome === "excluded") return `points at ${ref}, which was excluded`;
    if (row) return `points at ${ref}, whose memory is gone`;
    return `points at ${ref}, which is not in this migration`;
  };

  // Second pass: supersessions through the map.
  let supersessions = 0;
  for (const m of input.memories) {
    if (!m.superseded_by) continue;
    const self = memoryOf(m.source_id), target = memoryOf(m.superseded_by);
    if (!target || !self) { skipped.push({ kind: "supersession", ref: m.source_id, reason: whyNot(m.superseded_by) }); continue; }
    if (target === self) { skipped.push({ kind: "supersession", ref: m.source_id, reason: `${m.superseded_by} was merged into this same memory` }); continue; }
    const { error } = await db.from("memories").update({ superseded_by: target })
      .eq("owner_id", owner).eq("id", self).is("superseded_by", null);
    fail(`set superseded_by on ${m.source_id}`, error);
    supersessions++;
  }

  // Links through the map, as the owner's own (approved) links.
  let links = 0;
  for (const [i, l] of input.links.entries()) {
    const ref = `${l.from} -> ${l.to} (${l.type}, link ${i + 1})`;
    const from = memoryOf(l.from), to = memoryOf(l.to);
    if (!from) { skipped.push({ kind: "link", ref, reason: whyNot(l.from) }); continue; }
    if (!to) { skipped.push({ kind: "link", ref, reason: whyNot(l.to) }); continue; }
    if (from === to) { skipped.push({ kind: "link", ref, reason: "both ends were merged into the same memory" }); continue; }
    const [a, b] = SYMMETRIC.has(l.type) && to < from ? [to, from] : [from, to];
    const { data, error } = await db.rpc("memory_link_add", {
      p_owner: owner, p_from: a, p_to: b, p_type: l.type, p_note: l.note, p_actor: "migration", p_staged: false,
      p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: opts.maxLinks ?? 0,
    });
    fail(`save ${ref}`, error);
    const outcome = (data as { outcome: string }).outcome;
    if (outcome === "created" || outcome === "existing" || outcome === "approved") links++;
    else skipped.push({ kind: "link", ref, reason: ({
      memory_cap: `one of its memories already has ${LINKS_PER_MEMORY} links`,
      account_cap: "the account reached its link cap",
      not_found: "one of its memories is gone",
    } as Record<string, string>)[outcome] ?? `not saved (${outcome})` });
  }

  // To-dos, each with its own map row.
  let todos = 0;
  for (const t of input.todos) {
    const { data, error } = await db.rpc("migration_import_todo", {
      p_owner: owner, p_run: run, p_source_id: t.source_id, p_text: t.text, p_due_on: t.due_on, p_status: t.status,
      p_added_by: t.added_by, p_completed_by: t.completed_by, p_created_at: t.created_at, p_completed_at: t.completed_at,
    });
    fail(`save to-do ${t.source_id}`, error);
    const r = (data as { outcome: string }[])[0];
    if (r.outcome === "not_found") throw new MigrationError("the migration run was cleaned up during the import");
    todos++;
  }

  // Every manifest id must have its map row.
  const unexplained = [...input.manifest.keys()].filter(id => {
    const row = map.get(id);
    return !row || row.outcome !== input.manifest.get(id);
  });
  const counts = { moved: 0, merged: 0, excluded: 0 };
  for (const r of map.values()) counts[r.outcome]++;
  const report: MigrationReport = {
    migration_id: run, source_revision: input.source_revision, manifest_sha256: input.manifest_sha256,
    file_sha256: input.file_sha256, resumed, ...counts,
    archived: input.memories.filter(m => m.status === "archived").length,
    todos, links, supersessions, skipped, unexplained, ok: unexplained.length === 0,
  };
  if (!report.ok) throw new MigrationError(`the run is not finished: ${unexplained.length} source records have no map row`, unexplained.slice(0, 50));
  const { error: doneErr } = await db.from("migration_runs")
    .update({ status: "done", completed_at: new Date().toISOString(), report })
    .eq("owner_id", owner).eq("id", run).eq("status", "running");
  fail("finish the run", doneErr);
  return report;
}

/** Removes what one run created, or refuses and says what still points at it. */
export async function cleanupRun(db: SupabaseClient, owner: string, run: string) {
  const { data, error } = await db.rpc("migration_cleanup", { p_owner: owner, p_run: run });
  fail("clean up the migration run", error);
  const r = data as Record<string, number | string>;
  if (r.outcome === "not_found") throw new MigrationError("this account has no migration run with that id");
  if (r.outcome === "blocked") {
    const { outcome: _o, ...rest } = r;
    const what = Object.entries(rest).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k.replace(/_/g, " ")}: ${n}`);
    throw new MigrationError("cleanup was refused: rows the migration did not create still point at its memories; nothing was removed", what);
  }
  return r as { outcome: "removed"; memories: number; todos: number; map_rows: number };
}

/** The account's run, if any. */
export async function currentRun(db: SupabaseClient, owner: string) {
  const { data, error } = await db.from("migration_runs")
    .select("id, source_revision, manifest_sha256, file_sha256, status, created_at, completed_at")
    .eq("owner_id", owner).maybeSingle();
  fail("read the migration run", error);
  return data;
}
