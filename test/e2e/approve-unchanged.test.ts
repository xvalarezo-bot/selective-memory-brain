// A decision is saved only over the text it was made on. An edit saved from
// another tab while an approval, an edit or a rule is being confirmed is kept,
// the waiting memory keeps waiting, and nothing is half done. The real
// database; every account and memory is made up. The edit in between is made
// from inside the confirmation, so it lands at exactly that moment every time.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { reviewBulk } from "../../src/review.js";
import { normalizeText } from "../../src/text.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
let h: Harness;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  h = await startServer();
});
after(async () => { await h.stop(); });

async function seed(u: User, over: Record<string, unknown> = {}, cues = ["walnut"]) {
  const summary = (over.summary as string) ?? `Synthetic rule ${randomUUID()}`;
  const { data, error } = await admin().from("memories").insert({ owner_id: u.id, summary, summary_norm: normalizeText(summary), body: null,
    type: "procedural", status: "active", salience: 0.9, owner_approved: true, ...over }).select("id").single();
  assert.ifError(error);
  for (const cue_text of cues)
    assert.ifError((await admin().from("memory_cues").insert({ owner_id: u.id, memory_id: data!.id, cue_text, cue_norm: normalizeText(cue_text), kind: "semantic" })).error);
  return data!.id as string;
}
const row = async (id: string) => (await admin().from("memories").select("summary, body, type, status, owner_approved, evidence_count, superseded_by, memory_cues(cue_text)")
  .eq("id", id).maybeSingle()).data as any;
const cuesOf = async (id: string) => ((await row(id)).memory_cues as { cue_text: string }[]).map(c => c.cue_text).sort();
const edit = async (id: string, fields: Record<string, unknown>) => { assert.ifError((await admin().from("memories").update(fields).eq("id", id)).error); };
/** The account's brain, with `meanwhile` happening once while the person confirms it's them. */
function brain(u: User, meanwhile: () => Promise<unknown>) {
  let done = false;
  return new Brain(admin(), u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0, confirmRule: async () => { if (!done) { done = true; await meanwhile(); } return true; } });
}
const refused = (p: Promise<unknown>, id: string) => assert.rejects(p, (e: any) => { assert.equal(e.status, 409); assert.equal(e.memoryId, id); return true; });

test("approving into a rule that was edited meanwhile keeps the edit and the waiting memory, and approving again works", async () => {
  const u = await signUp();
  const summary = `Synthetic rule ${randomUUID()}`;
  const rule = await seed(u, { summary, body: "old text" });
  const pending = await seed(u, { summary, body: "waiting text", status: "staged", owner_approved: false }, ["almond", "walnut"]);
  await refused(brain(u, () => edit(rule, { body: "new text" })).approve(pending), rule);
  assert.equal((await row(rule)).body, "new text");
  assert.equal((await row(rule)).evidence_count, 1);
  assert.deepEqual(await cuesOf(rule), ["walnut"]);
  assert.equal((await row(pending)).status, "staged");
  assert.deepEqual(await cuesOf(pending), ["almond", "walnut"], "its cues stayed with it");
  await brain(u, async () => {}).approve(pending);
  assert.equal((await row(rule)).body, "new text");
  assert.equal((await row(rule)).evidence_count, 2);
  assert.deepEqual(await cuesOf(rule), ["almond", "walnut"]);
  assert.equal(await row(pending), null);
});

test("a waiting memory edited meanwhile isn't approved unseen, and the one it replaces stays", async () => {
  const u = await signUp();
  const summary = `Synthetic rule ${randomUUID()}`;
  const appCopy = await seed(u, { summary, owner_approved: false });
  const pending = await seed(u, { summary, body: "seen", status: "staged", owner_approved: false });
  await refused(brain(u, () => edit(pending, { body: "not seen" })).approve(pending, { replaceDuplicate: true }), pending);
  assert.deepEqual([(await row(pending)).status, (await row(pending)).body], ["staged", "not seen"]);
  assert.equal((await row(appCopy)).status, "active", "nothing was half done");
  await brain(u, async () => {}).approve(pending, { replaceDuplicate: true });
  assert.deepEqual([(await row(pending)).status, (await row(appCopy)).status, (await row(appCopy)).superseded_by], ["active", "archived", pending]);
});

for (const reason of ["SUPERSEDED", "MERGED"]) test(`a memory about to be replaced (${reason}) that was edited meanwhile stays`, async () => {
  const u = await signUp();
  const a = await seed(u, { body: "one" }), b = await seed(u, { body: "two" });
  const pending = await seed(u, { status: "staged", owner_approved: false, staged_supersedes: [a, b], staged_reason: reason });
  await refused(brain(u, () => edit(b, { body: "two, edited" })).approve(pending), b);
  assert.deepEqual([(await row(a)).status, (await row(b)).status, (await row(b)).body, (await row(pending)).status], ["active", "active", "two, edited", "staged"]);
  await brain(u, async () => {}).approve(pending);
  assert.deepEqual([(await row(a)).status, (await row(b)).status, (await row(pending)).status], ["archived", "archived", "active"]);
  assert.equal((await row(pending)).evidence_count, reason === "MERGED" ? 3 : 1);
});

