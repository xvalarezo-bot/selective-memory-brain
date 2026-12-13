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

test("dates need their offset and a real day and time; the text is kept as written", () => {
  for (const bad of ["2025-02-30T10:00:00Z", "2025-03-01T10:00:00", "2025-03-01T24:00:00Z", "2025-03-01T10:61:00Z", "2025-03-01", "March 1 2025", "2025-03-01T10:00:00+15:00"]) {
    const problems = problemsOf(fixture(d => { d.memories[0].created_at = bad; }));
    assert.ok(problems.some(p => /node-a1: created_at must be the original date and time/.test(p)), `${bad}: ${JSON.stringify(problems)}`);
  }
  const ok = parseImport(...Object.values(fixture(d => { d.memories[0].created_at = "2025-03-01T10:00:00.123456+02:00"; })).slice(0, 2) as [string, string], REV);
  assert.equal(ok.memories[0].created_at, "2025-03-01T10:00:00.123456+02:00", "microseconds and the offset are kept");
  const due = problemsOf(fixture(d => { d.todos[0].due_on = "2027-02-30"; }));
  assert.ok(due.some(p => /todo-1: due_on must be a real date/.test(p)), JSON.stringify(due));
});

test("temporal cues: one line, a window that makes sense, no repeats, at most 12", () => {
  const t = (over: Record<string, unknown> = {}) => ({ kind: "temporal", cue_text: "reminder", fires_after: "2027-06-01T09:00:00Z", ...over });
  const cases: [unknown[], RegExp][] = [
    [[t({ fires_until: "2027-05-01T09:00:00Z" })], /fires_until must come after its fires_after/],
    [[t({ fired_at: "2027-05-01T09:00:00Z" })], /can't have fired before its fires_after/],
    [[t({ cue_text: "two\nlines" })], /temporal cue's text must be one line/],
    [[t(), t()], /the same temporal cue twice/],
    [Array.from({ length: 13 }, (_, i) => t({ cue_text: `reminder ${i}` })), /13 temporal cues; the limit is 12/],
    [[t({ fires_after: "2027-06-31T09:00:00Z" })], /temporal cue needs fires_after/],
  ];
  for (const [cues, want] of cases) {
    const problems = problemsOf(fixture(d => { d.memories[4].cues = cues; }));
    assert.ok(problems.some(p => want.test(p)), `${want} in ${JSON.stringify(problems)}`);
  }
});

test("a summary cue is made again from the summary; one that says something else is refused", () => {
  const f = fixture(d => { d.memories[0].cues = [{ kind: "semantic", cue_text: d.memories[0].summary, auto: true }, "foghorn schedule"]; });
  const p = parseImport(f.file, f.manifest, REV);
  assert.equal(p.auto_cues_rebuilt, 1);
  assert.deepEqual(p.memories[0].cues.map(c => c.text), ["foghorn schedule"]);
  const problems = problemsOf(fixture(d => { d.memories[0].cues = [{ kind: "semantic", cue_text: "an older summary", auto: true }]; }));
  assert.ok(problems.some(p => /summary cue \(auto\) that is not its summary/.test(p)), JSON.stringify(problems));
});

test("nothing in the file is dropped without a word: unknown fields are refused, known ones not carried are counted", () => {
  const problems = problemsOf(fixture(d => {
    d.memories[0].mood = "sunny";
    d.memories[1].memory_cues = [];
    d.extra_section = [];
    d.memory_links = [];
    d.links[0].weight = 2;
    d.todos[0].priority = "high";
    d.memories[2].status = "staged";
  }));
  for (const w of [/node-a1: has a field the import does not know \(mood\)/, /node-b2: has both cues and memory_cues/,
    /a section the import does not know \(extra_section\)/, /both links and memory_links/, /link 1: has a field the import does not know \(weight\)/,
    /to-do todo-1: has a field the import does not know \(priority\)/, /node-c3: is a staged write waiting for review; staged memories are not carried/])
    assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);

  const f = fixture(d => {
    d.memories[0].strength = 0.9; d.memories[0].fire_count = 4; d.memories[1].strength = 0.2;
    d.projects = [{ id: "p1" }]; d.dream_proposals = []; d.links[1].created_by = "claude";
  });
  const p = parseImport(f.file, f.manifest, REV);
  assert.deepEqual(p.not_carried, [
    { what: "link authors (a link is saved as the migration's)", count: 1 },
    { what: "memory fire counts (use starts again)", count: 1 },
    { what: "memory strength (set again from salience)", count: 2 },
    { what: "projects (an export's project boards)", count: 1 },
  ]);
});

test("no field quietly loses its value: a plain cue with reminder times, and a record with two names, are refused", () => {
  const problems = problemsOf(fixture(d => {
    d.memories[0].cues = [{ kind: "semantic", cue_text: "foghorn schedule", fires_after: "2027-06-01T09:00:00Z" }];
    d.memories[1].cues = [{ kind: "semantic", cue_text: "harbour tides", fired_at: "2027-06-01T09:00:00Z" }];
    d.memories[2].id = "node-other";
    d.todos[0].id = "todo-other";
  }));
  for (const w of [/node-a1: a plain \(semantic\) cue can't carry fires_after, fires_until or fired_at/,
    /node-b2: a plain \(semantic\) cue can't carry/, /node-c3: has both source_id and a different id/,
    /to-do todo-1: has both source_id and a different id/])
    assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);
  // Empty reminder fields on a plain cue, as an export writes them, and the same name twice, are fine.
  const f = fixture(d => {
    d.memories[0].cues = [{ kind: "semantic", cue_text: "foghorn schedule", fires_after: null, fires_until: null, fired_at: null }];
    d.memories[2].id = d.memories[2].source_id; d.todos[0].id = "todo-1";
  });
  const p = parseImport(f.file, f.manifest, REV);
  assert.deepEqual(p.memories[0].cues.map(c => c.text), ["foghorn schedule"]);
});

