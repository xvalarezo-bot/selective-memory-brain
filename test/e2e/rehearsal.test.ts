// Migration rehearsal checks (phase 3) against the local database. Synthetic
// data only: every memory comes from test/unit/migration-fixture.ts and every
// message is made up here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder, type Embedder } from "../../src/embeddings.js";
import { MigrationError, cleanupRun, currentRun, parseImport, runImport } from "../../src/migration.js";
import { EVAL_FORMAT, accountDigest, parseEvalSet, runChecks, type AcceptanceReport } from "../../src/rehearsal.js";
import { REV, fixture } from "../unit/migration-fixture.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;
const hash = createEmbedder("hash");
const opts = { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 };

/** The fixture with node-a1 as an ERROR memory, so it is the one guardrail, and a salience and
 * valence that need more than the six digits Supabase prints for a real column. */
const file = () => fixture(d => { d.memories[0].claim_kind = "ERROR"; d.memories[0].salience = 0.6648015648663759; d.memories[1].valence = -0.123456789; });
const input = () => { const f = file(); return parseImport(f.file, f.manifest, REV); };

const evalBytes = JSON.stringify({
  format: EVAL_FORMAT,
  guardrails: [{ source_id: "node-a1", paraphrase: "who has the keeper rotation this week" }],
  paraphrases: [{ source_id: "node-c3", question: "basil before nine or later" }, { source_id: "node-e5", question: "our pelican island ferry" }],
  off_topic: ["synthetic question about volcano geology", "a made-up recipe for plum jam"],
});

/** An embedder that fails on its nth call, to stop an import halfway. */
function failingOn(n: number): Embedder {
  let calls = 0;
  return { name: "hash", embedMany: async texts => { if (++calls === n) throw new Error("injected embedding failure"); return hash.embedMany(texts); } };
}

const check = (r: AcceptanceReport, name: string) => r.checks.find(c => c.check === name)!;
const checksOf = async (u: User, extra: Partial<Parameters<typeof runChecks>[5]> = {}) =>
  runChecks(db, hash, u.id, input(), parseEvalSet(evalBytes, input()), { ...opts, ...extra });

test("a clean import passes every check but the two the plan sizes for real data", async () => {
  const u = await signUp();
  assert.equal((await runImport(db, hash, u.id, input())).ok, true);
  const r = await checksOf(u);
  const passed = Object.fromEntries(r.checks.map(c => [c.check, c.pass]));
  assert.deepEqual(passed, {
    "import file": true, "record integrity": true, "field by field": true, "summary collisions": true,
    "exact-cue recall": true, guardrails: true,
    // Two paraphrases and two off-topic messages are far below the plan's 200 and 50.
    "paraphrase recall": false, "off-topic messages": false,
    "archived in recall": true, "embedding errors": true, links: true, sharing: true, writers: true,
  });
  assert.deepEqual(check(r, "paraphrase recall").counts, { sampled: 2, woke: 2, rate_basis_points: 10000, required_sample: 200 });
  assert.deepEqual(check(r, "record integrity").counts, { moved: 5, merged: 1, excluded: 1, source_ids: 7 });
  assert.deepEqual(check(r, "field by field").counts, { memories: 5, links: 2, todos: 2 });
  assert.deepEqual(check(r, "exact-cue recall").counts, { active: 3, woke: 3 });
  assert.deepEqual(r.settings, { embedder: "hash", semantic_threshold: 0.45, sweep_limit: 5 });
  assert.equal(r.off_topic_levels.length, 2);
  assert.match(r.digest_sha256, /^[0-9a-f]{64}$/);
  // The report holds no memory text and none of the set's text.
  const text = JSON.stringify(r);
  for (const words of ["Harbor lighthouse", "basil", "pelican", "volcano", "keeper rotation this week"])
    assert.ok(!text.includes(words), `the report must not hold "${words}"`);
});

test("a dry-run check changes no usage counts", async () => {
  const u = await signUp();
  await runImport(db, hash, u.id, input());
  const before = (await accountDigest(db, u.id)).sha256;
  const { data: m1 } = await admin.from("memories").select("id, strength, fire_count, last_fired_at").eq("owner_id", u.id).order("id");
  await checksOf(u);
  const { data: m2 } = await admin.from("memories").select("id, strength, fire_count, last_fired_at").eq("owner_id", u.id).order("id");
  assert.deepEqual(m2, m1);
  assert.equal((await accountDigest(db, u.id)).sha256, before);
});

