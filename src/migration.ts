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
//   - A run is bound to the embedder that made its cue vectors; a resume with
//     another embedder is refused.
//   - A second pass sets superseded_by and links through the map, and checks
//     what it saved. A reference to a record that did not move is listed in
//     the report, never dropped.
//   - Every source record ends in the map (moved, merged or excluded), and the
//     report lists every row that was not saved, with its reason, and every
//     field or section of the file that is not carried. The run is marked done
//     only when every source record still has its memory or to-do.
//
// What is carried: each memory's summary, body, type, salience, valence,
// claim_kind, evidence_count, status (active or archived), archive_reason,
// archived_at, author (actor), created_at, owner_approved, semantic and
// temporal cues, superseded_by, and the records merged into it; links between
// carried memories (type and note, with an old strength kept in the note);
// and to-dos. Not carried, and counted in the report's not_carried list:
// strength, fire_count and last_fired_at (use starts again here; strength is
// set from salience), updated_at, origin_body (set to the imported body),
// staged_supersedes and staged_reason, cue ids, a link's author and dates (a link is
// saved as the migration's own), and an export's projects, project log, dream
// proposals and shares. A staged memory is refused: the conversion approves,
// archives or excludes it first.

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
/** At most this many temporal cues (reminders) per memory. */
const MAX_TEMPORAL_CUES = 12;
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
  evidence_count: number;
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

/** A field or section of the file the import does not carry, and how often it
 *  held something. */
export interface NotCarried { what: string; count: number }

export interface ParsedImport {
  /** Fields and sections that are in the file but are not carried. */
  not_carried: NotCarried[];
  /** Summary cues (auto) in the file, made again from the summary. */
  auto_cues_rebuilt: number;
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

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?(Z|[+-](\d{2}):(\d{2}))$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real day on the calendar: 2025-02-30 is not one. */
function realDay(y: number, mo: number, d: number) {
  if (y < 1000 || mo < 1 || mo > 12 || d < 1) return false;
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDate() === d;
}

/** A date and time with its offset (Z or +hh:mm), on a real day and time.
 *  Returns the text as written, so no precision is lost; null when empty;
 *  undefined when it is not one. */
export function isoOrNull(v: unknown): string | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return undefined;
  const m = ISO_TIME.exec(v);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, sec] = m;
  if (!realDay(+y, +mo, +d) || +h > 23 || +mi > 59 || (sec !== undefined && +sec > 59)) return undefined;
  if (m[8] !== "Z" && (+m[9] > 14 || +m[10] > 59 || (+m[9] === 14 && +m[10] > 0))) return undefined;
  return Number.isNaN(Date.parse(v)) ? undefined : v;
}

/** A calendar date like 2027-01-31, on a real day. */
function isDate(v: string) {
  const m = ISO_DATE.exec(v);
  return !!m && realDay(+m[1], +m[2], +m[3]);
}

const ms = (iso: string) => Date.parse(iso);

// The fields each kind of record may have. Anything else is refused, so
// nothing in a file is dropped without a word.
const TOP_KEYS = new Set(["format", "migration", "memories", "excluded", "links", "memory_links", "todos",
  "exported_at", "count", "projects", "project_log", "dream_proposals", "shared", "disclaimer_acceptances", "legal_acceptances", "openai_consent_log", "plan",
  "rooms", "room_turns", "brain_settings", "profiles"]);
const TOP_NOT_CARRIED: Record<string, string> = {
  projects: "projects (an export's project boards)", project_log: "project log entries",
  dream_proposals: "dream proposals", shared: "shared-by records (provenance)",
  // Each account accepts the beta notice for itself.
  disclaimer_acceptances: "beta notice accepts (the new account accepts for itself)",
  legal_acceptances: "Terms and Privacy Policy accepts (the new account accepts for itself)",
  openai_consent_log: "answers about OpenAI (the new account is asked itself; a file never agrees for it)",
  plan: "the plan (the new account has its own)",
  rooms: "meeting rooms", room_turns: "meeting room turns",
  // The new account keeps its own settings, and a username is never copied:
  // it is claimed again on the new server.
  brain_settings: "settings (the new account keeps its own)", profiles: "username profile (a username is claimed again, never copied)",
};
const MEMORY_KEYS = new Set(["source_id", "id", "original_summary", "summary", "body", "type", "salience", "valence",
  "claim_kind", "evidence_count", "status", "archive_reason", "archived_at", "actor", "created_at", "owner_approved",
  "cues", "memory_cues", "superseded_by", "merged_from"]);
