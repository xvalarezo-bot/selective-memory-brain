// The phase 2 conversion from XV Brain's data tree, with synthetic data only.
// No real memory, cue or link from either brain appears here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  convert, parseDecisions, readTree, DECISIONS_FORMAT, NO_DECISIONS,
  type Decisions, type OldCue, type OldLink, type Snapshot,
} from "../../src/conversion.js";
import { IMPORT_FORMAT, MigrationError, parseImport, sha256 } from "../../src/migration.js";
import { checkOut, inside } from "../../scripts/convert-xv-brain.js";

const REV = "1".repeat(40);
const OWNER = "owner-1";

let seq = 0;
function node(id: string, over: Record<string, any> = {}): Record<string, any> {
  seq++;
  return {
    id, node_id: id, summary: `Synthetic memory ${id}`, body: `Synthetic body for ${id}.`, type: "semantic",
    strength: 0.5, valence: 0, actor: "claude", evidence_count: 1, status: "active",
    created_at: `2025-01-${String(10 + (seq % 15)).padStart(2, "0")}T09:00:00.000Z`,
    owner_principal_id: OWNER, review_state: "FINAL", supersedes_node_ids: [],
    ...over,
  };
}
function cue(node_id: string, cue_text: string, weight = 1, over: Partial<OldCue> = {}): OldCue {
  return { id: `cue-${node_id}-${cue_text}`, node_id, cue_kind: "semantic", cue_text, weight, fires_after: null, fires_until: null, ...over };
}
function link(from_node: string, to_node: string, over: Partial<OldLink> = {}): OldLink {
  return { from_node, to_node, link_strength: 0.4, speculative: false, confirmed_count: 0, ...over };
}
function snap(nodes: Record<string, any>[], cues: OldCue[] = [], links: OldLink[] = []): Snapshot {
  return { revision: REV, tree: "2".repeat(40), committed_at: "2026-06-01T12:00:00-04:00", nodes, cues, links };
}
function decisions(d: Partial<Decisions>): Decisions { return { ...NO_DECISIONS, ...d }; }
function run(s: Snapshot, d?: Decisions) { return convert(s, { principal: OWNER, decisions: d }); }
function fileOf(r: ReturnType<typeof run>, prefix: string) {
  const f = r.files.find(x => x.name.startsWith(prefix));
  assert.ok(f, `no ${prefix} file`);
  return JSON.parse(f.bytes);
}
const memoryOf = (r: ReturnType<typeof run>, id: string) => fileOf(r, "import").memories.find((m: any) => m.source_id === id);

// ---------------------------------------------------------------- selection

test("selection: the owner's final memories and unowned ones move; others are listed by id only", () => {
  const r = run(snap([
    node("n-own"),
    node("n-arch", { status: "archived" }),
    node("n-kid", { owner_principal_id: "kid-2", summary: "Private to another family member", body: "Not for the owner" }),
    node("n-partner", { owner_principal_id: "partner-3" }),
    node("n-unowned", { owner_principal_id: undefined, review_state: undefined, omega_policy: { owner_principal_id: OWNER, review_state: "FINAL" } }),
    node("n-pending", { review_state: "PENDING_REVIEW" }),
  ]));
  const c = r.report.counts;
  assert.deepEqual({ moved: c.moved, excluded: c.excluded, active: c.active, archived: c.archived, unowned_moved: c.unowned_moved, unowned_in_tree: c.unowned_in_tree },
    { moved: 3, excluded: 3, active: 2, archived: 1, unowned_moved: 1, unowned_in_tree: 1 });
  const imp = fileOf(r, "import");
  assert.deepEqual(imp.memories.map((m: any) => m.source_id).sort(), ["n-arch", "n-own", "n-unowned"]);
  const kid = imp.excluded.find((e: any) => e.source_id === "n-kid");
  assert.deepEqual({ actor: kid.actor, created: kid.created_at, summary: kid.summary }, { actor: null, created: null, summary: null });
  for (const f of r.files) assert.ok(!f.bytes.includes("Private to another family member"), `${f.name} holds no text from another member`);
  assert.match(imp.excluded.find((e: any) => e.source_id === "n-pending").reason, /not final/);
  const manifest = fileOf(r, "manifest");
  assert.deepEqual(manifest.entries.map((e: any) => e.source_id), ["n-arch", "n-kid", "n-own", "n-partner", "n-pending", "n-unowned"]);
});

