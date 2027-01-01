// A decision is saved only over the version it was made on, cues included. An edit saved from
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
import type { Seen } from "../../src/brain-core.js";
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
/** What the page has on screen: the versions it would send with a decision. */
const seenNow = async (id: string) => (await admin().from("memories").select("id, version, status").eq("id", id).single()).data as Seen;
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
  // Asked again it is about both texts as they are now, and an approved update's details win.
  await brain(u, async () => {}).approve(pending);
  assert.equal((await row(rule)).body, "waiting text");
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
  const text = { summary: `Synthetic rule ${randomUUID()}`, body: "seen", type: "procedural", salience: 0.9 };
  const id = await seed(u, { ...text, owner_approved: false }), pending = await seed(u, { ...text, status: "staged", owner_approved: false });
  const [old, oldPending] = [await seenNow(id), await seenNow(pending)];
  await edit(id, { body: "newer" }); await edit(pending, { body: "newer" });
  const calls = (s: Seen, p: Seen): [string, { method?: string; body: object }][] => [
    [`/memories/${id}/standing-rule`, { body: { approved: true, seen: s } }], [`/memories/${id}`, { method: "PATCH", body: { body: "mine", seen: s } }],
    [`/memories/${id}`, { method: "PATCH", body: { status: "archived", seen: s } }], [`/memories/${id}`, { method: "DELETE", body: { seen: s } }],
    [`/memories/${pending}/reject`, { body: { seen: p } }], [`/memories/${pending}/approve`, { body: { replace: true, seen: [p, s] } }]];
  for (const [path, init] of calls(old, oldPending)) {
    const r = await web(h, u, path, init);
    assert.deepEqual([r.status, r.body.code, r.body.memory_id], [409, "memory_changed", path.includes(pending) ? pending : id], path);
  }
  for (const action of ["approve", "reject"]) {
    const bulk = await web(h, u, "/review/bulk", { body: { action, items: [{ kind: "memory", id: pending, seen: oldPending.version }] } });
    assert.deepEqual([bulk.status, bulk.body.code, bulk.body.memory_id], [409, "memory_changed", pending], action);
  }
  assert.deepEqual([(await row(id)).body, (await row(id)).status, (await row(id)).owner_approved, (await row(pending)).status], ["newer", "active", false, "staged"]);
  assert.equal((await web(h, u, `/memories/${id}`, { method: "PATCH", body: { body: "mine", seen: "x" } })).status, 400);
  assert.equal((await web(h, u, `/memories/${id}`, { method: "PATCH", body: { body: "mine", seen: await seenNow(pending) } })).status, 400, "another memory's version");
  // Leaving out one that the approval replaces is refused too, and names it.
  const half = await web(h, u, `/memories/${pending}/approve`, { body: { replace: true, seen: [await seenNow(pending)] } });
  assert.deepEqual([half.status, half.body.memory_id], [409, id]);
  const all = [await seenNow(pending), await seenNow(id)];
  assert.equal((await web(h, u, `/memories/${pending}/approve`, { body: { replace: true, seen: all } })).status, 200);
  assert.deepEqual([(await row(id)).status, (await row(pending)).status], ["archived", "active"]);
});

