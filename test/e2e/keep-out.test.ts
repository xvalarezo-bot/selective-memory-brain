// Which tools can put an app's words into a memory? Each one is sent a word of
// its own in every field, projects and rooms are closed, and the memories are
// read from the database. Exactly the tools whose words are there must tell the
// app to keep passwords and codes out (KEEP_OUT). Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { KEEP_OUT } from "../../src/mcp-fields.js";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness; let u: User;
before(async () => { h = await startServer(); u = await signUp(); });
after(async () => { await h.stop(); });

test("the tools whose words reach a memory are the ones that say to keep passwords and codes out", async () => {
  const c = await mcp(h, (await personalToken(h, u)).token);
  const sent = new Set<string>();
  const word = (tool: string) => `zq${tool.replaceAll("_", "")}x`;
  /** Calls a tool; $x in its arguments becomes a word only that tool and field have. */
  const call = async (tool: string, args: object) => {
    sent.add(tool);
    const r = await c.call(tool, JSON.parse(JSON.stringify(args).replace(/\$([a-z]+)/g, (_, f) => word(tool) + f)));
    assert.equal(r.isError, false, `${tool}: ${r.text}`);
    return r.text;
  };
  const one = (n: string) => ({ summary: `Synthetic $summary${n}`, body: `$body${n}`, cues: [`$cue${n}`] });
  const ids = idsIn(await call("brain_write", { memories: [one("a"), one("b"), one("c")] }));
  await call("brain_checkpoint", { memories: [one("")] });
  await call("brain_memory_cues_commit", { updates: [{ memory_id: ids[2], cues: ["$cue"] }] });
  await call("brain_link_add", { from: ids[0], to: ids[2], type: "related", note: "$note" });
  await call("brain_todo_add", { text: "$text" });
  await call("brain_sweep", { message: "$message" });
  await call("brain_recall", { query: "$query" });

  const [project] = idsIn(await call("brain_project_open", { title: "$title", goal: "$goal" }));
  for (const change of ["note", "add_step", "next_step", "add_blocker", "decision"])
    await call("brain_project_update", { id: project, change, text: `$${change.replace("_", "")}` });
  await call("brain_project_close", { id: project, outcome: "$outcome", cues: ["$cue"] });

  const room = /room ([0-9a-f-]{36})/.exec(await call("brain_room_open", { topic: "$topic" }))![1];
  await call("brain_room_post", { room_id: room, content: "My turn\n$content\nInput\nnone\nReady: yes\nHandoff: none", prompt: "$prompt" });
  assert.equal((await web(h, u, `/rooms/${room}/approve-close`, { body: {} })).status, 200);
  await call("brain_room_close", { room_id: room, summary: "$summary", body: "$body", cues: ["$cue"] });

  const slept = await call("brain_sleep", {});
  const cycle = /cycle[^0-9a-f]*([0-9a-f]{8}-[0-9a-f-]{27})/.exec(slept);
  assert.ok(cycle, slept);
  await call("brain_consolidate_commit", { cycle_id: cycle[1], merges: [{ ids: ids.slice(0, 2), summary: "Synthetic $summary", body: "$body", cues: ["$cueone", "$cuetwo"] }] });

  const { data: rows, error } = await admin().from("memories").select("summary, body").eq("owner_id", u.id);
  const { data: cues, error: cErr } = await admin().from("memory_cues").select("cue_text").eq("owner_id", u.id);
  assert.equal(error ?? cErr, null);
  const kept = JSON.stringify([rows, cues]);
  const found = (tool: string) => [...new Set([...kept.matchAll(new RegExp(`${word(tool)}([a-z]+)`, "g"))].map(m => m[1]))].sort();
  const reached = [...sent].filter(t => found(t).length).sort();

  const says = (await c.client.listTools()).tools.filter(t => t.description!.includes(KEEP_OUT)).map(t => t.name).sort();
  assert.deepEqual(says, reached);
  assert.deepEqual(reached, ["brain_checkpoint", "brain_consolidate_commit", "brain_memory_cues_commit", "brain_project_close", "brain_project_open",
    "brain_project_update", "brain_room_close", "brain_room_open", "brain_write"]);
  // Not everything on a board is kept, and nothing of a room's posts is.
  assert.deepEqual(found("brain_project_update"), ["addblocker", "addstep", "decision"]);
  assert.deepEqual(found("brain_project_open"), ["goal", "title"]);
  assert.deepEqual(found("brain_room_post"), []);
  await c.close();
});
