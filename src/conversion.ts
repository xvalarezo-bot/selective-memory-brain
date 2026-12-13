// Phase 2 of moving XV Brain into this brain: the conversion. It reads the old
// brain's data tree at one pinned commit, read-only, and turns it into the
// files the phase 1 importer takes: an import file, a manifest and a planned
// map, with a report. It writes nothing to either brain.
//
// The outputs hold real memory text, so they are written only where the
// operator points --out, which may not be inside this repository or the old
// brain's. The redacted report holds counts, source ids and field names only,
// never text, and is the one file meant to be shown to reviewers.
//
// What the conversion does, in order (the migration plan's phase 2):
//  1. Selection: the owner's memories (and unowned ones) that are final move;
//     every other memory is excluded and named by id only. Every source id is
//     in the manifest.
//  2. Tags: a leading claim tag ([FACT], [DECISION], ...) moves to claim_kind,
//     a leading [ARCHIVED_AS:...] to archive_reason. Other text tags stay text.
//  3. The self-model comes in as a procedural memory that is not a standing
//     rule (nothing is owner-approved; standing rules are picked after cutover).
//  4. Cues: common-word cues, cues that repeat the summary and expired
//     reminders are dropped; at most 12 cues are kept, strongest first. The
//     old vectors are never read into the output.
//  5. Duplicates: active memories whose summaries collide are listed with a
//     field-by-field comparison. Nothing is reworded or merged without the
//     owner's decisions file; until it settles every collision, the outputs
//     are drafts.
//  6. Preflight: the import file is checked with the importer's own parser,
//     which uses this brain's normalizeText and cue check.
//  7. Links: non-speculative links whose ends both move become related links,
//     one per pair, with the old strength in the note.
//  8. TODO-tagged active memories are listed; one becomes a to-do only when the
//     decisions file says so.
//  9. Deterministic: the same tree and decisions give byte-identical files.

import { execFileSync } from "node:child_process";
import { cueProblem, normalizeText, oneLine } from "./text.js";
import { ARCHIVE_REASONS, CLAIM_KINDS } from "./maintenance.js";
import { LINKS_PER_MEMORY } from "./neighbors.js";
import { IMPORT_FORMAT, MANIFEST_FORMAT, MigrationError, isoOrNull, parseImport, sha256 } from "./migration.js";

export const DECISIONS_FORMAT = "xv-brain-conversion/decisions/v1";
export const MAP_FORMAT = "xv-brain-conversion/planned-map/v1";
export const REPORT_FORMAT = "xv-brain-conversion/report/v1";
export const REDACTED_FORMAT = "xv-brain-conversion/report-redacted/v1";

const MAX_CUES = 12;
const MAX_REMINDERS = 12;
const MEMORY_TYPES = new Set(["episodic", "semantic", "procedural"]);
/** A leading claim tag, read as the importer reads one: any case, after
 *  leading space. */