test("a signed-in browser can't call the approval itself", async () => {
  const u = await signUp();
  const pending = await seed(u, { status: "staged", owner_approved: false });
  const direct = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${u.jwt}` } }, auth: { persistSession: false } });
  const { error } = await direct.rpc("memory_approve", { p_owner: u.id, p_id: pending, p_seen: [await seenNow(pending)], p_norm: "x", p_replace: false, p_max_cues: 12 });
  assert.ok(error);
  assert.ok((await direct.rpc("memory_edit", { p_owner: u.id, p_id: pending, p_version: null, p_status: null, p_set: { body: "x" }, p_cues: null, p_summary_cue: null })).error);
  assert.ok((await direct.rpc("memory_write_seen", { p_owner: u.id, p_max: 0, p_actor: "x", p_ops: [], p_app_review: null, p_seen: [] })).error);
  assert.deepEqual([(await row(pending)).status, (await row(pending)).body], ["staged", null]);
});

// Two real database connections, one holding its change open while the other decides.
/** A psql session that runs `sql`, holds it uncommitted for `hold` seconds, then commits. */
async function holding(sql: string, hold = 1) {
  const p = spawn("psql", [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  p.stderr.on("data", d => { err += d; });
  const closed = new Promise<void>((resolve, reject) => { p.on("close", c => c ? reject(new Error(err)) : resolve()); p.on("error", reject); });
  const ready = new Promise<void>(r => p.stdout.on("data", d => { if (/ready/.test(String(d))) r(); }));
  p.stdin.end(`begin; ${sql}; select 'ready'; select pg_sleep(${hold}); commit;\n`);
  await Promise.race([ready, closed]);
  return closed;
}
const versions = async (...ids: string[]) => Promise.all(ids.map(seenNow));
const still = (u: User) => brain(u, async () => {});

test("a source being restored as a merge is approved is waited for, and kept", async () => {
  const u = await signUp();
  const a = await seed(u, { status: "archived", archive_reason: "FORGOTTEN" }), b = await seed(u);
  const pending = await seed(u, { status: "staged", owner_approved: false, staged_supersedes: [a, b], staged_reason: "MERGED" });
  const seen = await versions(pending, a, b);
  const closed = await holding(`update public.memories set status = 'active', archive_reason = null where id = '${a}'`);
  await refused(still(u).approve(pending, { seen }), a);
  await closed;
  assert.deepEqual([(await row(a)).status, (await row(b)).status, (await row(pending)).status], ["active", "active", "staged"]);
  await still(u).approve(pending, { seen: await versions(pending, a, b) });
  assert.deepEqual([(await row(a)).status, (await row(b)).status, (await row(pending)).status], ["archived", "archived", "active"]);
});

test("cues being saved as a decision is made are waited for: approve, replace, edit, bulk and reject all refuse", async () => {
  const u = await signUp();
  const summary = `Synthetic rule ${randomUUID()}`;
  const app = await seed(u, { summary, owner_approved: false }), pending = await seed(u, { summary, status: "staged", owner_approved: false }), alone = await seed(u, { status: "staged", owner_approved: false });
  const add = (id: string, cue: string) => `insert into public.memory_cues (owner_id, memory_id, cue_text, cue_norm, kind) values ('${u.id}', '${id}', '${cue}', '${cue}', 'semantic')`;
  const steps: [string, string, (seen: Seen[]) => Promise<unknown>][] = [
    ["approve", pending, seen => still(u).approve(pending, { replaceDuplicate: true, seen })],
    ["replace", app, seen => still(u).approve(pending, { replaceDuplicate: true, seen })],
    ["edit", app, seen => still(u).update(app, { cues: ["mine"], seen: seen[1] })],
    ["remove", app, seen => still(u).remove(app, seen[1])],
    ["reject", pending, seen => still(u).reject(pending, seen[0])],
    ["bulk approve", alone, async seen => reviewBulk(admin(), u.id, { action: "approve", items: [{ kind: "memory", id: alone, seen: seen[2].version }] }, 5000, async () => true)],
    ["bulk reject", alone, async seen => reviewBulk(admin(), u.id, { action: "reject", items: [{ kind: "memory", id: alone, seen: seen[2].version }] }, 5000, async () => true)],
  ];
  for (const [i, [name, on, act]] of steps.entries()) {
    const seen = await versions(pending, app, alone);
    const closed = await holding(add(on, `cue${i}`), 0.6);
    await refused(act(name.startsWith("bulk") || name === "edit" || name === "remove" || name === "reject" ? seen : seen.slice(0, 2)), on);
    await closed;
    assert.ok((await cuesOf(on)).includes(`cue${i}`), name);
  }
  assert.deepEqual([(await row(app)).status, (await row(pending)).status, (await row(alone)).status], ["active", "staged", "staged"]);
});

test("a cue edit is saved whole: an approval in the middle of it loses no cue", async () => {
  const u = await signUp();
  const summary = `Synthetic rule ${randomUUID()}`;
  const rule = await seed(u, { summary }), pending = await seed(u, { summary, status: "staged", owner_approved: false }, ["old"]);
  // The moment the edit has taken the old cues away, if there is such a moment.
  let approved: Promise<unknown> | null = null;
  const db = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false }, global: { fetch: async (input, init) => {
    const res = await fetch(input, init);
    if (init?.method === "DELETE" && String(input).includes("memory_cues") && !approved) await (approved = still(u).approve(pending).catch(() => {}));
    return res;
  } } });
  const editing = new Brain(db, u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });
  await editing.update(pending, { cues: ["pistachio", "cashew"] }).catch(() => {});
  if (!approved) await still(u).approve(pending);
  assert.deepEqual(await cuesOf(rule), ["cashew", "pistachio", "walnut"]);
});

test("an edit of a memory merged as it is saved is refused with the one in use now", async () => {
  const u = await signUp();
  const first = await seed(u), second = await seed(u), last = await seed(u);
  const [seen] = await versions(first);
  await edit(second, { status: "archived", archive_reason: "SUPERSEDED", superseded_by: last });
  const closed = await holding(`update public.memories set status = 'archived', archive_reason = 'MERGED', superseded_by = '${second}' where id = '${first}'`);
  await assert.rejects(still(u).update(first, { body: "lost", seen }), (e: any) => { assert.deepEqual([e.status, e.code, e.memoryId], [409, "memory_replaced", last]); return true; });
  await closed;
  assert.equal((await row(first)).body, null);
  // Opened from the archive, it can still be edited there.
  await still(u).update(first, { body: "a note on the old one", seen: (await versions(first))[0] });
  assert.deepEqual([(await row(first)).body, (await row(first)).status], ["a note on the old one", "archived"]);
});

test("the version counts what a memory says and nothing else", async () => {
  const u = await signUp();
  const id = await seed(u, { body: "text" }), other = await seed(u);
  const v = async () => (await seenNow(id)).version;
  let at = await v();
  const moves = async (what: string, by: number, change: () => Promise<unknown>) => { await change(); assert.equal(await v() - at, by, what); at = await v(); };
  await moves("waking", 0, async () => { await admin().rpc("brain_touch_memories", { p_owner: u.id, p_ids: [id] }); });
  await moves("fading, evidence and status", 0, () => edit(id, { strength: 0.2, evidence_count: 4, status: "archived", archive_reason: "FORGOTTEN" }));
  await moves("coming back", 1, () => edit(id, { status: "active", archive_reason: null }));
  await moves("archived again", 0, () => edit(id, { status: "archived", archive_reason: "MERGED", superseded_by: other }));
  await moves("losing what replaced it", 1, async () => { await admin().from("memories").delete().eq("id", other); });
  await moves("another reason", 1, () => edit(id, { archive_reason: "FORGOTTEN" }));
  await moves("the same text again", 0, () => edit(id, { body: "text" }));
  await moves("a cue's vector", 0, async () => { await admin().from("memory_cues").update({ embedding: null }).eq("memory_id", id); });
  for (const fields of [{ body: "other" }, { summary: "Synthetic: other" }, { salience: 0.1 }, { type: "semantic" }, { valence: -1 }, { owner_approved: false }]) await moves(JSON.stringify(fields), 1, () => edit(id, fields));
  await moves("a cue added", 1, async () => { await admin().from("memory_cues").insert({ owner_id: u.id, memory_id: id, cue_text: "x", cue_norm: "x", kind: "semantic" }); });
  await moves("a cue changed", 1, async () => { await admin().from("memory_cues").update({ cue_text: "y", cue_norm: "y" }).eq("memory_id", id).eq("cue_norm", "x"); });
  await moves("a cue removed", 1, async () => { await admin().from("memory_cues").delete().eq("memory_id", id).eq("cue_norm", "y"); });
  // An account still goes with everything in it.
  assert.ifError((await admin().auth.admin.deleteUser(u.id)).error);
  assert.equal(await row(id), null);
});

test("decisions, app saves, wakes, fading and restores at once never lock each other up or lose an edit", async () => {
  const u = await signUp();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(await seed(u, { type: "semantic", last_fired_at: new Date(Date.now() - 60 * 86400e3).toISOString() }, [`cue ${i}`]));
  const flip = [...ids].reverse();
  const pend: string[] = [];
  for (let i = 0; i < 6; i++) pend.push(await seed(u, { type: "semantic", status: "staged", owner_approved: false, staged_supersedes: i % 2 ? [ids[i], ids[i + 1]] : [ids[i + 1], ids[i]], staged_reason: "MERGED" }));
  const sql = async (q: string) => {
    const p = spawn("psql", [dbUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", q], { stdio: ["ignore", "ignore", "pipe"] });
    let err = ""; p.stderr.on("data", d => { err += d; });
    await new Promise<void>((ok, no) => p.on("close", c => c ? no(new Error(err)) : ok()));
  };
  const loop = (n: number, act: (i: number) => Promise<unknown>) => (async () => {
    for (let i = 0; i < n; i++) await act(i).catch((e: any) => { if (![403, 404, 409].includes(e.status)) throw e; });
  })();
  const list = (l: string[]) => `array[${l.map(i => `'${i}'`).join(",")}]::uuid[]`;
  const deadlocks = () => new Promise<string>((ok, no) => {
    const p = spawn("psql", [dbUrl, "-X", "-t", "-A", "-c", "select deadlocks from pg_stat_database where datname = current_database()"], { stdio: ["ignore", "pipe", "inherit"] });
    let out = ""; p.stdout.on("data", d => { out += d; }); p.on("close", c => c ? no(new Error("psql")) : ok(out.trim()));
  });
  const before = await deadlocks();
  let kept = 0;
  await Promise.all([
    loop(15, async i => { await still(u).update(ids[11], { cues: [`kept ${i}`, "walnut"], body: `edit ${i}` }); kept = i; }),
    loop(25, i => still(u).update(ids[i % 11], { cues: [`edit ${i}`], salience: (i % 9) / 10 })),
    loop(12, i => still(u).approve(pend[i % 6])),
    loop(12, i => still(u).update(ids[i % 7], { status: i % 2 ? "active" : "archived" })),
    loop(10, i => still(u).write("Synthetic app", [{ summary: `Synthetic saved ${i}`, cues: ["hazel"] }, { summary: `Synthetic saved ${i + 1}`, cues: ["hazel"] }], { fromApp: "Synthetic app" } as any)),
    loop(15, i => sql(`select public.brain_touch_memories('${u.id}', ${list(i % 2 ? ids : flip)})`)),
    loop(8, i => sql(`update public.brain_maintenance set last_decay_at = now() - interval '2 weeks' where owner_id = '${u.id}'; select * from public.brain_decay('${u.id}', now() + interval '${i} seconds')`)),
    loop(10, i => reviewBulk(admin(), u.id, { action: "reject", items: [{ kind: "memory", id: pend[5 - (i % 6)] }] }, 5000, async () => true)),
  ]);
  assert.equal(await deadlocks(), before, "Postgres never had to break a deadlock");
  assert.equal(kept, 14, "every edit went through");
  assert.deepEqual([(await row(ids[11])).body, await cuesOf(ids[11])].flat(), ["edit 14", "kept 14", "walnut"].flat());
});

// Archiving moves no version, so a delete compares the status too.
for (const [saw, now] of [["archived", "active"], ["active", "archived"]] as const) test(`a memory seen ${saw} that is ${now} by then isn't deleted`, async () => {
  const u = await signUp();
  const as = (status: string) => ({ status, archive_reason: status === "archived" ? "FORGOTTEN" : null });
  const id = await seed(u, as(saw));
  let [seen] = await versions(id);
  // Already changed, by the web app's own route.
  assert.equal((await web(h, u, `/memories/${id}`, { method: "PATCH", body: { status: now, seen } })).status, 200);
  assert.deepEqual(await seenNow(id), { ...seen, status: now, version: seen.version + (now === "active" ? 1 : 0) }, "coming back counts, archiving doesn't");
  const r = await web(h, u, `/memories/${id}`, { method: "DELETE", body: { seen } });
  assert.deepEqual([r.status, r.body?.code, r.body?.memory_id], [409, "memory_changed", id]);
  assert.equal((await row(id)).status, now);
  // Being changed by another connection as the delete reaches it.
  await edit(id, as(saw));
  [seen] = await versions(id);
  const closed = await holding(`update public.memories set status = '${now}', archive_reason = ${now === "archived" ? "'FORGOTTEN'" : "null"} where id = '${id}'`);
  await refused(still(u).remove(id, seen), id);
  await closed;
  assert.equal((await row(id)).status, now);
  // Seen as it is now, it is deleted.
  assert.equal((await web(h, u, `/memories/${id}`, { method: "DELETE", body: { seen: await seenNow(id) } })).status, 204);
  assert.equal(await row(id), null);
});

