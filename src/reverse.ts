// Reverse converter for rollback path B: what changed in this brain since the
// first backup after the migration, sorted by how it could go back to the old
// brain. It only reads two exports and the migration map, and writes nothing.
//
// Each change is one of:
//   restorable   the old brain has a direct way to take it (a new active
//                memory with at most 6 cues as a checkpoint, an archive of the
//                source node, added cues)
//   translation  it needs reshaping first (an edit becomes a correction that
//                supersedes the old node; a new archived memory, or one with
//                more cues than the old brain keeps; a new supersession target;
//                added reminders; links and link notes, which are reconciled on
//                their own)
//   decision     the owner decides (deletions, restores from archive, a changed
//                archive reason or owner approval, removed cues and reminders,
//                to-dos, projects and their log, dream proposals, shares, and
//                anything with no source node)
//   unsupported  it does not go back (staged AI writes and staged links stay
//                waiting here)
// Use is not a change: strength, fire counts and a reminder firing are left
// out. Restorable and translation changes are put in batches of 25.

import { createHash } from "node:crypto";

export const REVERSE_FORMAT = "selective-memory-brain/reverse-manifest/v1";
export const REVERSE_BATCH = 25;
/** The old brain keeps at most this many cues per memory. */
export const OLD_BRAIN_MAX_CUES = 6;

export type ChangeClass = "restorable" | "translation" | "decision" | "unsupported";

export interface MapRow { source_id: string; memory_id: string | null; outcome: "moved" | "merged" | "excluded" }

export interface ReverseChange {
  n: number;
  class: ChangeClass;
  kind: string;
  memory_id?: string;
  /** The old brain's node this change goes back to, when there is one. */
  source_id?: string | null;
  /** Other source records folded into the same memory by the migration. */
  merged_source_ids?: string[];
  action: string;
  detail?: Record<string, unknown>;
}

export interface ReverseManifest {
  format: typeof REVERSE_FORMAT;
  baseline_sha256: string;
  current_sha256: string;
  map_sha256: string;
  counts: Record<ChangeClass, number>;
  changes: ReverseChange[];
  /** Change numbers, 25 at a time, restorable and translation only. */
  batches: number[][];
  sha256: string;
}

/** JSON with keys in a fixed order, so the same input always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object).sort().filter(k => (v as any)[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
const hash = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");

interface ExportMemory {
  id: string; summary: string; body: string | null; type: string; salience: number; valence: number;
  claim_kind: string | null; status: string; archive_reason: string | null; archived_at?: string | null;
  superseded_by: string | null; created_at: string; owner_approved?: boolean; actor?: string; evidence_count?: number;
  staged_supersedes?: string[] | null; staged_reason?: string | null;
  memory_cues?: { kind: string; cue_text: string; auto: boolean; fires_after?: string | null; fires_until?: string | null }[];
}

const memoriesOf = (e: any): ExportMemory[] => (Array.isArray(e?.memories) ? e.memories : []);
const cueSet = (m: ExportMemory) =>
  new Set((m.memory_cues ?? []).filter(c => c.kind === "semantic" && !c.auto).map(c => c.cue_text));
/** A reminder, by when it fires and its text; fired_at is use, not a change. */
const reminderSet = (m: ExportMemory) => new Map((m.memory_cues ?? []).filter(c => c.kind === "temporal")
  .map(c => [`${c.fires_after}|${c.fires_until ?? ""}|${c.cue_text}`, { text: c.cue_text, fires_after: c.fires_after ?? null, fires_until: c.fires_until ?? null }]));
/** What a staged write would replace, as source ids where they moved. */
const stagedTargets = (m: ExportMemory, sourceOf: Map<string, string>) =>
  [...(m.staged_supersedes ?? [])].map(id => sourceOf.get(id) ?? id).sort();
const linkKey = (l: any) => `${l.from_id}|${l.to_id}|${l.type}`;
const EDIT_FIELDS = ["summary", "body", "type", "claim_kind", "valence", "salience"] as const;

/** Builds the reverse manifest. `baseline` is the first export after the
 *  migration, `current` is an export now, `map` is the run's migration map. */
