// Characterization test: pins what the rooms, to-dos, projects and links
// tools send to the brain and the text they return, as on main dd0e1fd, so
// moving their registrations out of src/mcp.ts (split PR 6) can show it
// changed none of it: the arguments each handler passes (the bound actor,
// fromApp, list limits, readOnly), the exact success text, and the review
// refusals for completing a to-do and removing a link.
//
// The whole table of calls and answers is kept in
// fixtures/mcp-tools-output.json. If a later PR changes one on purpose,
// regenerate it with
//   UPDATE_FIXTURES=1 npm test
// and review the fixture diff in that PR. The review refusals and the
// "waits for review" wording are also written out below, so they show in
// the test itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/mcp.js";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-tools-output.json");
const UPDATE = process.env.UPDATE_FIXTURES === "1";

const T = (d: number) => `2026-12-${String(d).padStart(2, "0")}T10:00:00Z`;

const room = (over: Record<string, unknown> = {}) => ({
  id: "r1", topic: "Pick a name", state: "open", opened_by: "Claude", opened_at: T(20),
  chair_approved_at: null, closed_at: null, closed_by: null, summary_memory_id: null, invited: ["ChatGPT", "Grok"], ...over,
});
const turns = [
  { seq: 1, actor: "Claude", post_type: "TURN", content: "My turn\nInput\nGo with Juno\nReady: yes\nHandoff: Grok", prompt: null, ready: true, handoff: "Grok", created_at: T(20) },
  { seq: 2, actor: "Grok", post_type: "NOTE", content: "typo fixed", prompt: null, ready: null, handoff: null, created_at: T(21) },
];
const todo = (over: Record<string, unknown> = {}) => ({
  id: "t1", text: "buy fish oil", due_on: "2026-12-30", status: "open", added_by: "Claude",
  completed_by: null, created_at: T(20), completed_at: null, ...over,
});
const project = (over: Record<string, unknown> = {}) => ({
  id: "p1", title: "Split brain.ts", goal: "Smaller files", status: "active",
  steps: [{ n: 1, text: "Pin tests", done: true, done_by: "Claude", done_at: T(21) }, { n: 2, text: "Move code", done: false, done_by: null, done_at: null }],
  next_step: "Open the PR", blockers: [{ n: 1, text: "CI queue", by: "Grok", at: T(21) }],
  decisions: [{ text: "No deploy per PR", by: "XV", at: T(21) }], last_step_n: 2, last_blocker_n: 1, version: 3,
  opened_by: "Claude", closed_by: null, outcome_memory_id: null, created_at: T(20), updated_at: T(21),
  closed_at: null, closing_at: null, closing_outcome: null, closing_cues: null, ...over,
});
const entry = (over: Record<string, unknown> = {}) => ({
  id: "e1", project_id: "p1", actor: "Claude", kind: "add_step", text: "Move code", n: null,
  status: "applied", created_at: T(21), applied_at: T(21), ...over,
});
const link = (over: Record<string, unknown> = {}) => ({
  id: "l1", from_id: "m1", to_id: "m2", type: "caused", note: "same week", status: "active",
  created_by: "Claude", created_at: T(21), approved_at: null, ...over,
});

