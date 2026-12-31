// Which inputs can put an app's words into a memory? Each one that takes words
// is sent a word of its own, projects and rooms are closed, and the memories
// are read from the database. What is found there must be what WORDS_GO
// (test/unit/helpers.ts) says, and exactly those tools must tell the app to
// keep passwords and codes out (KEEP_OUT). Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { KEEP_OUT } from "../../src/mcp-fields.js";
import { LANDS, placed, toolWords } from "../unit/helpers.js";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness; let u: User;
before(async () => { h = await startServer(); u = await signUp(); });
after(async () => { await h.stop(); });

test("the words found in memories are the ones the list says, and their tools say to keep passwords and codes out", async () => {
  const c = await mcp(h, (await personalToken(h, u)).token);
  /** "tool path" of each input sent a word, and the word. */
  const sent = new Map<string, string>();
  /** Puts the input's own word in place of each $. */
  const mark = (v: any, tool: string, at = ""): any => {
    if (Array.isArray(v)) return v.map(x => mark(x, tool, `${at}[]`));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mark(x, tool, at ? `${at}.${k}` : k)]));
    if (typeof v !== "string" || !v.includes("$")) return v;
    const word = `zq${`${tool}${at}`.replace(/[^a-z]/g, "")}zq`;
    sent.set(`${tool} ${at}`, word);
    return v.replaceAll("$", word);
  };
  const call = async (tool: string, args: object, refused = false) => {
    const r = await c.call(tool, mark(args, tool));
    assert.equal(r.isError, refused, `${tool}: ${r.text}`);
    return r.text;
  };
  const one = (n: string) => ({ summary: `Synthetic $${n}`, body: `$${n}`, cues: [`$${n}`] });
  const ids = idsIn(await call("brain_write", { memories: [one("a"), one("b"), one("c")] }));
  await call("brain_checkpoint", { memories: [one("")] });
  await call("brain_memory_cues_commit", { updates: [{ memory_id: ids[2], cues: ["$"] }] });
  await call("brain_link_add", { from: ids[0], to: ids[2], type: "related", note: "$" });
  await call("brain_todo_add", { text: "$" });
  await call("brain_sweep", { message: "$" });
  await call("brain_recall", { query: "$" });
  await call("brain_memory_archive", { summary_prefix: "$" }, true);
  await call("brain_memory_archive", { id: ids[2], superseded_by_summary_prefix: "$" }, true);

  const [project] = idsIn(await call("brain_project_open", { title: "$", goal: "$" }));
  for (const change of ["note", "add_step", "next_step", "add_blocker", "decision"]) await call("brain_project_update", { id: project, change, text: `$${change}` });
  await call("brain_project_close", { id: project, outcome: "$", cues: ["$"] });

  const room = /room ([0-9a-f-]{36})/.exec(await call("brain_room_open", { topic: "$" }))![1];
  await call("brain_room_post", { room_id: room, content: "My turn\n$\nInput\nnone\nReady: yes\nHandoff: none", prompt: "$" });
  assert.equal((await web(h, u, `/rooms/${room}/approve-close`, { body: {} })).status, 200);
  await call("brain_room_close", { room_id: room, summary: "$", body: "$", cues: ["$"] });

  const slept = await call("brain_sleep", {});
  const cycle = /cycle[^0-9a-f]*([0-9a-f]{8}-[0-9a-f-]{27})/.exec(slept);
  assert.ok(cycle, slept);
  await call("brain_consolidate_commit", { cycle_id: cycle[1], merges: [{ ids: ids.slice(0, 2), summary: "Synthetic $", body: "$", cues: ["$one", "$two"] }] });

  // Every input of this server that takes words was sent one. Names, times and ids are checked for what they are.
  const { tools } = await c.client.listTools();
  const other = new Set(placed("a person's name", "a time", "an id"));
  assert.deepEqual([...sent.keys()].sort(), toolWords(tools as any).filter(p => !other.has(p)));

  const { data: rows, error } = await admin().from("memories").select("*").eq("owner_id", u.id);
  const { data: cues, error: cErr } = await admin().from("memory_cues").select("cue_text").eq("owner_id", u.id);
  assert.equal(error ?? cErr, null);
  const kept = JSON.stringify([rows, cues]);
  assert.deepEqual([...sent].filter(([, word]) => kept.includes(word)).map(([p]) => p).sort(), placed(LANDS));
  assert.deepEqual(tools.filter(t => t.description!.includes(KEEP_OUT)).map(t => t.name).sort(), [...new Set(placed(LANDS).map(p => p.split(" ")[0]))]);
  // Not everything on a board is kept.
  const text = sent.get("brain_project_update text")!;
  assert.deepEqual(["note", "add_step", "next_step", "add_blocker", "decision"].filter(k => kept.includes(text + k)), ["add_step", "add_blocker", "decision"]);
  await c.close();
});
