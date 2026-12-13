// The migration importer's preflight and the reverse converter, with
// synthetic data only. The database side is in test/e2e/migration.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MigrationError, parseImport, sha256 } from "../../src/migration.js";
import { buildReverseManifest, canonicalJson, REVERSE_BATCH, type MapRow } from "../../src/reverse.js";
import { REV, fixture } from "./migration-fixture.js";

function problemsOf(f: { file: string; manifest: string }, rev = REV): string[] {
  try { parseImport(f.file, f.manifest, rev); } catch (e) {
    assert.ok(e instanceof MigrationError, String(e));
    return e.problems.length ? e.problems : [e.message];
  }
  assert.fail("the import was expected to be refused");
}

test("a clean file reads every carried field", () => {
  const f = fixture();
  const p = parseImport(f.file, f.manifest, REV);
  assert.equal(p.file_sha256, sha256(f.file));
  assert.equal(p.manifest_sha256, sha256(f.manifest));
  assert.equal(p.memories.length, 5);
  const b2 = p.memories.find(m => m.source_id === "node-b2")!;
  assert.deepEqual(
    { claim: b2.claim_kind, valence: b2.valence, status: b2.status, reason: b2.archive_reason, at: b2.archived_at, actor: b2.actor, created: b2.created_at, sup: b2.superseded_by },
    { claim: "INFERENCE", valence: -0.6, status: "archived", reason: "SUPERSEDED", at: "2025-05-01T08:30:00.000Z", actor: "claude", created: "2025-02-11T09:00:00.000Z", sup: "node-c3" });
  const d4 = p.memories.find(m => m.source_id === "node-d4")!;
  assert.equal(d4.archive_reason, null, "no reason recorded stays empty");
  assert.equal(d4.archived_at, null);
  const e5 = p.memories.find(m => m.source_id === "node-e5")!;
  assert.deepEqual(e5.cues.map(c => c.kind), ["semantic", "temporal"]);
  assert.deepEqual(p.links.map(l => [l.from, l.to, l.type, l.note]), [
    ["node-a1", "node-c3", "related", "old strength 0.7"],
    ["node-e5", "node-a1", "supports", "same harbor trip"],
    ["node-b2", "node-f6", "related", "old strength 0.2"],
  ]);
  assert.equal(p.manifest.get("node-c3b"), "merged");
  assert.equal(p.todos.length, 2);
});

test("preflight lists every problem at once and saves nothing", () => {
  const problems = problemsOf(fixture(d => {
    const m = d.memories;
    m[0].summary = "[FACT] Harbor lighthouse keeper rotates every Tuesday";
    m[1].body = "Old rule [ARCHIVED_AS:MERGED]";
    m[2].summary = "x".repeat(501);
    m[3].cues = Array.from({ length: 13 }, (_, i) => `distinct pelican cue ${i}`);
    m[4].cues = ["the and of"];
    m[4].actor = "a".repeat(65);
    m[0].salience = 1.5;
    m[0].valence = -2;
    m[1].type = "dream";
    m[1].archive_reason = "LOST";
    m[4].body = "y".repeat(20001);
  }));
  const want = [/claim tag like \[FACT\]/, /\[ARCHIVED_AS:\.\.\.\] tag/, /501 characters; the limit is 500/, /13 cues besides the summary/,
    /only common words/, /actor .* 1 to 64/, /salience must be/, /valence must be/, /type must be/, /archive_reason must be one of/,
    /20001 characters; the limit is 20000/];
  for (const w of want) assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);
});