test("restored and then merged elsewhere, a memory is neither deleted nor restored from the page that showed it archived", async () => {
  const u = await signUp();
  const id = await seed(u, { status: "archived", archive_reason: "FORGOTTEN" }), other = await seed(u);
  const [seen] = await versions(id);
  assert.equal((await web(h, u, `/memories/${id}`, { method: "PATCH", body: { status: "active", seen } })).status, 200);
  const merged = await seed(u, { status: "staged", owner_approved: false, staged_supersedes: [id, other], staged_reason: "MERGED" });
  await still(u).approve(merged, { seen: await versions(merged, id, other) });
  assert.equal((await row(id)).status, seen.status, "archived again, as the page shows it");
  for (const init of [{ method: "DELETE", body: { seen } }, { method: "PATCH", body: { status: "active", seen } }]) {
    const r = await web(h, u, `/memories/${id}`, init);
    assert.deepEqual([r.status, r.body?.code, r.body?.memory_id], [409, "memory_changed", id], init.method);
  }
  assert.deepEqual([(await row(id)).status, (await row(id)).superseded_by], ["archived", merged]);
});

test("an archived rule edited as another connection restores it isn't what the next chat gets", async () => {
  const u = await signUp();
  const id = await seed(u, { status: "archived", archive_reason: "FORGOTTEN" });
  const { summary } = await row(id);
  const [seen] = await versions(id);
  const closed = await holding(`select public.memory_restore_capped('${u.id}', '${id}', 0, ${seen.version})`);
  await refused(still(u).update(id, { summary: "Synthetic: words written for a sleeping rule", seen }), id);
  await closed;
  assert.deepEqual((await still(u).wake("Synthetic app", new Date())).standing_rules, [{ id, summary }]);
  // Seen live, it can be edited, and waking in a chat in between is still no edit.
  const [live] = await versions(id);
  await admin().rpc("brain_touch_memories", { p_owner: u.id, p_ids: [id] });
  await still(u).update(id, { summary: "Synthetic: words written for a live rule", seen: live });
  assert.deepEqual((await still(u).wake("Synthetic app", new Date())).standing_rules.map(r => r.summary), ["Synthetic: words written for a live rule"]);
});