const CLAIM_LEAD = new RegExp(`^\\s*\\[(${CLAIM_KINDS.join("|")})\\][ \\t]*(?:\\r?\\n)*`, "i");
const ARCHIVED_LEAD = /^\s*\[ARCHIVED_AS:([^\]\r\n]*)\][ \t]*(?:\r?\n)*/i;
/** What the importer refuses, so a draft can say which memory needs a decision. */
const CLAIM_ANYWHERE_LEAD = new RegExp(`^\\s*\\[(?:${CLAIM_KINDS.join("|")})\\]`, "i");
const ARCHIVED_ANYWHERE = /\[ARCHIVED_AS:/i;
/** The old brain's engine metadata envelope at the top of the self-model: one
 *  comment, ended by the first -->. */
const SELF_META = /^\s*<!-- XV_BRAIN_META (?:(?!-->)[^\n])*-->[ \t]*\r?\n?/;
const PAINFUL = -0.5;
/** Old node fields the report may name; any other field is counted under
 *  "(other fields)", so a field name can't carry text into the redacted report. */
const OLD_FIELDS = ["archived_at", "audience_principal_ids", "confidence", "fire_count", "last_fired", "linked_candidate_node_ids",
  "node_id", "omega_policy", "origin_body", "review_state", "schema_version", "visibility", "volatility_days"];

// ------------------------------------------------------------------ input

/** One cue row from the old brain's cue index, in index order. */
export interface OldCue {
  id: string; node_id: string; cue_kind: string | null; cue_text: string; weight: number;
  fires_after: string | null; fires_until: string | null;
}

export interface OldLink { from_node: string; to_node: string; link_strength: number | null; speculative: boolean; confirmed_count: number }

/** The old brain's data at one commit. Nodes are the node files as written. */
export interface Snapshot {
  revision: string;
  tree: string;
  committed_at: string;
  nodes: Record<string, any>[];
  cues: OldCue[];
  links: OldLink[];
}

/** The owner's decisions, kept private beside the outputs. Every entry names a
 *  source id. Nothing here is guessed by the conversion. */
export interface Decisions {
  /** An approved summary for a memory: a rewording in a duplicate group, or a
   *  shorter summary for one over 500 characters. */
  summaries: Record<string, string>;
  /** An approved body, only for a memory whose body still carries a tag the
   *  importer refuses after the conversion's own tag moves. */
  bodies: Record<string, string>;
  /** Approved merges: each `from` memory is folded into `into`. */
  merges: { into: string; from: string[] }[];
  /** Copy a TODO-tagged memory to the to-do list, or not. */
  todos: Record<string, "copy" | "skip">;
  /** The owner's own wording for a copied to-do, in place of the memory's
   *  summary. The memory keeps its summary. */
  todo_texts: Record<string, string>;
  /** What to do with TODO-tagged memories the todos list does not name. */
  todo_default: "copy" | "skip" | null;
  /** The claim kind for a memory whose text carries two different claim tags. */
  claim_kinds: Record<string, string | null>;
}

export const NO_DECISIONS: Decisions = { summaries: {}, bodies: {}, merges: [], todos: {}, todo_texts: {}, todo_default: null, claim_kinds: {} };

export interface ConvertOptions {
  /** The old brain's principal id for the owner, such as the one whose memories move. */
  principal: string;
  decisions?: Decisions;
  /** sha256 of the decisions file, recorded in the report. */
  decisions_sha256?: string | null;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
/** Own keys only: a source id like toString or __proto__ is just an id. */
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const get = <T>(o: Record<string, T>, k: string): T | undefined => (has(o, k) ? o[k] : undefined);
/** A plain record with no prototype, so any id is safe as a key. */
const record = <T>(entries: [string, T][] = []): Record<string, T> => Object.assign(Object.create(null), Object.fromEntries(entries));

/** Reads a decisions file. Unknown fields are refused, so a typo can't be
 *  ignored quietly. */
export function parseDecisions(bytes: string | Uint8Array): Decisions {
  let d: any;
  try { d = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { throw new MigrationError("the decisions file is not JSON"); }
  const problems: string[] = [];
  if (!isObj(d)) throw new MigrationError("the decisions file must be a JSON object");
  const known = new Set(["format", "summaries", "bodies", "merges", "todos", "todo_texts", "todo_default", "claim_kinds"]);
  for (const k of Object.keys(d)) if (!known.has(k)) problems.push(`the decisions file has a field the conversion does not know (${k.slice(0, 40)})`);
  if (d.format !== DECISIONS_FORMAT) problems.push(`the decisions file's format must be ${DECISIONS_FORMAT}`);
  const entries = (k: string, ok: (v: unknown) => boolean, what: string) => {
    const v = has(d, k) ? d[k] : {};
    if (!isObj(v)) { problems.push(`${k} must be an object of source id to ${what}`); return record(); }
    for (const [id, x] of Object.entries(v)) if (!ok(x)) problems.push(`${k}.${id.slice(0, 60)} must be ${what}`);
    return record(Object.entries(v));
  };
  const summaries = entries("summaries", v => typeof v === "string" && v.length > 0, "text");
  const bodies = entries("bodies", v => typeof v === "string" && v.length > 0, "text");
  const todos = entries("todos", v => v === "copy" || v === "skip", "copy or skip");
  const todo_texts = entries("todo_texts", v => typeof v === "string" && v.length > 0, "text");
  const claim_kinds = entries("claim_kinds", v => v === null || CLAIM_KINDS.includes(v as never), `one of ${CLAIM_KINDS.join(", ")} or null`);
  const td = d.todo_default ?? null;
  if (td !== null && td !== "copy" && td !== "skip") problems.push("todo_default must be copy, skip or null");
  const merges: { into: string; from: string[] }[] = [];
  if (d.merges !== undefined && !Array.isArray(d.merges)) problems.push("merges must be a list");
  for (const [i, m] of (Array.isArray(d.merges) ? d.merges : []).entries()) {
    if (!isObj(m) || typeof m.into !== "string" || !Array.isArray(m.from) || !m.from.length || !m.from.every((x: unknown) => typeof x === "string")
      || Object.keys(m).some(k => k !== "into" && k !== "from")) { problems.push(`merge ${i + 1} must be { into: source id, from: [source ids] }`); continue; }
    merges.push({ into: m.into, from: [...m.from] });
  }
  if (problems.length) throw new MigrationError("the decisions file was refused", problems);
  return { summaries, bodies, merges, todos, todo_texts, todo_default: td, claim_kinds } as Decisions;
}

// ---------------------------------------------------------- reading a tree

/** Reads the old brain's data tree at one commit of its git repository,
 *  without checking anything out or changing the repository. */
export function readTree(repo: string, revision: string): Snapshot {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new MigrationError("the revision must be a full 40-character commit id, so the pin can't move");
  // Replace refs and grafts could swap one object for another under the same
  // id, so they are turned off; git's own environment can't point elsewhere.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  env.GIT_NO_REPLACE_OBJECTS = "1";
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], { maxBuffer: 1 << 30, env });
  const text = (...args: string[]) => git(...args).toString("utf8").trim();
  let kind: string;
  try { kind = text("cat-file", "-t", revision); } catch { throw new MigrationError(`commit ${revision} is not in the repository at ${repo}`); }
  if (kind !== "commit") throw new MigrationError(`${revision} is a ${kind}, not a commit`);
  const tree = text("rev-parse", `${revision}^{tree}`);
  // Commit time in UTC from the epoch seconds, so the text does not depend on
  // the git version (some print +00:00, others Z).
  const committed_at = new Date(Number(text("show", "-s", "--format=%ct", revision)) * 1000).toISOString();
  const blobs = new Map<string, string>();
  const blobModes = new Map<string, string>();
  for (const entry of git("ls-tree", "-r", "-z", "--full-tree", revision).toString("utf8").split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, type, sha] = entry.slice(0, tab).split(" ");
    if (type === "blob") { blobs.set(entry.slice(tab + 1), sha); blobModes.set(entry.slice(tab + 1), mode); }
  }
  const blob = (path: string) => {
    const sha = blobs.get(path);
    if (!sha) throw new MigrationError(`${path} is not in the tree at ${revision}`);
    return git("cat-file", "blob", sha);
  };
  const parse = (path: string) => {
    try { return JSON.parse(blob(path).toString("utf8")); } catch (e) {
      if (e instanceof MigrationError) throw e;
      throw new MigrationError(`${path} at ${revision} is not JSON`);
    }
  };

  const nodes: Record<string, any>[] = [];
  const odd = [...blobs.keys()].filter(p => p.startsWith("nodes/") && !/^nodes\/[^/]+\.json$/.test(p));
  if (odd.length) throw new MigrationError(`nodes/ holds ${odd.length} ${odd.length === 1 ? "file that is" : "files that are"} not a node file (nodes/<id>.json): ${odd.slice(0, 5).join(", ")}`);
  for (const [path, mode] of blobModes) if (path.startsWith("nodes/") && mode !== "100644" && mode !== "100755")
    throw new MigrationError(`${path} is not a plain file`);
  for (const path of [...blobs.keys()].filter(p => /^nodes\/[^/]+\.json$/.test(p)).sort(byText)) {
    const n = parse(path);
    if (!isObj(n) || typeof n.id !== "string" || path !== `nodes/${n.id}.json`)
      throw new MigrationError(`${path} must hold a node whose id matches its file name`);
    nodes.push(n);
  }

  // The cue index: the shards its manifest lists, each checked against the
  // manifest's sha256, in the manifest's order.
  const manifest = parse("cue-index/manifest.json");
  if (!isObj(manifest) || !Array.isArray(manifest.shards)) throw new MigrationError("cue-index/manifest.json has no shards list");
  const cues: OldCue[] = [];
  const paths = new Set<string>(), indexes = new Set<number>();
  for (const s of manifest.shards) {
    if (!isObj(s) || typeof s.path !== "string") throw new MigrationError("cue-index/manifest.json lists a shard without a path");
    if (!Number.isSafeInteger(s.index) || s.index < 0) throw new MigrationError(`cue-index/manifest.json: shard ${s.path} needs a whole-number index`);
    if (typeof s.content_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(s.content_sha256))
      throw new MigrationError(`cue-index/manifest.json: shard ${s.path} needs its content_sha256`);
    if (paths.has(s.path)) throw new MigrationError(`cue-index/manifest.json lists ${s.path} twice`);
    if (indexes.has(s.index)) throw new MigrationError(`cue-index/manifest.json gives index ${s.index} to two shards`);
    paths.add(s.path); indexes.add(s.index);
  }
  const unlisted = [...blobs.keys()].filter(p => p.startsWith("cue-index/") && p !== "cue-index/manifest.json" && !paths.has(p));
  if (unlisted.length) throw new MigrationError(`cue-index/ holds files its manifest does not list: ${unlisted.slice(0, 5).join(", ")}`);
  const shards = [...manifest.shards].sort((a: any, b: any) => a.index - b.index);
  for (const s of shards) {
    const bytes = blob(s.path);
    if (sha256(bytes) !== s.content_sha256)
      throw new MigrationError(`${s.path} does not match the sha256 in cue-index/manifest.json`);
    let rows: unknown;
    try { rows = JSON.parse(bytes.toString("utf8")); } catch { throw new MigrationError(`${s.path} is not JSON`); }
    if (!Array.isArray(rows)) throw new MigrationError(`${s.path} must be a list of cues`);
    for (const r of rows) {
      if (!isObj(r) || typeof r.node_id !== "string" || typeof r.cue_text !== "string")
        throw new MigrationError(`${s.path} holds a cue without node_id or cue_text`);
      // Only what the conversion reads is kept; the old vectors are left behind.
      cues.push({
        id: str(r.id) ?? "", node_id: r.node_id, cue_kind: str(r.cue_kind), cue_text: r.cue_text,
        weight: typeof r.weight === "number" && Number.isFinite(r.weight) ? r.weight : 1,
        fires_after: str(r.fires_after), fires_until: str(r.fires_until),
      });
    }
  }

  const rawLinks = parse("links.json");
  if (!Array.isArray(rawLinks)) throw new MigrationError("links.json must be a list");
  const links: OldLink[] = rawLinks.map((l: any, i: number) => {
    if (!isObj(l) || typeof l.from_node !== "string" || typeof l.to_node !== "string")
      throw new MigrationError(`links.json entry ${i + 1} needs from_node and to_node`);
    return {
      from_node: l.from_node, to_node: l.to_node,
      link_strength: typeof l.link_strength === "number" && Number.isFinite(l.link_strength) ? l.link_strength : null,
      speculative: l.speculative === true, confirmed_count: typeof l.confirmed_count === "number" ? l.confirmed_count : 0,
    };
  });
  return { revision, tree, committed_at, nodes, cues, links };
}

