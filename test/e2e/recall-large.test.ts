// Recall in the larger space (20270109000000_recall_large): the 3,072-number
// vectors, the top 2 + floor wake rule, the backfill a sweep does, the
// fallback to the 384-number vectors, the re-embed and the usage counts.
// Synthetic memories only, with hand-made vectors, so each case controls how
// close in meaning every cue is. No OpenAI call is made.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { startServer, signUp as newAccount, agreeToOpenAI, freshSignIn, admin, web, mcp, personalToken, type Harness, type User } from "./harness.js";
import { createApp } from "../../src/app.js";
import { Brain, type BrainOptions } from "../../src/brain.js";
import { EMBEDDING_DIM, OpenAILargeEmbedder, RECALL_DIM, toPgVector, type Embedder, type RecallEmbedder } from "../../src/embeddings.js";
import { AdminCounters } from "../../src/admin-counters.js";
import { planReembed, runReembed } from "../../src/reembed.js";
import { claimCues, missingCues } from "../../src/recall-fill.js";
import { normalizeText } from "../../src/text.js";

/** Accounts here have agreed to OpenAI; openai-consent.test.ts covers the ones that haven't. */
const signUp = async () => { const u = await newAccount(); await agreeToOpenAI(u.id); return u; };

let h: Harness;
before(async () => { h = await startServer({ recall: { provider: "hash-large", floor: 0.4, top: 2, startsAt: 0 } }); });
after(async () => { await h.stop(); });

/** How close each cue is to the query, by cue text. A query starts with "q:". */
const SIM = new Map<string, number>();
function vectorFor(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  if (text.startsWith("q:")) { v[0] = 1; return v; }
  const axis = 1 + (createHash("sha1").update(text).digest().readUInt32BE(0) % (dim - 1));
  const s = SIM.get(text) ?? 0;
  v[0] = s;
  v[axis] = Math.sqrt(1 - s * s);
  return v;
}
class Controlled implements Embedder, RecallEmbedder {
  calls = 0;
  constructor(readonly dims: number, readonly name = `controlled-${dims}`) {}
  async embedMany(texts: string[]) { this.calls++; return texts.map(t => vectorFor(t, this.dims)); }
}
class Broken implements RecallEmbedder {
  readonly name = "broken"; readonly dims = RECALL_DIM;
  async embedMany(): Promise<number[][]> { throw new Error("embedding API error 503"); }
}

const base = new Controlled(EMBEDDING_DIM);
const opts = (recall: BrainOptions["recall"]): BrainOptions => ({ semanticThreshold: 0.4, sweepLimit: 5, maxMemories: 0, recall });
const largeBrain = (u: User, embedder: RecallEmbedder = new Controlled(RECALL_DIM), startsAt = 0) =>
  new Brain(admin(), u.id, base, opts({ embedder, floor: 0.4, top: 2, startsAt }));

/** Memories with one semantic cue each: a 384-number vector made as the server
 *  would, and no larger vector yet, as every cue has before the re-embed. */
async function remember(u: User, items: { summary: string; cue: string; sim: number; status?: "archived" | "staged" }[]): Promise<string[]> {
  const db = admin();
  const { data, error } = await db.from("memories")
    .insert(items.map(i => ({ owner_id: u.id, actor: "test", summary: i.summary, summary_norm: normalizeText(i.summary),
      ...(i.status === "archived" ? { status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() } : i.status ? { status: i.status } : {}) })))
    .select("id");
  assert.equal(error, null, error?.message);
  const ids = (data ?? []).map((r: any) => r.id as string);
  await addCues(u, items.map((i, k) => ({ ...i, memory_id: ids[k] })));
  return ids;
}

async function addCues(u: User, items: { memory_id: string; cue: string; sim: number }[]) {
  for (const i of items) SIM.set(i.cue, i.sim);
  const { error: e } = await admin().from("memory_cues").insert(items.map(i => ({
    memory_id: i.memory_id, owner_id: u.id, kind: "semantic", cue_text: i.cue, cue_norm: normalizeText(i.cue),
    embedding: toPgVector(vectorFor(i.cue, EMBEDDING_DIM)),
  })));
  assert.equal(e, null, e?.message);
}

async function missingLarge(u: User): Promise<number> {
  const { count, error } = await admin().from("memory_cues").select("id", { count: "exact", head: true })
    .eq("owner_id", u.id).eq("kind", "semantic").is("embedding_large", null);
  assert.equal(error, null, error?.message);
  return count ?? -1;
}

/** Five memories: four that differ only in meaning, one woken by an exact cue. */
async function fixture(tag: string) {
  const u = await signUp();
  const [a, b, c, d, e] = await remember(u, [
    { summary: `Harbor lease ${tag}`, cue: `harbor lease renewal ${tag}`, sim: 0.9 },
    { summary: `Garden timer ${tag}`, cue: `garden irrigation timer ${tag}`, sim: 0.6 },
    { summary: `Violin lessons ${tag}`, cue: `violin lesson schedule ${tag}`, sim: 0.5 },
    { summary: `Passport photo ${tag}`, cue: `passport photo booth ${tag}`, sim: 0.3 },
    { summary: `Crossing guard ${tag}`, cue: `zebra crossing`, sim: 0 },
  ]);
  return { u, a, b, c, d, e };
}
const ids = (hits: { id: string }[]) => hits.map(x => x.id).sort();