test("the file can't sneak a field past the check, and the manifest and export count are checked too", () => {
  // JSON can name a field after an inherited property; it is still unknown.
  const f = fixture(d => { d.memories[0].constructor = "x"; d.memories[1].toString = "y"; d.todos[0].hasOwnProperty = "z"; });
  const file = f.file.replace('"source_id":"node-c3"', '"source_id":"node-c3","__proto__":{"strength":1}');
  const problems = problemsOf({ file, manifest: f.manifest });
  for (const w of [/node-a1: has a field the import does not know \(constructor\)/, /node-b2: has a field the import does not know \(toString\)/,
    /todo-1: has a field the import does not know \(hasOwnProperty\)/, /node-c3: has a field the import does not know \(__proto__\)/])
    assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);
  const top = problemsOf(fixture(d => { d.count = d.memories.length + 1; }, m => { m.note = "extra"; m.entries[0].why = "extra"; }));
  for (const w of [/the export says it holds \d+ memories, but the file has \d+/, /the manifest has a field the import does not know \(note\)/,
    /manifest entry node-a1: has a field the import does not know \(why\)/])
    assert.ok(top.some(p => w.test(p)), `${w} in ${JSON.stringify(top)}`);
  const fine = fixture(d => { d.count = d.memories.length; });
  assert.equal(parseImport(fine.file, fine.manifest, REV).memories.length, parseImport(fixture().file, fixture().manifest, REV).memories.length);
});

test("the migration header holds only the source revision and the manifest fingerprint", () => {
  const f = fixture(d => { d.migration = { note: "extra", constructor: "x" }; });
  const file = f.file.replace('"source_revision":', '"__proto__":{"strength":1},"source_revision":');
  const problems = problemsOf({ file, manifest: f.manifest });
  for (const w of [/migration header has a field the import does not know \(note\)/, /migration header has a field the import does not know \(constructor\)/,
    /migration header has a field the import does not know \(__proto__\)/])
    assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);
  for (const bad of [undefined, "rev", ["x"]]) {
    const g = fixture(d => { d.migration = { source_revision: REV }; });
    const parsed = JSON.parse(g.file); parsed.migration = bad;
    const got = problemsOf({ file: JSON.stringify(parsed), manifest: g.manifest });
    assert.ok(got.some(p => /needs a migration header/.test(p)), `${JSON.stringify(bad)}: ${JSON.stringify(got)}`);
  }
  const ok = fixture();
  assert.ok(parseImport(ok.file, ok.manifest, REV).memories.length > 0);
});