test("counts reconcile: every node is moved, merged or excluded exactly once", () => {
  const nodes = [node("r-1"), node("r-2", { summary: "Same words" }), node("r-3", { summary: "Same words" }), node("r-4", { owner_principal_id: "kid-2" })];
  const r = run(snap(nodes), decisions({ merges: [{ into: "r-2", from: ["r-3"] }] }));
  const c = r.report.counts;
  assert.equal(c.moved + c.merged + c.excluded, c.nodes_in_tree);
  assert.deepEqual([c.moved, c.merged, c.excluded, c.nodes_in_tree], [2, 1, 1, 4]);
  assert.equal(fileOf(r, "manifest").entries.length, 4);
  assert.equal(fileOf(r, "planned-map").rows.length, 4);
  assert.equal(r.report.problems.length, 0);
  // A node listed twice can't reconcile.
  const twice = run(snap([node("r-1"), node("r-1")]));
  assert.ok(twice.report.problems.some((p: string) => /appears twice/.test(p)));
});

// -------------------------------------------------------------- tag parsing

test("tags: claim tags become claim_kind, archive tags become archive_reason, other text tags stay text", () => {
  const r = run(snap([
    node("t-fact", { body: "[FACT] Synthetic fact body. [NOTE] stays." }),
    node("t-double", { body: "[TODO]\n\n[TODO] Synthetic chore body." }),
    node("t-sum", { summary: "[ERROR] Synthetic outage summary", body: "[ERROR] Synthetic outage body." }),
    node("t-arch", { status: "archived", body: "[ARCHIVED_AS:MERGED]\n[DECISION] Synthetic decision body." }),
    node("t-arch-none", { status: "archived", body: "Synthetic archived body." }),
    node("t-plain", { body: "Synthetic untagged body." }),
  ]), decisions({ todo_default: "skip" }));
  const m = (id: string) => memoryOf(r, id);
  assert.deepEqual([m("t-fact").claim_kind, m("t-fact").body], ["FACT", "Synthetic fact body. [NOTE] stays."]);
  assert.deepEqual([m("t-double").claim_kind, m("t-double").body], ["TODO", "Synthetic chore body."]);
  assert.deepEqual([m("t-sum").claim_kind, m("t-sum").summary, m("t-sum").original_summary],
    ["ERROR", "Synthetic outage summary", "[ERROR] Synthetic outage summary"]);
  assert.deepEqual([m("t-arch").claim_kind, m("t-arch").archive_reason, m("t-arch").body], ["DECISION", "MERGED", "Synthetic decision body."]);
  assert.equal(m("t-arch-none").archive_reason, null);
  assert.equal(m("t-plain").claim_kind, null);
  const c = r.report.counts;
  assert.equal(c.bodies_repeated_claim_tag, 1);
  assert.equal(c.summaries_claim_tag_moved, 1);
  assert.deepEqual(c.archive_reasons, { "(none recorded)": 1, MERGED: 1 });
  assert.deepEqual(c.claim_kinds_active, { "(untagged)": 1, ERROR: 1, FACT: 1, TODO: 1 });
  assert.equal(r.report.preflight.passed, true, r.report.preflight.problems.join("; "));
});

