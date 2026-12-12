import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, READ_ONLY_TOOL_NAMES, TOOL_NAMES } from "../../src/mcp.js";

async function toolsFor(canWrite: boolean) {
  const server = createMcpServer({ brain: {} as any, rooms: {} as any, todos: {} as any, projects: {} as any, links: {} as any, dreams: {} as any,
    dreamConfig: { threshold: 0.6, duplicateThreshold: 0.9, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 5 }, defaultActor: "test", canWrite });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "unit", version: "1" });
  await client.connect(b);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map(t => t.name).sort();
}

test("exactly the thirty brain tools are offered, and no operator tools", async () => {
  const names = await toolsFor(true);
  assert.deepEqual(names, [...TOOL_NAMES].sort());
  assert.equal(names.length, 30);
  // Backups, migrations, session scopes and the regular brain's self-model and
  // dream commit step stay out of the public brain. Its one dream tool only
  // stages guesses for the owner; nothing approves them from an app.
  assert.ok(names.every(n => n.startsWith("brain_") && !/omega|backup|migration|scope|dream_commit|self|skill|index_verify|staged_list/i.test(n)));
  assert.ok(names.includes("brain_dream"));
  assert.ok(!names.some(n => /dream_(approve|reject)/.test(n)));
});

test("read-only connections can look at upkeep but never run it", async () => {
  const ro = await toolsFor(false);
  for (const n of ["brain_status", "brain_timeline", "brain_recall_deep", "brain_memory_cue_audit", "brain_todo_list",
    "brain_project_list", "brain_project_read", "brain_link_list"]) assert.ok(ro.includes(n), n);
  for (const n of ["brain_sleep", "brain_consolidate_commit", "brain_checkpoint", "brain_memory_cues_commit", "brain_memory_archive",
    "brain_todo_add", "brain_todo_complete", "brain_project_open", "brain_project_update", "brain_project_close", "brain_link_add", "brain_link_remove",
    "brain_dream"])
    assert.ok(!ro.includes(n), n);
});

test("a read-only connection gets no tools that change anything", async () => {
  assert.deepEqual(await toolsFor(false), [...READ_ONLY_TOOL_NAMES].sort());
});

test("an app's name is tied to its connection and can't be the chair", async () => {
  const { boundActor } = await import("../../src/mcp.js");
  assert.equal(boundActor(undefined, "Claude"), "Claude");
  assert.equal(boundActor("claude", "Claude"), "Claude");
  assert.equal(boundActor("Claude", "ChatGPT"), "Claude (via ChatGPT)");
  assert.equal(boundActor("chair", "ChatGPT"), "ChatGPT");
  assert.equal(boundActor("Chair!", "ChatGPT"), "ChatGPT");
  assert.equal(boundActor(undefined, "owner"), "owner app");
  assert.ok(boundActor("x".repeat(100), "ChatGPT").length <= 64);
});

test("lookalike letters can't dodge the actor rules, and unverified names are marked", async () => {
  const { boundActor } = await import("../../src/mcp.js");
  // "Claude" with a Cyrillic C is the same name as the connection's.
  assert.equal(boundActor("\u0421laude", "Claude"), "Claude");
  // "owner" with a Cyrillic o is still a name no app may take.
  assert.equal(boundActor("\u043ewner", "ChatGPT"), "ChatGPT");
  assert.equal(boundActor(undefined, "\u043ewner"), "\u043ewner app");
  // A connection whose well-known name isn't backed by its address is marked.
  assert.equal(boundActor(undefined, "Claude", true), "Claude (unverified)");
  assert.equal(boundActor("Claude", "Claude", true), "Claude (unverified)");
  assert.equal(boundActor("Gemini", "Claude", true), "Gemini (via Claude (unverified))");
  assert.ok(boundActor(undefined, "y".repeat(100), true).endsWith("(unverified)"));
  assert.ok(boundActor(undefined, "y".repeat(100), true).length <= 64);
});

test("pageAll reads every page past the 1000-row limit", async () => {
  const { pageAll, PAGE_SIZE } = await import("../../src/brain.js");
  const rows = Array.from({ length: PAGE_SIZE * 2 + 7 }, (_, i) => i);
  const calls: [number, number][] = [];
  const all = await pageAll<number>(async (from, to) => { calls.push([from, to]); return { data: rows.slice(from, to + 1), error: null }; }, "test");
  assert.equal(all.length, rows.length);
  assert.deepEqual(calls.map(c => c[0]), [0, PAGE_SIZE, PAGE_SIZE * 2]);
  await assert.rejects(pageAll(async () => ({ data: null, error: { message: "boom" } }), "read x"), /read x: boom/);
});
