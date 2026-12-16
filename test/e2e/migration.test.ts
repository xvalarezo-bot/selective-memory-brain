// Migration importer (phase 1) against the local database. Synthetic data
// only: every memory, name and date comes from test/unit/migration-fixture.ts
// or is made up here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { MigrationError, cleanupRun, currentRun, parseImport, runImport, sha256, IMPORT_FORMAT, MANIFEST_FORMAT } from "../../src/migration.js";
import { buildReverseManifest, type MapRow } from "../../src/reverse.js";
import { convert, NO_DECISIONS } from "../../src/conversion.js";
import { REV, fixture } from "../unit/migration-fixture.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const hash = createEmbedder("hash");
const brainOf = (u: User) => new Brain(db, u.id, hash, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });

async function rows(table: string, owner: string, select = "*") {
  const { data, error } = await admin.from(table).select(select).eq("owner_id", owner).limit(10000);
  assert.equal(error, null);
  return (data ?? []) as any[];
}

/** An embedder that fails on its nth call, to stop an import halfway. */
function failingOn(n: number): Embedder {
  let calls = 0;
  return { name: "hash", embedMany: async texts => { if (++calls === n) throw new Error("injected embedding failure"); return hash.embedMany(texts); } };
}

/** Everything the import writes for an account, without ids, so two accounts
 *  can be compared. A memory is named by its status, summary and date. */