/** The account's brain, with `meanwhile` landing once, right after a save first looked for the memory with its summary. */
function betweenLookups(u: User, meanwhile: () => Promise<unknown>) {
  let done = false;
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async (input, init) => {
    const answer = await fetch(input, init);
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    if (!done && /\/memories\?/.test(url) && url.includes("summary_norm=eq.")) { done = true; const body = await answer.text(); await meanwhile(); return new Response(body, answer); }
    return answer;
  } } });
  const b = new Brain(db, u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0, confirmRule: async () => true });
  return { b, landed: () => done };
}
const wakes = async (u: User) => (await still(u).wake("Synthetic app", new Date())).standing_rules.map(r => r.id);

test("a rule turned off while the same summary is being saved stays off, and the save waits in Review", async () => {
  for (const [name, how, shown] of [["seen", (id: string, u: User) => still(u).setOwnerApproved(id, false), true], ["not seen yet", (id: string, u: User) => still(u).setOwnerApproved(id, false), false],
    ["turned off and on, then off", async (id: string, u: User) => { for (const on of [false, true, false]) await still(u).setOwnerApproved(id, on); }, true]] as const) {
    const u = await signUp(), summary = `Synthetic rule ${randomUUID()}`;
    const rule = await seed(u, { summary });
    const { b, landed } = betweenLookups(u, () => how(rule, u));
    const [saved] = await b.write("web", [{ summary, type: "procedural", salience: 0.9, cues: ["pistachio"] }], { seen: shown ? [await seenNow(rule)] : [] });
    assert.ok(landed());
    const now = await row(rule);
    assert.deepEqual([now.owner_approved, now.status, now.evidence_count, await cuesOf(rule)], [false, "active", 1, ["walnut"]], `${name}: the rule is as it was turned off`);
    assert.deepEqual([saved.staged, saved.merged, saved.held_beside], [true, false, rule], name);
    assert.deepEqual([(await row(saved.id)).status, (await row(saved.id)).owner_approved], ["staged", false], name);
    assert.deepEqual(await wakes(u), [], name);
  }
});

test("details cleared on purpose don't come back from a save made on an older version, tried again or not", async () => {
  const u = await signUp(), summary = `Synthetic rule ${randomUUID()}`;
  const rule = await seed(u, { summary, body: "old details" });
  const seen = await seenNow(rule);
  const save = (body: string | null, on: Seen) => web(h, u, "/memories", { body: { summary, body, type: "procedural", salience: 0.9, cues: ["walnut"], seen: [on] } });
  await still(u).update(rule, { body: null });
  for (const body of ["old details", "old details", null]) {
    const r = await save(body, seen);
    assert.deepEqual([r.status, r.body.code, r.body.memory_id], [409, "memory_exists", rule]);
    assert.deepEqual([(await row(rule)).body, (await row(rule)).evidence_count], [null, 1], "still cleared");
  }
  // Seen as it is now, it can be given details again.
  assert.equal((await save("new details", await seenNow(rule))).status, 200);
  assert.equal((await row(rule)).body, "new details");
});