// --------------------------------------------------------------- converting

interface Prepared {
  node: Record<string, any>;
  id: string;
  status: string;
  rawSummary: string;
  baseSummary: string;   // tags stripped, made one line: what collides before decisions
  summary: string;       // after the owner's decisions
  body: string | null;
  claims: string[];      // claim tags found, in order, distinct
  claim_kind: string | null;
  archive_reason: string | null;
  metaStripped: boolean;
  summaryTagStripped: boolean;
  bodyTagRun: number;
  summaryTidied: boolean;
  /** Tag moves that need noting: an archive tag the new brain does not know, or one on an active memory. */
  archiveTagDropped: string | null;
  bodyNeedsDecision: boolean;
  /** The old summary is empty, or keeps a tag the importer refuses once leading tags are taken off. */
  noSummary: boolean;
  summaryTagLeft: boolean;
}

interface CueChoice { text: string; weight: number; order: number; kind: "semantic" | "temporal"; fires_after: string | null; fires_until: string | null; from: string }
interface DroppedCue { text: string; reason: string }

export interface ConversionResult {
  ready: boolean;
  files: { name: string; bytes: string }[];
  report: Record<string, any>;
  redacted: Record<string, any>;
}

const tally = (m: Record<string, number>, k: string, n = 1) => { m[k] = (has(m, k) ? m[k] : 0) + n; };
const sortedCounts = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).sort(([a], [b]) => byText(a, b)));

const KNOWN_REVIEW_STATES = new Set(["FINAL", "PENDING_REVIEW", "PROPOSED", "STAGED", "REJECTED", "DRAFT"]);
/** An archive time the importer can read, or none. */
/** The last moment a reminder date can mean in any time zone, or null when
 *  it is not a date: a plain day ends at noon UTC the next day (UTC-12). */
const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
function latestEnd(v: unknown): number | null {
  if (typeof v !== "string") return null;
  if (PLAIN_DAY.test(v)) { const t = Date.parse(`${v}T00:00:00Z`); return Number.isNaN(t) ? null : t + 36 * 3600_000; }
  const iso = isoOrNull(v);
  return iso ? Date.parse(iso) : null;
}

function archivedAt(n: Record<string, any>): string | null {
  const v = isoOrNull(n.archived_at);
  return typeof v === "string" ? v : null;
}

/** Owner and review state, read as the old brain reads them: the node's own
 *  field first, then its Omega policy. */
function ownerOf(n: Record<string, any>): string | null {
  if (typeof n.owner_principal_id === "string") return n.owner_principal_id;
  return isObj(n.omega_policy) && typeof n.omega_policy.owner_principal_id === "string" ? n.omega_policy.owner_principal_id : null;
}
function reviewOf(n: Record<string, any>): string | null {
  if (typeof n.review_state === "string") return n.review_state;
  return isObj(n.omega_policy) && typeof n.omega_policy.review_state === "string" ? n.omega_policy.review_state : null;
}

/** Takes leading claim and archive tags off a text, in any order and case. */
function takeTags(text: string): { rest: string; kinds: string[]; archives: string[] } {
  const kinds: string[] = [], archives: string[] = [];
  let rest = text;
  for (;;) {
    const a = ARCHIVED_LEAD.exec(rest);
    if (a) { archives.push(a[1].trim().toUpperCase()); rest = rest.slice(a[0].length); continue; }
    const c = CLAIM_LEAD.exec(rest);
    if (c) { kinds.push(c[1].toUpperCase()); rest = rest.slice(c[0].length); continue; }
    return { rest, kinds, archives };
  }
}

/** Converts one snapshot. Pure: the same snapshot and decisions give the same
 *  files, byte for byte. */