function ctx(over: { review?: boolean; closedRoom?: boolean; staged?: boolean; readOnly?: boolean } = {}) {
  const calls: unknown[][] = [];
  const rec = (name: string, value: unknown) => async (...args: unknown[]) => { calls.push([name, ...args]); return value; };
  const c = {
    calls,
    brain: {
      assertAwake: async () => {},
      settings: async () => ({ paused: false, onboarded: true, review_writes: over.review === true }),
    },
    rooms: {
      statusLine: async () => null,
      open: rec("rooms.open", { room: room(), joined: false }),
      post: rec("rooms.post", { seq: 3, since: turns }),
      read: rec("rooms.read", over.closedRoom
        ? { room: room({ state: "closed", closed_at: T(22), closed_by: "Grok", summary_memory_id: "m7" }), turns: [], presence: [], consensus: { all_ready: false, detail: "n/a", participants: {}, missing: [] } }
        : { room: room(), turns, presence: [{ actor: "Claude", last_seen_seq: 2 }, { actor: "Grok", last_seen_seq: 1 }], consensus: { all_ready: false, detail: "Claude yes, Grok no; ChatGPT has not posted", participants: {}, missing: ["ChatGPT"] } }),
      close: rec("rooms.close", { memory_id: "m7" }),
    },
    todos: {
      add: rec("todos.add", todo(over.staged ? { status: "staged" } : {})),
      list: rec("todos.list", { open: [todo(), todo({ id: "t2", text: "call mom", due_on: null })], open_offset: 0, open_more: true, open_total: 30, done: [todo({ id: "t0", status: "done", completed_by: "XV", completed_at: T(19) })], done_more: false, staged: 1 }),
      complete: rec("todos.complete", { id: "t1", text: "buy fish oil", completed_at: T(22), completed_by: "Claude", already_done: false }),
    },
    projects: {
      open: rec("projects.open", project(over.staged ? { status: "staged", steps: [], blockers: [], decisions: [] } : { steps: [], blockers: [], decisions: [], next_step: null })),
      list: rec("projects.list", { active: [project()], active_total: 1, active_more: false, closed: [project({ id: "p0", title: "Old", status: "closed", closed_by: "XV", closed_at: T(19), outcome_memory_id: "m5" })], closed_more: false, staged: 0 }),
      read: rec("projects.read", { project: project(), log: [entry({ kind: "opened", text: "Split brain.ts", applied_at: T(20) }), entry()], log_earlier: 0, pending: 1 }),
      update: rec("projects.update", over.staged ? { project: project(), entry: entry({ status: "staged" }), staged: true } : { project: project(), entry: entry({ kind: "step_done", text: null, n: 1 }), staged: false }),
      close: rec("projects.close", { project: project({ status: "closed", closed_by: "Claude", closed_at: T(22) }), memory_id: "m8", already_closed: false }),
    },
    links: {
      add: rec("links.add", { link: link(over.staged ? { status: "staged" } : {}), existed: false }),
      list: rec("links.list", { memory: { id: "m1", summary: "Moved to Newark", status: "active" }, links: [
        { id: "l1", type: "caused", direction: "out", note: "same week", status: "active", created_by: "Claude", created_at: T(21), other: { id: "m2", summary: "New job", status: "active" } },
        { id: "l2", type: "related", direction: "both", note: null, status: "staged", created_by: "Grok", created_at: T(21), other: { id: "m3", summary: "Old flat", status: "archived" } },
      ], more: false, staged: 1 }),
      remove: rec("links.remove", { removed: true, link: link() }),
    },
    social: {}, shares: {}, dreams: {},
    dreamConfig: { threshold: 0.6, duplicateThreshold: 0.9, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 5 },
    defaultActor: "Claude",
    canWrite: over.readOnly !== true,
  };
  return c as any;
}

async function call(name: string, args: Record<string, unknown>, c = ctx()) {
  const server = createMcpServer(c);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "tools-output", version: "1" });
  await client.connect(b);
  try {
    const r: any = await client.callTool({ name, arguments: args });
    return { error: r.isError === true, text: r.content[0].text as string, calls: c.calls as unknown[][] };
  } finally { await client.close(); }
}

type Case = [name: string, args: Record<string, unknown>, opts?: Parameters<typeof ctx>[0]];

const CASES: Case[] = [
  ["brain_room_open", { topic: "Pick a name", actor: "Grok" }],
  ["brain_room_post", { room_id: "r1", content: "x", actor: "Grok" }],
  ["brain_room_post", { room_id: "r1", content: "x", post_type: "NOTE", prompt: "ask" }],
  ["brain_room_read", { room_id: "r1" }],
  ["brain_room_read", { room_id: "r1" }, { readOnly: true }],
  ["brain_room_read", { room_id: "r1" }, { closedRoom: true }],
  ["brain_room_close", { room_id: "r1", summary: "Juno", body: "b", cues: ["juno"], actor: "Grok" }],
  ["brain_room_close", { room_id: "r1", summary: "Juno", cues: ["juno"] }, { review: true }],
  ["brain_todo_add", { text: "buy fish oil", due: "2026-12-30", actor: "Grok" }],
  ["brain_todo_add", { text: "buy fish oil" }, { staged: true }],
  ["brain_todo_list", {}],
  ["brain_todo_list", { offset: 25, actor: "Grok" }],
  ["brain_todo_complete", { id: "t1", actor: "Grok" }],
  ["brain_todo_complete", { id: "t1" }, { review: true }],
  ["brain_project_open", { title: "Split brain.ts", goal: "Smaller files", actor: "Grok" }],
  ["brain_project_open", { title: "Split brain.ts", goal: "Smaller files" }, { staged: true }],
  ["brain_project_list", { actor: "Grok" }],
  ["brain_project_read", { id: "p1", actor: "Grok" }],
  ["brain_project_update", { id: "p1", change: "step_done", step: 1, blocker: 4, text: "t", actor: "Grok" }],
  ["brain_project_update", { id: "p1", change: "clear_blocker", step: 1, blocker: 4 }],
  ["brain_project_update", { id: "p1", change: "add_step", text: "Move code", step: 1 }, { staged: true }],
  ["brain_project_close", { id: "p1", outcome: "Done", cues: ["split"], actor: "Grok" }],
  ["brain_link_add", { from: "m1", to: "m2", type: "caused", note: "same week", actor: "Grok" }],
  ["brain_link_add", { from: "m2", to: "m1", type: "caused" }, { staged: true }],
  ["brain_link_list", { id: "m1", actor: "Grok" }],
  ["brain_link_remove", { id: "l1", actor: "Grok" }],
  ["brain_link_remove", { id: "l1" }, { review: true }],
];