test("nothing falls back or changes quietly: names, cue ids, summary cues with times, link notes, offsets", () => {
  const problems = problemsOf(fixture(d => {
    d.memories[0].source_id = 42; d.memories[0].id = "node-a1";
    d.todos[0].source_id = ""; d.todos[0].id = "todo-1";
    d.memories[1].cues = [{ kind: "semantic", cue_text: d.memories[1].summary, auto: true, fires_after: "2027-06-01T09:00:00Z" }];
    d.links[0].note = "two  spaces";
    d.memories[3].created_at = "2025-03-01T10:00:00+14:59";
  }));
  for (const w of [/memory #1: source_id must be text/, /to-do #1: source_id must be 1 to 200 characters/,
    /node-b2: a plain \(semantic\) cue can't carry fires_after/, /link 1: note must be one line with no hidden characters or extra spaces; the import does not change it/,
    /node-d4: created_at must be the original date and time/])
    assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);
  const f = fixture(d => { d.memories[0].cues = [{ id: "cue-1", kind: "semantic", cue_text: "foghorn schedule" }]; d.memories[3].created_at = "2025-03-01T10:00:00+14:00"; });
  const p = parseImport(f.file, f.manifest, REV);
  assert.deepEqual(p.not_carried.find(n => n.what.startsWith("cue ids")), { what: "cue ids (a cue gets a new id)", count: 1 });
  assert.equal(p.memories.find(m => m.source_id === "node-d4")!.created_at, "2025-03-01T10:00:00+14:00");
});

test("links: the same link twice, either way round for a link with no direction, or to itself, is refused", () => {
  const problems = problemsOf(fixture(d => {
    d.links.push({ from_node: "node-c3", to_node: "node-a1" });                  // related, the other way round
    d.links.push({ from_id: "node-e5", to_id: "node-a1", type: "supports" });     // the same supports link again
    d.links.push({ from_id: "node-a1", to_id: "node-a1", type: "caused" });
  }));
  for (const w of [/link 4: is the same link as link 1/, /link 5: is the same link as link 2/, /link 6: links node-a1 to itself/])
    assert.ok(problems.some(p => w.test(p)), `${w} in ${JSON.stringify(problems)}`);
  // A link with a direction may go both ways.
  const f = fixture(d => { d.links.push({ from_id: "node-a1", to_id: "node-e5", type: "caused" }, { from_id: "node-e5", to_id: "node-a1", type: "caused" }); });
  assert.equal(parseImport(f.file, f.manifest, REV).links.length, 5);
});