test("tags: two different claim tags need the owner's choice", () => {
  const s = snap([node("t-mix", { summary: "[FACT] Synthetic mixed", body: "[INFERENCE] Synthetic mixed body." })]);
  const r = run(s);
  assert.equal(r.ready, false);
  assert.ok(r.report.problems.some((p: string) => /t-mix carries claim tags FACT and INFERENCE/.test(p)));
  assert.deepEqual(r.redacted.claim_conflicts, [{ source_id: "t-mix", claims: ["FACT", "INFERENCE"] }]);
  const settled = run(s, decisions({ claim_kinds: { "t-mix": "INFERENCE" } }));
  assert.equal(settled.ready, true, settled.report.problems.join("; "));
  assert.equal(memoryOf(settled, "t-mix").claim_kind, "INFERENCE");
});

test("tags: an archive tag the new brain does not know, or on an active memory, is a problem", () => {
  const r = run(snap([
    node("t-odd", { status: "archived", body: "[ARCHIVED_AS:LOST]\nSynthetic." }),
    node("t-live", { body: "[ARCHIVED_AS:MERGED]\nSynthetic." }),
  ]));
  assert.ok(r.report.problems.some((p: string) => /t-odd has archive tag LOST/.test(p)));
  assert.ok(r.report.problems.some((p: string) => /t-live is active but carries an archive tag/.test(p)));
});

test("self-model: moves as a procedural memory without the old engine's metadata", () => {
  const r = run(snap([node("s-self", { type: "self", body: "<!-- XV_BRAIN_META {\"v\":1} -->\nSynthetic way of working." })]));
  const m = memoryOf(r, "s-self");
  assert.deepEqual([m.type, m.body], ["procedural", "Synthetic way of working."]);
  assert.equal(r.report.counts.self_models_as_procedural, 1);
  assert.equal(r.report.counts.engine_metadata_removed, 1);
  assert.ok(!("standing_rule" in m) && !("rule" in m), "a self-model is never a standing rule");
});

test("fields: salience from the old strength, archived_at empty, nothing owner-approved, multi-line summaries made one line", () => {
  const r = run(snap([node("f-1", { strength: 1.4, valence: -0.7, summary: "Synthetic\nsplit  summary" })]));
  const m = memoryOf(r, "f-1");
  assert.deepEqual([m.salience, m.valence, m.archived_at, m.owner_approved, m.summary], [1, -0.7, null, false, "Synthetic split summary"]);
  assert.equal(r.report.counts.painful_active, 1);
  assert.equal(r.report.counts.summaries_made_one_line, 1);
});

// --------------------------------------------------------------------- cues

test("cues: common-word cues, cues repeating the summary and expired reminders are dropped; the 12 strongest stay", () => {
  const strong = Array.from({ length: 16 }, (_, i) => cue("c-1", `synthetic cue ${String.fromCharCode(97 + i)}`, 16 - i));
  const r = run(snap([node("c-1", { summary: "Synthetic cue holder" }), node("c-2")], [
    ...strong,
    cue("c-1", "the and of", 99),
    cue("c-1", "Synthetic cue holder", 98),
    cue("c-1", "Synthetic cue A", 0.5),
    cue("c-2", "old reminder", 1, { cue_kind: "temporal", fires_after: "2026-01-01T00:00:00Z", fires_until: "2026-01-02T00:00:00Z" }),
    cue("c-2", "next reminder", 1, { cue_kind: "temporal", fires_after: "2027-01-01T00:00:00Z", fires_until: "2027-01-02T00:00:00Z" }),
    cue("gone-node", "orphan cue"),
  ]));
  const kept = memoryOf(r, "c-1").cues.map((c: any) => c.cue_text);
  assert.deepEqual(kept, strong.slice(0, 12).map(c => c.cue_text), "the 12 strongest, strongest first");
  const c2 = memoryOf(r, "c-2").cues;
  assert.deepEqual(c2, [{ kind: "temporal", cue_text: "next reminder", fires_after: "2027-01-01T00:00:00Z", fires_until: "2027-01-02T00:00:00Z" }]);
  const counts = r.report.counts.cues;
  assert.equal(counts["dropped: only common words"], 1);
  assert.equal(counts["dropped: repeats the summary, which is made into a cue again"], 1);
  assert.equal(counts["dropped: repeats another cue"], 1);
  assert.equal(counts["dropped: over 12; weaker than the ones kept"], 4);
  assert.equal(counts["dropped: expired reminder"], 1);
  assert.equal(counts["for a node not in the tree"], 1);
  assert.equal(counts.kept, 13);
  const row = fileOf(r, "planned-map").rows.find((x: any) => x.source_id === "c-1");
  assert.equal(row.cues_dropped.length, 7, "each dropped cue is listed in the private map");
  assert.equal(r.report.preflight.passed, true, r.report.preflight.problems.join("; "));
});