const MEMORY_NOT_CARRIED: Record<string, string> = {
  strength: "memory strength (set again from salience)", fire_count: "memory fire counts (use starts again)",
  last_fired_at: "memory last-fired times (use starts again)", updated_at: "memory updated_at times",
  origin_body: "origin_body (set to the imported body)", staged_supersedes: "staged_supersedes",
  staged_reason: "staged_reason",
};
const CUE_KEYS = new Set(["kind", "cue_text", "text", "auto", "fires_after", "fires_until", "fired_at"]);
const CUE_NOT_CARRIED: Record<string, string> = { id: "cue ids (a cue gets a new id)" };
const MERGED_KEYS = new Set(["source_id", "actor", "created_at", "summary"]);
const EXCLUDED_KEYS = new Set(["source_id", "reason", "actor", "created_at", "summary"]);
const LINK_KEYS = new Set(["from", "to", "from_id", "to_id", "from_node", "to_node", "type", "note", "strength", "status"]);
const LINK_NOT_CARRIED: Record<string, string> = {
  id: "link ids", created_by: "link authors (a link is saved as the migration's)",
  created_at: "link created_at times (a link is dated when it is saved)", approved_at: "link approved_at times",
};
const MANIFEST_KEYS = new Set(["format", "source_revision", "entries"]);
/** The import file's migration header binds it to one source revision and one manifest, and holds nothing else. */
const HEADER_KEYS = new Set(["source_revision", "manifest_sha256"]);
const MANIFEST_ENTRY_KEYS = new Set(["source_id", "outcome"]);
const TODO_KEYS = new Set(["source_id", "id", "text", "due_on", "status", "added_by", "completed_by", "created_at", "completed_at"]);

/** A record's source id, from source_id or id. Both present must agree, and
 *  one that is there must be text: nothing falls back to the other name. */
function nameOf(r: Record<string, unknown>): { id: string | null; problem?: string } {
  const a = r.source_id, b = r.id;
  const name = a !== undefined ? "source_id" : "id", v = a !== undefined ? a : b;
  if (v === undefined) return { id: null, problem: "needs a source_id" };
  if (typeof v !== "string") return { id: null, problem: `${name} must be text` };
  if (!v || v.length > 200) return { id: null, problem: `${name} must be 1 to 200 characters` };
  if (a !== undefined && b !== undefined && a !== b) return { id: v, problem: "has both source_id and a different id; give one name" };
  return { id: v };
}

