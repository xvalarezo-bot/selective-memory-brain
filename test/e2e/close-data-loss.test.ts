// Closing a project or a meeting must never lose what it saves: not an earlier
// outcome with a similar name, not a decision past the size of one memory, not
// the end of a long summary, not a post that lands while the room closes.
// Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { signUp, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { Projects } from "../../src/projects.js";
import { Rooms } from "../../src/rooms.js";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const db = admin as any;

const brainOf = (u: User) =>
  new Brain(db, u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0 });

async function bodyOf(id: string) {
  const { data, error } = await admin.from("memories").select("summary, body, status").eq("id", id).single();
  assert.equal(error, null);
  return data as { summary: string; body: string | null; status: string };
}

const turn = (text: string, ready = "yes") => `My turn\nInput\n${text}\nReady: ${ready}\nHandoff: none`;

// ---------------------------------------------------------------- projects

test("finding 1: closing two projects whose names differ only in punctuation keeps both outcomes", async () => {
  const u = await signUp();
  const projects = new Projects(db, u.id, brainOf(u), { maxActive: 0 });
  const a = await projects.open("e2e", { title: "Synthetic: Q4 plan!", goal: "Synthetic: first goal about the blue shed" });
  const b = await projects.open("e2e", { title: "Synthetic: Q4 plan?", goal: "Synthetic: second goal about the red fence" });
  const ra = await projects.close("e2e", a.id, { outcome: "Done", cues: ["synthetic q4 plan"] });
  const rb = await projects.close("e2e", b.id, { outcome: "Done", cues: ["synthetic q4 plan"] });
  assert.notEqual(ra.memory_id, rb.memory_id, "each project keeps its own outcome memory");
  assert.match((await bodyOf(ra.memory_id!)).body ?? "", /first goal about the blue shed/);
  assert.match((await bodyOf(rb.memory_id!)).body ?? "", /second goal about the red fence/);
});

test("finding 1: a close finished again after a crash still saves one memory, not two", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  const projects = new Projects(db, u.id, brain, { maxActive: 0 });
  const p = await projects.open("e2e", { title: "Synthetic: crash close", goal: "Synthetic: goal" });
  // First attempt saves the summary, then dies before the board is cleared.
  const realWrite = brain.write.bind(brain);
  let saved: string | undefined;
  (brain as any).write = async (...args: Parameters<Brain["write"]>) => {
    const r = await realWrite(...args);
    saved = r[0].id;
    throw new Error("synthetic crash after saving");
  };
  await assert.rejects(projects.close("e2e", p.id, { outcome: "Synthetic: finished", cues: ["synthetic crash close"] }), /synthetic crash/);
  (brain as any).write = realWrite;
  const r = await projects.close("e2e", p.id, { outcome: "Synthetic: finished", cues: ["synthetic crash close"] });
  assert.equal(r.memory_id, saved, "the second close reuses the memory the first one saved");
  const { count } = await admin.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.equal(count, 1);
});

test("finding 3: closing a full board keeps every decision, step and blocker", async () => {
  const u = await signUp();
  const projects = new Projects(db, u.id, brainOf(u), { maxActive: 0 });
  const p = await projects.open("e2e", { title: "Synthetic: very large board", goal: "Synthetic: " + "g".repeat(980) });
  const at = new Date().toISOString();
  const decisions = Array.from({ length: 50 }, (_, i) => ({ text: `Synthetic decision ${i} END${i}: ` + "d".repeat(460), by: "e2e", at }));
  const steps = Array.from({ length: 50 }, (_, i) => ({ n: i + 1, text: `Synthetic step ${i} STEP${i}: ` + "s".repeat(260), done: false, done_by: null, done_at: null }));
  const blockers = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, text: `Synthetic blocker ${i} BLOCK${i}: ` + "b".repeat(260), by: "e2e", at }));
  const { error } = await admin.from("projects").update({ decisions, steps, blockers, last_step_n: 50, last_blocker_n: 20 }).eq("id", p.id);
  assert.equal(error, null);
  const r = await projects.close("e2e", p.id, { outcome: "Synthetic: wrapped up. " + "o".repeat(1900), cues: ["synthetic very large board"] });
  const { data: saved } = await admin.from("memories").select("summary, body").eq("owner_id", u.id);
  const all = (saved ?? []).map(m => `${m.summary}\n${m.body ?? ""}`).join("\n");
  for (let i = 0; i < 50; i++) assert.ok(all.includes(`END${i}:`), `decision ${i} is saved`);
  for (let i = 0; i < 50; i++) assert.ok(all.includes(`STEP${i}:`), `step ${i} is saved`);
  for (let i = 0; i < 20; i++) assert.ok(all.includes(`BLOCK${i}:`), `blocker ${i} is saved`);
  for (const m of saved ?? []) assert.ok((m.body ?? "").length <= 20000);
  // The project points at the first part, which says where the rest is.
  assert.match((await bodyOf(r.memory_id!)).body ?? "", /^Outcome: Synthetic: wrapped up\./);
  assert.match((await bodyOf(r.memory_id!)).body ?? "", /Continued in \d+ more memor/);
});