test("cues: the old vectors never reach the outputs", () => {
  const r = run(snap([node("v-1")], [cue("v-1", "synthetic vector cue")]));
  for (const f of r.files) assert.ok(!/embedding/.test(f.bytes), `${f.name} mentions no embedding`);
});

// --------------------------------------------------------------- duplicates

function dupSnap() {
  return snap([
    node("d-1", { summary: "Synthetic shared summary", body: "[DECISION] Same body.", created_at: "2025-02-01T00:00:00.000Z" }),
    node("d-2", { summary: "Synthetic shared summary", body: "[DECISION] Same body.", created_at: "2025-02-02T00:00:00.000Z", valence: 0.3 }),
    node("d-3", { summary: "synthetic   SHARED summary!", body: "[ERROR] A different body.", created_at: "2025-02-03T00:00:00.000Z" }),
    node("e-1", { summary: "Synthetic other pair" }),
    node("e-2", { summary: "Synthetic other pair", body: "Different text." }),
    node("e-arch", { summary: "Synthetic other pair", status: "archived" }),
    node("x-1"),
  ], [cue("d-1", "synthetic d one"), cue("d-2", "synthetic d two")], [link("d-1", "d-2"), link("d-2", "x-1"), link("d-1", "x-1", { link_strength: 0.9 })]);
}

test("duplicates: active summaries that collide after normalizing are grouped; archived ones are not", () => {
  const r = run(dupSnap());
  const c = r.report.counts;
  assert.deepEqual([c.duplicate_groups, c.duplicate_members, c.identical_text_groups, c.groups_with_error_or_decision], [2, 5, 0, 1]);
  assert.equal(r.ready, false);
  assert.equal(r.report.problems.filter((p: string) => /still share a summary/.test(p)).length, 2);
  assert.ok(r.files.some(f => f.name === "import.draft.json") && !r.files.some(f => f.name === "import.json"), "an unsettled run writes drafts only");
  const g = r.redacted.duplicate_groups[0];
  assert.deepEqual(g.members, ["d-1", "d-2", "d-3"]);
  assert.deepEqual(g.differing_fields.sort(), ["body", "claim_kind", "created_at", "cues", "links", "summary", "valence"].sort());
  assert.equal(g.status, "open");
});

test("duplicates: identical text is found, and the redacted report holds no text", () => {
  const s = snap([
    node("i-1", { summary: "Synthetic twin", body: "[FACT] Twin body.", valence: 0.1, created_at: "2025-03-01T00:00:00.000Z" }),
    node("i-2", { summary: "Synthetic twin", body: "[FACT] Twin body.", valence: 0.2, created_at: "2025-03-01T00:00:00.000Z" }),
  ]);
  const r = run(s);
  assert.equal(r.report.counts.identical_text_groups, 1);
  assert.deepEqual(r.redacted.duplicate_groups[0].differing_fields, ["valence"]);
  const red = r.files.find(f => f.name === "report.redacted.json")!.bytes;
  assert.ok(!red.includes("Synthetic twin") && !red.includes("Twin body"), "no summary or body in the redacted report");
  assert.ok(r.files.find(f => f.name === "report.json")!.bytes.includes("Synthetic twin"), "the private report keeps the text for the owner");
});