export function convert(snap: Snapshot, opts: ConvertOptions): ConversionResult {
  const d = opts.decisions ?? NO_DECISIONS;
  const problems: string[] = [];
  const byId = new Map<string, Record<string, any>>();
  for (const n of snap.nodes) {
    if (byId.has(n.id)) problems.push(`node ${n.id} appears twice in the tree`);
    byId.set(n.id, n);
  }

  // -------------------------------------------------------------- selection
  const moving: Prepared[] = [];
  // Text longer than the importer keeps in a map field stays only in the
  // private planned map.
  const MAP_TEXT = 20000;
  // Empty text, text over the importer's limit and dates it can't read are
  // left out of record-only fields (an original, merged or excluded summary,
  // author or date) and listed by id; the planned map keeps the old value.
  const mapOnly: { source_id: string; field: string; reason: string }[] = [];
  const fitMap = (id: string, field: string, text: string | null, limit = MAP_TEXT) => {
    if (text === null) return null;
    if (text.length === 0) { mapOnly.push({ source_id: id, field, reason: "empty" }); return null; }
    if (text.length > limit) { mapOnly.push({ source_id: id, field, reason: "over the importer's limit" }); return null; }
    return text;
  };
  const fitDate = (id: string, field: string, v: unknown) => {
    if (v === undefined || v === null) return null;
    const iso = isoOrNull(v);
    if (!iso) { mapOnly.push({ source_id: id, field, reason: "not a date and time with an offset" }); return null; }
    return iso;
  };
  const excluded: { source_id: string; reason: string; actor: string | null; created_at: string | null; summary: string | null }[] = [];
  const exclusions: Record<string, number> = record();
  let unowned = 0;
  for (const n of [...snap.nodes].sort((a, b) => byText(a.id, b.id))) {
    const owner = ownerOf(n);
    // Unowned: the node itself names no owner (its Omega policy may).
    if (typeof n.owner_principal_id !== "string") unowned++;
    if (owner !== null && owner !== opts.principal) {
      // Another family member's memory: named by id only.
      excluded.push({ source_id: n.id, reason: "another family member's memory; it stays in the old brain and its backup", actor: null, created_at: null, summary: null });
      tally(exclusions, "another family member's");
      continue;
    }
    const review = reviewOf(n);
    if (review !== "FINAL") {
      const state = review === null ? "none" : KNOWN_REVIEW_STATES.has(review) ? review : "another";
      excluded.push({ source_id: n.id, reason: `not final in the old brain (review state ${state}); it stays there until reviewed`,
        actor: fitMap(n.id, "excluded actor", str(n.actor), 64), created_at: fitDate(n.id, "excluded created_at", n.created_at),
        summary: fitMap(n.id, "excluded summary", str(n.summary)) });
      tally(exclusions, "the owner's, not final");
      continue;
    }
    moving.push(prepare(n, d, problems));
  }
  const movingIds = new Map(moving.map(p => [p.id, p]));

  // ------------------------------------------------- duplicates and merges
  // Groups of active memories whose summaries collide before any decision.
  // Decisions on claim kinds are only for memories whose text carries two.
  for (const id of Object.keys(d.claim_kinds)) {
    const p = movingIds.get(id);
    const choice = d.claim_kinds[id];
    if (!p) problems.push(`the decisions file chooses a claim kind for ${id}, which does not move`);
    else if (p.claims.length < 2) problems.push(`the decisions file chooses a claim kind for ${id}, whose text carries ${p.claims.length ? "one claim tag" : "none"}; there is nothing to choose`);
    else if (choice !== null && !p.claims.includes(choice)) problems.push(`the decisions file chooses ${choice} for ${id}, which carries ${p.claims.join(" and ")}; choose one of those or null`);
  }

  const groupsByKey = new Map<string, Prepared[]>();
  for (const p of moving) if (p.status === "active") {
    const k = normalizeText(p.baseSummary);
    if (!groupsByKey.has(k)) groupsByKey.set(k, []);
    groupsByKey.get(k)!.push(p);
  }
  const groups = [...groupsByKey.values()].filter(g => g.length > 1)
    .map(g => g.sort((a, b) => byText(a.id, b.id))).sort((a, b) => byText(a[0].id, b[0].id));
  const groupOf = new Map<string, number>();
  groups.forEach((g, i) => g.forEach(p => groupOf.set(p.id, i)));

  const hostOf = new Map<string, string>();        // merged source id -> the memory it folds into
  const mergedInto = new Map<string, string[]>();  // host -> merged source ids
  for (const [i, m] of d.merges.entries()) {
    const at = `merge ${i + 1} (into ${m.into})`;
    const ids = [m.into, ...m.from];
    if (new Set(ids).size !== ids.length) { problems.push(`${at}: lists a memory twice`); continue; }
    const bad = ids.filter(id => !movingIds.has(id) || movingIds.get(id)!.status !== "active");
    if (bad.length) { problems.push(`${at}: ${bad.join(", ")} ${bad.length > 1 ? "are not active memories" : "is not an active memory"} that moves`); continue; }
    if (ids.some(id => hostOf.has(id) || mergedInto.has(id))) { problems.push(`${at}: a memory is already in another merge`); continue; }
    const g = groupOf.get(m.into);
    if (g === undefined || ids.some(id => groupOf.get(id) !== g)) { problems.push(`${at}: only memories whose summaries collide can be merged`); continue; }
    for (const id of m.from) hostOf.set(id, m.into);
    mergedInto.set(m.into, [...m.from].sort(byText));
  }
  // A merged memory's summary and body are not imported, so they need no
  // decision; only a merged TODO's summary is used, as its to-do text.
  const todoGuest = (p: Prepared) => p.status === "active" && p.claim_kind === "TODO";
  for (const id of Object.keys(d.summaries)) {
    const p = movingIds.get(id);
    if (!p) problems.push(`the decisions file rewords ${id}, which does not move`);
    else if (hostOf.has(id) && !todoGuest(p)) problems.push(`the decisions file rewords ${id}, which is merged into ${hostOf.get(id)}; only a merged TODO's summary is used, as its to-do text`);
  }
  for (const id of Object.keys(d.bodies)) {
    const p = movingIds.get(id);
    if (!p) problems.push(`the decisions file gives a body for ${id}, which does not move`);
    else if (hostOf.has(id)) problems.push(`the decisions file gives a body for ${id}, which is merged into ${hostOf.get(id)}; its body is not imported`);
    else if (!p.bodyNeedsDecision) problems.push(`the decisions file gives a body for ${id}, whose body needs none; bodies are replaced only where a tag the importer refuses is left`);
  }
  for (const p of moving) {
    if (hostOf.has(p.id)) continue;
    const reworded = has(d.summaries, p.id);
    if (p.noSummary && !reworded) problems.push(`memory ${p.id} has no summary; give one in the decisions file`);
    if (p.summaryTagLeft && !reworded) problems.push(`memory ${p.id}'s summary still carries a tag the importer refuses; give its summary in the decisions file`);
    if (p.bodyNeedsDecision && !has(d.bodies, p.id)) problems.push(`memory ${p.id}'s body still carries a tag the importer refuses; give its body in the decisions file`);
  }

  // ------------------------------------------------------------- supersession
  const supersededBy = new Map<string, string>();
  const supersession: Record<string, number> = record();
  for (const n of [...snap.nodes].sort((a, b) => byText(a.id, b.id))) {
    for (const old of Array.isArray(n.supersedes_node_ids) ? n.supersedes_node_ids : []) {
      if (typeof old !== "string") continue;
      if (!byId.has(old)) { tally(supersession, "names a node not in the tree"); continue; }
      if (!movingIds.has(old)) { tally(supersession, "the replaced memory does not move"); continue; }
      if (old === n.id) { problems.push(`memory ${old} supersedes itself`); continue; }
      if (supersededBy.has(old) && supersededBy.get(old) !== n.id) { problems.push(`memory ${old} is superseded by both ${supersededBy.get(old)} and ${n.id}`); continue; }
      supersededBy.set(old, n.id);
      tally(supersession, movingIds.has(n.id) ? "carried" : "carried; the replacing memory does not move, so the importer lists it");
    }
  }
  // After a merge a supersession points at the memory its replacer folded into.
  const finalOf = (id: string) => hostOf.get(id) ?? id;
  const supersessorOf = (id: string) => { const s = supersededBy.get(id); return s === undefined ? null : finalOf(s); };
  for (const [host, guests] of [...mergedInto].sort(([a], [b]) => byText(a, b))) {
    const members = [host, ...guests];
    for (const id of members) if (supersessorOf(id) !== null && members.includes(finalOf(supersededBy.get(id)!)))
      problems.push(`merge into ${host}: ${id} is superseded by ${supersededBy.get(id)}, a memory in the same merge; the merged memory would supersede itself`);
    const by = new Set(members.map(supersessorOf));
    if (by.size > 1) problems.push(`merge into ${host}: its memories are superseded differently (${members.map(id => `${id} by ${supersededBy.get(id) ?? "none"}`).join(", ")}); merge only memories superseded the same way`);
  }

  // ------------------------------------------------------------------- cues
  const cuesOf = new Map<string, OldCue[]>();
  const cueCounts: Record<string, number> = record([["in_index", snap.cues.length]]);
  snap.cues.forEach(c => {
    if (!byId.has(c.node_id)) { tally(cueCounts, "for a node not in the tree"); return; }
    if (!movingIds.has(c.node_id)) { tally(cueCounts, "for a memory that does not move"); return; }
    if (!cuesOf.has(c.node_id)) cuesOf.set(c.node_id, []);
    cuesOf.get(c.node_id)!.push(c);
  });
  const committed = Date.parse(snap.committed_at);
  const dropped = new Map<string, DroppedCue[]>();
  const dropFor = (id: string, text: string, reason: string) => {
    if (!dropped.has(id)) dropped.set(id, []);
    dropped.get(id)!.push({ text, reason });
    tally(cueCounts, `dropped: ${reason}`);
  };
  const candidates = (p: Prepared): CueChoice[] => {
    const out: CueChoice[] = [];
    (cuesOf.get(p.id) ?? []).forEach((c, order) => {
      if (c.cue_kind === "temporal") {
        // Read as the importer reads a reminder: dates with their offset, so
        // no machine's time zone changes what is kept.
        // A reminder that is over in every time zone is expired, whatever its
        // date format; only a live one must have dates the importer reads.
        const end = latestEnd(c.fires_until ?? c.fires_after);
        if (end !== null && end < committed) { dropFor(p.id, c.cue_text, "expired reminder"); return; }
        const fa = isoOrNull(c.fires_after), fu = isoOrNull(c.fires_until);
        const text = oneLine(c.cue_text);
        if (!fa || fu === undefined || (fu && Date.parse(fu) <= Date.parse(fa)) || !text || text.length > 200) {
          dropFor(p.id, c.cue_text, "a reminder whose dates or text the new brain can't read"); return;
        }
        if (text !== c.cue_text) tally(cueCounts, "made one line");
        out.push({ text, weight: c.weight, order, kind: "temporal", fires_after: fa, fires_until: fu, from: p.id });
        return;
      }
      if (c.cue_kind !== "semantic") { dropFor(p.id, c.cue_text, "a cue kind that is not semantic or temporal"); return; }
      const text = oneLine(c.cue_text);
      if (text !== c.cue_text) tally(cueCounts, "made one line");
      if (cueProblem(text)) { dropFor(p.id, c.cue_text, "only common words"); return; }
      if (text.length > 200) { dropFor(p.id, c.cue_text, "longer than 200 characters"); return; }
      out.push({ text, weight: c.weight, order, kind: "semantic", fires_after: null, fires_until: null, from: p.id });
    });
    return out;
  };
  const chooseCues = (host: Prepared, pool: CueChoice[]) => {
    // Strongest first; ties keep index order. The host's own cues come before
    // a merged memory's at the same weight. A dropped cue is listed under the
    // memory it came from.
    const ranked = pool.map((c, i) => ({ c, i })).sort((a, b) => b.c.weight - a.c.weight || a.i - b.i).map(x => x.c);
    const seen = new Set([normalizeText(host.summary)]);
    const keep: CueChoice[] = [];
    const reminders = new Set<string>();
    for (const c of ranked) {
      const drop = (reason: string) => dropFor(c.from, c.text, reason);
      if (c.kind === "temporal") {
        const key = JSON.stringify([Date.parse(c.fires_after!), c.text]);
        if (reminders.has(key)) { drop("the same reminder twice"); continue; }
        if (reminders.size >= MAX_REMINDERS) { drop(`over ${MAX_REMINDERS} reminders; weaker than the ones kept`); continue; }
        reminders.add(key);
        keep.push(c);
        continue;
      }
      const norm = normalizeText(c.text);
      if (norm === normalizeText(host.summary)) { drop("repeats the summary, which is made into a cue again"); continue; }
      if (seen.has(norm)) { drop("repeats another cue"); continue; }
      if (keep.filter(k => k.kind === "semantic").length >= MAX_CUES) { drop(`over ${MAX_CUES}; weaker than the ones kept`); continue; }
      seen.add(norm);
      keep.push(c);
    }
    return keep;
  };

  // --------------------------------------------------------------- memories
  const memories: Record<string, any>[] = [];
  const claimCounts: Record<string, Record<string, number>> = { active: record(), archived: record() };
  const archiveCounts: Record<string, number> = record();
  const typeCounts: Record<string, number> = record();

  let painful = 0, selfModels = 0;
  // A merged memory keeps the highest salience of the memories folded together;
  // each one's own value stays in the private map.
  const clampSalience = (v: unknown) => (typeof v === "number" ? Math.min(1, Math.max(0, v)) : v);
  const mergedSalience = (host: Prepared, merged: Prepared[]) => {
    // Only finite numbers count; with none, the host's own value goes through
    // and preflight refuses it as before.
    const known = [host, ...merged].map(x => x.node.strength).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return known.length ? clampSalience(Math.max(...known)) : clampSalience(host.node.strength);
  };
  for (const p of moving) {
    if (hostOf.has(p.id)) continue;
    const merged = (mergedInto.get(p.id) ?? []).map(id => movingIds.get(id)!);
    const pool = [...candidates(p), ...merged.flatMap(candidates)];
    const cues = chooseCues(p, pool);
    tally(cueCounts, "kept", cues.length);
    const n = p.node;
    let type = n.type;
    if (type === "self") { type = "procedural"; selfModels++; }
    tally(typeCounts, MEMORY_TYPES.has(type) ? type : "(not a memory type)");
    tally(claimCounts[p.status === "archived" ? "archived" : "active"] ?? (claimCounts.other ??= {}), p.claim_kind ?? "(untagged)");
    if (p.status === "archived") tally(archiveCounts, p.archive_reason ?? "(none recorded)");
    if (p.status === "active" && typeof n.valence === "number" && n.valence <= PAINFUL) painful++;
    const superseded_by = supersessorOf(p.id);
    memories.push({
      source_id: p.id,
      original_summary: fitMap(p.id, "original_summary", p.rawSummary),
      summary: p.summary,
      body: p.body,
      type,
      salience: mergedSalience(p, merged),
      valence: n.valence,
      claim_kind: p.claim_kind,
      evidence_count: n.evidence_count ?? 1,
      status: p.status,
      archive_reason: p.status === "archived" ? p.archive_reason : null,
      archived_at: p.status === "archived" ? archivedAt(n) : null,
      actor: n.actor,
      created_at: n.created_at,
      owner_approved: false,
      cues: cues.map(c => c.kind === "temporal"
        ? { kind: "temporal", cue_text: c.text, fires_after: c.fires_after, fires_until: c.fires_until }
        : { kind: "semantic", cue_text: c.text }),
      superseded_by,
      merged_from: merged.map(g => ({ source_id: g.id, actor: fitMap(g.id, "merged actor", str(g.node.actor), 64),
        created_at: fitDate(g.id, "merged created_at", g.node.created_at), summary: fitMap(g.id, "merged summary", g.rawSummary) })),
    });
  }
  memories.sort((a, b) => byText(String(a.created_at), String(b.created_at)) || byText(a.source_id, b.source_id));

  // ----------------------------------------------------------------- links
  const linkCounts: Record<string, number> = record([["in_tree", snap.links.length]]);
  const pairs = new Map<string, { a: string; b: string; strengths: number[]; sources: number; old: { from: string; to: string }[] }>();
  const brokenByMerge: { from: string; to: string }[] = [];
  const notMoved: { from: string; to: string; reason: string }[] = [];
  for (const l of snap.links) {
    if (l.speculative) { tally(linkCounts, "dropped: speculative"); continue; }
    if (l.confirmed_count > 0) tally(linkCounts, "confirmations not carried");
    const missing = [l.from_node, l.to_node].filter(id => !byId.has(id));
    if (missing.length) { notMoved.push({ from: l.from_node, to: l.to_node, reason: "an end is not in the tree" }); tally(linkCounts, "dropped: an end is not in the tree"); continue; }
    const stays = [l.from_node, l.to_node].filter(id => !movingIds.has(id));
    if (stays.length) { notMoved.push({ from: l.from_node, to: l.to_node, reason: "an end does not move" }); tally(linkCounts, "dropped: an end does not move"); continue; }
    if (l.from_node === l.to_node) { notMoved.push({ from: l.from_node, to: l.to_node, reason: "links a memory to itself" }); tally(linkCounts, "dropped: links a memory to itself"); continue; }
    const a0 = hostOf.get(l.from_node) ?? l.from_node, b0 = hostOf.get(l.to_node) ?? l.to_node;
    if (a0 === b0) { brokenByMerge.push({ from: l.from_node, to: l.to_node }); tally(linkCounts, "dropped: both ends merged into one memory"); continue; }
    const [a, b] = byText(a0, b0) <= 0 ? [a0, b0] : [b0, a0];
    const key = JSON.stringify([a, b]);
    if (!pairs.has(key)) pairs.set(key, { a, b, strengths: [], sources: 0, old: [] });
    const pr = pairs.get(key)!;
    pr.sources++;
    pr.old.push({ from: l.from_node, to: l.to_node });
    if (l.link_strength !== null) pr.strengths.push(l.link_strength);
  }
  const allPairs = [...pairs.values()].sort((x, y) => byText(x.a, y.a) || byText(x.b, y.b)).map(pr => {
    const top = pr.strengths.length ? Math.max(...pr.strengths) : -Infinity;
    if (pr.sources === 1) return { top, link: pr.strengths.length ? { from_node: pr.a, to_node: pr.b, type: "related", strength: pr.strengths[0] } : { from_node: pr.a, to_node: pr.b, type: "related" } };
    tally(linkCounts, "old links folded into another pair", pr.sources - 1);
    const s = [...new Set(pr.strengths)].sort((x, y) => x - y);
    let note = `old strengths ${s.join(", ")}`;
    if (note.length > 300) note = `old strengths ${s[0]} to ${s[s.length - 1]} across ${pr.sources} links`;
    return { top, link: s.length ? { from_node: pr.a, to_node: pr.b, type: "related", note } : { from_node: pr.a, to_node: pr.b, type: "related" } };
  });
  // This brain keeps at most LINKS_PER_MEMORY links on a memory. Where the old
  // brain had more, the strongest stay and the rest are listed.
  const perMemory = new Map<string, number>();
  const overCap: { from: string; to: string }[] = [];
  const keptLinks = new Set<object>();
  for (const { link } of [...allPairs].sort((x, y) => y.top - x.top || byText(x.link.from_node, y.link.from_node) || byText(x.link.to_node, y.link.to_node))) {
    const [a, b] = [link.from_node, link.to_node];
    if ((perMemory.get(a) ?? 0) >= LINKS_PER_MEMORY || (perMemory.get(b) ?? 0) >= LINKS_PER_MEMORY) { overCap.push({ from: a, to: b }); continue; }
    perMemory.set(a, (perMemory.get(a) ?? 0) + 1); perMemory.set(b, (perMemory.get(b) ?? 0) + 1);
    keptLinks.add(link);
  }
  const links = allPairs.map(x => x.link).filter(l => keptLinks.has(l));
  // Every old link that was folded into one pair, whether by a merge or because
  // the old brain held the same pair twice, is listed by id.
  const folded = [...pairs.values()].filter(pr => pr.sources > 1).sort((x, y) => byText(x.a, y.a) || byText(x.b, y.b))
    .map(pr => ({ pair: [pr.a, pr.b], old_links: pr.old.sort((x, y) => byText(x.from, y.from) || byText(x.to, y.to)),
      by_merge: pr.old.some(o => hostOf.has(o.from) || hostOf.has(o.to)) }));
  if (overCap.length) tally(linkCounts, `dropped: over ${LINKS_PER_MEMORY} links on a memory; weaker than the ones kept`, overCap.length);
  linkCounts.pairs = links.length;

  // ------------------------------------------------------------------ to-dos
  // A merged memory's TODO is listed too, so a merge never drops a to-do choice.
  const todoTagged = moving.filter(p => p.status === "active" && p.claim_kind === "TODO");
  const todoIds = new Set(todoTagged.map(p => p.id));
  for (const id of Object.keys(d.todo_texts)) {
    if (!todoIds.has(id)) problems.push(`the decisions file gives to-do text for ${id}, which is not a TODO-tagged active memory that moves`);
    else if ((get(d.todos, id) ?? d.todo_default) !== "copy") problems.push(`the decisions file gives to-do text for ${id}, which is not copied to the to-do list`);
  }
  for (const id of Object.keys(d.todos)) if (!todoIds.has(id)) problems.push(`the decisions file has a to-do choice for ${id}, which is not a TODO-tagged active memory that moves`);
  const todos: Record<string, any>[] = [];
  const todoChoices: { source_id: string; choice: string | null }[] = [];
  for (const p of todoTagged.sort((a, b) => byText(a.id, b.id))) {
    const choice = get(d.todos, p.id) ?? d.todo_default;
    todoChoices.push({ source_id: p.id, choice });
    if (choice === "copy") {
      const given = get(d.todo_texts, p.id);
      const text = given ?? p.summary;
      if (given !== undefined && (given.length > 500 || oneLine(given) !== given)) problems.push(`the to-do text given for ${p.id} must be one line of 1 to 500 characters`);
      else if (!text || text.length > 500) problems.push(`the to-do copied from ${p.id} needs text of 1 to 500 characters; give it in todo_texts or its summary in the decisions file`);
      todos.push({ source_id: `todo-from-${p.id}`, text, status: "open", added_by: p.node.actor, created_at: p.node.created_at });
    }
  }
  const undecidedTodos = todoChoices.filter(t => t.choice === null).length;
  if (undecidedTodos) problems.push(`${undecidedTodos} TODO-tagged ${undecidedTodos === 1 ? "memory needs" : "memories need"} a choice: copy to the to-do list or skip`);

  // ------------------------------------------------- collisions still open
  const finalKeys = new Map<string, string[]>();
  for (const m of memories) if (m.status === "active") {
    const k = normalizeText(m.summary);
    if (!finalKeys.has(k)) finalKeys.set(k, []);
    finalKeys.get(k)!.push(m.source_id);
  }
  const openGroups = [...finalKeys.values()].filter(ids => ids.length > 1).map(ids => ids.sort(byText)).sort((a, b) => byText(a[0], b[0]));
  for (const ids of openGroups) problems.push(`active memories ${ids.join(", ")} still share a summary; reword or merge them in the decisions file`);
  const longSummaries = memories.filter(m => m.summary.length > 500).map(m => m.source_id);
  for (const id of longSummaries) problems.push(`memory ${id}'s summary is over 500 characters; give it a shorter one in the decisions file`);
  for (const p of moving) if (p.claims.length > 1 && !has(d.claim_kinds, p.id))
    problems.push(`memory ${p.id} carries claim tags ${p.claims.join(" and ")}; choose one in the decisions file`);

  // ---------------------------------------------------------- the files
  excluded.sort((a, b) => byText(a.source_id, b.source_id));
  const outcome = new Map<string, string>();
  for (const p of moving) outcome.set(p.id, hostOf.has(p.id) ? "merged" : "moved");
  for (const e of excluded) outcome.set(e.source_id, "excluded");
  const manifest = { format: MANIFEST_FORMAT, source_revision: snap.revision,
    entries: [...outcome].sort(([a], [b]) => byText(a, b)).map(([source_id, o]) => ({ source_id, outcome: o })) };
  const manifestBytes = json(manifest);
  const importFile = {
    format: IMPORT_FORMAT,
    migration: { source_revision: snap.revision, manifest_sha256: sha256(manifestBytes) },
    memories, excluded, links, todos,
  };
  const importBytes = json(importFile);

  // Preflight: the importer's own parser, with this brain's checks.
  let preflight: { passed: boolean; problems: string[]; not_carried: { what: string; count: number }[] };
  try {
    const parsed = parseImport(importBytes, manifestBytes, snap.revision);
    preflight = { passed: true, problems: [], not_carried: parsed.not_carried };
  } catch (e) {
    if (!(e instanceof MigrationError)) throw e;
    preflight = { passed: false, problems: e.problems.length ? e.problems : [e.message], not_carried: [] };
  }

  // Counts that reconcile: every node is moved, merged or excluded once.
  const total = snap.nodes.length;
  const moved = [...outcome.values()].filter(o => o === "moved").length;
  const mergedCount = [...outcome.values()].filter(o => o === "merged").length;
  if (moved + mergedCount + excluded.length !== total || outcome.size !== byId.size)
    problems.push(`the counts do not reconcile: ${moved} moved, ${mergedCount} merged and ${excluded.length} excluded, from ${total} nodes`);

  // Old fields with no place in this brain, counted. The owner, review state
  // and supersessions are read (selection, superseded_by), not stored; the
  // Omega policy is counted, since its sharing settings do not move.
  const notCarriedFields: Record<string, number> = record();
  const CARRIED = new Set(["id", "summary", "body", "type", "strength", "valence", "actor", "evidence_count", "status", "created_at",
    "owner_principal_id", "review_state", "supersedes_node_ids"]);
  for (const p of moving) for (const [k, v] of Object.entries(p.node)) {
    if (CARRIED.has(k) || v === null || v === undefined || (Array.isArray(v) && !v.length)) continue;
    if (k === "archived_at" && p.status === "archived" && archivedAt(p.node) !== null) continue;
    tally(notCarriedFields, OLD_FIELDS.includes(k) ? k : "(other fields)");
  }

  const groupReport = groups.map((g, i) => {
    // Identical means the old text itself, tags included.
    const identical = g.every(p => p.node.body === g[0].node.body && p.rawSummary === g[0].rawSummary);
    const fields = compareGroup(g, { supersededBy, cuesOf, snap });
    const status = g.every(p => hostOf.has(p.id) || mergedInto.has(p.id)) ? "merged"
      : openGroups.some(ids => ids.some(id => g.some(p => p.id === id))) ? "open" : "reworded";
    return { group: i + 1, members: g.map(p => p.id), identical_text: identical,
      claim_kinds: g.map(p => p.claim_kind), differing_fields: fields.differ, status, detail: fields.detail };
  });

  const countsOut = {
    nodes_in_tree: total,
    moved, merged: mergedCount, excluded: excluded.length,
    exclusions: sortedCounts(exclusions),
    unowned_moved: moving.filter(p => typeof p.node.owner_principal_id !== "string").length,
    unowned_in_tree: unowned,
    active: memories.filter(m => m.status === "active").length,
    archived: memories.filter(m => m.status === "archived").length,
    types: sortedCounts(typeCounts),
    self_models_as_procedural: selfModels,
    claim_kinds_active: sortedCounts(claimCounts.active),
    claim_kinds_archived: sortedCounts(claimCounts.archived),
    archive_reasons: sortedCounts(archiveCounts),
    painful_active: painful,
    summaries_claim_tag_moved: moving.filter(p => p.summaryTagStripped).length,
    summaries_made_one_line: moving.filter(p => p.summaryTidied).length,
    summaries_reworded: Object.keys(d.summaries).filter(id => movingIds.has(id) && !hostOf.has(id)).length,
    bodies_repeated_claim_tag: moving.filter(p => p.bodyTagRun > 1).length,
    engine_metadata_removed: moving.filter(p => p.metaStripped).length,
    cues: sortedCounts(cueCounts),
    links: sortedCounts(linkCounts),
    supersessions: sortedCounts(supersession),
    duplicate_groups: groups.length,
    duplicate_members: groups.reduce((a, g) => a + g.length, 0),
    identical_text_groups: groupReport.filter(g => g.identical_text).length,
    groups_with_error_or_decision: groups.filter(g => g.some(p => p.claim_kind === "ERROR" || p.claim_kind === "DECISION")).length,
    summaries_over_500: moving.filter(p => p.baseSummary.length > 500).length,
    todo_tagged_active: todoTagged.length,
    todos_copied: todos.length,
    todos_undecided: undecidedTodos,
    old_fields_not_carried: sortedCounts(notCarriedFields),
    archive_tags_left_empty: moving.filter(p => p.archiveTagDropped !== null).length,
    bodies_given_by_decision: moving.filter(p => p.bodyNeedsDecision && has(d.bodies, p.id)).length,
    text_kept_in_map_only: mapOnly.length,
  };

  const mapRows = [...outcome].sort(([a], [b]) => byText(a, b)).map(([source_id, o]) => {
    const p = movingIds.get(source_id);
    if (!p) {
      const e = excluded.find(x => x.source_id === source_id)!;
      const n = byId.get(source_id)!;
      const own = e.summary !== null || e.actor !== null || e.created_at !== null || mapOnly.some(x => x.source_id === source_id);
      // The private map keeps the owner's old values even where the import leaves them out.
      return { source_id, outcome: o, destination: null, reason: e.reason, original_actor: e.actor ?? (own ? str(n.actor) : null),
        original_created_at: e.created_at ?? (own ? str(n.created_at) : null), original_summary: e.summary ?? (own ? str(n.summary) : null) };
    }
    return {
      source_id, outcome: o, destination: hostOf.get(source_id) ?? source_id, reason: null,
      original_actor: str(p.node.actor), original_created_at: str(p.node.created_at), original_summary: p.rawSummary,
      original_salience: typeof p.node.strength === "number" ? p.node.strength : null,
      summary: hostOf.has(source_id) ? null : p.summary, claim_kind: p.claim_kind, status: p.status, archive_reason: p.archive_reason,
      cues_dropped: dropped.get(source_id) ?? [],
    };
  });
  const map = { format: MAP_FORMAT, source_revision: snap.revision, rows: mapRows };

  const finalProblems = [...problems];
  const report = {
    format: REPORT_FORMAT,
    source_revision: snap.revision, source_tree: snap.tree, committed_at: snap.committed_at,
    principal: opts.principal, decisions_sha256: opts.decisions_sha256 ?? null,
    ready: finalProblems.length === 0 && preflight.passed,
    counts: countsOut,
    problems: finalProblems,
    preflight,
    approvals: {
      duplicate_groups: groupReport.map(g => ({ ...g, summaries: g.members.map(id => ({ source_id: id, summary: movingIds.get(id)!.rawSummary })) })),
      long_summaries: moving.filter(p => p.baseSummary.length > 500).map(p => ({ source_id: p.id, length: p.baseSummary.length, summary: p.baseSummary })),
      todos: todoChoices.map(t => ({ ...t, summary: movingIds.get(t.source_id)!.summary })),
      claim_conflicts: moving.filter(p => p.claims.length > 1).map(p => ({ source_id: p.id, claims: p.claims })),
    },
    links_not_carried: notMoved.sort((a, b) => byText(a.from, b.from) || byText(a.to, b.to)),
    links_broken_by_merge: brokenByMerge.sort((a, b) => byText(a.from, b.from) || byText(a.to, b.to)),
    links_over_cap: overCap.sort((a, b) => byText(a.from, b.from) || byText(a.to, b.to)),
    links_folded: folded,
    archive_tags_left_empty: moving.filter(p => p.archiveTagDropped !== null).map(p => ({ source_id: p.id, why: p.archiveTagDropped })),
    text_kept_in_map_only: mapOnly.sort((a, b) => byText(a.source_id, b.source_id) || byText(a.field, b.field)),
  };
  // The redacted report: counts, source ids and field names, never text.
  const redacted = {
    format: REDACTED_FORMAT,
    source_revision: snap.revision, source_tree: snap.tree, decisions_sha256: report.decisions_sha256,
    ready: report.ready,
    counts: countsOut,
    problems: finalProblems.length,
    preflight: { passed: preflight.passed, problems: preflight.problems.length },
    duplicate_groups: groupReport.map(({ detail: _d, ...g }) => g),
    long_summaries: report.approvals.long_summaries.map(l => ({ source_id: l.source_id, length: l.length })),
    todos: todoChoices,
    claim_conflicts: report.approvals.claim_conflicts,
    links_not_carried: report.links_not_carried.length,
    links_broken_by_merge: report.links_broken_by_merge.length,
    links_over_cap: report.links_over_cap.length,
    links_folded: { pairs: folded.length, by_merge: folded.filter(f => f.by_merge).length },
    archive_tags_left_empty: report.archive_tags_left_empty,
    text_kept_in_map_only: report.text_kept_in_map_only,
  };

  const suffix = report.ready ? "" : ".draft";
  const files = [
    { name: `import${suffix}.json`, bytes: importBytes },
    { name: `manifest${suffix}.json`, bytes: manifestBytes },
    { name: "planned-map.json", bytes: json(map) },
    { name: "report.json", bytes: json(report) },
    { name: "report.redacted.json", bytes: json(redacted) },
  ];
  files.push({ name: "SHA256SUMS", bytes: files.map(f => `${sha256(f.bytes)}  ${f.name}\n`).join("") });
  return { ready: report.ready, files, report, redacted };
}