test("an edit doesn't write over one saved meanwhile, and leaves its cues alone", async () => {
  const u = await signUp();
  const id = await seed(u, { body: "old text" });
  const change = { summary: "Synthetic: mine", body: "mine", cues: ["pistachio"] };
  await refused(brain(u, () => edit(id, { body: "theirs" })).update(id, change), id);
  assert.equal((await row(id)).body, "theirs");
  assert.deepEqual(await cuesOf(id), ["walnut"]);
  await brain(u, async () => {}).update(id, change);
  assert.equal((await row(id)).body, "mine");
});

test("a rule is approved only with the words that were looked at", async () => {
  const u = await signUp();
  const id = await seed(u, { body: "seen", owner_approved: false });
  await refused(brain(u, () => edit(id, { body: "not seen" })).setOwnerApproved(id, true), id);
  assert.equal((await row(id)).owner_approved, false);
});

test("a selection with a memory edited meanwhile is refused whole", async () => {
  const u = await signUp();
  const staged = { status: "staged", owner_approved: false };
  const rule = await seed(u, staged), note = await seed(u, { ...staged, type: "semantic" });
  const items = [note, rule].map(id => ({ kind: "memory", id }));
  let edited = false;
  const bulk = () => reviewBulk(admin(), u.id, { action: "approve", items }, 5000, async () => { if (!edited) { edited = true; await edit(note, { body: "not seen" }); } return true; });
  await assert.rejects(bulk(), (e: any) => e.status === 409);
  assert.deepEqual([(await row(rule)).status, (await row(note)).status], ["staged", "staged"]);
  assert.deepEqual(await bulk(), { count: 2 });
});

test("waking in a chat meanwhile is not an edit, and refuses nothing", async () => {
  const u = await signUp();
  const summary = `Synthetic rule ${randomUUID()}`;
  const rule = await seed(u, { summary, body: "text" });
  const pending = await seed(u, { summary, status: "staged", owner_approved: false });
  const wake = (id: string) => () => edit(id, { fire_count: 7, last_fired_at: new Date().toISOString() });
  await brain(u, wake(rule)).approve(pending);
  assert.equal(await row(pending), null);
  await brain(u, wake(rule)).update(rule, { body: "edited" });
  assert.equal((await row(rule)).body, "edited");
  const other = await seed(u, { owner_approved: false });
  await brain(u, wake(other)).setOwnerApproved(other, true);
  assert.equal((await row(other)).owner_approved, true);
});

test("an edit still being saved when the approval reaches the database is waited for, then kept", async () => {
  const u = await signUp();
  const summary = `Synthetic rule ${randomUUID()}`;
  const rule = await seed(u, { summary, body: "old text" });
  const pending = await seed(u, { summary, status: "staged", owner_approved: false });
  const p = spawn("psql", [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
  const ready = new Promise<void>(r => p.stdout.on("data", d => { if (/ready/.test(String(d))) r(); }));
  const closed = new Promise<number | null>((resolve, reject) => { p.on("close", resolve); p.on("error", reject); });
  p.stdin.end(`begin; update public.memories set body = 'new text' where id = '${rule}'; select 'ready'; select pg_sleep(1); commit;\n`);
  await ready;
  await refused(brain(u, async () => {}).approve(pending), rule);
  assert.equal(await closed, 0);
  assert.deepEqual([(await row(rule)).body, (await row(pending)).status], ["new text", "staged"]);
});

test("the web app says what it had on screen, and older text is refused with the memory to look at", async () => {
  const u = await signUp();
  const seen = { summary: `Synthetic rule ${randomUUID()}`, body: "seen", type: "procedural", salience: 0.9 };
  const id = await seed(u, { ...seen, owner_approved: false }), pending = await seed(u, { ...seen, status: "staged", owner_approved: false });
  await edit(id, { body: "newer" }); await edit(pending, { body: "newer" });
  const calls = (s: object): [string, { method?: string; body: object }][] => [
    [`/memories/${id}/standing-rule`, { body: { approved: true, seen: s } }], [`/memories/${id}`, { method: "PATCH", body: { body: "mine", seen: s } }],
    [`/memories/${pending}/approve`, { body: { replace: true, seen: s } }]];
  for (const [path, init] of calls(seen)) {
    const r = await web(h, u, path, init);
    assert.deepEqual([r.status, r.body.code, r.body.memory_id], [409, "memory_changed", path.includes(pending) ? pending : id], path);
  }
  const bulk = await web(h, u, "/review/bulk", { body: { action: "approve", items: [{ kind: "memory", id: pending, seen }] } });
  assert.deepEqual([bulk.status, bulk.body.code], [409, "memory_changed"]);
  assert.deepEqual([(await row(id)).body, (await row(id)).owner_approved, (await row(pending)).status], ["newer", false, "staged"]);
  assert.equal((await web(h, u, `/memories/${id}`, { method: "PATCH", body: { body: "mine", seen: "x" } })).status, 400);
  for (const [path, init] of calls({ ...seen, body: "newer" }).filter(([p]) => p !== `/memories/${id}`)) assert.equal((await web(h, u, path, init)).status, 200, path);
});

test("a signed-in browser can't call the approval itself", async () => {
  const u = await signUp();
  const pending = await seed(u, { status: "staged", owner_approved: false });
  const direct = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${u.jwt}` } }, auth: { persistSession: false } });
  const { error } = await direct.rpc("memory_approve", { p_owner: u.id, p_id: pending, p_seen_at: new Date().toISOString(), p_touched: [], p_norm: "x", p_replace: false, p_max_cues: 12 });
  assert.ok(error);
  assert.equal((await row(pending)).status, "staged");
});