test("a sweep in the larger space gives cues their missing vectors first, then wakes the top 2 on meaning above the floor, plus exact cues", async () => {
  const f = await fixture("one");
  assert.equal(await missingLarge(f.u), 5);
  const embedder = new Controlled(RECALL_DIM);
  const s = await largeBrain(f.u, embedder).sweep("q: near the zebra crossing", null);
  assert.equal(s.embedding_error, null);
  assert.equal(await missingLarge(f.u), 0);
  // 0.9 and 0.6 are the top 2; 0.5 is above the floor but third; 0.3 is below it.
  assert.deepEqual(ids(s.hits), [f.a, f.b, f.e].sort());
  assert.equal(s.hits.find(x => x.id === f.e)?.match, "exact");
  assert.equal(s.hits.find(x => x.id === f.a)?.similarity, 0.9);
  // Nothing left to backfill: the next sweep embeds only its message.
  const callsBefore = embedder.calls;
  await largeBrain(f.u, embedder).sweep("q: something else", null, new Date(), { dryRun: true });
  assert.equal(embedder.calls - callsBefore, 1);
});

test("recall on the 384-number vectors is as it was: no top cap", async () => {
  const f = await fixture("two");
  const s = await new Brain(admin(), f.u.id, base, opts(null)).sweep("q: near the zebra crossing", null);
  assert.deepEqual(ids(s.hits), [f.a, f.b, f.c, f.e].sort());
  // The base matcher never touches the larger vectors.
  assert.equal(await missingLarge(f.u), 5);
});

test("when OpenAI fails, recall falls back to the 384-number vectors rather than to exact cues only", async () => {
  const f = await fixture("three");
  const s = await largeBrain(f.u, new Broken()).sweep("q: near the zebra crossing", null);
  assert.equal(s.embedding_error, null);
  assert.deepEqual(ids(s.hits), [f.a, f.b, f.c, f.e].sort());
});

test("a memory this chat has already seen still holds its top place: the third is not promoted", async () => {
  const f = await fixture("four");
  const { data: sess, error } = await admin().from("brain_sessions").insert({ owner_id: f.u.id, actor: "test" }).select("id").single();
  assert.equal(error, null, error?.message);
  const brain = largeBrain(f.u);
  const first = await brain.sweep("q: harbor plans", sess!.id);
  assert.deepEqual(ids(first.hits), [f.a, f.b].sort());
  const second = await brain.sweep("q: harbor plans", sess!.id);
  assert.deepEqual(second.hits, []);
});

test("a deliberate search reaches further: a lower floor and no top cap", async () => {
  const f = await fixture("five");
  const hits = await largeBrain(f.u).search("q: anything", 10);
  for (const id of [f.a, f.b, f.c, f.d]) assert.ok(hits.some(x => x.id === id), "every memory at or above 0.25 is found");
});

test("an app's search fills in no vector: while one is missing it runs on the 384-number vectors and sends nothing, and after a sweep on the larger ones", async () => {
  const f = await fixture("reads"), lanes: string[] = [];
  const counted = new Controlled(RECALL_DIM);
  const embedder: RecallEmbedder = { name: "counted", dims: RECALL_DIM, embedMany: (texts, lane) => { lanes.push(lane); return counted.embedMany(texts); } };
  const brain = largeBrain(f.u, embedder), found = async () => ids(await brain.search("q: anything", 10, { readOnly: true }));
  for (let i = 0; i < 2; i++) assert.deepEqual(await found(), [f.a, f.b, f.c, f.d].sort());
  assert.deepEqual(lanes, []);
  assert.equal(await missingLarge(f.u), 5);
  await brain.sweep("q: something else", null, new Date(), { dryRun: true });
  assert.equal(await missingLarge(f.u), 0);
  lanes.length = 0;
  assert.deepEqual(await found(), [f.a, f.b, f.c, f.d].sort());
  assert.deepEqual(lanes, ["recall"]);
});

test("a cue whose text or 384-number vector changes loses its larger vector, and the next sweep gives it a new one", async () => {
  const f = await fixture("six");
  await largeBrain(f.u).sweep("q: first", null, new Date(), { dryRun: true });
  assert.equal(await missingLarge(f.u), 0);
  const db = admin();
  const { error } = await db.from("memory_cues").update({ cue_text: "harbor lease renewal six b", cue_norm: "harbor lease renewal six b" })
    .eq("owner_id", f.u.id).eq("memory_id", f.a);
  assert.equal(error, null, error?.message);
  assert.equal(await missingLarge(f.u), 1);
  const { error: e2 } = await db.from("memory_cues").update({ embedding: toPgVector(vectorFor("other", EMBEDDING_DIM)) })
    .eq("owner_id", f.u.id).eq("memory_id", f.b);
  assert.equal(e2, null, e2?.message);
  assert.equal(await missingLarge(f.u), 2);
  // A reminder firing is not a change.
  const { error: e3 } = await db.from("memory_cues").update({ fired_at: new Date().toISOString() }).eq("owner_id", f.u.id).eq("memory_id", f.c);
  assert.equal(e3, null, e3?.message);
  assert.equal(await missingLarge(f.u), 2);
  await largeBrain(f.u).sweep("q: again", null, new Date(), { dryRun: true });
  assert.equal(await missingLarge(f.u), 0);
});

