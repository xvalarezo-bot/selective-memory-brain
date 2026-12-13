// A synthetic import file and manifest for the migration importer's tests.
// Every name, date and text here is made up.
import { IMPORT_FORMAT, MANIFEST_FORMAT, sha256 } from "../../src/migration.js";

export const REV = "synthetic-source-rev-1";

export function baseMemories(): any[] {
  return [
    {
      source_id: "node-a1", summary: "Harbor lighthouse keeper rotates every Tuesday", body: "Synthetic: the keeper list lives in the blue binder.",
      type: "semantic", salience: 0.7, valence: 0.3, claim_kind: "FACT", status: "active",
      actor: "chatgpt", created_at: "2025-03-01T10:00:00.000Z", cues: ["foghorn schedule", "keeper rotation"],
    },
    {
      source_id: "node-b2", summary: "Greenhouse basil gets water at noon", body: "Synthetic: the old rule, later replaced.",
      type: "procedural", salience: 0.4, valence: -0.6, claim_kind: "INFERENCE", status: "archived",
      archive_reason: "SUPERSEDED", archived_at: "2025-05-01T08:30:00.000Z", superseded_by: "node-c3",
      actor: "claude", created_at: "2025-02-11T09:00:00.000Z", cues: ["basil watering"],
    },
    {
      source_id: "node-c3", summary: "Water the greenhouse basil before nine", body: null,
      type: "procedural", salience: 0.9, valence: 0, claim_kind: "DECISION", status: "active", owner_approved: true,
      actor: "blue", created_at: "2025-05-01T08:29:00.000Z", cues: ["basil before nine", "greenhouse morning"],
      merged_from: [{ source_id: "node-c3b", actor: "chatgpt", created_at: "2025-04-20T07:00:00.000Z", summary: "Basil is watered early in the day" }],
    },
    {
      // The same summary as node-a1, archived: it must stay its own memory.
      source_id: "node-d4", summary: "Harbor lighthouse keeper rotates every Tuesday", body: "Synthetic: an older copy with other text.",
      type: "semantic", salience: 0.2, valence: 0, claim_kind: null, status: "archived", archive_reason: null, archived_at: null,
      actor: "claude", created_at: "2024-12-01T12:00:00.000Z", cues: ["lighthouse copy"],
    },
    {
      source_id: "node-e5", summary: "Ferry trip to the pelican island in June", body: "Synthetic trip note.",
      type: "episodic", salience: 0.5, valence: 0.8, status: "active",
      actor: "chatgpt", created_at: "2025-06-02T15:45:00.000Z",
      cues: ["pelican island", { kind: "temporal", cue_text: "reminder at 2027-06-01T09:00:00.000Z", fires_after: "2027-06-01T09:00:00.000Z" }],
    },
  ];
}

export interface Fixture { file: string; manifest: string; data: any; manifestData: any }

/** Builds the file and its manifest; `edit` changes the file's data before
 *  it is written out, and `editManifest` the manifest's. */
export function fixture(edit: (d: any) => void = () => {}, editManifest: (m: any) => void = () => {}): Fixture {
  const data: any = {
    format: IMPORT_FORMAT,
    memories: baseMemories(),
    excluded: [{ source_id: "node-f6", reason: "a test entry the conversion dropped", actor: "claude", created_at: "2025-01-05T00:00:00.000Z", summary: "Scratch test entry" }],
    links: [
      { from_node: "node-a1", to_node: "node-c3", strength: 0.7 },
      { from_id: "node-e5", to_id: "node-a1", type: "supports", note: "same harbor trip" },
      { from_node: "node-b2", to_node: "node-f6", strength: 0.2 },
    ],
    todos: [
      { source_id: "todo-1", text: "Buy pelican feed", due_on: "2027-02-01", status: "open", added_by: "chatgpt", created_at: "2025-06-03T10:00:00.000Z" },
      { source_id: "todo-2", text: "Paint the lighthouse door", status: "done", added_by: "claude", completed_by: "blue",
        created_at: "2025-04-01T10:00:00.000Z", completed_at: "2025-04-09T10:00:00.000Z" },
    ],
  };
  edit(data);
  const manifestData: any = { format: MANIFEST_FORMAT, source_revision: REV, entries: manifestEntries(data) };
  editManifest(manifestData);
  const manifest = JSON.stringify(manifestData);
  data.migration = { source_revision: REV, manifest_sha256: sha256(manifest), ...(data.migration ?? {}) };
  return { file: JSON.stringify(data), manifest, data, manifestData };
}

/** A manifest that lists exactly what the file holds. */
export function manifestEntries(data: any) {
  const entries: { source_id: string; outcome: string }[] = [];
  for (const m of data.memories ?? []) {
    entries.push({ source_id: m.source_id ?? m.id, outcome: "moved" });
    for (const g of m.merged_from ?? []) entries.push({ source_id: g.source_id, outcome: "merged" });
  }
  for (const e of data.excluded ?? []) entries.push({ source_id: e.source_id, outcome: "excluded" });
  return entries;
}