async function table() {
  const rows = [];
  for (const [name, args, opts] of CASES) {
    const r = await call(name, args, ctx(opts));
    rows.push({ name, args, ...(opts ? { opts } : {}), error: r.error, text: r.text, calls: r.calls });
  }
  return JSON.parse(JSON.stringify(rows));
}

test("rooms, to-dos, projects and links tools send and answer exactly as the fixture records", async () => {
  const rows = await table();
  if (UPDATE) writeFileSync(FIXTURE, JSON.stringify(rows, null, 2) + "\n");
  const want = JSON.parse(readFileSync(FIXTURE, "utf8"));
  assert.equal(rows.length, want.length);
  rows.forEach((row: any, i: number) => assert.deepEqual(row, want[i], `${row.name} ${JSON.stringify(row.args)}`));
});

test("with review on, completing a to-do and removing a link are refused and reach no service", async () => {
  const todo = await call("brain_todo_complete", { id: "t1" }, ctx({ review: true }));
  assert.equal(todo.error, true);
  assert.equal(todo.text, "the owner has review on, so apps can't complete to-dos: marking one done is the owner's decision. Tell the user; they mark it done in the web app.");
  assert.deepEqual(todo.calls, []);
  const unlink = await call("brain_link_remove", { id: "l1" }, ctx({ review: true }));
  assert.equal(unlink.error, true);
  assert.equal(unlink.text, "the owner has review on, so apps can't remove links: removing one deletes it for good. Tell the user; they remove it in the web app.");
  assert.deepEqual(unlink.calls, []);
});

test("staged to-dos, projects, updates and links say they wait for the owner, never that they are done", async () => {
  const s = ctx({ staged: true });
  assert.equal((await call("brain_todo_add", { text: "buy fish oil" }, s)).text,
    "staged for review [t1] buy fish oil (due 2026-12-30)\nThe owner reviews what apps add: this to-do waits in the web app and is not open until they approve it.");
  assert.equal((await call("brain_project_open", { title: "Split brain.ts", goal: "Smaller files" }, ctx({ staged: true }))).text,
    "staged for review [p1] Split brain.ts\nThe owner reviews what apps add: this project waits in the web app and is not on the board until they approve it.");
  assert.equal((await call("brain_project_update", { id: "p1", change: "add_step", text: "Move code" }, ctx({ staged: true }))).text,
    "staged for review: added step: Move code\nThe owner reviews what apps change: the board stays as it is until they approve it in the web app.");
  assert.equal((await call("brain_link_add", { from: "m1", to: "m2", type: "caused" }, ctx({ staged: true }))).text,
    "staged for review: link [l1] [m1] caused [m2] (note: same week)\nThe owner reviews what apps add: this link waits in the web app and is not on the graph or in recall until they approve it.");
});

test("apps' adds and changes are marked fromApp and carry the bound actor", async () => {
  const fromApp = { fromApp: true };
  const cases: [string, Record<string, unknown>][] = [
    ["brain_todo_add", { text: "x", actor: "Grok" }],
    ["brain_project_open", { title: "x", goal: "y", actor: "Grok" }],
    ["brain_project_update", { id: "p1", change: "note", text: "x", actor: "Grok" }],
    ["brain_project_close", { id: "p1", outcome: "x", cues: ["y"], actor: "Grok" }],
    ["brain_link_add", { from: "m1", to: "m2", type: "related", actor: "Grok" }],
  ];
  for (const [name, args] of cases) {
    const [sent] = (await call(name, args)).calls;
    assert.equal(sent[1], "Grok (via Claude)", name);
    assert.deepEqual(sent.at(-1), fromApp, name);
  }
});

test("a read-only connection reads the room without leaving a trace", async () => {
  const r = await call("brain_room_read", { room_id: "r1" }, ctx({ readOnly: true }));
  assert.deepEqual(r.calls, [["rooms.read", "Claude", "r1", { readOnly: true }]]);
});