test("the re-embed fills only what is missing, for one account, and a second run has nothing to do", async () => {
  const f = await fixture("seven");
  const plan = await planReembed(admin(), f.u.id);
  assert.equal(plan.semanticCues, 5);
  assert.equal(plan.missing, 5);
  assert.ok(plan.usdHigh > 0 && plan.usdHigh < 0.001);
  const r = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: f.u.id });
  assert.equal(r.embedded, 5);
  assert.equal(r.saved, 5);
  assert.equal((await planReembed(admin(), f.u.id)).missing, 0);
  const again = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: f.u.id });
  assert.equal(again.embedded, 0);
  // A cap below the first batch's worst case sends nothing.
  const g = await fixture("eight");
  const capped = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1e-9, owner: g.u.id });
  assert.equal(capped.stoppedAtCap, true);
  assert.equal(capped.embedded, 0);
  assert.equal(await missingLarge(g.u), 5);
});

test("larger vectors are saved only for the owner's own cues, at the right size", async () => {
  const f = await fixture("nine");
  const other = await signUp();
  const { data: cue } = await admin().from("memory_cues").select("id, cue_text").eq("owner_id", f.u.id).eq("memory_id", f.a).single();
  const row = { id: cue!.id, text: cue!.cue_text, embedding: toPgVector(vectorFor(cue!.cue_text, RECALL_DIM)) };
  const wrongOwner = await admin().rpc("brain_cue_large_set", { p_owner: other.id, p_rows: [row] });
  assert.equal(wrongOwner.error, null, wrongOwner.error?.message);
  assert.equal(wrongOwner.data, 0);
  const wrongText = await admin().rpc("brain_cue_large_set", { p_owner: f.u.id, p_rows: [{ ...row, text: "something else" }] });
  assert.equal(wrongText.data, 0);
  const short = await admin().rpc("brain_cue_large_set", { p_owner: f.u.id, p_rows: [{ ...row, embedding: toPgVector([1, 0, 0]) }] });
  assert.ok(short.error, "a vector of the wrong size is refused");
  assert.equal((await admin().rpc("brain_cue_large_set", { p_owner: f.u.id, p_rows: [row] })).data, 1);
});