async function contents(owner: string) {
  const memories = await rows("memories", owner);
  const key = new Map(memories.map(m => [m.id, `${m.status}|${m.summary}|${m.created_at}`]));
  const cues = await rows("memory_cues", owner);
  const links = await rows("memory_links", owner);
  const map = await rows("migration_map", owner);
  return {
    memories: memories.map(m => {
      const { id: _i, owner_id: _o, updated_at: _u, ...rest } = m;
      return {
        key: key.get(m.id)!, ...rest, superseded_by: m.superseded_by ? key.get(m.superseded_by) : null,
        cues: cues.filter(c => c.memory_id === m.id)
          .map(c => `${c.kind}|${c.auto}|${c.cue_text}|${c.cue_norm}|${c.fires_after}|${c.fires_until}|${c.fired_at}|${c.embedding ? sha256(String(c.embedding)) : "none"}`).sort(),
      };
    }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    // Related, supports and contradicts are stored smaller id first, and ids differ between accounts.
    links: links.map(l => {
      const ends = [key.get(l.from_id)!, key.get(l.to_id)!];
      if (["related", "supports", "contradicts"].includes(l.type)) ends.sort();
      return `${ends.join("->")}|${l.type}|${l.note}|${l.status}|${l.created_by}`;
    }).sort(),
    todos: (await rows("todos", owner, "text, due_on, status, added_by, completed_by, created_at, completed_at"))
      .sort((a, b) => (a.text < b.text ? -1 : 1)),
    map: map.map(r => `${r.source_id}|${r.memory_id ? key.get(r.memory_id) : "none"}|${r.outcome}|${r.original_actor}|${r.original_created_at}|${r.original_summary}|${r.reason}`).sort(),
  };
}

/** Every row of an account in the tables a migration or its cleanup could touch, ids and all. */
async function everything(owner: string) {
  const out: Record<string, unknown[]> = {};
  for (const t of ["memories", "memory_cues", "memory_links", "todos", "projects", "rooms", "dream_proposals", "memory_provenance",
    "session_recalls", "migration_runs", "migration_map", "migration_todos", "migration_links"])
    out[t] = (await rows(t, owner)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return out;
}

const importInto = async (u: User, f = fixture(), embedder: Embedder = hash) =>
  runImport(db, embedder, u.id, parseImport(f.file, f.manifest, REV));

// ------------------------------------------------------------- fidelity

test("an import keeps claim, valence, archived state, author and date, and maps every source record", async () => {
  const u = await signUp();
  const report = await importInto(u);
  assert.equal(report.ok, true);
  assert.deepEqual({ moved: report.moved, merged: report.merged, excluded: report.excluded, archived: report.archived, todos: report.todos, links: report.links, supersessions: report.supersessions },
    { moved: 5, merged: 1, excluded: 1, archived: 2, todos: 2, links: 2, supersessions: 1 });
  assert.deepEqual(report.unexplained, []);
  // Every row that was not saved as itself is in the report with a reason.
  assert.deepEqual(report.skipped.map(s => [s.kind, s.ref, s.reason]), [
    ["memory", "node-f6", "excluded: a test entry the conversion dropped"],
    ["link", "node-b2 -> node-f6 (related, link 3)", "points at node-f6, which was excluded"],
  ]);

  const mems = await rows("memories", u.id);
  const by = (summary: string, status: string) => mems.find(m => m.summary === summary && m.status === status)!;
  const a1 = by("Harbor lighthouse keeper rotates every Tuesday", "active");
  assert.deepEqual([a1.actor, a1.created_at, a1.claim_kind, a1.valence, a1.salience, a1.type, a1.origin_body],
    ["chatgpt", "2025-03-01T10:00:00+00:00", "FACT", 0.3, 0.7, "semantic", a1.body]);
  const b2 = by("Greenhouse basil gets water at noon", "archived");
  const c3 = by("Water the greenhouse basil before nine", "active");
  assert.deepEqual([b2.archive_reason, b2.archived_at, b2.superseded_by, b2.valence, b2.claim_kind, b2.actor],
    ["SUPERSEDED", "2025-05-01T08:30:00+00:00", c3.id, -0.6, "INFERENCE", "claude"]);
  assert.equal(c3.owner_approved, true, "a standing rule the file says the owner approved stays one");
  // The archived copy with the live summary is its own memory, and neither overwrote the other.
  const d4 = by("Harbor lighthouse keeper rotates every Tuesday", "archived");
  assert.notEqual(d4.id, a1.id);
  assert.equal(d4.body, "Synthetic: an older copy with other text.");
  assert.equal(a1.body, "Synthetic: the keeper list lives in the blue binder.");
  assert.deepEqual([d4.archive_reason, d4.archived_at], [null, null], "no reason recorded stays empty");

  // Cues: the summary cue and the file's cues, embedded, archived ones too.
  const cues = await rows("memory_cues", u.id);
  const cuesOf = (id: string) => cues.filter(c => c.memory_id === id);
  assert.deepEqual(cuesOf(b2.id).map(c => c.cue_text).sort(), ["Greenhouse basil gets water at noon", "basil watering"]);
  assert.ok(cuesOf(b2.id).every(c => c.embedding), "archived memories get embedded cues");
  const e5 = by("Ferry trip to the pelican island in June", "active");
  const temporal = cuesOf(e5.id).find(c => c.kind === "temporal")!;
  assert.equal(temporal.fires_after, "2027-06-01T09:00:00+00:00");
  assert.equal(temporal.embedding, null);

  // Map rows: original author, date and summary; several sources may share one memory.
  const map = await rows("migration_map", u.id);
  const row = (s: string) => map.find(r => r.source_id === s)!;
  assert.deepEqual([row("node-c3b").memory_id, row("node-c3b").outcome, row("node-c3b").original_actor, row("node-c3b").original_summary],
    [c3.id, "merged", "chatgpt", "Basil is watered early in the day"]);
  assert.deepEqual([row("node-f6").memory_id, row("node-f6").outcome, row("node-f6").reason], [null, "excluded", "a test entry the conversion dropped"]);
  assert.equal(map.length, 7);

  // Links: the old format's strength is kept in the note.
  const links = await rows("memory_links", u.id);
  const ac = links.find(l => l.type === "related")!;
  assert.deepEqual([[ac.from_id, ac.to_id].sort(), ac.note, ac.created_by], [[a1.id, c3.id].sort(), "old strength 0.7", "migration"]);

  const todos = await rows("todos", u.id);
  assert.deepEqual(todos.map(t => [t.text, t.status, t.completed_by]).sort(), [["Buy pelican feed", "open", null], ["Paint the lighthouse door", "done", "blue"]]);
  assert.equal((await currentRun(db, u.id))!.status, "done");
  // Running the same input again changes nothing and gives the same report.
  assert.deepEqual(await importInto(u), report);
});

test("an export, imported again, keeps every carried field", async () => {
  const [a, b] = await Promise.all([signUp({ disclaimer: "none" }), signUp({ disclaimer: "none" })]);
  await importInto(a);
  const accepted = await db.from("disclaimer_acceptances").insert({ owner_id: a.id, version: "2026-12-13", screen: "main", lang: "en" });
  assert.ifError(accepted.error);
  const exported: any = await brainOf(a).exportAll();
  const manifest = JSON.stringify({ format: MANIFEST_FORMAT, source_revision: REV, entries: exported.memories.map((m: any) => ({ source_id: m.id, outcome: "moved" })) });
  const file = JSON.stringify({ ...exported, migration: { source_revision: REV, manifest_sha256: sha256(manifest) } });
  const report = await runImport(db, hash, b.id, parseImport(file, manifest, REV));
  assert.equal(report.ok, true);
  assert.equal(report.moved, 5);
  const [x, y] = await Promise.all([contents(a.id), contents(b.id)]);
  assert.deepEqual(y.memories, x.memories);
  assert.deepEqual(y.links, x.links);
  assert.deepEqual(y.todos, x.todos);
  // What the export holds that is not carried is counted, not dropped quietly.
  const nc = Object.fromEntries(report.not_carried.map(n => [n.what, n.count]));
  assert.equal(nc["memory strength (set again from salience)"], 5);
  assert.equal(nc["memory updated_at times"], 5);
  assert.equal(nc["link authors (a link is saved as the migration's)"], 2);
  assert.equal(nc["beta notice accepts (the new account accepts for itself)"], 1);
  assert.equal((await db.from("disclaimer_acceptances").select("id").eq("owner_id", b.id)).data?.length, 0, "an accept is never copied to another account");
  assert.equal(report.auto_cues_rebuilt, 5, "each summary cue is made again from its summary");
  assert.equal(report.embedder, "hash");
});

test("a run is bound to its embedder: a resume with another one is refused", async () => {
  const u = await signUp();
  await assert.rejects(importInto(u, fixture(), failingOn(3)), /injected/);
  assert.equal((await currentRun(db, u.id))!.embedder, "hash");
  const before = await everything(u.id);
  const other: Embedder = { name: "local:all-MiniLM-L6-v2", embedMany: async texts => hash.embedMany(texts) };
  await assert.rejects(importInto(u, fixture(), other),
    (e: unknown) => e instanceof MigrationError && /made its cues with embedder hash; resume it with the same embedder \(this one is local:all-MiniLM-L6-v2\)/.test(e.message));
  // The database refuses it too, whatever the caller checked.
  const p = parseImport(fixture().file, fixture().manifest, REV);
  const { data } = await admin.rpc("migration_run_open", { p_owner: u.id, p_source_revision: REV, p_manifest_sha256: p.manifest_sha256,
    p_file_sha256: p.file_sha256, p_embedder: "local:all-MiniLM-L6-v2" });
  assert.equal((data as any[])[0].outcome, "embedder");
  assert.deepEqual(await everything(u.id), before, "nothing changed");
  assert.equal((await importInto(u)).ok, true, "the same embedder resumes it");
});

test("a resume after a saved memory or to-do was deleted is not ok, and says which", async () => {
  const u = await signUp();
  await assert.rejects(importInto(u, fixture(), failingOn(4)), /injected/);
  const map = await rows("migration_map", u.id);
  const a1 = map.find(r => r.source_id === "node-a1")!;
  await admin.from("memories").delete().eq("id", a1.memory_id);
  await assert.rejects(importInto(u), (e: unknown) => e instanceof MigrationError
    && /not finished: 1 source records are not accounted for/.test(e.message) && /memory node-a1: its memory was deleted after it was imported/.test(e.message));
  assert.equal((await currentRun(db, u.id))!.status, "running", "the run is not marked done");
  // A deleted to-do is caught the same way.
  const todo = (await rows("migration_todos", u.id)).find(r => r.source_id === "todo-1")!;
  await admin.from("todos").delete().eq("id", todo.todo_id);
  await assert.rejects(importInto(u), (e: unknown) => e instanceof MigrationError && /todo todo-1: it was deleted after it was imported/.test(e.message));
});

test("the supersession pass reports a memory already superseded by something else instead of counting it", async () => {
  const u = await signUp();
  // Stop at the last memory, so node-b2 is saved but its supersession is not set.
  await assert.rejects(importInto(u, fixture(), failingOn(5)), /injected/);
  const map = await rows("migration_map", u.id);
  const b2 = map.find(r => r.source_id === "node-b2")!.memory_id, d4 = map.find(r => r.source_id === "node-d4")!.memory_id;
  await admin.from("memories").update({ superseded_by: d4 }).eq("id", b2);
  const report = await importInto(u);
  assert.equal(report.supersessions, 0);
  assert.deepEqual(report.skipped.filter(r => r.kind === "supersession"),
    [{ kind: "supersession", ref: "node-b2", reason: "its memory is already superseded by another memory; left as it was" }]);
  assert.equal((await rows("memories", u.id)).find(m => m.id === b2)!.superseded_by, d4, "and left as it was");
});

test("two source links that land on the same memories after a merge: the second is reported with its note", async () => {
  const u = await signUp();
  const report = await importInto(u, fixture(d => {
    d.links.push({ from_id: "node-a1", to_id: "node-c3b", type: "related", note: "via the merged record" });
  }));
  assert.equal(report.links, 2);
  assert.deepEqual(report.skipped.filter(r => r.kind === "link" && r.ref.includes("node-c3b")), [{ kind: "link",
    ref: "node-a1 -> node-c3b (related, link 4)",
    reason: `the same link as node-a1 -> node-c3 (related, link 1) once merged records share a memory; its note was "via the merged record"` }]);
  assert.deepEqual(report.merged_into, [{ source_id: "node-c3b", into: "node-c3" }]);
});

// ----------------------------------------------------- stop halfway, resume

test("an import stopped halfway and resumed ends the same as one that ran straight through", async () => {
  const [whole, halted] = await Promise.all([signUp(), signUp()]);
  const straight = await importInto(whole);

  await assert.rejects(importInto(halted, fixture(), failingOn(3)), /injected embedding failure/);
  // Two memories made it, each complete: no memory without its cues and map row.
  const mid = await rows("memories", halted.id);
  assert.equal(mid.length, 2);
  const cues = await rows("memory_cues", halted.id), map = await rows("migration_map", halted.id);
  for (const m of mid) {
    assert.ok(cues.some(c => c.memory_id === m.id && c.auto), "each saved memory has its summary cue");
    assert.ok(map.some(r => r.memory_id === m.id && r.outcome === "moved"), "and its map row");
  }
  assert.equal((await currentRun(db, halted.id))!.status, "running");

  const resumed = await importInto(halted);
  assert.equal(resumed.resumed, true);
  const strip = (r: any) => { const { migration_id: _m, resumed: _r, ...rest } = r; return rest; };
  assert.deepEqual(strip(resumed), strip(straight));
  assert.deepEqual(await contents(halted.id), await contents(whole.id));
});

test("a memory whose save fails leaves no memory, cue or map row behind", async () => {
  const u = await signUp();
  const { data: opened } = await admin.rpc("migration_run_open", { p_owner: u.id, p_source_revision: REV, p_manifest_sha256: "a".repeat(64), p_file_sha256: "b".repeat(64), p_embedder: "hash" });
  const run = (opened as any[])[0].run_id;
  const { error } = await admin.rpc("migration_import_memory", {
    p_owner: u.id, p_run: run, p_source_id: "node-broken", p_original_summary: null, p_actor: "claude",
    p_created_at: "2025-01-01T00:00:00Z", p_type: "semantic", p_summary: "Broken synthetic memory", p_summary_norm: "broken synthetic memory",
    p_body: null, p_salience: 0.5, p_valence: 0, p_claim_kind: null, p_status: "active", p_archived_at: null, p_archive_reason: null,
    p_owner_approved: false, p_evidence_count: 1, p_cues: [{ kind: "semantic", text: "broken cue", norm: "broken cue", auto: false, embedding: "[1,2,3]" }],
    p_merged: [], p_max: 0,
  });
  assert.ok(error, "a cue with a bad embedding fails the save");
  assert.equal((await rows("memories", u.id)).length, 0);
  assert.equal((await rows("memory_cues", u.id)).length, 0);
  assert.equal((await rows("migration_map", u.id)).length, 0);
});

test("a resume with a changed file, manifest or revision is refused until cleanup", async () => {
  const u = await signUp();
  await assert.rejects(importInto(u, fixture(), failingOn(2)), /injected/);
  const before = await everything(u.id);
  const changed = fixture(d => { d.memories[4].body = "Synthetic trip note, changed."; });
  await assert.rejects(importInto(u, changed), (e: unknown) => e instanceof MigrationError && /another input; clean it up/.test(e.message));
  const { data: other } = await admin.rpc("migration_run_open", {
    p_owner: u.id, p_source_revision: "another-rev", p_manifest_sha256: parseImport(fixture().file, fixture().manifest, REV).manifest_sha256,
    p_file_sha256: sha256(fixture().file), p_embedder: "hash",
  });
  assert.equal((other as any[])[0].outcome, "mismatch");
  assert.deepEqual(await everything(u.id), before, "nothing changed");
  // After cleanup the changed file goes in.
  await cleanupRun(db, u.id, (await currentRun(db, u.id))!.id);
  assert.equal((await importInto(u, changed)).ok, true);
});

// ---------------------------------------------------------------- cleanup

test("cleanup returns the account to exactly what it was, and leaves its own rows alone", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  const own = await brain.write("owner", [
    { summary: "Synthetic own note about the copper kettle", cues: ["copper kettle"] },
    { summary: "Synthetic own note about the walnut desk", cues: ["walnut desk"] },
  ]);
  await admin.rpc("memory_link_add", { p_owner: u.id, p_from: own[0].id < own[1].id ? own[0].id : own[1].id, p_to: own[0].id < own[1].id ? own[1].id : own[0].id,
    p_type: "related", p_note: null, p_actor: "owner", p_staged: false, p_max_per_memory: 50, p_max_per_account: 0 });
  await admin.rpc("todo_add_capped", { p_owner: u.id, p_max: 0, p_text: "Synthetic own to-do", p_due_on: null, p_status: "open", p_added_by: "owner" });
  const before = await everything(u.id);

  const report = await importInto(u);
  // A link from one of the account's own memories to a migrated one blocks cleanup.
  const a1 = (await rows("memories", u.id)).find(m => m.summary.startsWith("Harbor") && m.status === "active")!;
  const [x, y] = [own[0].id, a1.id].sort();
  const { data: added } = await admin.rpc("memory_link_add", { p_owner: u.id, p_from: x, p_to: y, p_type: "related", p_note: null,
    p_actor: "owner", p_staged: false, p_max_per_memory: 50, p_max_per_account: 0 });
  const mid = await everything(u.id);
  await assert.rejects(cleanupRun(db, u.id, report.migration_id), (e: unknown) => e instanceof MigrationError && /links between its memories and memories outside it: 1/.test(e.message));
  assert.deepEqual(await everything(u.id), mid, "a refused cleanup removes nothing");

  await admin.from("memory_links").delete().eq("owner_id", u.id).eq("id", (added as any).link.id);
  const done = await cleanupRun(db, u.id, report.migration_id);
  assert.deepEqual(done, { outcome: "removed", memories: 5, todos: 2, links: 2, recall_log_rows: 0, map_rows: 7 });
  assert.deepEqual(await everything(u.id), before);
});

test("cleanup refuses while a memory or project outside the run points at a migrated memory", async () => {
  const u = await signUp();
  const report = await importInto(u);
  const c3 = (await rows("memories", u.id)).find(m => m.summary === "Water the greenhouse basil before nine")!;
  const own = (await brainOf(u).write("owner", [{ summary: "Synthetic own superseded note about kelp", cues: ["kelp note"] }]))[0];
  await admin.from("memories").update({ status: "archived", archive_reason: "SUPERSEDED", archived_at: new Date().toISOString(), superseded_by: c3.id })
    .eq("owner_id", u.id).eq("id", own.id);
  const { data: project, error } = await admin.from("projects").insert({ owner_id: u.id, title: "Synthetic garden board", opened_by: "owner",
    status: "closed", closed_by: "owner", closed_at: new Date().toISOString(), outcome_memory_id: c3.id }).select("id").single();
  assert.equal(error, null, JSON.stringify(error));
  await assert.rejects(cleanupRun(db, u.id, report.migration_id),
    (e: unknown) => e instanceof MigrationError && /memories outside the run superseded by one of its memories: 1/.test(e.message) && /project outcomes that are its memories: 1/.test(e.message));
  assert.equal((await rows("memories", u.id)).length, 6, "nothing was removed");
  await admin.from("projects").delete().eq("id", project!.id);
  await admin.from("memories").delete().eq("id", own.id);
  assert.equal((await cleanupRun(db, u.id, report.migration_id)).outcome, "removed");
});

test("cleanup refuses for each kind of row outside the run that points at it, one at a time", async () => {
  const u = await signUp();
  const friend = await signUp();
  const report = await importInto(u);
  const mems = await rows("memories", u.id);
  const c3 = mems.find(m => m.summary === "Water the greenhouse basil before nine")!.id;
  const own = (await brainOf(u).write("owner", [{ summary: "Synthetic own note about the tide table", cues: ["tide table"] }]))[0];
  const cases: [string, () => PromiseLike<any>, () => PromiseLike<unknown>][] = [
    ["staged writes that would replace one of its memories: 1",
      () => admin.rpc("memory_insert_capped", { p_owner: u.id, p_max: 0, p_actor: "claude", p_owner_approved: false, p_type: "semantic",
        p_summary: "Synthetic staged basil correction", p_summary_norm: "synthetic staged basil correction", p_body: null, p_salience: 0.5,
        p_strength: 0.6, p_valence: 0, p_claim_kind: null, p_status: "staged", p_staged_supersedes: [c3], p_staged_reason: "SUPERSEDED" }),
      () => admin.from("memories").delete().eq("owner_id", u.id).eq("status", "staged")],
    ["links between its memories and memories outside it: 1",
      () => admin.rpc("memory_link_add", { p_owner: u.id, p_from: c3 < own.id ? c3 : own.id, p_to: c3 < own.id ? own.id : c3, p_type: "related",
        p_note: null, p_actor: "owner", p_staged: false, p_max_per_memory: 50, p_max_per_account: 0 }),
      () => admin.from("memory_links").delete().eq("owner_id", u.id).eq("created_by", "owner")],
    ["meeting room summaries that are its memories: 1",
      () => admin.from("rooms").insert({ owner_id: u.id, topic: "Synthetic garden room", state: "closed", opened_by: "owner",
        closed_by: "owner", closed_at: new Date().toISOString(), summary_memory_id: c3 }),
      () => admin.from("rooms").delete().eq("owner_id", u.id)],
    ["shares of its memories: 1",
      () => admin.from("memory_shares").insert({ sender_id: u.id, recipient_id: friend.id, source_memory_id: c3, type: "semantic",
        summary: "Water the greenhouse basil before nine", sent_by: "owner" }),
      () => admin.from("memory_shares").delete().eq("sender_id", u.id)],
  ];
  for (const [label, apply, undo] of cases) {
    const r = await apply();
    assert.equal(r?.error ?? null, null, `${label}: ${JSON.stringify(r?.error)}`);
    const mid = await everything(u.id);
    await assert.rejects(cleanupRun(db, u.id, report.migration_id),
      (e: unknown) => e instanceof MigrationError && e.problems.length === 1 && e.problems[0] === label, label);
    assert.deepEqual(await everything(u.id), mid, `${label}: a refused cleanup removes nothing`);
    await undo();
  }
  assert.equal((await cleanupRun(db, u.id, report.migration_id)).outcome, "removed");
});

test("a finished run is checked again: a memory or to-do deleted since makes it not ok", async () => {
  const u = await signUp();
  const report = await importInto(u);
  assert.equal(report.ok, true);
  assert.deepEqual(await importInto(u), report, "the same input again returns the finished report");
  const t = (await rows("migration_todos", u.id)).find(r => r.source_id === "todo-1")!;
  await admin.from("todos").delete().eq("id", t.todo_id);
  await assert.rejects(importInto(u), (e: unknown) => e instanceof MigrationError
    && /the run finished, but 1 source records are not accounted for/.test(e.message) && /todo todo-1: it was deleted after it was imported/.test(e.message));
  const a1 = (await rows("migration_map", u.id)).find(r => r.source_id === "node-a1")!;
  await admin.from("memories").delete().eq("id", a1.memory_id);
  await assert.rejects(importInto(u), (e: unknown) => e instanceof MigrationError
    && /the run finished, but 2 source records/.test(e.message) && /memory node-a1: its memory was deleted after it was imported/.test(e.message));
});

test("cleanup refuses while the owner's own work is on the migrated memories, and lets use go with them", async () => {
  const u = await signUp();
  const report = await importInto(u);
  const brain = brainOf(u);
  const own = (await brain.write("owner", [{ summary: "Synthetic own note about the brass compass", cues: ["brass compass"] }]))[0];
  const mems = await rows("memories", u.id);
  const by = (s: string, status = "active") => mems.find(m => m.summary === s && m.status === status)!.id;
  const a1 = by("Harbor lighthouse keeper rotates every Tuesday"), c3 = by("Water the greenhouse basil before nine");
  const e5 = by("Ferry trip to the pelican island in June"), d4 = by("Harbor lighthouse keeper rotates every Tuesday", "archived");
  const pair = (x: string, y: string) => (x < y ? [x, y] : [y, x]);
  const clean = await everything(u.id);

  // Each kind of the owner's own work, one at a time: cleanup refuses and removes nothing.
  const cases: [string, () => Promise<unknown>][] = [
    ["dream proposals about its memories: 1", async () => {
      const [x, y] = pair(a1, own.id);
      return admin.from("dream_proposals").insert({ owner_id: u.id, a_id: x, b_id: y, kind: "related", score: 0.7, reason: "synthetic", created_by: "web" });
    }],
    ["dream proposals about its memories: 1", async () => {
      const [x, y] = pair(a1, e5);   // between two migrated memories, rejected: still the owner's decision
      return admin.from("dream_proposals").insert({ owner_id: u.id, a_id: x, b_id: y, kind: "related", score: 0.7, reason: "synthetic",
        created_by: "web", status: "rejected", decided_at: new Date().toISOString() });
    }],
    ["shared-by records on its memories: 1", async () =>
      admin.from("memory_provenance").insert({ owner_id: u.id, memory_id: c3, shared_at: new Date().toISOString(), accepted_by: "web" })],
    ["links between its memories that the owner added: 1", async () => {
      const [x, y] = pair(c3, e5);
      return admin.rpc("memory_link_add", { p_owner: u.id, p_from: x, p_to: y, p_type: "related", p_note: null, p_actor: "owner",
        p_staged: false, p_max_per_memory: 50, p_max_per_account: 0 });
    }],
    ["cues added to its memories after the import: 1", async () =>
      admin.from("memory_cues").insert({ owner_id: u.id, memory_id: d4, kind: "semantic", cue_text: "synthetic added cue", cue_norm: "synthetic added cue" })],
    ["its memories edited since the import: 1", async () => admin.from("memories").update({ body: "Synthetic: edited by the owner." }).eq("id", e5)],
    ["its memories edited since the import: 1", async () => admin.from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", a1)],
    ["its to-dos changed since the import: 1", async () => {
      const t = (await rows("migration_todos", u.id)).find(r => r.source_id === "todo-1")!;
      return admin.from("todos").update({ status: "done", completed_at: new Date().toISOString(), completed_by: "owner" }).eq("id", t.todo_id);
    }],
  ];
  for (const [label, apply] of cases) {
    const r: any = await apply();
    assert.equal(r?.error ?? null, null, `${label}: ${JSON.stringify(r?.error)}`);
    const mid = await everything(u.id);
    await assert.rejects(cleanupRun(db, u.id, report.migration_id),
      (e: unknown) => e instanceof MigrationError && e.problems.length === 1 && e.problems[0] === label, label);
    assert.deepEqual(await everything(u.id), mid, `${label}: a refused cleanup removes nothing`);
    // Put the account back the way the import left it, for the next case.
    for (const t of ["dream_proposals", "memory_provenance"]) await admin.from(t).delete().eq("owner_id", u.id);
    await admin.from("memory_links").delete().eq("owner_id", u.id).eq("created_by", "owner");
    await admin.from("memory_cues").delete().eq("owner_id", u.id).eq("cue_text", "synthetic added cue");
    for (const m of clean.memories as any[]) {
      const { id, owner_id: _o, updated_at: _u, ...rest } = m;
      await admin.from("memories").update(rest).eq("id", id);
    }
    for (const t of clean.todos as any[]) {
      const { id, owner_id: _o, updated_at: _u, ...rest } = t;
      await admin.from("todos").update(rest).eq("id", id);
    }
  }

  // Use is not the owner's work: a recall of a migrated memory goes with it, counted.
  const { data: session } = await admin.from("brain_sessions").insert({ owner_id: u.id, actor: "claude" }).select("id").single();
  await admin.from("session_recalls").insert({ session_id: session!.id, memory_id: a1, owner_id: u.id });
  const done = await cleanupRun(db, u.id, report.migration_id);
  assert.deepEqual(done, { outcome: "removed", memories: 5, todos: 2, links: 2, recall_log_rows: 1, map_rows: 7 });
  const left = await rows("memories", u.id);
  assert.deepEqual(left.map(m => m.id), [own.id], "the owner's own memory stays");
});

// ----------------------------------------------------- summaries and merging

test("an active summary already in the account is refused before anything is saved", async () => {
  const u = await signUp();
  await brainOf(u).write("owner", [{ summary: "Harbor lighthouse keeper rotates every Tuesday", body: "The account's own text.", cues: ["lighthouse own"] }]);
  const before = await everything(u.id);
  await assert.rejects(importInto(u), (e: unknown) => e instanceof MigrationError && /node-a1: an active memory with the same summary is already in this account/.test(e.message));
  assert.deepEqual(await everything(u.id), before, "no memory, no map row and no run");
  assert.equal(await currentRun(db, u.id), null);
});

test("an archived memory with a live memory's summary never overwrites it", async () => {
  const u = await signUp();
  const live = (await brainOf(u).write("owner", [{ summary: "Greenhouse basil gets water at noon", body: "The account's own live text.", cues: ["noon basil"] }]))[0];
  const before = (await rows("memories", u.id)).find(m => m.id === live.id);
  const report = await importInto(u);
  assert.equal(report.ok, true);
  const after = await rows("memories", u.id);
  assert.deepEqual(after.find(m => m.id === live.id), before, "the live memory is untouched");
  const archived = after.find(m => m.summary === "Greenhouse basil gets water at noon" && m.status === "archived")!;
  assert.notEqual(archived.id, live.id);
  assert.equal(archived.body, "Synthetic: the old rule, later replaced.");
});

// --------------------------------------------------------------- isolation

test("one account can't use, map or clean up another account's run", async () => {
  const [a, b] = await Promise.all([signUp(), signUp()]);
  const report = await importInto(a);
  const before = await everything(a.id);
  await assert.rejects(cleanupRun(db, b.id, report.migration_id), /no migration run with that id/);
  const { data: m } = await admin.rpc("migration_import_memory", {
    p_owner: b.id, p_run: report.migration_id, p_source_id: "node-x", p_original_summary: null, p_actor: "claude",
    p_created_at: "2025-01-01T00:00:00Z", p_type: "semantic", p_summary: "Synthetic intruder", p_summary_norm: "synthetic intruder",
    p_body: null, p_salience: 0.5, p_valence: 0, p_claim_kind: null, p_status: "active", p_archived_at: null, p_archive_reason: null,
    p_owner_approved: false, p_evidence_count: 1, p_cues: [], p_merged: [], p_max: 0,
  });
  assert.equal((m as any[])[0].outcome, "not_found");
  const { data: t } = await admin.rpc("migration_import_todo", { p_owner: b.id, p_run: report.migration_id, p_source_id: "todo-x",
    p_text: "Synthetic intruder to-do", p_due_on: null, p_status: "open", p_added_by: "x", p_completed_by: null, p_created_at: "2025-01-01T00:00:00Z", p_completed_at: null });
  assert.equal((t as any[])[0].outcome, "not_found");

  // The database itself refuses a map row that crosses accounts.
  const { data: opened } = await admin.rpc("migration_run_open", { p_owner: b.id, p_source_revision: REV, p_manifest_sha256: "c".repeat(64), p_file_sha256: "d".repeat(64), p_embedder: "hash" });
  const bRun = (opened as any[])[0].run_id;
  const aMemory = (await rows("memories", a.id))[0].id;
  const aTodo = (await rows("todos", a.id))[0].id;
  const aLink = (await rows("memory_links", a.id))[0].id;
  // Nor can one account's run link the other's memories.
  const { data: l } = await admin.rpc("migration_import_link", { p_owner: b.id, p_run: report.migration_id, p_from: aMemory, p_to: aMemory,
    p_type: "related", p_note: null, p_max_per_memory: 50, p_max_per_account: 0 });
  assert.equal((l as any).outcome, "not_found");
  for (const [table, row] of [
    ["migration_map", { owner_id: b.id, migration_id: bRun, source_id: "x1", memory_id: aMemory, outcome: "moved" }],
    ["migration_map", { owner_id: b.id, migration_id: report.migration_id, source_id: "x2", memory_id: null, outcome: "excluded", reason: "x" }],
    ["migration_map", { owner_id: a.id, migration_id: bRun, source_id: "x3", memory_id: aMemory, outcome: "moved" }],
    ["migration_todos", { owner_id: b.id, migration_id: bRun, source_id: "x4", todo_id: aTodo }],
    ["migration_links", { owner_id: b.id, migration_id: bRun, link_id: aLink }],
    ["migration_links", { owner_id: a.id, migration_id: bRun, link_id: aLink }],
  ] as const) {
    const { error } = await admin.from(table).insert(row);
    assert.match(String(error?.message), /foreign key/, `${table} ${JSON.stringify(row)}`);
  }
  assert.deepEqual(await everything(a.id), before);
});

test("the migration tables and functions are closed to the public key and to signed-in users", async () => {
  const u = await signUp();
  const report = await importInto(u);
  const rest = async (key: string, path: string, body?: unknown) => {
    const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { apikey: process.env.SUPABASE_ANON_KEY!, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.status;
  };
  const before = await everything(u.id);
  const zero = "00000000-0000-0000-0000-000000000000";
  for (const [who, key] of [["anon", process.env.SUPABASE_ANON_KEY!], ["the owner signed in", u.jwt]] as const) {
    for (const t of ["migration_runs", "migration_map", "migration_todos", "migration_links"]) {
      const r = await rest(key, `${t}?select=*`);
      assert.ok(r === 401 || r === 403, `${who} can't read ${t} (got ${r})`);
      const w = await rest(key, t, {});
      assert.ok(w === 401 || w === 403, `${who} can't write ${t} (got ${w})`);
    }
    for (const [fn, args] of [
      ["migration_cleanup", { p_owner: u.id, p_run: report.migration_id }],
      ["migration_run_open", { p_owner: u.id, p_source_revision: "x", p_manifest_sha256: "a".repeat(64), p_file_sha256: "b".repeat(64), p_embedder: "hash" }],
      ["migration_import_link", { p_owner: zero, p_run: zero, p_from: zero, p_to: zero, p_type: "related", p_note: null, p_max_per_memory: 50, p_max_per_account: 0 }],
      ["migration_import_memory", { p_owner: zero, p_run: zero, p_source_id: "x", p_original_summary: null, p_actor: "x", p_created_at: null,
        p_type: "semantic", p_summary: "x", p_summary_norm: "x", p_body: null, p_salience: 0.5, p_valence: 0, p_claim_kind: null, p_status: "active",
        p_archived_at: null, p_archive_reason: null, p_owner_approved: false, p_evidence_count: 1, p_cues: [], p_merged: [], p_max: 0 }],
      ["migration_import_todo", { p_owner: zero, p_run: zero, p_source_id: "x", p_text: "x", p_due_on: null, p_status: "open", p_added_by: "x",
        p_completed_by: null, p_created_at: null, p_completed_at: null }],
    ] as const) {
      const r = await rest(key, `rpc/${fn}`, args);
      assert.ok(r === 401 || r === 403 || r === 404, `${who} can't call ${fn} (got ${r})`);
    }
  }
  assert.deepEqual(await everything(u.id), before);
});

test("the importer is not an app tool: no MCP tool and no web route mention migration", async () => {
  const { readFileSync } = await import("node:fs");
  for (const f of ["src/mcp.ts", "src/app.ts"]) assert.doesNotMatch(readFileSync(f, "utf8"), /migration/i, f);
  assert.equal(IMPORT_FORMAT, "selective-memory-brain/migration-import/v1");
});

// ------------------------------------------------------- rollback path B

test("the reverse converter reads two exports and the map into a classified reverse manifest", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  await importInto(u);
  const baseline = await brain.exportAll();
  const mems = await rows("memories", u.id);
  const a1 = mems.find(m => m.summary.startsWith("Harbor") && m.status === "active")!;
  const e5 = mems.find(m => m.summary.startsWith("Ferry"))!;
  await admin.from("memories").update({ body: "Synthetic: the keeper list moved to the green binder." }).eq("id", a1.id);
  await admin.from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", e5.id);
  const fresh = (await brain.write("owner", [{ summary: "Synthetic new note about tide tables", cues: ["tide tables"] }]))[0];
  const current = await brain.exportAll();
  const map = (await rows("migration_map", u.id, "source_id, memory_id, outcome")) as MapRow[];

  const r = buildReverseManifest(baseline, current, map);
  const kinds = r.changes.map(c => [c.kind, c.class, c.source_id]);
  assert.deepEqual(kinds, [
    ["edited_memory", "translation", "node-a1"],
    ["archived_memory", "restorable", "node-e5"],
    // The owner wrote it, so it is approved: a checkpoint can't set that on its own.
    ["new_memory", "translation", fresh.id],
  ]);
  assert.match(r.changes[2].action, /then mark it approved by the owner/);
  assert.deepEqual(r.batches, [[1, 2, 3]]);
});

test("a converted synthetic tree imports: merges, archive reasons, cues, links and to-dos land as planned", async () => {
  const rev = "3".repeat(40);
  const n = (id: string, over: Record<string, any> = {}) => ({
    id, summary: `Synthetic converted ${id}`, body: `[FACT] Synthetic body ${id}.`, type: "semantic", strength: 0.6, valence: 0,
    actor: "claude", evidence_count: 1, status: "active", created_at: "2025-04-01T09:00:00.000Z",
    owner_principal_id: "owner-1", review_state: "FINAL", supersedes_node_ids: [], ...over,
  });
  const nodes = [
    n("cv-1", { summary: "Synthetic twin summary", body: "[DECISION] Same synthetic body." }),
    n("cv-2", { summary: "Synthetic twin summary", body: "[DECISION] Same synthetic body.", created_at: "2025-04-02T09:00:00.000Z" }),
    n("cv-3", { status: "archived", body: "[ARCHIVED_AS:REFUTED]\n[INFERENCE] Synthetic refuted body." }),
    n("cv-4", { type: "self", body: "<!-- XV_BRAIN_META {} -->\nSynthetic way of working." }),
    n("cv-5", { summary: "Synthetic chore", body: "[TODO] Synthetic chore body." }),
    n("cv-kid", { owner_principal_id: "kid-2" }),
  ];
  const cue = (node_id: string, cue_text: string, weight = 1) => ({ id: cue_text, node_id, cue_kind: "semantic", cue_text, weight, fires_after: null, fires_until: null });
  const result = convert({ revision: rev, tree: "4".repeat(40), committed_at: "2026-06-01T00:00:00Z", nodes,
    cues: [cue("cv-1", "synthetic lantern"), cue("cv-2", "synthetic harbor"), cue("cv-3", "synthetic tide")],
    links: [{ from_node: "cv-1", to_node: "cv-3", link_strength: 0.5, speculative: false, confirmed_count: 0 },
      { from_node: "cv-2", to_node: "cv-kid", link_strength: 0.5, speculative: false, confirmed_count: 0 }] },
  { principal: "owner-1", decisions: { ...NO_DECISIONS, merges: [{ into: "cv-1", from: ["cv-2"] }], todos: { "cv-5": "copy" } } });
  assert.equal(result.ready, true, result.report.problems.join("; "));
  const file = result.files.find(f => f.name === "import.json")!.bytes;
  const manifest = result.files.find(f => f.name === "manifest.json")!.bytes;
  const u = await signUp();
  const report = await runImport(db, hash, u.id, parseImport(file, manifest, rev));
  assert.equal(report.ok, true);
  assert.deepEqual({ moved: report.moved, merged: report.merged, excluded: report.excluded, archived: report.archived, todos: report.todos, links: report.links },
    { moved: 4, merged: 1, excluded: 1, archived: 1, todos: 1, links: 1 });
  const mems = await rows("memories", u.id);
  const twin = mems.find(m => m.summary === "Synthetic twin summary")!;
  assert.equal(twin.claim_kind, "DECISION");
  const cues = (await rows("memory_cues", u.id)).filter(c => c.memory_id === twin.id && !c.auto).map(c => c.cue_text).sort();
  assert.deepEqual(cues, ["synthetic harbor", "synthetic lantern"]);
  const refuted = mems.find(m => m.summary === "Synthetic converted cv-3")!;
  assert.deepEqual([refuted.status, refuted.archive_reason, refuted.claim_kind, refuted.body], ["archived", "REFUTED", "INFERENCE", "Synthetic refuted body."]);
  const self = mems.find(m => m.summary === "Synthetic converted cv-4")!;
  assert.deepEqual([self.type, self.body, self.owner_approved], ["procedural", "Synthetic way of working.", false]);
  assert.equal(mems.some(m => m.summary === "Synthetic converted cv-kid"), false);
  const todos = await rows("todos", u.id, "text, status");
  assert.deepEqual(todos, [{ text: "Synthetic chore", status: "open" }]);
});