// ---------------------------------------------------------------- meetings

test("finding 2: a recurring meeting with the same topic and summary keeps every meeting's memory", async () => {
  const u = await signUp();
  const rooms = new Rooms(db, u.id, brainOf(u));
  const first = (await rooms.open("e2e", "Synthetic weekly sync")).room;
  const m1 = await rooms.close("web", first.id, { summary: "Agreed on next steps", body: "Synthetic: week one, pick the oak table.", cues: ["synthetic weekly sync"] }, { chair: true });
  const second = (await rooms.open("e2e", "Synthetic weekly sync")).room;
  const m2 = await rooms.close("web", second.id, { summary: "Agreed on next steps", body: "Synthetic: week two, paint it green.", cues: ["synthetic weekly sync"] }, { chair: true });
  assert.notEqual(m1.memory_id, m2.memory_id);
  assert.match((await bodyOf(m1.memory_id)).body ?? "", /week one, pick the oak table/);
  assert.match((await bodyOf(m2.memory_id)).body ?? "", /week two, paint it green/);
});

test("finding 4: a long meeting summary keeps its ending", async () => {
  const u = await signUp();
  const rooms = new Rooms(db, u.id, brainOf(u));
  const topic = "Synthetic " + "t".repeat(185);
  const room = (await rooms.open("e2e", topic)).room;
  const summary = "Synthetic decision summary " + "w".repeat(360) + " ENDING-MARK";
  assert.ok(summary.length <= 400);
  const r = await rooms.close("web", room.id, { summary, body: null, cues: ["synthetic long summary"] }, { chair: true });
  const m = await bodyOf(r.memory_id);
  assert.ok(m.summary.length <= 500);
  assert.ok(`${m.summary}\n${m.body ?? ""}`.includes("ENDING-MARK"), "the end of the summary is saved");
});

test("finding 5: a post that arrives while the chair closes the room is refused, never accepted and then deleted", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  const room = (await new Rooms(db, u.id, brain).open("Claude", "Synthetic closing race")).room;
  await new Rooms(db, u.id, brain).post("Claude", room.id, turn("Synthetic: first point"), "TURN");
  // While the chair's summary is being saved, another app posts.
  const poster = new Rooms(db, u.id, brainOf(u));
  const closerBrain = brainOf(u);
  const realWrite = closerBrain.write.bind(closerBrain);
  let posted: Promise<unknown> | undefined;
  (closerBrain as any).write = async (...args: Parameters<Brain["write"]>) => {
    posted = poster.post("ChatGPT", room.id, turn("Synthetic: LATE-POINT"), "TURN").then(() => "accepted", e => e);
    await posted;
    return realWrite(...args);
  };
  const closed = await new Rooms(db, u.id, closerBrain).close("web", room.id, { summary: "Synthetic: decided", body: null, cues: ["synthetic closing race"] }, { chair: true });
  const outcome = await posted;
  const m = await bodyOf(closed.memory_id);
  if (outcome === "accepted") assert.match(m.body ?? "", /2 posts/, "an accepted post is part of what the summary covered");
  else assert.match(String((outcome as Error).message), /clos/);
});

test("finding 5: a post whose check passed just before the room closed is taken back and refused", async () => {
  const u = await signUp();
  const brain = brainOf(u);
  const chair = new Rooms(db, u.id, brain);
  const room = (await chair.open("Claude", "Synthetic stale check")).room;
  const poster = new Rooms(db, u.id, brainOf(u));
  const realGet = poster.get.bind(poster);
  let first = true;
  (poster as any).get = async (id: string) => {
    const seen = await realGet(id);
    if (!first) return seen;
    first = false; // the room is open when the post checks it...
    await chair.close("web", id, { summary: "Synthetic: closed meanwhile", body: null, cues: ["synthetic stale check"] }, { chair: true });
    return seen; // ...and closed by the time the post is saved
  };
  await assert.rejects(poster.post("ChatGPT", room.id, turn("Synthetic: too late"), "TURN"), /clos/);
  const { data: left } = await admin.from("room_turns").select("seq").eq("room_id", room.id);
  assert.equal(left?.length, 0, "no turn is left in a closed room");
});

test("finding 6: two posts at the same moment each hear about the other", async () => {
  const u = await signUp();
  const a = new Rooms(db, u.id, brainOf(u));
  const b = new Rooms(db, u.id, brainOf(u));
  const room = (await a.open("Claude", "Synthetic simultaneous posts")).room;
  await b.read("ChatGPT", room.id);
  // B reads the room, then A's post lands before B saves its own.
  const realLastSeen = (b as any).lastSeen.bind(b);
  let first = true;
  (b as any).lastSeen = async (id: string, actor: string) => {
    const seen = await realLastSeen(id, actor);
    if (first) { first = false; await a.post("Claude", room.id, turn("Synthetic: A-POINT", "no"), "TURN"); }
    return seen;
  };
  const r = await b.post("ChatGPT", room.id, turn("Synthetic: B-POINT", "no"), "TURN");
  assert.ok(r.since.some(t => t.content.includes("A-POINT")), "B is told about A's post");
});