test("embedding usage adds up in admin_embedding_daily through admin_count, which signed-in users can't reach", async t => {
  const model = `test-model-${randomUUID()}`;
  // Keep this unpriced model out of subsequent dashboard tests on the same database.
  t.after(async () => {
    assert.ifError((await admin().from("admin_embedding_daily").delete().eq("model", model)).error);
  });
  const counters = new AdminCounters(admin());
  counters.recordEmbeddingUsage("sweep", { provider: "openai", model, calls: 1, inputTokens: 11, failures: 0 });
  counters.recordEmbeddingUsage("sweep", { provider: "openai", model, calls: 1, inputTokens: 0, failures: 1 });
  counters.recordEmbeddingUsage("backfill", { provider: "openai", model, calls: 1, inputTokens: 300, failures: 0 });
  assert.ok(await counters.flush());
  counters.recordEmbeddingUsage("sweep", { provider: "openai", model, calls: 1, inputTokens: 9, failures: 0 });
  assert.ok(await counters.flush());
  const { data, error } = await admin().from("admin_embedding_daily").select("lane, calls, input_tokens, failures").eq("model", model).order("lane");
  assert.equal(error, null, error?.message);
  assert.deepEqual(data, [
    { lane: "backfill", calls: 1, input_tokens: 300, failures: 0 },
    { lane: "sweep", calls: 3, input_tokens: 20, failures: 1 },
  ]);
  // The two-argument call PR 77's server makes still works.
  const old = await admin().rpc("admin_count", { p_writer: randomUUID(), p_rows: [] });
  assert.equal(old.error, null, old.error?.message);

  const u = await signUp();
  const asUser = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, {
    auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${u.jwt}` } },
  });
  const read = await asUser.from("admin_embedding_daily").select("calls").eq("model", model);
  assert.ok(read.error || (read.data ?? []).length === 0, "a user can't read the counts");
  const add = await asUser.rpc("admin_count", { p_writer: randomUUID(), p_rows: [], p_embeddings: [] });
  assert.ok(add.error, "a user can't add to the counts");
  const set = await asUser.rpc("brain_cue_large_set", { p_owner: u.id, p_rows: [] });
  assert.ok(set.error, "a user can't save larger vectors");
  const match = await asUser.rpc("brain_match_cues_large", { p_owner: u.id, p_embedding: null, p_message_norm: "x", p_threshold: 0.4, p_limit: 5 });
  assert.ok(match.error, "a user can't call the matcher");
});

test("cues of archived memories and of memories waiting for review are never sent, and don't hold recall back", async () => {
  const f = await fixture("ten");
  await remember(f.u, [
    { summary: "Archived plan ten", cue: "archived plan ten", sim: 0.95, status: "archived" },
    { summary: "Waiting plan ten", cue: "waiting plan ten", sim: 0.95, status: "staged" },
  ]);
  const embedder = new Controlled(RECALL_DIM);
  const sent: string[] = [];
  const watching: RecallEmbedder = { name: "watching", dims: RECALL_DIM, async embedMany(texts, lane) { if (lane === "backfill") sent.push(...texts); return embedder.embedMany(texts); } };
  const s = await largeBrain(f.u, watching).sweep("q: near the zebra crossing", null);
  // The larger space was used (top 2 cap), not the 384-number fallback.
  assert.deepEqual(ids(s.hits), [f.a, f.b, f.e].sort());
  assert.ok(!sent.includes("archived plan ten") && !sent.includes("waiting plan ten"));
  assert.equal(sent.length, 5);
  assert.equal(await missingLarge(f.u), 2);
  const plan = await planReembed(admin(), f.u.id);
  assert.equal(plan.missing, 0);
  assert.equal((await runReembed(admin(), watching, { maxUsd: 1, owner: f.u.id })).embedded, 0);
});

test("a cue another request or instance holds is not embedded twice; recall uses the 384-number vectors until it is done", async () => {
  const f = await fixture("eleven");
  const db = admin();
  const { error } = await db.from("memory_cues").update({ large_claimed_at: new Date().toISOString() }).eq("owner_id", f.u.id).eq("memory_id", f.c);
  assert.equal(error, null, error?.message);
  const sent: string[] = [];
  const embedder = new Controlled(RECALL_DIM);
  const watching: RecallEmbedder = { name: "watching", dims: RECALL_DIM, async embedMany(texts, lane) { if (lane === "backfill") sent.push(...texts); return embedder.embedMany(texts); } };
  const held = await largeBrain(f.u, watching).sweep("q: near the zebra crossing", null);
  assert.equal(sent.length, 4);
  assert.ok(!sent.includes("violin lesson schedule eleven"));
  assert.equal(await missingLarge(f.u), 1);
  // No top 2 cap: the old rule, so nothing becomes unrecallable meanwhile.
  assert.deepEqual(ids(held.hits), [f.a, f.b, f.c, f.e].sort());
  // A claim older than two minutes has lapsed: the next sweep takes the cue.
  const { error: e2 } = await db.from("memory_cues").update({ large_claimed_at: new Date(Date.now() - 180_000).toISOString() }).eq("owner_id", f.u.id).eq("memory_id", f.c);
  assert.equal(e2, null, e2?.message);
  const after = await largeBrain(f.u, watching).sweep("q: near the zebra crossing", null);
  assert.equal(await missingLarge(f.u), 0);
  assert.deepEqual(ids(after.hits), [f.a, f.b, f.e].sort());
  const { data: claims } = await db.from("memory_cues").select("large_claimed_at").eq("owner_id", f.u.id).not("large_claimed_at", "is", null);
  assert.deepEqual(claims, [], "a saved vector clears its claim");
});

test("two requests at once in one server pay once for each missing cue", async () => {
  const f = await fixture("twelve");
  let paid = 0;
  const embedder = new Controlled(RECALL_DIM);
  const slow: RecallEmbedder = { name: "slow", dims: RECALL_DIM, async embedMany(texts, lane) {
    if (lane === "backfill") paid += texts.length;
    await new Promise(r => setTimeout(r, 50));
    return embedder.embedMany(texts);
  } };
  await Promise.all([largeBrain(f.u, slow).search("q: one"), largeBrain(f.u, slow).sweep("q: two", null, new Date(), { dryRun: true })]);
  assert.equal(paid, 5);
  assert.equal(await missingLarge(f.u), 0);
});

test("before the notice date nothing goes to the provider, and recall is as it was", async () => {
  const f = await fixture("thirteen");
  const embedder = new Controlled(RECALL_DIM);
  const s = await largeBrain(f.u, embedder, Date.now() + 86_400_000).sweep("q: near the zebra crossing", null);
  assert.equal(embedder.calls, 0);
  assert.deepEqual(ids(s.hits), [f.a, f.b, f.c, f.e].sort());
  assert.equal(await missingLarge(f.u), 5);
});

test("the web app gets the advance notice of the change, with its date", async () => {
  const from = Date.now() + 7 * 86_400_000;
  const server = createApp({ cfg: { ...h.cfg, recall: { provider: "openai-large", floor: 0.4, top: 2, startsAt: from } }, recallEmbedder: new Controlled(RECALL_DIM) })
    .listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  try {
    const port = (server.address() as { port: number }).port;
    const u = await signUp();
    const me = await web({ base: `http://127.0.0.1:${port}`, cfg: h.cfg, stop: async () => {} }, u, "/me");
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.recall_notice, { provider: "openai", from: new Date(from).toISOString() });
    // The test stand-in space announces nothing.
    assert.equal((await web(h, u, "/me")).body.recall_notice, undefined);
  } finally { await new Promise(r => server.close(() => r(null))); }
});

