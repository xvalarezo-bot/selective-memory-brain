import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

async function seed(u: User, table: string, fields: Record<string, unknown>) {
  const { data, error } = await admin().from(table).insert({ owner_id: u.id, ...fields }).select("id").single();
  assert.ifError(error);
  return data!.id as string;
}
const todo = (u: User) => seed(u, "todos", { status: "staged", text: "Synthetic: test", added_by: "Claude" });
const memory = (u: User, name: string, extra = {}) =>
  seed(u, "memories", { summary: name, summary_norm: name, status: "staged", ...extra });
const item = (kind: string, id: string) => ({ kind, id });
const decide = (u: User, action: string, ...items: ReturnType<typeof item>[]) =>
  web(h, u, "/review/bulk", { body: { action, items } });
async function status(u: User, table: string, id: string) {
  const { data, error } = await admin().from(table).select("status").eq("owner_id", u.id).eq("id", id).maybeSingle();
  assert.ifError(error);
  return data?.status;
}

test("foreign and missing ids give the same 404 and roll back earlier decisions in both directions", async () => {
  const u = await signUp(), other = await signUp();
  const first = item("todo", await todo(u)), foreign = item("todo", await todo(other));
  for (const action of ["approve", "reject"]) {
    const attempt = await decide(u, action, first, foreign);
    assert.equal(attempt.status, 404);
    assert.deepEqual(attempt, await decide(u, action, first, item("todo", randomUUID())));
    assert.equal(await status(u, "todos", first.id), "staged");
    assert.equal(await status(other, "todos", foreign.id), "staged");
  }
  assert.equal((await decide(u, "approve", first, first)).status, 400);
  assert.equal((await decide(u, "approve", item("share", first.id))).status, 400);
  assert.equal((await decide(u, "approve", item("todo", "bad"))).status, 400);
  assert.equal((await web(h, u, "/review/bulk", { body: { action: "approve", items: [foreign], owner_id: other.id } })).status, 400);
  const direct = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, {
    global: { headers: { Authorization: `Bearer ${u.jwt}` } }, auth: { persistSession: false },
  });
  const { error } = await direct.rpc("review_bulk", {
    p_owner: other.id, p_items: [foreign], p_action: "approve", p_max_per_memory: 50, p_max_links: 5000,
  });
  assert.ok(error);
  assert.equal(await status(other, "todos", foreign.id), "staged");
});

test("replacements, merges, and duplicate memories stay individual for either decision", async () => {
  const u = await signUp();
  const first = item("todo", await todo(u));
  const a = await memory(u, "alpha", { status: "active", owner_approved: true });
  const b = await memory(u, "beta", { status: "active", owner_approved: false });
  const blocked = [
    item("memory", await memory(u, "rewrite", { staged_supersedes: [a], staged_reason: "SUPERSEDED" })),
    item("memory", await memory(u, "merge", { staged_supersedes: [a,b], staged_reason: "MERGED" })),
    item("memory", await memory(u, "alpha")), item("memory", await memory(u, "beta")),
    item("memory", await memory(u, "same")), item("memory", await memory(u, "same")),
  ];
  const matches = (await web(h, u, "/memories/review-duplicates")).body;
  assert.deepEqual(new Set(matches.individual), new Set(blocked.slice(2).map(i => i.id)));
  assert.equal(matches.duplicates.length, 1);
  for (const entry of blocked) {
    for (const action of ["approve", "reject"]) {
      assert.equal((await decide(u, action, first, entry)).status, 409, entry.id);
      assert.equal(await status(u, "todos", first.id), "staged");
    }
  }
});