test("decisions: an approved merge folds a memory in, pools its cues, remaps links and lists pairs the merge breaks", () => {
  const r = run(dupSnap(), decisions({
    merges: [{ into: "d-1", from: ["d-2"] }],
    summaries: { "d-3": "Synthetic reworded summary", "e-2": "Synthetic reworded pair" },
  }));
  assert.equal(r.ready, true, r.report.problems.concat(r.report.preflight.problems).join("; "));
  assert.ok(r.files.some(f => f.name === "import.json"));
  const host = memoryOf(r, "d-1");
  assert.equal(memoryOf(r, "d-2"), undefined);
  assert.deepEqual(host.merged_from.map((m: any) => [m.source_id, m.summary]), [["d-2", "Synthetic shared summary"]]);
  assert.deepEqual(host.cues.map((c: any) => c.cue_text), ["synthetic d one", "synthetic d two"]);
  assert.equal(memoryOf(r, "d-3").summary, "Synthetic reworded summary");
  assert.equal(memoryOf(r, "d-3").original_summary, "synthetic   SHARED summary!");
  const links = fileOf(r, "import").links;
  assert.deepEqual(links, [{ from_node: "d-1", to_node: "x-1", type: "related", note: "old strengths 0.4, 0.9" }]);
  assert.deepEqual(r.report.links_broken_by_merge, [{ from: "d-1", to: "d-2" }]);
  assert.equal(r.report.counts.merged, 1);
  assert.equal(r.report.counts.summaries_reworded, 2);
  assert.equal(fileOf(r, "manifest").entries.find((e: any) => e.source_id === "d-2").outcome, "merged");
  assert.equal(fileOf(r, "planned-map").rows.find((x: any) => x.source_id === "d-2").destination, "d-1");
  // The importer itself accepts what the converter wrote.
  const imp = r.files.find(f => f.name === "import.json")!.bytes;
  const man = r.files.find(f => f.name === "manifest.json")!.bytes;
  assert.equal(parseImport(imp, man, REV).memories.length, 6);
});

test("decisions: a merge outside its group, of an archived memory, or rewording a merged memory is refused", () => {
  const bad = (d: Partial<Decisions>, re: RegExp) => {
    const r = run(dupSnap(), decisions(d));
    assert.ok(r.report.problems.some((p: string) => re.test(p)), `expected ${re}: ${r.report.problems.join("; ")}`);
  };
  bad({ merges: [{ into: "d-1", from: ["e-1"] }] }, /only memories whose summaries collide/);
  bad({ merges: [{ into: "e-1", from: ["e-arch"] }] }, /e-arch is not an active memory/);
  bad({ merges: [{ into: "d-1", from: ["d-2"] }], summaries: { "d-2": "Synthetic" } }, /rewords d-2, which is merged into d-1/);
  bad({ merges: [{ into: "d-1", from: ["d-2"] }, { into: "d-3", from: ["d-2"] }] }, /already in another merge/);
  bad({ summaries: { "no-such": "Synthetic" } }, /rewords no-such, which does not move/);
});