test("a memory archived or sent back to review after its cue was read is not claimed, so its text is never sent", async () => {
  const f = await fixture("fourteen");
  const db = admin();
  const read = await missingCues(db, { owner: f.u.id, limit: 10 });
  assert.equal(read.length, 5);
  const { error } = await db.from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", f.a);
  assert.equal(error, null, error?.message);
  const { error: e2 } = await db.from("memories").update({ status: "staged" }).eq("id", f.b);
  assert.equal(e2, null, e2?.message);
  // The text a cue has at the claim is what goes out, not the earlier read.
  const { error: e3 } = await db.from("memory_cues").update({ cue_text: "violin lesson moved fourteen", cue_norm: "violin lesson moved fourteen" })
    .eq("owner_id", f.u.id).eq("memory_id", f.c);
  assert.equal(e3, null, e3?.message);
  // Someone else's cue can't be claimed under this owner.
  const other = await signUp();
  await remember(other, [{ summary: "Other plan fourteen", cue: "other plan fourteen", sim: 0.5 }]);
  const [otherCue] = await missingCues(db, { owner: other.id, limit: 1 });
  const { rows: held } = await claimCues(db, [...read, { ...otherCue, owner_id: f.u.id }]);
  const cueOf = (m: string) => read.find(r => r.cue_text.includes(m))!;
  assert.deepEqual(held.map(r => r.id).sort(), [cueOf("violin"), cueOf("passport"), cueOf("zebra")].map(r => r.id).sort());
  assert.equal(held.find(r => r.id === cueOf("violin").id)?.cue_text, "violin lesson moved fourteen");
});

/** An OpenAI client whose API answers the first request holding `cue` with a
 *  429, after the owner archives that cue's memory, and every other request
 *  with hand-made vectors. Records how many requests held the cue. */
function archiveDuring429(memoryId: string, cue: string) {
  let held = 0;
  const fetchImpl = (async (_: unknown, init?: RequestInit) => {
    const texts: string[] = JSON.parse(String(init?.body)).input;
    if (texts.includes(cue) && held++ === 0) {
      const { error } = await admin().from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", memoryId);
      assert.equal(error, null, error?.message);
      return new Response("slow down", { status: 429 });
    }
    return Response.json({ data: texts.map((t, index) => ({ index, embedding: vectorFor(t, RECALL_DIM) })), usage: { prompt_tokens: texts.length } });
  }) as unknown as typeof fetch;
  return { embedder: new OpenAILargeEmbedder("synthetic", () => {}, fetchImpl, 0), sent: () => held };
}

for (const path of ["sweep", "re-embed"] as const) {
  test(`${path}: a memory archived while its cue's request got a 429 is not sent again on the retry`, async () => {
    const f = await fixture(`retry ${path}`);
    const cue = `harbor lease renewal retry ${path}`;
    const api = archiveDuring429(f.a, cue);
    if (path === "sweep") {
      const s = await largeBrain(f.u, api.embedder).sweep("q: near the zebra crossing", null);
      // The backfill was left for later, so this sweep matched on the 384-number vectors.
      assert.ok(!s.hits.some(x => x.id === f.a), "an archived memory doesn't wake");
    } else {
      const r = await runReembed(admin(), api.embedder, { maxUsd: 1, owner: f.u.id });
      assert.equal(r.deferred, 5);
      assert.equal(r.calls, 1);
      assert.equal(r.failedCalls, 1);
    }
    assert.equal(api.sent(), 1, "the archived cue's text went out once, on the first attempt only");
    const { data, error } = await admin().from("memory_cues").select("embedding_large, large_claimed_at").eq("memory_id", f.a);
    assert.equal(error, null, error?.message);
    assert.deepEqual(data, [{ embedding_large: null, large_claimed_at: null }], "nothing saved, and the claim let go");
    // The other four are still active: the next run gives them their vectors, and never the archived cue.
    const again = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: f.u.id });
    assert.equal(again.saved, 4);
    assert.equal(await missingLarge(f.u), 1);
  });
}