test("supersessions that go round in a circle, directly or through a merged record, are refused", () => {
  const self = problemsOf(fixture(d => { d.memories[1].superseded_by = "node-b2"; }));
  assert.ok(self.some(p => /node-b2: can't be superseded by itself/.test(p)), JSON.stringify(self));
  const loop = problemsOf(fixture(d => { d.memories[2].superseded_by = "node-b2"; }));
  assert.ok(loop.some(p => /memories node-b2 -> node-c3 -> node-b2 supersede each other in a circle/.test(p)), JSON.stringify(loop));
  const merged = problemsOf(fixture(d => { d.memories[1].superseded_by = "node-c3b"; d.memories[2].superseded_by = "node-b2"; }));
  assert.ok(merged.some(p => /supersede each other in a circle/.test(p)), JSON.stringify(merged));
});

test("evidence_count is carried, and must be a whole number from 1", () => {
  const f = fixture(d => { d.memories[0].evidence_count = 3; });
  assert.equal(parseImport(f.file, f.manifest, REV).memories[0].evidence_count, 3);
  assert.equal(parseImport(fixture().file, fixture().manifest, REV).memories[1].evidence_count, 1);
  const problems = problemsOf(fixture(d => { d.memories[0].evidence_count = 0.5; }));
  assert.ok(problems.some(p => /evidence_count must be a whole number/.test(p)), JSON.stringify(problems));
});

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

test("the reverse manifest sees every kind of change, and a new memory carries all it needs", () => {
  const map: MapRow[] = ["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(n => ({ source_id: `old-${n}`, memory_id: `m${n}`, outcome: "moved" as const }));
  const rem = (at: string) => ({ kind: "temporal", cue_text: `reminder at ${at}`, auto: false, fires_after: at, fires_until: null, fired_at: null });
  const baseline = exp([
    mem("m1", { status: "archived", archive_reason: null }), mem("m2", { status: "archived", archive_reason: "SUPERSEDED", superseded_by: "m3" }),
    mem("m3"), mem("m4"), mem("m5", { memory_cues: [...mem("m5").memory_cues, rem("2027-01-01T09:00:00Z")] }), mem("m6"),
    mem("m7", { evidence_count: 1 }),
    mem("m8", { status: "archived", archive_reason: "RETIRED", archived_at: "2026-10-01T00:00:00Z" }),
    mem("m9", { status: "staged", staged_supersedes: ["m3"], staged_reason: "a newer fact" }),
  ], {
    memory_links: [{ from_id: "m3", to_id: "m4", type: "related", note: "old note", status: "active" }],
    project_log: [{ id: "l1", text: "Synthetic step" }], dream_proposals: [{ id: "d1", reason: "synthetic", status: "pending" }],
  });
  const current = exp([
    mem("m1", { status: "archived", archive_reason: "RETIRED" }),
    mem("m2", { status: "archived", archive_reason: "SUPERSEDED", superseded_by: "m4" }),
    mem("m3", { owner_approved: true }), mem("m4"),
    // The reminder fired: that is use, not a change. A new reminder is one.
    mem("m5", { memory_cues: [...mem("m5").memory_cues, { ...rem("2027-01-01T09:00:00Z"), fired_at: "2027-01-01T09:00:05Z" }, rem("2027-02-01T09:00:00Z")] }),
    mem("m6", { memory_cues: mem("m6").memory_cues.filter(c => c.auto) }),
    mem("m7", { evidence_count: 5 }),
    // Restored and archived again between the exports: same status and reason, a new time.
    mem("m8", { status: "archived", archive_reason: "RETIRED", archived_at: "2026-12-05T00:00:00Z" }),
    mem("m9", { status: "staged", staged_supersedes: ["m4"], staged_reason: "a newer fact, corrected" }),
    // A new AI write that would replace a migrated memory: unsupported, and says which one.
    mem("s1", { status: "staged", staged_supersedes: ["m1"], staged_reason: "SUPERSEDED" }),
    // A new active memory the owner approved, with a reminder and more evidence: a checkpoint alone can't carry those.
    mem("n2", { owner_approved: true, evidence_count: 3, memory_cues: [...mem("n2").memory_cues, rem("2027-04-01T09:00:00Z")] }),
    mem("n1", { status: "archived", archive_reason: "RETIRED", archived_at: "2026-12-01T00:00:00Z", actor: "claude", owner_approved: true,
      evidence_count: 2, superseded_by: null,
      memory_cues: [...Array.from({ length: 9 }, (_, i) => ({ kind: "semantic", cue_text: `new cue ${i}`, auto: false })), rem("2027-03-01T09:00:00Z")] }),
  ], {
    memory_links: [{ from_id: "m3", to_id: "m4", type: "related", note: "new note", status: "active" }],
    project_log: [{ id: "l1", text: "Synthetic step, applied" }], dream_proposals: [{ id: "d1", reason: "synthetic", status: "rejected" }],
    shared: [{ memory_id: "m3", shared_by: "a friend's brain", shared_at: "2026-12-01T00:00:00Z" }],
  });
  const r = buildReverseManifest(baseline, current, map);
  const by = (kind: string) => r.changes.filter(c => c.kind === kind);
  assert.deepEqual(by("archive_reason_changed").map(c => [c.source_id, c.class, c.detail]), [["old-1", "decision", { from: null, to: "RETIRED", archived_at: null }]]);
  assert.deepEqual(by("evidence_count_changed").map(c => [c.source_id, c.class, c.detail]), [["old-7", "translation", { from: 1, to: 5 }]]);
  assert.deepEqual(by("archived_at_changed").map(c => [c.source_id, c.class, c.detail]),
    [["old-8", "decision", { from: "2026-10-01T00:00:00Z", to: "2026-12-05T00:00:00Z" }]]);
  assert.deepEqual(by("staged_changed").map(c => [c.source_id, c.class, c.detail]),
    [["old-9", "unsupported", { staged_supersedes_sources: ["old-4"], staged_reason: "a newer fact, corrected" }]]);
  // The same targets in the same order is no change, though the arrays are new objects.
  assert.deepEqual(buildReverseManifest(exp([mem("m9", { status: "staged", staged_supersedes: ["m3"] })]),
    exp([mem("m9", { status: "staged", staged_supersedes: ["m3"] })]), map).changes, []);
  assert.deepEqual(by("staged_memory").map(c => [c.class, c.detail]),
    [["unsupported", { summary: "Synthetic memory s1", staged_supersedes_sources: ["old-1"], staged_reason: "SUPERSEDED" }]]);
  const n2 = by("new_memory").find(c => c.memory_id === "n2")!;
  assert.equal(n2.class, "translation");
  assert.match(n2.action, /then mark it approved by the owner; add its reminders; carry its evidence count$/);
  // A to-do, project log, dream proposal or shared-by change shows what it was and what it is.
  assert.deepEqual(by("dream_proposal_changed")[0].detail, { id: "d1", reason: "synthetic",
    before: { id: "d1", reason: "synthetic", status: "pending" }, after: { id: "d1", reason: "synthetic", status: "rejected" } });
  assert.deepEqual(by("share_added").map(c => [c.class, (c.detail as any).after]),
    [["decision", { memory_id: "m3", shared_by: "a friend's brain", shared_at: "2026-12-01T00:00:00Z" }]]);
  assert.deepEqual(by("supersession_changed").map(c => [c.source_id, c.class, c.detail]), [["old-2", "translation", { from_source: "old-3", to_source: "old-4" }]]);
  assert.deepEqual(by("approval_changed").map(c => [c.source_id, c.class]), [["old-3", "decision"]]);
  assert.deepEqual(by("link_changed").map(c => [c.class, (c.detail as any).note]), [["translation", "new note"]]);
  assert.deepEqual(by("reminders_added").map(c => [c.source_id, c.class, (c.detail as any).added.map((x: any) => x.fires_after)]),
    [["old-5", "translation", ["2027-02-01T09:00:00Z"]]]);
  assert.deepEqual(by("reminders_removed"), [], "a reminder that fired is not removed");
  assert.deepEqual(by("cues_removed").map(c => c.source_id), ["old-6"]);
  assert.deepEqual(by("project_log_changed").map(c => c.class), ["decision"]);
  assert.deepEqual(by("dream_proposal_changed").map(c => c.class), ["decision"]);
  // A new archived memory with 9 cues needs reshaping, and its detail has everything the old brain needs.
  const n1 = by("new_memory")[0];
  assert.equal(n1.class, "translation");
  assert.match(n1.action, /archive it after the checkpoint; choose at most 6 of its 9 cues/);
  assert.deepEqual(Object.fromEntries(["status", "archive_reason", "archived_at", "actor", "owner_approved", "evidence_count", "created_at"]
    .map(k => [k, (n1.detail as any)[k]])),
    { status: "archived", archive_reason: "RETIRED", archived_at: "2026-12-01T00:00:00Z", actor: "claude", owner_approved: true, evidence_count: 2, created_at: mem("n1").created_at });
  assert.equal((n1.detail as any).cues.length, 9);
  assert.deepEqual((n1.detail as any).reminders, [{ text: "reminder at 2027-03-01T09:00:00Z", fires_after: "2027-03-01T09:00:00Z", fires_until: null }]);
  // Nothing changed means no change.
  assert.deepEqual(buildReverseManifest(baseline, baseline, map).changes, []);
  // Only the evidence count and the archive time differ: both are seen.
  const one = (over: Record<string, unknown>) => exp([mem("m1", { status: "archived", archive_reason: "RETIRED", ...over })]);
  const only = buildReverseManifest(one({ evidence_count: 1, archived_at: "2026-10-01T00:00:00Z" }),
    one({ evidence_count: 5, archived_at: "2026-12-05T00:00:00Z" }), map);
  assert.deepEqual(only.changes.map(c => c.kind).sort(), ["archived_at_changed", "evidence_count_changed"]);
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