/** Reads one node's text and tags. */
function prepare(n: Record<string, any>, d: Decisions, problems: string[]): Prepared {
  const id: string = n.id;
  const status = n.status;
  if (status !== "active" && status !== "archived") problems.push(`memory ${id}'s status is ${String(status)}, not active or archived`);
  if (!MEMORY_TYPES.has(n.type) && n.type !== "self") problems.push(`memory ${id}'s type is not one this brain has`);
  const rawSummary = typeof n.summary === "string" ? n.summary : "";
  if (n.body !== undefined && n.body !== null && typeof n.body !== "string") problems.push(`memory ${id}'s body is not text`);

  let body = typeof n.body === "string" ? n.body : "";
  // Only the self-model carries the engine's metadata comment.
  const metaStripped = n.type === "self" && SELF_META.test(body);
  if (metaStripped) body = body.replace(SELF_META, "");
  const fromBody = takeTags(body);
  body = fromBody.rest;
  const fromSummary = takeTags(rawSummary);
  const claims = [...new Set([...fromSummary.kinds, ...fromBody.kinds])];
  let claim_kind: string | null = claims.length === 1 ? claims[0] : null;
  const chosen = get(d.claim_kinds, id);
  if (chosen !== undefined && claims.length > 1 && (chosen === null || claims.includes(chosen))) claim_kind = chosen;

  // Archive tags: one known reason on an archived memory is its reason. Any
  // other is moved out of the text, left empty and listed in the report.
  let archive_reason: string | null = null, archiveTagDropped: string | null = null;
  const archives = [...new Set([...fromSummary.archives, ...fromBody.archives])];
  if (archives.length) {
    if (archives.length > 1) archiveTagDropped = "two different archive tags";
    else if (!ARCHIVE_REASONS.includes(archives[0] as never)) archiveTagDropped = "an archive tag this brain does not know";
    else if (status !== "archived") archiveTagDropped = "an archive tag on an active memory";
    else archive_reason = archives[0];
  }

  const baseSummary = oneLine(fromSummary.rest);
  const summaryTidied = baseSummary !== fromSummary.rest;
  const summary = get(d.summaries, id) ?? baseSummary;
  // A tag the importer would still refuse: the owner gives the text instead.
  const bodyNeedsDecision = CLAIM_ANYWHERE_LEAD.test(body) || ARCHIVED_ANYWHERE.test(body);
  const approvedBody = get(d.bodies, id);
  if (approvedBody !== undefined) body = approvedBody;
  const summaryTagLeft = CLAIM_ANYWHERE_LEAD.test(baseSummary) || ARCHIVED_ANYWHERE.test(baseSummary);
  return {
    node: n, id, status, rawSummary, baseSummary, summary, body: body === "" ? null : body,
    claims, claim_kind, archive_reason, metaStripped, summaryTagStripped: fromSummary.kinds.length + fromSummary.archives.length > 0,
    bodyTagRun: fromBody.kinds.length, summaryTidied, archiveTagDropped, bodyNeedsDecision,
    noSummary: !rawSummary, summaryTagLeft,
  };
}