test("long summaries: over 500 characters needs a shorter one", () => {
  const long = "Synthetic ".repeat(55).trim();
  const s = snap([node("l-1", { summary: long })]);
  const r = run(s);
  assert.ok(r.report.problems.some((p: string) => /l-1's summary is over 500/.test(p)));
  assert.deepEqual(r.redacted.long_summaries, [{ source_id: "l-1", length: long.length }]);
  assert.equal(r.report.preflight.passed, false);
  const ok = run(s, decisions({ summaries: { "l-1": "Synthetic shorter summary" } }));
  assert.equal(ok.ready, true, ok.report.problems.join("; "));
  assert.equal(memoryOf(ok, "l-1").original_summary, long);
});

// -------------------------------------------------------------------- links

test("links: speculative links, dangling ends and ends that stay are dropped; both directions fold into one pair", () => {
  const r = run(snap(
    [node("k-1"), node("k-2"), node("k-3"), node("k-kid", { owner_principal_id: "kid-2" })],
    [],
    [link("k-1", "k-2", { link_strength: 0.3, confirmed_count: 2 }), link("k-2", "k-1", { link_strength: 0.7 }), link("k-2", "k-3", { speculative: true }),
      link("k-3", "k-gone"), link("k-3", "k-kid"), link("k-3", "k-1", { link_strength: 0.2 })],
  ));
  assert.deepEqual(fileOf(r, "import").links, [
    { from_node: "k-1", to_node: "k-2", type: "related", note: "old strengths 0.3, 0.7" },
    { from_node: "k-1", to_node: "k-3", type: "related", strength: 0.2 },
  ]);
  const l = r.report.counts.links;
  assert.deepEqual([l.in_tree, l.pairs, l["dropped: speculative"], l["dropped: an end is not in the tree"], l["dropped: an end does not move"], l["old links folded into another pair"], l["confirmations not carried"]],
    [6, 2, 1, 1, 1, 1, 1]);
  assert.equal(r.report.links_not_carried.length, 2);
});

// --------------------------------------------------------------------- todos

test("todos: TODO-tagged active memories wait for a choice, then copy or skip", () => {
  const s = snap([
    node("o-1", { summary: "Synthetic chore one", body: "[TODO] Synthetic.", actor: "chatgpt" }),
    node("o-2", { summary: "Synthetic chore two", body: "[TODO] Synthetic." }),
    node("o-done", { summary: "Synthetic old chore", body: "[TODO] Synthetic.", status: "archived" }),
  ]);
  const pending = run(s);
  assert.equal(pending.report.counts.todos_undecided, 2);
  assert.ok(pending.report.problems.some((p: string) => /2 TODO-tagged memories need a choice/.test(p)));
  assert.deepEqual(pending.redacted.todos, [{ source_id: "o-1", choice: null }, { source_id: "o-2", choice: null }]);
  const r = run(s, decisions({ todos: { "o-1": "copy" }, todo_default: "skip" }));
  assert.equal(r.ready, true, r.report.problems.join("; "));
  const todos = fileOf(r, "import").todos;
  assert.equal(todos.length, 1);
  assert.deepEqual({ id: todos[0].source_id, text: todos[0].text, status: todos[0].status, by: todos[0].added_by },
    { id: "todo-from-o-1", text: "Synthetic chore one", status: "open", by: "chatgpt" });
  assert.ok(memoryOf(r, "o-1"), "the memory itself still moves");
  const stray = run(s, decisions({ todos: { "o-done": "copy" }, todo_default: "skip" }));
  assert.ok(stray.report.problems.some((p: string) => /o-done, which is not a TODO-tagged active memory/.test(p)));
});

// ----------------------------------------------------------------- preflight

test("preflight: the importer's own checks run on the converted file", () => {
  const r = run(snap([
    node("p-type", { type: "dream" }),
    node("p-actor", { actor: "x".repeat(65) }),
    node("p-sal", { strength: "high" }),
    node("p-val", { valence: 3 }),
    node("p-body", { body: "y".repeat(20001) }),
  ]));
  assert.equal(r.ready, false);
  assert.equal(r.report.preflight.passed, false);
  const all = r.report.preflight.problems.join("\n");
  for (const id of ["p-type", "p-actor", "p-sal", "p-val", "p-body"]) assert.ok(all.includes(id), `preflight names ${id}: ${all}`);
  assert.equal(r.redacted.preflight.problems, r.report.preflight.problems.length);
});

test("supersession: a replaced memory carries superseded_by; a replaced node not in the tree is counted", () => {
  const r = run(snap([node("u-old"), node("u-new", { supersedes_node_ids: ["u-old", "u-missing"] })]));
  assert.equal(memoryOf(r, "u-old").superseded_by, "u-new");
  assert.deepEqual(r.report.counts.supersessions, { carried: 1, "names a node not in the tree": 1 });
});

// ------------------------------------------------------------ the decisions file

test("decisions file: unknown fields and bad values are refused", () => {
  const good = { format: DECISIONS_FORMAT, summaries: { a: "Synthetic" }, merges: [{ into: "a", from: ["b"] }], todos: { c: "copy" }, todo_default: null, claim_kinds: { d: "FACT" } };
  assert.equal(parseDecisions(JSON.stringify(good)).merges.length, 1);
  const refused = (d: unknown, re: RegExp) => {
    try { parseDecisions(JSON.stringify(d)); } catch (e) {
      assert.ok(e instanceof MigrationError);
      assert.ok([e.message, ...e.problems].some(p => re.test(p)), [e.message, ...e.problems].join("; "));
      return;
    }
    assert.fail("expected a refusal");
  };
  refused({ ...good, sumaries: {} }, /does not know \(sumaries\)/);
  refused({ ...good, format: "other" }, /format must be/);
  refused({ ...good, todos: { c: "maybe" } }, /todos\.c must be copy or skip/);
  refused({ ...good, claim_kinds: { d: "GUESS" } }, /claim_kinds\.d must be one of/);
  refused({ ...good, merges: [{ into: "a", from: [] }] }, /merge 1 must be/);
  refused({ ...good, merges: [{ into: "a", from: ["b"], why: "x" }] }, /merge 1 must be/);
  refused({ ...good, todo_default: "all" }, /todo_default/);
  assert.throws(() => parseDecisions("not json"), MigrationError);
});

// ------------------------------------------------- reading a pinned git tree

function gitRepo(): { dir: string; rev: string } {
  const dir = mkdtempSync(join(tmpdir(), "xvb-synth-"));
  const write = (path: string, v: unknown) => { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), typeof v === "string" ? v : JSON.stringify(v)); };
  const nodes = [
    node("g-1", { summary: "Synthetic git one", body: "[FACT] Synthetic." }),
    node("g-2", { summary: "Synthetic git two", body: "[TODO] Synthetic." }),
    node("g-3", { owner_principal_id: "kid-2" }),
  ];
  for (const n of nodes) write(`nodes/${n.id}.json`, n);
  const shard = JSON.stringify([
    { id: "q1", node_id: "g-1", cue_kind: "semantic", cue_text: "synthetic alpha", weight: 2, embedding: [0.1, 0.2] },
    { id: "q2", node_id: "g-2", cue_kind: "semantic", cue_text: "synthetic beta", weight: 1, embedding: [0.3, 0.4] },
  ]);
  write("cue-index/shards/00.json", shard);
  write("cue-index/manifest.json", { shards: [{ index: 0, path: "cue-index/shards/00.json", content_sha256: sha256(shard) }] });
  write("links.json", [{ from_node: "g-1", to_node: "g-2", link_strength: 0.5, speculative: false, confirmed_count: 0 }]);
  const env = { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    GIT_AUTHOR_NAME: "synthetic", GIT_AUTHOR_EMAIL: "synthetic@example.invalid", GIT_COMMITTER_NAME: "synthetic", GIT_COMMITTER_EMAIL: "synthetic@example.invalid" };
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...a], { env }).toString().trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "synthetic tree");
  return { dir, rev: git("rev-parse", "HEAD") };
}