test("a mixed batch applies board changes in order and uses the real dream and link paths", async () => {
  const u = await signUp();
  const project_id = await seed(u, "projects", { title: "Garden", opened_by: "web" });
  const board = await seed(u, "projects", { title: "Workshop", status: "staged", opened_by: "Claude" });
  const change = (text: string) => seed(u, "project_log", { project_id, text, status: "staged", actor: "Claude", kind: "add_step" });
  const [a_id, b_id] = [await memory(u, "a", { status: "active" }), await memory(u, "b", { status: "active" })].sort();
  const link = await seed(u, "memory_links", { from_id: a_id, to_id: b_id, type: "supports", status: "staged", created_by: "Claude" });
  const dream = await seed(u, "dream_proposals", { a_id, b_id, kind: "related", score: 0.7, reason: "test", created_by: "Claude" });
  const mem = await memory(u, "garden"), task = await todo(u);
  const batch = [item("memory", mem), item("todo", task), item("project", board), item("change", await change("one")),
    item("change", await change("two")), item("link", link), item("dream", dream)];
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
  assert.equal((await decide(u, "approve", ...batch)).status, 423);
  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
  assert.equal((await decide(u, "approve", ...batch, item("todo", randomUUID()))).status, 404);
  assert.equal(await status(u, "dream_proposals", dream), "pending");
  assert.equal(await status(u, "memory_links", link), "staged");
  assert.equal((await web(h, u, "/projects/" + project_id)).body.project.version, 0);
  const result = await decide(u, "approve", ...batch);
  assert.deepEqual(result, { status: 200, body: { count: batch.length } });
  assert.equal(await status(u, "memories", mem), "active");
  assert.equal(await status(u, "projects", board), "active");
  assert.equal(await status(u, "todos", task), "open");
  assert.equal(await status(u, "dream_proposals", dream), "approved");
  assert.equal(await status(u, "memory_links", link), "active");
  const p = (await web(h, u, "/projects/" + project_id)).body.project;
  assert.deepEqual(p.steps.map((s: {text: string}) => s.text), ["one", "two"]);
  assert.equal(p.version, 2);
});

test("concurrent bulk rejection consumes each staged row once", async () => {
  const u = await signUp();
  const mem = await memory(u, "delete"), task = await todo(u);
  const batch = [item("memory", mem), item("todo", task)];
  const results = await Promise.all([decide(u, "reject", ...batch), decide(u, "reject", ...batch)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 404]);
  assert.equal(await status(u, "memories", mem), undefined);
  assert.equal(await status(u, "todos", task), undefined);
});

test("a bad id rolls back the first dream and a staged related link cannot be promoted through a guess", async () => {
  const u = await signUp(), other = await signUp();
  const [a, b, c] = (await Promise.all(["a", "b", "c"].map(name => memory(u, name, { status: "active" })))).sort();
  const guess = async (b_id: string, kind: string) => item("dream", await seed(u, "dream_proposals",
    { a_id: a, b_id, kind, score: 0.95, reason: "test", created_by: "Claude" }));
  const first = await guess(b, "duplicate"), second = await guess(c, "related");
  const [a_id, b_id] = (await Promise.all(["x","y"].map(name => memory(other, name, { status: "active" })))).sort();
  const foreign = item("dream", await seed(other, "dream_proposals",
    { a_id, b_id, kind: "duplicate", score: 1, reason: "test", created_by: "Claude" }));
  const replacement = item("memory", await memory(u, "edit", { staged_reason: "SUPERSEDED", staged_supersedes: [a] }));
  for (const action of ["approve", "reject"]) {
    assert.equal((await decide(u, action, first, foreign)).status, 404);
    assert.equal((await decide(u, action, first, item("dream", randomUUID()))).status, 404);
    assert.equal((await decide(u, action, first, replacement)).status, 409);
    assert.equal(await status(u, "dream_proposals", first.id), "pending");
  }
  assert.equal(await status(other, "dream_proposals", foreign.id), "pending");
  const conflict = item("link", await seed(u, "memory_links", {
    from_id: a, to_id: b, type: "related", status: "staged", created_by: "Claude",
  }));
  const dreams = (await web(h, u, "/dreams")).body.dreams;
  assert.deepEqual(dreams.filter((d: any) => d.bulk_eligible).map((d: any) => d.id), [second.id]);
  for (const action of ["approve", "reject"]) {
    assert.equal((await decide(u, action, second, first)).status, 409);
    assert.equal((await decide(u, action, conflict, first)).status, 409, "link first cannot bypass the guard");
    assert.equal(await status(u, "memory_links", conflict.id), "staged");
    assert.equal(await status(u, "dream_proposals", first.id), "pending");
    assert.equal(await status(u, "dream_proposals", second.id), "pending");
  }
  const { data, error } = await admin().from("memory_links").select("id").eq("owner_id", u.id);
  assert.ifError(error);
  assert.deepEqual(data, [{ id: conflict.id }]);
});
