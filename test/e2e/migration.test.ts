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
  for (const t of ["memories", "memory_cues", "memory_links", "todos", "projects", "rooms", "dream_proposals", "migration_runs", "migration_map", "migration_todos"])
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
  const [a, b] = await Promise.all([signUp(), signUp()]);
  await importInto(a);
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
  const { data: opened } = await admin.rpc("migration_run_open", { p_owner: u.id, p_source_revision: REV, p_manifest_sha256: "a".repeat(64), p_file_sha256: "b".repeat(64) });
  const run = (opened as any[])[0].run_id;
  const { error } = await admin.rpc("migration_import_memory", {
    p_owner: u.id, p_run: run, p_source_id: "node-broken", p_original_summary: null, p_actor: "claude",
    p_created_at: "2025-01-01T00:00:00Z", p_type: "semantic", p_summary: "Broken synthetic memory", p_summary_norm: "broken synthetic memory",
    p_body: null, p_salience: 0.5, p_valence: 0, p_claim_kind: null, p_status: "active", p_archived_at: null, p_archive_reason: null,
    p_owner_approved: false, p_cues: [{ kind: "semantic", text: "broken cue", norm: "broken cue", auto: false, embedding: "[1,2,3]" }],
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
    p_file_sha256: sha256(fixture().file),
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
  await assert.rejects(cleanupRun(db, u.id, report.migration_id), (e: unknown) => e instanceof MigrationError && /outside links: 1/.test(e.message));
  assert.deepEqual(await everything(u.id), mid, "a refused cleanup removes nothing");

  await admin.from("memory_links").delete().eq("owner_id", u.id).eq("id", (added as any).link.id);
  const done = await cleanupRun(db, u.id, report.migration_id);
  assert.deepEqual(done, { outcome: "removed", memories: 5, todos: 2, map_rows: 7 });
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
    (e: unknown) => e instanceof MigrationError && /superseded memories: 1/.test(e.message) && /project outcomes: 1/.test(e.message));
  assert.equal((await rows("memories", u.id)).length, 6, "nothing was removed");
  await admin.from("projects").delete().eq("id", project!.id);
  await admin.from("memories").delete().eq("id", own.id);
  assert.equal((await cleanupRun(db, u.id, report.migration_id)).outcome, "removed");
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
    p_owner_approved: false, p_cues: [], p_merged: [], p_max: 0,
  });
  assert.equal((m as any[])[0].outcome, "not_found");
  const { data: t } = await admin.rpc("migration_import_todo", { p_owner: b.id, p_run: report.migration_id, p_source_id: "todo-x",
    p_text: "Synthetic intruder to-do", p_due_on: null, p_status: "open", p_added_by: "x", p_completed_by: null, p_created_at: "2025-01-01T00:00:00Z", p_completed_at: null });
  assert.equal((t as any[])[0].outcome, "not_found");

  // The database itself refuses a map row that crosses accounts.
  const { data: opened } = await admin.rpc("migration_run_open", { p_owner: b.id, p_source_revision: REV, p_manifest_sha256: "c".repeat(64), p_file_sha256: "d".repeat(64) });
  const bRun = (opened as any[])[0].run_id;
  const aMemory = (await rows("memories", a.id))[0].id;
  const aTodo = (await rows("todos", a.id))[0].id;
  for (const [table, row] of [
    ["migration_map", { owner_id: b.id, migration_id: bRun, source_id: "x1", memory_id: aMemory, outcome: "moved" }],
    ["migration_map", { owner_id: b.id, migration_id: report.migration_id, source_id: "x2", memory_id: null, outcome: "excluded", reason: "x" }],
    ["migration_map", { owner_id: a.id, migration_id: bRun, source_id: "x3", memory_id: aMemory, outcome: "moved" }],
    ["migration_todos", { owner_id: b.id, migration_id: bRun, source_id: "x4", todo_id: aTodo }],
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
    for (const t of ["migration_runs", "migration_map", "migration_todos"]) {
      const r = await rest(key, `${t}?select=*`);
      assert.ok(r === 401 || r === 403, `${who} can't read ${t} (got ${r})`);
      const w = await rest(key, t, {});
      assert.ok(w === 401 || w === 403, `${who} can't write ${t} (got ${w})`);
    }
    for (const [fn, args] of [
      ["migration_cleanup", { p_owner: u.id, p_run: report.migration_id }],
      ["migration_run_open", { p_owner: u.id, p_source_revision: "x", p_manifest_sha256: "a".repeat(64), p_file_sha256: "b".repeat(64) }],
      ["migration_import_memory", { p_owner: zero, p_run: zero, p_source_id: "x", p_original_summary: null, p_actor: "x", p_created_at: null,
        p_type: "semantic", p_summary: "x", p_summary_norm: "x", p_body: null, p_salience: 0.5, p_valence: 0, p_claim_kind: null, p_status: "active",
        p_archived_at: null, p_archive_reason: null, p_owner_approved: false, p_cues: [], p_merged: [], p_max: 0 }],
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
    ["new_memory", "restorable", fresh.id],
  ]);
  assert.deepEqual(r.batches, [[1, 2, 3]]);
});