test("determinism: the same pinned tree and decisions give byte-identical files", () => {
  const { dir, rev } = gitRepo();
  try {
    const d = decisions({ todo_default: "copy" });
    const a = convert(readTree(dir, rev), { principal: OWNER, decisions: d });
    const b = convert(readTree(dir, rev), { principal: OWNER, decisions: d });
    assert.equal(a.ready, true, a.report.problems.join("; "));
    assert.deepEqual(a.files.map(f => f.name), ["import.json", "manifest.json", "planned-map.json", "report.json", "report.redacted.json", "SHA256SUMS"]);
    assert.deepEqual(a.files, b.files);
    const sums = a.files.find(f => f.name === "SHA256SUMS")!.bytes.trim().split("\n");
    for (const [i, line] of sums.entries()) assert.equal(line, `${sha256(a.files[i].bytes)}  ${a.files[i].name}`);
    const imp = JSON.parse(a.files[0].bytes);
    assert.equal(imp.format, IMPORT_FORMAT);
    assert.equal(imp.migration.manifest_sha256, sha256(a.files[1].bytes));
    assert.equal(imp.migration.source_revision, rev);
    assert.equal(a.report.committed_at, "2026-01-01T00:00:00Z".replace("Z", "+00:00"));
    // A new commit with a change gives a different file under a different pin.
    writeFileSync(join(dir, "nodes/g-1.json"), JSON.stringify(node("g-1", { summary: "Synthetic changed" })));
    execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.name=s", "-c", "user.email=s@example.invalid", "commit", "-qam", "change"]);
    const rev2 = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"]).toString().trim();
    const again = convert(readTree(dir, rev), { principal: OWNER, decisions: d });
    assert.deepEqual(again.files, a.files, "the old pin still reads the old tree");
    assert.notDeepEqual(convert(readTree(dir, rev2), { principal: OWNER, decisions: d }).files[0], a.files[0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reading a tree: vectors are left behind, and a short pin, a renamed node or a changed shard is refused", () => {
  const { dir, rev } = gitRepo();
  try {
    const s = readTree(dir, rev);
    assert.equal(s.nodes.length, 3);
    assert.deepEqual(Object.keys(s.cues[0]).sort(), ["cue_kind", "cue_text", "fires_after", "fires_until", "id", "node_id", "weight"]);
    assert.throws(() => readTree(dir, rev.slice(0, 7)), /full 40-character/);
    assert.throws(() => readTree(dir, "f".repeat(40)), /is not in the repository/);
    const commit = (msg: string) => {
      execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.name=s", "-c", "user.email=s@example.invalid", "commit", "-qam", msg]);
      return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"]).toString().trim();
    };
    writeFileSync(join(dir, "cue-index/shards/00.json"), "[]");
    assert.throws(() => readTree(dir, commit("shard")), /does not match the sha256/);
    execFileSync("git", ["-C", dir, "checkout", "-q", rev, "--", "."]);
    writeFileSync(join(dir, "nodes/g-1.json"), JSON.stringify(node("g-9")));
    assert.throws(() => readTree(dir, commit("rename")), /id matches its file name/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------- the command

test("command: outputs must be outside every repository", () => {
  const { dir } = gitRepo();
  try {
    assert.ok(inside(join(dir, "a", "b"), dir));
    assert.ok(!inside(resolve(dir, "..", "elsewhere"), dir));
    assert.throws(() => checkOut(join(dir, "out"), [dir]), /inside the git repository/);
    assert.throws(() => checkOut(join(process.cwd(), "tmp-out"), [process.cwd()]), /inside the git repository/);
    checkOut(join(tmpdir(), "xvb-private-out"), [dir, process.cwd()]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("command: a run writes owner-only files, prints counts only and exits 2 while decisions are open", () => {
  const { dir, rev } = gitRepo();
  const out = mkdtempSync(join(tmpdir(), "xvb-out-"));
  try {
    const script = resolve("scripts/convert-xv-brain.ts");
    let status = 0, stdout = "";
    try {
      stdout = execFileSync(process.execPath, ["--import", "tsx", script, "--repo", dir, "--revision", rev, "--principal", OWNER, "--out", join(out, "run")], { encoding: "utf8" });
    } catch (e: any) { status = e.status; stdout = e.stdout; }
    assert.equal(status, 2, "one TODO is undecided");
    assert.ok(!stdout.includes("Synthetic git"), "no memory text on the terminal");
    assert.equal(statSync(join(out, "run")).mode & 0o777, 0o700);
    for (const f of ["import.draft.json", "manifest.draft.json", "planned-map.json", "report.json", "report.redacted.json", "SHA256SUMS"])
      assert.equal(statSync(join(out, "run", f)).mode & 0o777, 0o600, f);
    const sums = readFileSync(join(out, "run", "SHA256SUMS"), "utf8");
    assert.ok(sums.includes("  import.draft.json"));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});