test("the larger matcher refuses while an active cue has no larger vector, so the server matches on the 384-number vectors", async () => {
  const f = await fixture("fifteen");
  const q = toPgVector(vectorFor("q: x", RECALL_DIM));
  const refused = await admin().rpc("brain_match_cues_large", { p_owner: f.u.id, p_embedding: q, p_message_norm: "x", p_threshold: 0.4, p_limit: 5, p_semantic_top: 2 });
  assert.equal(refused.error?.code, "SMBRI");
  await largeBrain(f.u).sweep("q: first", null, new Date(), { dryRun: true });
  const ok = await admin().rpc("brain_match_cues_large", { p_owner: f.u.id, p_embedding: q, p_message_norm: "x", p_threshold: 0.4, p_limit: 5, p_semantic_top: 2 });
  assert.equal(ok.error, null, ok.error?.message);
  // A memory made after the backfill: refused again until it has its vector,
  // and a sweep meanwhile still finds it on the 384-number vectors.
  const [late] = await remember(f.u, [{ summary: "Late plan fifteen", cue: "late harbor plan fifteen", sim: 0.95 }]);
  assert.equal((await admin().rpc("brain_match_cues_large", { p_owner: f.u.id, p_embedding: q, p_message_norm: "x", p_threshold: 0.4, p_limit: 5 })).error?.code, "SMBRI");
  const broken: RecallEmbedder = { name: "backfill-down", dims: RECALL_DIM, async embedMany(texts, lane) {
    if (lane === "backfill") throw new Error("embedding API error 503");
    return texts.map(t => vectorFor(t, RECALL_DIM));
  } };
  const s = await largeBrain(f.u, broken).sweep("q: plans", null, new Date(), { dryRun: true });
  assert.ok(s.hits.some(x => x.id === late), "the new memory is still recalled");
});

// 20270110000000_recall_large_halfvec: half-precision vectors and an HNSW
// index. The matcher scores on meaning only the account's nearest cues that
// the index returns, and scores exactly when the index comes back short.
test("a small account beside a large one still gets its own top 2 through the index", async () => {
  const crowd = await signUp();
  await remember(crowd, Array.from({ length: 300 }, (_, i) =>
    ({ summary: `Crowd plan ${i} sixteen`, cue: `crowd harbor plan ${i} sixteen`, sim: 0.95 })));
  const filled = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: crowd.id });
  assert.equal(filled.saved, 300);
  const f = await fixture("sixteen");
  const s = await largeBrain(f.u).sweep("q: near the zebra crossing", null);
  assert.equal(s.embedding_error, null);
  // Another account's 300 closer cues never take this one's places.
  assert.deepEqual(ids(s.hits), [f.a, f.b, f.e].sort());
  assert.equal(s.hits.find(x => x.id === f.a)?.similarity, 0.9, "half precision moves a cosine by about 0.001 at most");
  const big = await largeBrain(crowd).sweep("q: near the harbor", null, new Date(), { dryRun: true });
  assert.equal(big.hits.length, 2, "the large account wakes its own top 2");
  // A deliberate search on the large account reaches past the top 2.
  const found = await largeBrain(crowd).search("q: harbor plans");
  assert.ok(found.length > 2);
});

test("archived memories with closer cues never take an active memory's place among the nearest cues", async () => {
  const u = await signUp();
  const old = await remember(u, Array.from({ length: 240 }, (_, i) =>
    ({ summary: `Old plan ${i} eighteen`, cue: `old ledger plan ${i} eighteen`, sim: 0.88 - i * 0.0002 })));
  const [a, b] = await remember(u, [
    { summary: "Current plan eighteen", cue: "current ledger plan eighteen", sim: 0.8 },
    { summary: "Backup plan eighteen", cue: "backup ledger plan eighteen", sim: 0.71 },
  ]);
  // Vectors are filled while every memory is active, then the closer ones are
  // archived: an archived memory keeps its larger vector.
  const filled = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: u.id });
  assert.equal(filled.saved, 242);
  // Selected by summary: 240 ids would not fit in one request URL.
  const { data: archived, error } = await admin().from("memories")
    .update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() })
    .eq("owner_id", u.id).like("summary", "Old plan % eighteen").select("id");
  assert.equal(error, null, error?.message);
  assert.equal(archived?.length, old.length);
  const s = await largeBrain(u).sweep("q: something different", null, new Date(), { dryRun: true });
  assert.equal(s.embedding_error, null);
  assert.deepEqual(ids(s.hits), [a, b].sort(), "the two active memories wake, as before the index");
  assert.ok(Math.abs((s.hits.find(x => x.id === a)?.similarity ?? 0) - 0.8) < 0.01);
  const found = await largeBrain(u).search("q: something different");
  assert.deepEqual(ids(found.filter(x => x.id === a || x.id === b)), [a, b].sort(), "a deliberate search finds them too");
});

test("an exact match outside the nearest cues keeps its meaning score and its first place", async () => {
  const u = await signUp();
  await remember(u, Array.from({ length: 240 }, (_, i) =>
    ({ summary: `Crowd note ${i} nineteen`, cue: `crowd note ${i} nineteen`, sim: 0.88 - i * 0.0002 })));
  const [target] = await remember(u, [{ summary: "Violet ledger nineteen", cue: "violet ledger nineteen", sim: 0.8 }]);
  const filled = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: u.id });
  assert.equal(filled.saved, 241);
  // 240 closer cues fill the nearest places, so the exact cue is outside them.
  const s = await largeBrain(u).sweep("q: violet ledger nineteen", null, new Date(), { dryRun: true });
  assert.equal(s.embedding_error, null);
  const hit = s.hits.find(x => x.id === target);
  assert.equal(hit?.match, "exact");
  assert.ok(Math.abs((hit?.similarity ?? 0) - 0.8) < 0.01, `meaning score ${hit?.similarity}`);
  assert.equal(s.hits[0]?.id, target, "the exact match still ranks first");
});