/** Says what is meaningful in a value that is not carried. */
const holds = (v: unknown) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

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
  if (!isObj(file.migration)) problems.push("the import file needs a migration header (an object with source_revision and manifest_sha256)");
  const head = isObj(file.migration) ? file.migration : {};
  for (const k of Object.keys(head)) if (!HEADER_KEYS.has(k))
    problems.push(`the import file's migration header has a field the import does not know (${k.slice(0, 40)})`);
  if (head.source_revision !== sourceRevision) problems.push("the import file was made from another source revision");
  if (manifest.source_revision !== sourceRevision) problems.push("the manifest was made from another source revision");
  if (head.manifest_sha256 !== manifest_sha256) problems.push("the import file was made for another manifest (its manifest_sha256 does not match)");

  // What is in the file but not carried, counted for the report.
  const notCarried = new Map<string, number>();
  const tally = (what: string, n = 1) => notCarried.set(what, (notCarried.get(what) ?? 0) + n);
  const unknownKeys = (o: Record<string, unknown>, known: ReadonlySet<string>, ignored: Record<string, string>, where: string) => {
    for (const k of Object.keys(o)) {
      if (known.has(k)) continue;
      if (Object.hasOwn(ignored, k)) { if (holds(o[k])) tally(ignored[k]); continue; }
      problems.push(`${where}: has a field the import does not know (${k.slice(0, 40)}); the conversion must move it or drop it`);
    }
  };
  for (const k of Object.keys(file)) {
    if (!TOP_KEYS.has(k)) problems.push(`the import file has a section the import does not know (${k.slice(0, 40)})`);
    else if (Object.hasOwn(TOP_NOT_CARRIED, k) && holds(file[k])) tally(TOP_NOT_CARRIED[k], Array.isArray(file[k]) ? file[k].length : 1);
  }
  if (file.cues !== undefined) problems.push("cues belong to each memory, not to the file");
  // An export says how many memories it holds; a file that lost some on the way is refused.
  if (file.count !== undefined && file.count !== (Array.isArray(file.memories) ? file.memories.length : -1))
    problems.push(`the export says it holds ${String(file.count).slice(0, 20)} memories, but the file has ${Array.isArray(file.memories) ? file.memories.length : 0}`);
  if (file.links !== undefined && file.memory_links !== undefined) problems.push("the import file has both links and memory_links; keep one list");

  // ---------------------------------------------------------------- manifest
  const manifestMap = new Map<string, Outcome>();
  for (const k of Object.keys(manifest)) if (!MANIFEST_KEYS.has(k))
    problems.push(`the manifest has a field the import does not know (${k.slice(0, 40)})`);
  const entries: unknown[] = Array.isArray(manifest.entries) ? manifest.entries : [];
  if (!Array.isArray(manifest.entries)) problems.push("the manifest has no entries list");
  for (const [i, e] of entries.entries()) {
    const id = isObj(e) ? str(e.source_id) : null;
    const outcome = isObj(e) ? e.outcome : null;
    if (!id || id.length > 200) { problems.push(`manifest entry ${i + 1}: source_id must be 1 to 200 characters`); continue; }
    const extra = Object.keys(e as object).filter(k => !MANIFEST_ENTRY_KEYS.has(k));
    if (extra.length) { problems.push(`manifest entry ${id}: has a field the import does not know (${extra[0].slice(0, 40)})`); continue; }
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
  let autoRebuilt = 0;
  for (const [i, raw] of rawMemories.entries()) {
    const m = isObj(raw) ? raw : {};
    const named = nameOf(m);
    const at = `memory ${named.id || `#${i + 1}`}`;
    const p = (msg: string) => problems.push(`${at}: ${msg}`);
    if (named.problem || !named.id) { p(named.problem ?? "needs a source_id"); continue; }
    const source_id = named.id;
    claim(source_id, "moved", at);
    unknownKeys(m, MEMORY_KEYS, MEMORY_NOT_CARRIED, at);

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
    if (status === "staged") p("is a staged write waiting for review; staged memories are not carried, so the conversion must approve, archive or exclude it");
    else if (status !== "active" && status !== "archived") p("status must be active or archived");
    const evidence_count = m.evidence_count === undefined || m.evidence_count === null ? 1 : m.evidence_count;
    if (!Number.isInteger(evidence_count) || evidence_count < 1 || evidence_count > 1_000_000) p("evidence_count must be a whole number from 1");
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
    if (m.cues !== undefined && m.memory_cues !== undefined) p("has both cues and memory_cues; keep one list");
    for (const k of ["cues", "memory_cues"]) if (m[k] !== undefined && !Array.isArray(m[k])) p(`${k} must be a list`);
    const cueSource: unknown[] = Array.isArray(m.cues) ? m.cues : Array.isArray(m.memory_cues) ? m.memory_cues : [];
    const cues: SourceCue[] = [];
    const cueNorms = new Set<string>(summary ? [normalizeText(summary)] : []);
    const reminders = new Set<string>();
    let autoCues = 0;
    for (const c of cueSource) {
      const o = typeof c === "string" ? { kind: "semantic", cue_text: c } : isObj(c) ? c : null;
      if (!o) { p("every cue must be text or a cue object"); continue; }
      const before = problems.length;
      unknownKeys(o, CUE_KEYS, CUE_NOT_CARRIED, `${at}, a cue`);
      if (problems.length > before) continue;
      if (o.text !== undefined && o.cue_text !== undefined) { p("a cue has both text and cue_text"); continue; }
      const text = str(o.cue_text) ?? str(o.text);
      const kind = o.kind ?? "semantic";
      if (o.auto !== undefined && typeof o.auto !== "boolean") { p("a cue's auto must be true or false"); continue; }
      if (kind !== "temporal" && (o.fires_after != null || o.fires_until != null || o.fired_at != null))
        { p("a plain (semantic) cue can't carry fires_after, fires_until or fired_at; make it a temporal cue or leave them empty"); continue; }
      if (o.auto === true) {
        // The summary cue is made again from the summary. One that says
        // something else would be lost, so it is refused instead.
        if (kind !== "semantic" || !summary || text !== summary.slice(0, 200))
          { p("has a summary cue (auto) that is not its summary; the conversion must make it a plain cue or drop it"); continue; }
        if (++autoCues > 1) { p("has more than one summary cue (auto)"); continue; }
        continue;
      }
      if (kind === "temporal") {
        const fa = isoOrNull(o.fires_after), fu = isoOrNull(o.fires_until), fd = isoOrNull(o.fired_at);
        if (!fa) { p("a temporal cue needs fires_after, a date and time with its offset"); continue; }
        if (fu === undefined || fd === undefined) { p("a temporal cue's fires_until and fired_at must be dates and times with their offset, or empty"); continue; }
        if (fu && ms(fu) <= ms(fa)) { p("a temporal cue's fires_until must come after its fires_after"); continue; }
        if (fd && ms(fd) < ms(fa)) { p("a temporal cue can't have fired before its fires_after"); continue; }
        if (!text || text.length > 200 || oneLine(text) !== text) { p("a temporal cue's text must be one line of 1 to 200 characters"); continue; }
        const key = `${ms(fa)}|${text}`;
        if (reminders.has(key)) { p(`has the same temporal cue twice (${text.slice(0, 60)})`); continue; }
        reminders.add(key);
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
    if (reminders.size > MAX_TEMPORAL_CUES) p(`has ${reminders.size} temporal cues; the limit is ${MAX_TEMPORAL_CUES}`);
    autoRebuilt += autoCues;

    const superseded_by = m.superseded_by === undefined || m.superseded_by === null ? null : str(m.superseded_by);
    if (m.superseded_by !== undefined && m.superseded_by !== null && !superseded_by) p("superseded_by must be a source id");
    if (superseded_by && superseded_by === source_id) p("can't be superseded by itself");

    const merged_from: MergedSource[] = [];
    if (m.merged_from !== undefined && !Array.isArray(m.merged_from)) p("merged_from must be a list");
    for (const g of Array.isArray(m.merged_from) ? m.merged_from : []) {
      const gid = isObj(g) ? str(g.source_id) : null;
      if (!gid || gid.length > 200) { p("every merged_from entry needs a source_id of 1 to 200 characters"); continue; }
      unknownKeys(g, MERGED_KEYS, {}, `merged record ${gid}`);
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
      source_id, evidence_count: Number.isInteger(evidence_count) ? evidence_count : 1, original_summary, summary: summary ?? "", body, type, salience: m.salience, valence: m.valence,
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
    unknownKeys(raw, EXCLUDED_KEYS, {}, at);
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
  for (const k of ["links", "memory_links"]) if (file[k] !== undefined && !Array.isArray(file[k])) problems.push(`${k} must be a list`);
  const rawLinks: unknown[] = Array.isArray(file.links) ? file.links : Array.isArray(file.memory_links) ? file.memory_links : [];
  if (rawLinks.length > 50000) problems.push("an import file holds at most 50000 links");
  const links: SourceLink[] = [];
  const linkSeen = new Map<string, number>();
  for (const [i, raw] of rawLinks.entries()) {
    const l = isObj(raw) ? raw : {};
    const at = `link ${i + 1}`;
    const before = problems.length;
    unknownKeys(l, LINK_KEYS, LINK_NOT_CARRIED, at);
    if (problems.length > before) continue;
    for (const [a, b] of [["from", "from_id"], ["from", "from_node"], ["from_id", "from_node"], ["to", "to_id"], ["to", "to_node"], ["to_id", "to_node"]])
      if (l[a] !== undefined && l[b] !== undefined) problems.push(`${at}: has both ${a} and ${b}; keep one`);
    if (l.status !== undefined && l.status !== "active") { problems.push(`${at}: only active links can be imported (this one is ${String(l.status)})`); continue; }
    const from = str(l.from) ?? str(l.from_id) ?? str(l.from_node);
    const to = str(l.to) ?? str(l.to_id) ?? str(l.to_node);
    if (!from || !to) { problems.push(`${at}: needs both ends`); continue; }
    if (from === to) { problems.push(`${at}: links ${from} to itself`); continue; }
    const type = l.type === undefined || l.type === null ? "related" : String(l.type);
    if (!LINK_TYPE_SET.has(type)) { problems.push(`${at}: type ${type} is not one of ${LINK_TYPES.join(", ")}`); continue; }
    // Related, supports and contradicts have no direction, so b -> a is the
    // same link as a -> b. The import never merges two links' notes.
    const key = `${type}|${SYMMETRIC.has(type) && to < from ? `${to}|${from}` : `${from}|${to}`}`;
    const twin = linkSeen.get(key);
    if (twin) { problems.push(`${at}: is the same link as link ${twin}; the conversion must keep one`); continue; }
    linkSeen.set(key, i + 1);
    const parts: string[] = [];
    if (l.note != null) {
      if (typeof l.note !== "string" || !l.note) { problems.push(`${at}: note must be text`); continue; }
      if (oneLine(l.note) !== l.note) { problems.push(`${at}: note must be one line with no hidden characters or extra spaces; the import does not change it`); continue; }
      parts.push(l.note);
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
    const named = nameOf(t);
    const at = `to-do ${named.id || `#${i + 1}`}`;
    if (named.problem || !named.id) { problems.push(`${at}: ${named.problem ?? "needs a source_id"}`); continue; }
    const id = named.id;
    if (todoIds.has(id)) { problems.push(`${at}: appears more than once`); continue; }
    todoIds.add(id);
    unknownKeys(t, TODO_KEYS, {}, at);
    const text = str(t.text);
    if (!text || text.length > 500 || oneLine(text) !== text) problems.push(`${at}: text must be one line of 1 to 500 characters`);
    if (t.status !== "open" && t.status !== "done") problems.push(`${at}: status must be open or done`);
    const due = t.due_on == null ? null : str(t.due_on);
    if (t.due_on != null && (!due || !isDate(due))) problems.push(`${at}: due_on must be a real date like 2027-01-31`);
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
    if (t.status === "done" && completed_at && created_at && ms(completed_at) < ms(created_at)) problems.push(`${at}: completed_at is before created_at`);
    todos.push({ source_id: id, text: text ?? "", due_on: due, status: t.status, added_by: added_by ?? "", completed_by, created_at: created_at ?? "", completed_at: completed_at ?? null });
  }

  // ---------------------------------------------------- supersession cycles
  // Through the memory each record ends in: a merged record stands for the
  // memory it was folded into.
  const host = new Map<string, string>();
  for (const m of memories) { host.set(m.source_id, m.source_id); for (const g of m.merged_from) host.set(g.source_id, m.source_id); }
  const next = new Map<string, string>();
  for (const m of memories) if (m.superseded_by && host.has(m.superseded_by) && host.get(m.superseded_by) !== m.source_id) next.set(m.source_id, host.get(m.superseded_by)!);
  const done = new Set<string>();
  for (const start of next.keys()) {
    if (done.has(start)) continue;
    const path: string[] = [];
    const onPath = new Set<string>();
    let cur: string | undefined = start;
    while (cur && !done.has(cur) && !onPath.has(cur)) { path.push(cur); onPath.add(cur); cur = next.get(cur); }
    if (cur && onPath.has(cur)) {
      const loop = path.slice(path.indexOf(cur));
      problems.push(`memories ${[...loop, cur].join(" -> ")} supersede each other in a circle`);
    }
    for (const id of path) done.add(id);
  }

  if (problems.length) throw new MigrationError("the import was refused before anything was saved", problems);
  return {
    source_revision: sourceRevision, manifest_sha256, file_sha256, memories, excluded, links, todos, manifest: manifestMap,
    not_carried: [...notCarried].map(([what, count]) => ({ what, count })).sort((a, b) => (a.what < b.what ? -1 : 1)),
    auto_cues_rebuilt: autoRebuilt,
  };
}

// ------------------------------------------------------------------- run
export interface SkippedRow { kind: "memory" | "link" | "supersession" | "todo"; ref: string; reason: string }

export interface MigrationReport {
  migration_id: string;
  source_revision: string;
  manifest_sha256: string;
  file_sha256: string;
  /** The embedder that made the run's cue vectors. */
  embedder: string;
  resumed: boolean;
  moved: number;
  merged: number;
  excluded: number;
  archived: number;
  todos: number;
  links: number;
  supersessions: number;
  /** Each record the conversion folded into another, and the record it went into. */
  merged_into: { source_id: string; into: string }[];
  /** Every source row that was not saved as itself, with why. */
  skipped: SkippedRow[];
  /** What the file holds that the import does not carry, counted. */
  not_carried: NotCarried[];
  /** Summary cues in the file, made again from each summary. */
  auto_cues_rebuilt: number;
  /** Source records with no map row of their outcome, or whose memory or
   *  to-do is gone since it was saved. Must be empty. */
  unexplained: SkippedRow[];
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

const embedderMismatch = (run: string, had: string, now: string) =>
  new MigrationError(`migration run ${run} made its cues with embedder ${had}; resume it with the same embedder (this one is ${now}), or clean it up first`);

async function finishedReport(db: SupabaseClient, owner: string, run: string, input: ParsedImport): Promise<MigrationReport> {
  const { data, error } = await db.from("migration_runs").select("report").eq("owner_id", owner).eq("id", run).single();
  fail("read the finished run", error);
  // A finished run is checked again, not trusted: a memory or to-do deleted
  // since it finished makes the run not ok, as it would on a resume.
  const { unexplained } = await accountFor(db, owner, run, input);
  if (unexplained.length) throw notFinished(unexplained, "the run finished, but");
  return data!.report as MigrationReport;
}

const notFinished = (unexplained: SkippedRow[], lead = "the run is not finished:") =>
  new MigrationError(`${lead} ${unexplained.length} source records are not accounted for; clean the run up and import again`,
    unexplained.slice(0, 50).map(u => `${u.kind} ${u.ref}: ${u.reason}`));

/** Reads the map and the run's to-dos again and says what is not accounted
 *  for: a manifest id with no row or another outcome, a map row the manifest
 *  does not list, a memory or to-do the run saved that is gone. */
async function accountFor(db: SupabaseClient, owner: string, run: string, input: ParsedImport) {
  const map = await readMap(db, owner, run);
  const todoRows = await pageAll<{ source_id: string; todo_id: string | null }>((f, t) =>
    db.from("migration_todos").select("source_id, todo_id").eq("owner_id", owner).eq("migration_id", run)
      .order("source_id").range(f, t), "read the migration's to-dos");
  const unexplained: SkippedRow[] = [];
  for (const [id, outcome] of input.manifest) {
    const row = map.get(id);
    if (!row) unexplained.push({ kind: "memory", ref: id, reason: `the manifest says ${outcome}, but it has no map row` });
    else if (row.outcome !== outcome) unexplained.push({ kind: "memory", ref: id, reason: `the manifest says ${outcome}, but the map says ${row.outcome}` });
    else if (outcome !== "excluded" && !row.memory_id) unexplained.push({ kind: "memory", ref: id, reason: "its memory was deleted after it was imported" });
  }
  for (const id of map.keys()) if (!input.manifest.has(id))
    unexplained.push({ kind: "memory", ref: id, reason: "the map has a row the manifest does not list" });
  const savedTodos = new Map(todoRows.map(r => [r.source_id, r.todo_id]));
  for (const t of input.todos) {
    if (!savedTodos.has(t.source_id)) unexplained.push({ kind: "todo", ref: t.source_id, reason: "it has no map row" });
    else if (!savedTodos.get(t.source_id)) unexplained.push({ kind: "todo", ref: t.source_id, reason: "it was deleted after it was imported" });
  }
  const listed = new Set(input.todos.map(t => t.source_id));
  for (const id of savedTodos.keys()) if (!listed.has(id))
    unexplained.push({ kind: "todo", ref: id, reason: "the run has a to-do row the file does not list" });
  // Counted from the manifest, so only rows that are accounted for count.
  const counts = { moved: 0, merged: 0, excluded: 0 };
  for (const [id, outcome] of input.manifest) {
    const row = map.get(id);
    if (row && row.outcome === outcome && (outcome === "excluded" || row.memory_id)) counts[outcome]++;
  }
  const todos = input.todos.filter(t => savedTodos.get(t.source_id)).length;
  return { unexplained, counts, todos };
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
  if (existing && existing.embedder !== embedder.name) throw embedderMismatch(existing.id, existing.embedder, embedder.name);
  if (existing?.status === "done") return await finishedReport(db, owner, existing.id, input);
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
    p_manifest_sha256: input.manifest_sha256, p_file_sha256: input.file_sha256, p_embedder: embedder.name,
  });
  fail("open the migration run", openErr);
  const o = (opened as { outcome: string; run_id: string }[])[0];
  if (o.outcome === "mismatch")
    throw new MigrationError(`this account already has migration run ${o.run_id} for another input; clean it up before importing a changed file`);
  if (o.outcome === "embedder") throw embedderMismatch(o.run_id, (await currentRun(db, owner))?.embedder ?? "another", embedder.name);
  const run = o.run_id;
  if (o.outcome === "done") return await finishedReport(db, owner, run, input);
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
      p_owner_approved: m.owner_approved, p_evidence_count: m.evidence_count, p_cues: cues, p_merged: m.merged_from, p_max: opts.maxMemories ?? 0,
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
    // Set it only where nothing is set yet, then read back what is there: a
    // resume finds its own earlier value, anything else is reported.
    const { error } = await db.from("memories").update({ superseded_by: target })
      .eq("owner_id", owner).eq("id", self).is("superseded_by", null);
    fail(`set superseded_by on ${m.source_id}`, error);
    const { data: now, error: readErr } = await db.from("memories").select("superseded_by")
      .eq("owner_id", owner).eq("id", self).maybeSingle();
    fail(`read superseded_by on ${m.source_id}`, readErr);
    if (!now) skipped.push({ kind: "supersession", ref: m.source_id, reason: "its memory is gone" });
    else if (now.superseded_by !== target)
      skipped.push({ kind: "supersession", ref: m.source_id, reason: "its memory is already superseded by another memory; left as it was" });
    else supersessions++;
  }

  // Links through the map, as the owner's own (approved) links.
  let links = 0;
  const savedLinks = new Map<string, string>();
  for (const [i, l] of input.links.entries()) {
    const ref = `${l.from} -> ${l.to} (${l.type}, link ${i + 1})`;
    const from = memoryOf(l.from), to = memoryOf(l.to);
    if (!from) { skipped.push({ kind: "link", ref, reason: whyNot(l.from) }); continue; }
    if (!to) { skipped.push({ kind: "link", ref, reason: whyNot(l.to) }); continue; }
    if (from === to) { skipped.push({ kind: "link", ref, reason: "both ends were merged into the same memory" }); continue; }
    const [a, b] = SYMMETRIC.has(l.type) && to < from ? [to, from] : [from, to];
    // Two source links can land on the same two memories once records are
    // merged. The first is saved; the second is reported with its note.
    const key = `${a}|${b}|${l.type}`;
    const first = savedLinks.get(key);
    if (first) {
      skipped.push({ kind: "link", ref, reason: `the same link as ${first} once merged records share a memory${l.note ? `; its note was "${l.note}"` : ""}` });
      continue;
    }
    savedLinks.set(key, ref);
    const { data, error } = await db.rpc("migration_import_link", {
      p_owner: owner, p_run: run, p_from: a, p_to: b, p_type: l.type, p_note: l.note,
      p_max_per_memory: LINKS_PER_MEMORY, p_max_per_account: opts.maxLinks ?? 0,
    });
    fail(`save ${ref}`, error);
    const outcome = (data as { outcome: string }).outcome;
    if (outcome === "created" || outcome === "already") links++;
    else skipped.push({ kind: "link", ref, reason: ({
      other: "these two memories already had this link, made by someone else; it was left as it was",
      memory_cap: `one of its memories already has ${LINKS_PER_MEMORY} links`,
      account_cap: "the account reached its link cap",
      staged_memory: "one of its memories is waiting for review",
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
    if (r.outcome !== "created" && r.outcome !== "already") throw new MigrationError(`to-do ${t.source_id}: not saved (${r.outcome})`);
  }

  // Read the map again, last: every manifest id must have its row, and every
  // memory and to-do the run saved must still be there. One deleted since it
  // was saved is not counted as moved: the run can't finish until it is
  // cleaned up.
  const { unexplained, counts, todos: savedTodoCount } = await accountFor(db, owner, run, input);
  const report: MigrationReport = {
    migration_id: run, source_revision: input.source_revision, manifest_sha256: input.manifest_sha256,
    file_sha256: input.file_sha256, embedder: embedder.name, resumed, ...counts,
    archived: input.memories.filter(m => m.status === "archived").length,
    todos: savedTodoCount, links, supersessions,
    merged_into: input.memories.flatMap(m => m.merged_from.map(g => ({ source_id: g.source_id, into: m.source_id })))
      .sort((a, b) => (a.source_id < b.source_id ? -1 : 1)),
    skipped, not_carried: input.not_carried, auto_cues_rebuilt: input.auto_cues_rebuilt,
    unexplained, ok: unexplained.length === 0,
  };
  if (!report.ok) throw notFinished(unexplained);
  const { data: finished, error: doneErr } = await db.from("migration_runs")
    .update({ status: "done", completed_at: new Date().toISOString(), report })
    .eq("owner_id", owner).eq("id", run).eq("status", "running").select("id");
  fail("finish the run", doneErr);
  if ((finished ?? []).length !== 1)
    throw new MigrationError("the migration run was cleaned up or finished by another import while this one was finishing");
  return report;
}

/** What each count in a refused cleanup means. */
export const CLEANUP_BLOCKERS: Record<string, string> = {
  superseded_memories: "memories outside the run superseded by one of its memories",
  staged_supersedes: "staged writes that would replace one of its memories",
  outside_links: "links between its memories and memories outside it",
  project_outcomes: "project outcomes that are its memories",
  room_summaries: "meeting room summaries that are its memories",
  shares: "shares of its memories",
  dream_proposals: "dream proposals about its memories",
  provenance: "shared-by records on its memories",
  own_links: "links between its memories that the owner added",
  own_cues: "cues added to its memories after the import",
  edited_memories: "its memories edited since the import",
  edited_todos: "its to-dos changed since the import",
};

/** Removes what one run created, or refuses and says what is in the way. */
export async function cleanupRun(db: SupabaseClient, owner: string, run: string) {
  const { data, error } = await db.rpc("migration_cleanup", { p_owner: owner, p_run: run });
  fail("clean up the migration run", error);
  const r = data as Record<string, number | string>;
  if (r.outcome === "not_found") throw new MigrationError("this account has no migration run with that id");
  if (r.outcome === "blocked") {
    const { outcome: _o, ...rest } = r;
    const what = Object.entries(rest).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${CLEANUP_BLOCKERS[k] ?? k.replace(/_/g, " ")}: ${n}`);
    throw new MigrationError("cleanup was refused: the owner's own work is on the migration's memories, or rows outside it point at them; nothing was removed", what);
  }
  return r as { outcome: "removed"; memories: number; todos: number; links: number; recall_log_rows: number; map_rows: number };
}

/** The account's run, if any. */
export async function currentRun(db: SupabaseClient, owner: string) {
  const { data, error } = await db.from("migration_runs")
    .select("id, source_revision, manifest_sha256, file_sha256, embedder, status, created_at, completed_at")
    .eq("owner_id", owner).maybeSingle();
  fail("read the migration run", error);
  return data;
}