/** Which fields differ inside a duplicate group, and their values (private). */
function compareGroup(g: Prepared[], ctx: { supersededBy: Map<string, string>; cuesOf: Map<string, OldCue[]>; snap: Snapshot }) {
  const neighbors = (id: string) => ctx.snap.links.filter(l => l.from_node === id || l.to_node === id)
    .map(l => (l.from_node === id ? l.to_node : l.from_node)).sort(byText);
  const supersedes = (id: string) => ctx.snap.nodes.filter(n => Array.isArray(n.supersedes_node_ids) && n.supersedes_node_ids.includes(id)).map(n => n.id).sort(byText);
  const values = (p: Prepared): Record<string, unknown> => ({
    summary: p.rawSummary,
    body: p.body,
    claim_kind: p.claim_kind,
    valence: p.node.valence,
    salience: p.node.strength,
    type: p.node.type,
    evidence_count: p.node.evidence_count,
    actor: p.node.actor,
    created_at: p.node.created_at,
    cues: (ctx.cuesOf.get(p.id) ?? []).map(c => normalizeText(c.cue_text)).sort(byText),
    links: neighbors(p.id),
    superseded_by: ctx.supersededBy.get(p.id) ?? null,
    supersedes: (Array.isArray(p.node.supersedes_node_ids) ? [...p.node.supersedes_node_ids] : []).sort(byText),
    replaced_by_nodes: supersedes(p.id),
  });
  const vals = g.map(values);
  const differ = Object.keys(vals[0]).filter(k => vals.some(v => JSON.stringify(v[k]) !== JSON.stringify(vals[0][k])));
  return { differ, detail: g.map((p, i) => ({ source_id: p.id, ...Object.fromEntries(differ.map(k => [k, vals[i][k]])) })) };
}