test("a field changed after the import and a memory written outside it are each caught", async () => {
  const u = await signUp();
  await runImport(db, hash, u.id, input());
  const { data: map } = await admin.from("migration_map").select("source_id, memory_id").eq("owner_id", u.id);
  const idOf = (s: string) => map!.find(r => r.source_id === s)!.memory_id as string;
  await admin.from("memories").update({ body: "Synthetic: changed afterwards." }).eq("id", idOf("node-e5"));
  await new Brain(db, u.id, hash, opts).write("owner", [{ summary: "Synthetic outside note about kites", cues: ["kite string"] }]);
  const r = await checksOf(u);
  assert.equal(r.ok, false);
  assert.deepEqual(check(r, "field by field").failures, ["node-e5: body"]);
  assert.equal(check(r, "writers").pass, false);
  assert.deepEqual(check(r, "writers").counts, { outside_memories: 1, outside_links: 0, outside_todos: 0 });
  assert.ok(check(r, "summary collisions").pass);
});

test("an import killed halfway and resumed ends with the same digest as one that ran straight through", async () => {
  // Several straight runs, so a symmetric link lands in both id orders at least once.
  const straight = await signUp();
  await runImport(db, hash, straight.id, input());
  for (let i = 0; i < 4; i++) {
    const again = await signUp();
    await runImport(db, hash, again.id, input());
    assert.equal((await accountDigest(db, again.id)).sha256, (await accountDigest(db, straight.id)).sha256);
  }
  const resumed = await signUp();
  await assert.rejects(runImport(db, failingOn(3), resumed.id, input()), /injected embedding failure/);
  assert.equal((await currentRun(db, resumed.id))?.status, "running");
  assert.notEqual((await accountDigest(db, resumed.id)).sha256, (await accountDigest(db, straight.id)).sha256);
  const report = await runImport(db, hash, resumed.id, input());
  assert.equal(report.resumed, true);
  assert.equal((await accountDigest(db, resumed.id)).sha256, (await accountDigest(db, straight.id)).sha256);
  // And the two pass the same checks with the same digest.
  const [a, b] = [await checksOf(straight), await checksOf(resumed)];
  assert.equal(a.digest_sha256, b.digest_sha256);
  assert.deepEqual(a.checks.map(c => [c.check, c.pass]), b.checks.map(c => [c.check, c.pass]));

  // A changed file is refused while the run is there, and cleanup leaves the account empty.
  const changed = fixture(d => { d.memories[0].claim_kind = "ERROR"; d.memories[4].body = "Synthetic: another body."; });
  await assert.rejects(runImport(db, hash, resumed.id, parseImport(changed.file, changed.manifest, REV)), /clean it up before importing a changed file/);
  await cleanupRun(db, resumed.id, report.migration_id);
  await assert.rejects(checksOf(resumed), (e: unknown) => e instanceof MigrationError && /no migration run/.test(e.message));
  for (const t of ["memories", "memory_cues", "memory_links", "todos", "migration_map", "migration_todos", "migration_links"]) {
    const { count } = await admin.from(t).select("*", { count: "exact", head: true }).eq("owner_id", resumed.id);
    assert.equal(count, 0, `${t} must be empty after cleanup`);
  }
});

test("at cutover each off-topic message may wake no more than in the rehearsal, with the same set and settings", async () => {
  const u = await signUp();
  await runImport(db, hash, u.id, input());
  const rehearsal = await checksOf(u);
  const same = await checksOf(u, { baseline: rehearsal });
  assert.equal(check(same, "off-topic messages").failures.filter(f => f.startsWith("off_topic[")).length, 0);
  const lower = { ...rehearsal, off_topic_levels: rehearsal.off_topic_levels.map(() => -1) };
  const worse = await checksOf(u, { baseline: lower });
  assert.equal(check(worse, "off-topic messages").pass, false);
  assert.equal(check(worse, "off-topic messages").failures.filter(f => f.startsWith("off_topic[")).length, 2);
  const other = await checksOf(u, { baseline: { ...rehearsal, eval_sha256: "0".repeat(64), settings: { ...rehearsal.settings, sweep_limit: 9 } } });
  assert.deepEqual(check(other, "off-topic messages").failures.slice(0, 3).filter(f => !f.startsWith("off_topic[")).sort(),
    ["only 2 messages; the plan needs 50", "the baseline used another evaluation set", "the baseline used other recall settings"].sort());
});

test("a run made from another file is reported, not checked as if it were this one", async () => {
  const u = await signUp();
  await runImport(db, hash, u.id, input());
  const other = fixture(d => { d.memories[0].claim_kind = "ERROR"; d.memories[4].body = "Synthetic: another body."; });
  const parsed = parseImport(other.file, other.manifest, REV);
  const r = await runChecks(db, hash, u.id, parsed, parseEvalSet(evalBytes, parsed), opts);
  assert.equal(check(r, "import file").pass, false);
  assert.deepEqual(check(r, "import file").failures, ["the run's import file sha256 differs from this file's"]);
});