export function buildReverseManifest(baseline: unknown, current: unknown, map: MapRow[]): ReverseManifest {
  for (const [name, e] of [["baseline", baseline], ["current", current]] as const)
    if ((e as any)?.format !== "selective-memory-brain/v2") throw new Error(`the ${name} export is not a selective-memory-brain/v2 export`);

  // memory id -> the source node it came from (moved), and the merged ones.
  const sourceOf = new Map<string, string>();
  const mergedOf = new Map<string, string[]>();
  for (const r of map) {
    if (!r.memory_id) continue;
    if (r.outcome === "moved") sourceOf.set(r.memory_id, r.source_id);
    else if (r.outcome === "merged") mergedOf.set(r.memory_id, [...(mergedOf.get(r.memory_id) ?? []), r.source_id].sort());
  }
  const before = new Map(memoriesOf(baseline).map(m => [m.id, m]));
  const after = new Map(memoriesOf(current).map(m => [m.id, m]));
  const out: Omit<ReverseChange, "n">[] = [];
  const src = (id: string) => ({
    memory_id: id, source_id: sourceOf.get(id) ?? null,
    ...(mergedOf.get(id)?.length ? { merged_source_ids: mergedOf.get(id) } : {}),
  });
  const noSource = (id: string, kind: string, action: string) =>
    out.push({ class: "decision", kind, ...src(id), action: `${action}; it has no source node, so the owner decides` });

  const ordered = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => {
    const x = after.get(a) ?? before.get(a)!, y = after.get(b) ?? before.get(b)!;
    return x.created_at < y.created_at ? -1 : x.created_at > y.created_at ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
  for (const id of ordered) {
    const was = before.get(id), now = after.get(id);
    if (!was && now) {
      if (now.status === "staged") {
        out.push({ class: "unsupported", kind: "staged_memory", ...src(id), action: "an AI write waiting for review; it stays waiting here",
          detail: { summary: now.summary, staged_supersedes_sources: stagedTargets(now, sourceOf), staged_reason: now.staged_reason ?? null } });
        continue;
      }
      const cues = [...cueSet(now)].sort();
      const reshape: string[] = [];
      if (now.status === "archived") reshape.push("archive it after the checkpoint");
      if (cues.length > OLD_BRAIN_MAX_CUES) reshape.push(`choose at most ${OLD_BRAIN_MAX_CUES} of its ${cues.length} cues`);
      if (now.superseded_by) reshape.push("point it at the memory that replaced it once that one is back");
      // A checkpoint saves content and cues; these need their own step.
      if (now.owner_approved === true) reshape.push("mark it approved by the owner");
      if (reminderSet(now).size) reshape.push("add its reminders");
      if ((now.evidence_count ?? 1) > 1) reshape.push("carry its evidence count");
      out.push({
        class: reshape.length ? "translation" : "restorable", kind: "new_memory", memory_id: id, source_id: id,
        action: `checkpoint into the old brain with private review, source_id = this memory's id${reshape.length ? `; then ${reshape.join("; ")}` : ""}`,
        detail: {
          summary: now.summary, body: now.body, type: now.type, claim_kind: now.claim_kind, valence: now.valence,
          salience: now.salience, evidence_count: now.evidence_count ?? 1, status: now.status,
          archive_reason: now.archive_reason ?? null, archived_at: now.archived_at ?? null,
          superseded_by_source: now.superseded_by ? (sourceOf.get(now.superseded_by) ?? now.superseded_by) : null,
          actor: now.actor ?? null, created_at: now.created_at, owner_approved: now.owner_approved === true,
          cues, reminders: [...reminderSet(now).values()].sort((a, b) => (a.fires_after! < b.fires_after! ? -1 : 1)),
        },
      });
      continue;
    }
    if (was && !now) {
      out.push({ class: "decision", kind: "deleted_memory", ...src(id), action: "deleted here since the backup; the owner decides" });
      continue;
    }
    if (!was || !now) continue;
    const hasSource = sourceOf.has(id);

    const edited = EDIT_FIELDS.filter(f => (was as any)[f] !== (now as any)[f]);
    if (edited.length) {
      if (!hasSource) noSource(id, "edited_memory", `edited (${edited.join(", ")})`);
      else out.push({
        class: "translation", kind: "edited_memory", ...src(id),
        action: "write a correction that supersedes the source node",
        detail: { changed: edited, ...Object.fromEntries(edited.map(f => [f, (now as any)[f]])) },
      });
    }
    if (was.status !== now.status) {
      if (was.status === "active" && now.status === "archived") {
        if (!hasSource) noSource(id, "archived_memory", "archived");
        else out.push({
          class: "restorable", kind: "archived_memory", ...src(id), action: "archive the source node",
          detail: {
            archive_reason: now.archive_reason,
            superseded_by_source: now.superseded_by ? (sourceOf.get(now.superseded_by) ?? now.superseded_by) : null,
          },
        });
      } else {
        out.push({ class: "decision", kind: "status_changed", ...src(id), action: `status went from ${was.status} to ${now.status}; the owner decides` });
      }
    }
    if (was.status === now.status && now.status === "archived" && (was.archive_reason ?? null) !== (now.archive_reason ?? null))
      out.push({ class: "decision", kind: "archive_reason_changed", ...src(id), action: "the archive reason changed here; the owner decides",
        detail: { from: was.archive_reason ?? null, to: now.archive_reason ?? null, archived_at: now.archived_at ?? null } });
    else if (was.status === now.status && now.status === "archived" && (was.archived_at ?? null) !== (now.archived_at ?? null))
      // Restored and archived again between the two exports: same status and
      // reason, a new archive time. The old brain's archive time is the owner's call.
      out.push({ class: "decision", kind: "archived_at_changed", ...src(id), action: "it was archived again here at another time; the owner decides",
        detail: { from: was.archived_at ?? null, to: now.archived_at ?? null } });
    if ((was.evidence_count ?? 1) !== (now.evidence_count ?? 1)) {
      if (!hasSource) noSource(id, "evidence_count_changed", "its evidence count changed");
      else out.push({ class: "translation", kind: "evidence_count_changed", ...src(id),
        action: "carry the new evidence count to the source node",
        detail: { from: was.evidence_count ?? 1, to: now.evidence_count ?? 1 } });
    }
    if (was.status === "staged" && now.status === "staged" &&
        (stagedTargets(was, sourceOf).join("|") !== stagedTargets(now, sourceOf).join("|") || (was.staged_reason ?? null) !== (now.staged_reason ?? null)))
      out.push({ class: "unsupported", kind: "staged_changed", ...src(id),
        action: "an AI write still waiting for review whose proposal changed; it stays waiting here",
        detail: { staged_supersedes_sources: stagedTargets(now, sourceOf), staged_reason: now.staged_reason ?? null } });
    if ((was.superseded_by ?? null) !== (now.superseded_by ?? null) && !(was.status === "active" && now.status === "archived")) {
      const to = now.superseded_by ? (sourceOf.get(now.superseded_by) ?? now.superseded_by) : null;
      if (!hasSource) noSource(id, "supersession_changed", "what replaces it changed");
      else out.push({ class: now.superseded_by ? "translation" : "decision", kind: "supersession_changed", ...src(id),
        action: now.superseded_by ? "point the source node at its new replacement" : "it is no longer marked replaced; the owner decides",
        detail: { from_source: was.superseded_by ? (sourceOf.get(was.superseded_by) ?? was.superseded_by) : null, to_source: to } });
    }
    if ((was.owner_approved === true) !== (now.owner_approved === true))
      out.push({ class: "decision", kind: "approval_changed", ...src(id),
        action: `the owner ${now.owner_approved ? "approved it as a standing rule" : "took back its approval"} here; the owner decides`,
        detail: { owner_approved: now.owner_approved === true } });
    const ra = reminderSet(was), rb = reminderSet(now);
    const remAdded = [...rb].filter(([k]) => !ra.has(k)).map(([, v]) => v), remRemoved = [...ra].filter(([k]) => !rb.has(k)).map(([, v]) => v);
    if (remAdded.length) {
      if (!hasSource) noSource(id, "reminders_added", "reminders added");
      else out.push({ class: "translation", kind: "reminders_added", ...src(id), action: "add the reminders to the source node", detail: { added: remAdded } });
    }
    if (remRemoved.length)
      out.push({ class: "decision", kind: "reminders_removed", ...src(id), action: "reminders removed here; the owner decides", detail: { removed: remRemoved } });
    const a = cueSet(was), b = cueSet(now);
    const added = [...b].filter(c => !a.has(c)).sort(), removed = [...a].filter(c => !b.has(c)).sort();
    if (added.length) {
      if (!hasSource) noSource(id, "cues_added", "cues added");
      else if (b.size > OLD_BRAIN_MAX_CUES)
        out.push({ class: "translation", kind: "cues_added", ...src(id),
          action: `add cues to the source node, choosing at most ${OLD_BRAIN_MAX_CUES} in all`, detail: { added, total: b.size } });
      else out.push({ class: "restorable", kind: "cues_added", ...src(id), action: "add cues to the source node", detail: { added } });
    }
    if (removed.length)
      out.push({ class: "decision", kind: "cues_removed", ...src(id), action: "cues removed here; the owner decides", detail: { removed } });
  }

  // Links are reconciled on their own pass.
  const la = new Map((Array.isArray((baseline as any).memory_links) ? (baseline as any).memory_links : []).map((l: any) => [linkKey(l), l]));
  const lb = new Map((Array.isArray((current as any).memory_links) ? (current as any).memory_links : []).map((l: any) => [linkKey(l), l]));
  for (const k of [...new Set([...la.keys(), ...lb.keys()])].sort()) {
    const x: any = la.get(k), y: any = lb.get(k);
    const l: any = y ?? x;
    const ends = { type: l.type, from_source: sourceOf.get(l.from_id) ?? l.from_id, to_source: sourceOf.get(l.to_id) ?? l.to_id };
    if (x && y) {
      if ((x.note ?? null) === (y.note ?? null) && x.status === y.status) continue;
      if (y.status === "staged") { out.push({ class: "unsupported", kind: "link_staged", action: "a link waiting for review; it stays waiting here", detail: ends }); continue; }
      out.push({ class: "translation", kind: "link_changed", action: "reconcile with the old brain's links in their own pass",
        detail: { ...ends, note: y.note ?? null, status: y.status } });
      continue;
    }
    if (y?.status === "staged") { out.push({ class: "unsupported", kind: "link_staged", action: "a link waiting for review; it stays waiting here", detail: ends }); continue; }
    out.push({
      class: "translation", kind: y ? "link_added" : "link_removed",
      action: "reconcile with the old brain's links in their own pass",
      detail: { ...ends, note: l.note ?? null },
    });
  }

  // To-dos, projects and their log, dream proposals and shares: the owner decides.
  const sections = [
    ["todos", "id", "text", "todo", "to-do"], ["projects", "id", "title", "project", "project"],
    ["project_log", "id", "text", "project_log", "project log entry"],
    ["dream_proposals", "id", "reason", "dream_proposal", "dream proposal"],
    ["shared", "memory_id", "shared_by", "share", "shared-by record"],
  ] as const;
  for (const [section, idKey, key, kind, label] of sections) {
    const was = new Map((Array.isArray((baseline as any)[section]) ? (baseline as any)[section] : []).map((r: any) => [r[idKey], r]));
    const now = new Map((Array.isArray((current as any)[section]) ? (current as any)[section] : []).map((r: any) => [r[idKey], r]));
    for (const id of [...new Set([...was.keys(), ...now.keys()])].sort() as string[]) {
      const x: any = was.get(id), y: any = now.get(id);
      if (x && y && canonicalJson(x) === canonicalJson(y)) continue;
      out.push({
        class: "decision", kind: `${kind}_${!x ? "added" : !y ? "removed" : "changed"}`,
        action: `a ${label} changed here; the owner decides`, detail: { id, [key]: (y ?? x)[key], before: x ?? null, after: y ?? null },
      });
    }
  }

  const changes: ReverseChange[] = out.map((c, i) => ({ n: i + 1, ...c }));
  const counts = { restorable: 0, translation: 0, decision: 0, unsupported: 0 };
  for (const c of changes) counts[c.class]++;
  const batchable = changes.filter(c => c.class === "restorable" || c.class === "translation").map(c => c.n);
  const batches: number[][] = [];
  for (let i = 0; i < batchable.length; i += REVERSE_BATCH) batches.push(batchable.slice(i, i + REVERSE_BATCH));
  const body = {
    format: REVERSE_FORMAT, baseline_sha256: hash(baseline), current_sha256: hash(current), map_sha256: hash(map),
    counts, changes, batches,
  } as const;
  return { ...body, sha256: hash(body) };
}