test("a distinctive term can lift a memory outside the nearest cues in recall, without changing sweep or bypassing the floor", async () => {
  const u = await signUp();
  await remember(u, Array.from({ length: 240 }, (_, i) =>
    ({ summary: `Ordinary advice ${i}`, cue: `general advice ${i}`, sim: 0.60 - i * 0.0001 })));
  const [target] = await remember(u, [
    { summary: "Windowsill routine", cue: "orchid water schedule", sim: 0.56 },
  ]);
  // A second cue containing the same term must not count as another memory.
  await addCues(u, [{ memory_id: target, cue: "orchid potting guide", sim: 0.15 }]);
  const filled = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: u.id });
  assert.equal(filled.saved, 242);
  const brain = largeBrain(u);
  const query = "q: orchid care";
  const sweep = await brain.sweep(query, null, new Date(), { dryRun: true });
  assert.equal(sweep.hits.length, 2);
  assert.ok(!ids(sweep.hits).includes(target));
  const found = await brain.search(query);
  assert.equal(found[0]?.id, target);
  assert.equal(found[0].match, "semantic");
  assert.equal(found[0].similarity, 0.56);
  assert.ok(Math.abs(found[0].score - 0.671) < 0.001);
  // Raise the floor above the target's cosine but below its boosted score.
  // The same lexical match must now be excluded, even for deliberate recall.
  const { data, error } = await admin().rpc("brain_match_cues_large", {
    p_owner: u.id, p_embedding: toPgVector(vectorFor(query, RECALL_DIM)),
    p_message: query, p_message_norm: normalizeText(query), p_threshold: 0.57, p_limit: 10,
  });
  assert.ifError(error);
  assert.equal(data.length, 10);
  assert.ok(!data.some((row: { memory_id: string }) => row.memory_id === target));
});

test("one memory with more cues than both index budgets cannot monopolize sweep or recall", async () => {
  const u = await signUp();
  const [first, second, third] = await remember(u, [
    { summary: "Repeated record", cue: "first phrase", sim: 0.90 },
    { summary: "Another record", cue: "second phrase", sim: 0.80 },
    { summary: "Third record", cue: "third phrase", sim: 0.71 },
  ]);
  // An import can retain up to 500 cues per memory. Fill both the first
  // 200 and the wider 400 with closer cues from the same active memory.
  await addCues(u, Array.from({ length: 440 }, (_, i) =>
    ({ memory_id: first, cue: `alternate phrase ${i}`, sim: 0.89 - i * 0.0001 })));
  const filled = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: u.id });
  assert.equal(filled.saved, 443);
  const brain = largeBrain(u);
  const sweep = await brain.sweep("q: different", null, new Date(), { dryRun: true });
  assert.deepEqual(sweep.hits.map(x => x.id), [first, second]);
  assert.deepEqual((await brain.search("q: different")).map(x => x.id), [first, second, third]);
});

test("recall fills ten distinct places when nine memories occupy the first 200 cues", async () => {
  const u = await signUp();
  const nine = await remember(u, Array.from({ length: 9 }, (_, i) =>
    ({ summary: `Repeat ${i}`, cue: `initial phrase ${i}`, sim: 0.90 })));
  await addCues(u, nine.flatMap((memory_id, i) => Array.from({ length: 23 }, (_, j) =>
    ({ memory_id, cue: `repeated phrase ${i} version ${j}`, sim: 0.88 - j * 0.001 }))));
  const [tenth] = await remember(u, [
    { summary: "Last place", cue: "another phrase", sim: 0.80 },
    { summary: "Below last", cue: "next page", sim: 0.71 },
  ]);
  const filled = await runReembed(admin(), new Controlled(RECALL_DIM), { maxUsd: 1, owner: u.id });
  assert.equal(filled.saved, 218);
  const found = await largeBrain(u).search("q: different");
  assert.deepEqual(ids(found), [...nine, tenth].sort());
});

test("larger vectors are stored at half precision, and one that rounds to all zeros is refused", async () => {
  const f = await fixture("seventeen");
  const [cue] = await missingCues(admin(), { owner: f.u.id, limit: 1 });
  const tiny = new Array(RECALL_DIM).fill(0); tiny[0] = 1e-9;
  const zero = await admin().rpc("brain_cue_large_set", { p_owner: f.u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector(tiny) }] });
  assert.match(zero.error?.message ?? "", /no length/);
  const v = vectorFor(cue.cue_text, RECALL_DIM);
  const saved = await admin().rpc("brain_cue_large_set", { p_owner: f.u.id, p_rows: [{ id: cue.id, text: cue.cue_text, embedding: toPgVector(v) }] });
  assert.equal(saved.error, null, saved.error?.message);
  assert.equal(saved.data, 1);
  const { data, error } = await admin().from("memory_cues").select("embedding_large").eq("id", cue.id).single();
  assert.equal(error, null, error?.message);
  const back: number[] = JSON.parse((data as any).embedding_large);
  assert.equal(back.length, RECALL_DIM);
  // Half precision: about three significant digits.
  assert.ok(Math.abs(back[0] - v[0]) < 1e-3, `${back[0]} vs ${v[0]}`);
});