test("a long cue, a summary with a newline and an active memory with an archive reason are refused", () => {
  const problems = problemsOf(fixture(d => {
    d.memories[0].cues = ["c".repeat(201)];
    d.memories[4].summary = "Ferry trip\nto the pelican island";
    d.memories[0].archive_reason = "RETIRED";
  }));
  assert.ok(problems.some(p => /201 characters; the limit is 200/.test(p)), JSON.stringify(problems));
  assert.ok(problems.some(p => /must be one line/.test(p)));
  assert.ok(problems.some(p => /active memory can't have archive_reason/.test(p)));
});

test("two active memories with the same summary are refused; never merged", () => {
  const problems = problemsOf(fixture(d => { d.memories[4].summary = "Harbor lighthouse keeper rotates every Tuesday!"; }));
  assert.ok(problems.some(p => /same as active memory node-a1/.test(p)), JSON.stringify(problems));
});

test("an archived memory may share a live memory's summary", () => {
  assert.doesNotThrow(() => { const f = fixture(); parseImport(f.file, f.manifest, REV); });
});

test("the manifest must cover the file exactly, with matching outcomes", () => {
  const missing = problemsOf(fixture(() => {}, m => { m.entries = m.entries.filter((e: any) => e.source_id !== "node-e5"); }));
  assert.ok(missing.some(p => /moved record node-e5 in the import file is not in the manifest/.test(p)), JSON.stringify(missing));
  const extra = problemsOf(fixture(() => {}, m => { m.entries.push({ source_id: "node-zz", outcome: "moved" }); }));
  assert.ok(extra.some(p => /manifest entry node-zz \(moved\) is not in the import file/.test(p)));
  const wrong = problemsOf(fixture(() => {}, m => { m.entries.find((e: any) => e.source_id === "node-f6").outcome = "moved"; }));
  assert.ok(wrong.some(p => /node-f6 says moved, but the import file has it as excluded/.test(p)));
  const twice = problemsOf(fixture(d => { d.excluded.push({ source_id: "node-a1", reason: "again" }); }));
  assert.ok(twice.some(p => /node-a1 appears more than once/.test(p)));
});

test("the file is bound to its source revision and its manifest", () => {
  const f = fixture();
  assert.ok(problemsOf(f, "another-rev").some(p => /another source revision/.test(p)));
  const otherManifest = { ...f, manifest: f.manifest.replace("}", ' }') };
  assert.ok(problemsOf(otherManifest).some(p => /manifest_sha256 does not match/.test(p)));
});

test("an excluded record needs a reason", () => {
  const problems = problemsOf(fixture(d => { d.excluded[0].reason = ""; }));
  assert.ok(problems.some(p => /excluded record node-f6: needs a reason/.test(p)), JSON.stringify(problems));
});

// ---------------------------------------------------------------- reverse

const mem = (id: string, over: Record<string, unknown> = {}) => ({
  id, summary: `Synthetic memory ${id}`, body: null, type: "semantic", salience: 0.5, valence: 0, claim_kind: null,
  status: "active", archive_reason: null, superseded_by: null, created_at: `2025-01-0${id.length % 9 + 1}T00:00:00.000Z`,
  memory_cues: [{ kind: "semantic", cue_text: `Synthetic memory ${id}`, auto: true }, { kind: "semantic", cue_text: `cue ${id}`, auto: false }],
  ...over,
});
const exp = (memories: unknown[], extra: Record<string, unknown> = {}) => ({ format: "selective-memory-brain/v2", memories, memory_links: [], todos: [], projects: [], ...extra });

test("the reverse converter sorts each change by how it can go back", () => {
  const map: MapRow[] = [
    { source_id: "old-1", memory_id: "m1", outcome: "moved" },
    { source_id: "old-2", memory_id: "m2", outcome: "moved" },
    { source_id: "old-2b", memory_id: "m2", outcome: "merged" },
    { source_id: "old-3", memory_id: "m3", outcome: "moved" },
    { source_id: "old-4", memory_id: "m4", outcome: "moved" },
    { source_id: "old-5", memory_id: "m5", outcome: "moved" },
    { source_id: "old-6", memory_id: null, outcome: "excluded" },
  ];
  const baseline = exp([mem("m1"), mem("m2"), mem("m3"), mem("m4"), mem("m5")],
    { memory_links: [{ from_id: "m1", to_id: "m2", type: "related" }], todos: [{ id: "t1", text: "Synthetic to-do" }] });
  const cues = (id: string, n: number) => [{ kind: "semantic", cue_text: `Synthetic memory ${id}`, auto: true },
    ...Array.from({ length: n }, (_, i) => ({ kind: "semantic", cue_text: `cue ${id} ${i}`, auto: false }))];
  const current = exp([
    mem("m1", { summary: "Synthetic memory m1, corrected" }),
    mem("m2", { status: "archived", archive_reason: "SUPERSEDED", superseded_by: "m1" }),
    mem("m3", { memory_cues: [...cues("m3", 0), { kind: "semantic", cue_text: "cue m3", auto: false }, { kind: "semantic", cue_text: "new cue m3", auto: false }] }),
    mem("m4", { memory_cues: cues("m4", 7) }),
    mem("n1"), mem("n2", { status: "staged" }),
  ], { memory_links: [{ from_id: "m3", to_id: "m4", type: "supports" }], todos: [{ id: "t1", text: "Synthetic to-do, done" }] });

  const r = buildReverseManifest(baseline, current, map);
  const by = (kind: string) => r.changes.filter(c => c.kind === kind);
  assert.equal(by("edited_memory")[0].class, "translation");
  assert.equal(by("edited_memory")[0].source_id, "old-1");
  assert.deepEqual(by("archived_memory")[0], { ...by("archived_memory")[0], class: "restorable", source_id: "old-2", merged_source_ids: ["old-2b"] });
  assert.equal((by("archived_memory")[0].detail as any).superseded_by_source, "old-1");
  const added = by("cues_added");
  assert.deepEqual(added.map(c => [c.source_id, c.class]), [["old-3", "restorable"], ["old-4", "translation"]]);
  assert.deepEqual(by("cues_removed").map(c => c.source_id), ["old-4"]);
  assert.deepEqual(by("deleted_memory").map(c => [c.source_id, c.class]), [["old-5", "decision"]]);
  assert.deepEqual(by("new_memory").map(c => [c.memory_id, c.source_id, c.class]), [["n1", "n1", "restorable"]]);
  assert.deepEqual(by("staged_memory").map(c => c.class), ["unsupported"]);
  assert.deepEqual(by("link_added").map(c => (c.detail as any).from_source), ["old-3"]);
  assert.deepEqual(by("link_removed").map(c => c.class), ["translation"]);
  assert.deepEqual(by("todo_changed").map(c => c.class), ["decision"]);
  const total = Object.values(r.counts).reduce((a, b) => a + b, 0);
  assert.equal(total, r.changes.length);
  assert.deepEqual(r.batches.flat(), r.changes.filter(c => c.class === "restorable" || c.class === "translation").map(c => c.n));
  // The same input always gives the same manifest.
  assert.equal(buildReverseManifest(baseline, current, map).sha256, r.sha256);
});

test("the reverse manifest batches 25 at a time and needs two exports", () => {
  const map: MapRow[] = [];
  const current = exp(Array.from({ length: 60 }, (_, i) => mem(`new-${String(i).padStart(2, "0")}`)));
  const r = buildReverseManifest(exp([]), current, map);
  assert.deepEqual(r.batches.map(b => b.length), [REVERSE_BATCH, REVERSE_BATCH, 10]);
  assert.throws(() => buildReverseManifest({}, current, map), /baseline export/);
});

test("canonical JSON ignores key order", () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: null }] }), canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }));
});