test("the server says which space recall uses", async () => {
  const res = await fetch(`${h.base}/health`);
  const body: any = await res.json();
  assert.equal(body.recall_embeddings, "hash-large");
  assert.equal(body.embeddings, "hash");
});

test("only the owner can switch recall across accounts, requests and restarts", async t => {
  const owner = await signUp(), user = await signUp();
  const paid = new Controlled(RECALL_DIM), local = new Controlled(EMBEDDING_DIM);
  const path = "/admin/recall";
  const start = async (env = true) => {
    const cfg = { ...h.cfg, adminOwnerId: owner.id, reauthWindowMs: 3000, recall: env
      ? { provider: "openai-large" as const, floor: 0.4, top: 2, startsAt: 0 } : null };
    const server = createApp({ cfg, recallEmbedder: paid, embedder: local }).listen(0, "127.0.0.1");
    await new Promise(r => server.once("listening", r));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const stop = () => new Promise<void>(r => server.close(() => r()));
    t.after(() => { if (server.listening) return stop(); });
    return { cfg, base, stop };
  };
  const first = await start();
  assert.equal((await web(first, owner, path)).body.enabled, true);
  assert.equal((await web(h, owner, path, { body: { enabled: false } })).status, 403);
  assert.equal((await web(first, user, path)).status, 403);
  assert.equal((await web(first, user, path, { body: { enabled: false, owner_id: owner.id } })).status, 403);
  assert.equal((await web(first, owner, path, { body: { enabled: "false" } })).status, 400);
  for (const jwt of [user.jwt, owner.jwt]) {
    const browser = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, {
      auth: { persistSession: false }, global: { headers: { Authorization: "Bearer " + jwt } },
    });
    assert.ok((await browser.from("admin_recall_changes").select("*")).error);
    assert.ok((await browser.rpc("admin_set_recall", { p_actor: owner.id, p_enabled: false })).error);
  }
  await remember(user, [{ summary: "Synthetic tea", cue: "tea ceremony", sim: 0.9 }]);
  const health = async (server: Harness) => (await fetch(server.base + "/health")).json();
  const before = await health(first);
  assert.equal(before.recall_ready, true);
  await new Promise(r => setTimeout(r, 4000)); // Let both sign-ins age out.
  const off = await Promise.all([1, 2].map(() => web(first, owner, path, {
    body: { enabled: false, changed_by: user.id }, reauth: "none",
  })));
  for (const r of off) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { enabled: false, locked: false, changed_by: "you", changed_at: r.body.changed_at });
    assert.ok(Number.isFinite(Date.parse(r.body.changed_at)));
  }
  await first.stop();
  const next = await start();
  assert.deepEqual(await health(next), before, "public health reveals neither the switch nor its audit history");
  const body = { enabled: true, confirmed: true };
  const other = await web(next, user, path, { body, reauth: "none" });
  assert.equal(other.status, 403);
  assert.deepEqual(other.body, { error: "forbidden" });
  for (const headers of [undefined, { "X-Reauth": await freshSignIn(user) }]) {
    const refused = await web(next, owner, path, { body, headers, reauth: "none" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "reauth_required");
  }
  assert.deepEqual((await web(next, owner, path)).body, off[0].body);
  assert.equal((await web(next, owner, path, { body: { enabled: true } })).status, 400);
  const client = await mcp(next, (await personalToken(next, user, "read")).token);
  t.after(() => client.close());
  async function query() {
    assert.equal((await client.call("brain_sweep", { message: "q: tea ceremony" })).isError, false);
    assert.equal((await client.call("brain_recall", { query: "q: tea" })).isError, false);
    assert.equal((await web(next, user, "/search?q=tea")).status, 200);
    assert.equal((await web(next, user, "/sweep", { body: { message: "q: tea" } })).status, 200);
  }
  await query();
  assert.equal(local.calls, 4);
  assert.equal(paid.calls, 0);
  assert.equal(await missingLarge(user), 1);
  const on = await web(next, owner, path, { body: { enabled: true, confirmed: true } });
  assert.equal(on.body.enabled, true);
  await query();
  assert.equal(paid.calls, 5, "four queries plus the missing cue");
  assert.equal(await missingLarge(user), 0);

  const killed = await start(false);
  const status = (await web(killed, owner, path)).body;
  assert.equal(status.enabled, false);
  assert.equal(status.locked, true);
  assert.equal((await web(killed, owner, path, { body: { enabled: true, confirmed: true } })).status, 409);
  assert.equal((await web(killed, user, "/search?q=tea")).status, 200);
  assert.equal(paid.calls, 5);
  const audit = await admin().from("admin_recall_changes").select("enabled,changed_at")
    .eq("changed_by", owner.id).order("revision");
  assert.ifError(audit.error);
  assert.deepEqual(audit.data, [off[0].body, on.body].map(({ enabled, changed_at }) => ({ enabled, changed_at })));
});
