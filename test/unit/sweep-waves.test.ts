// What one brain_sweep asks, and in what order: every request it makes to the
// database and to OpenAI, in waves. A wave is what is sent before any answer
// to it is in, so each one costs one trip, and what stands in a later wave
// can't have been sent before the answers above it.
//
// The real tool, brain, meeting room and OpenAI client, with a made-up
// database and API that hold every answer until nothing more is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Brain } from "../../src/brain.js";
import { OpenAILargeEmbedder, RECALL_DIM } from "../../src/embeddings.js";
import { createMcpServer } from "../../src/mcp.js";
import { OPENAI_CONSENT_VERSION } from "../../src/openai-consent.js";
import { Rooms } from "../../src/rooms.js";

const OWNER = "00000000-0000-4000-8000-000000000001", SESSION = "00000000-0000-4000-8000-0000000000aa", BOAT = "00000000-0000-4000-8000-0000000000b0";
const vector = [1, ...Array<number>(RECALL_DIM - 1).fill(0)];
const row = { memory_id: BOAT, summary: "Synthetic: the boat is in the shed", type: "semantic", actor: "x", cue_text: "boat shed", exact: true, similarity: null,
  activation: 0.9, strength: 0.5, salience: 0.5, created_at: "2026-01-01T00:00:00Z" };

/** What every request is answered, by name. An Error is a request that gets no answer. */
const YES: Record<string, unknown> = {
  "GET brain_settings": { paused: false, onboarded: true, review_writes: false },
  "GET openai_consent_now": [{ owner_id: OWNER, state: "agreed", version: OPENAI_CONSENT_VERSION }],
  "GET brain_sessions": { id: SESSION },
  "GET memory_cues to embed": [], "GET memory_cues due": [], "GET rooms": null, "GET session_recalls": [],
  "POST rpc/openai_spend_reserve": "ok",
  "POST rpc/brain_match_cues_large": [row], "POST rpc/brain_match_cues": [row],
  "POST rpc/reminders_fire": { paused: false, reminders: [{ id: BOAT, summary: row.summary }], shown: [{ id: BOAT, summary: row.summary, type: "semantic" }] },
  "POST rpc/brain_touch_memories": null, "POST session_recalls": null,
  "POST OpenAI": { data: [{ index: 0, embedding: vector }], usage: { prompt_tokens: 3 } },
};
const FAILS = new Error("synthetic outage"), LOST = new TypeError("fetch failed");

async function sweep(over: Record<string, unknown> = {}, o: { recall?: false; readOnly?: true; session?: null } = {}) {
  const waves: string[][] = [], held: { name: string; give: () => void }[] = [];
  let sent = 0;
  const answer = (name: string) => new Promise<Response>((ok, no) => {
    sent++;
    held.push({ name, give: () => {
      const a = name in over ? over[name] : YES[name];
      if (a === undefined) no(new Error(`not expected: ${name}`));
      else if (a === LOST) no(a);
      else ok(a === FAILS ? Response.json({ message: "synthetic outage" }, { status: 500 }) : Response.json(a));
    } });
  });
  const db = createClient("https://db.invalid", "synthetic", { auth: { persistSession: false }, global: { fetch: (async (input: any, init?: RequestInit) => {
    const u = new URL(String(input)), name = `${init?.method ?? "GET"} ${u.pathname.replace("/rest/v1/", "")}`;
    return answer(name === "GET memory_cues" ? `${name} ${u.searchParams.get("kind") === "eq.temporal" ? "due" : "to embed"}` : name);
  }) as typeof fetch } });
  const openai = new OpenAILargeEmbedder("sk-synthetic", undefined, (() => answer("POST OpenAI")) as typeof fetch, 0);
  const brain = new Brain(db, OWNER, { name: "synthetic", embedMany: async t => t.map(() => vector.slice(0, 384)) },
    { semanticThreshold: 0.4, sweepLimit: 5, recall: o.recall === false ? null : { embedder: openai, floor: 0.4, top: 2 } });
  const server = createMcpServer({ brain, rooms: new Rooms(db, OWNER, brain), defaultActor: "Synthetic", canWrite: !o.readOnly,
    dreamConfig: { threshold: 0.6, duplicateThreshold: 0.9, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 5 } } as any);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "synthetic", version: "1" });
  await client.connect(b);
  let done: { text: string; isError: boolean } | null = null;
  const call = client.callTool({ name: "brain_sweep", arguments: { message: "where is the boat shed", ...o.session === null ? {} : { session_id: SESSION } } })
    .then((r: any) => { done = { text: r.content[0].text, isError: r.isError === true }; });
  // Nothing here waits on a clock or a network, so what will be sent is sent
  // within a few turns of the event loop, however slow the machine.
  while (!done) {
    for (let quiet = 0, seen = sent; quiet < 50 && !done; quiet++) { await new Promise(r => setImmediate(r)); if (sent !== seen) { seen = sent; quiet = 0; } }
    if (!held.length) { if (!done) await new Promise(r => setTimeout(r, 1)); continue; }
    const wave = held.splice(0);
    waves.push(wave.map(w => w.name).sort());
    for (const w of wave) w.give();
  }
  await call; await client.close();
  return { waves, ...done as { text: string; isError: boolean } };
}

const AWAKE = ["GET brain_settings"], BESIDE = ["GET brain_sessions", "GET memory_cues due", "GET openai_consent_now", "GET rooms"];
const VECTOR = [["GET memory_cues to embed", "POST rpc/openai_spend_reserve"], ["POST OpenAI"]];
const LARGE = ["POST rpc/brain_match_cues_large"], BASE = ["POST rpc/brain_match_cues"], SEEN = ["GET session_recalls"], NOTE = ["POST rpc/brain_touch_memories", "POST session_recalls"];
const HIT = /^recalled:$[^]*the boat is in the shed/m, ERROR = /^the brain hit an internal error; try again$/;

const TABLE: [string, Parameters<typeof sweep>, string[][], RegExp][] = [
  ["an account that agreed to OpenAI", [], [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN, NOTE], HIT],
  ["with no chat named", [{}, { session: null }], [AWAKE, BESIDE.slice(1), ...VECTOR, LARGE, ["POST rpc/brain_touch_memories"]], HIT],
  ["a read-only app", [{}, { readOnly: true }], [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN, ["POST session_recalls"]], HIT],
  ["nothing woke", [{ "POST rpc/brain_match_cues_large": [] }], [AWAKE, BESIDE, ...VECTOR, LARGE], /\(nothing woke\)/],
  ["a reminder is due", [{ "GET memory_cues due": [{ id: "1" }] }], [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN, ["POST rpc/reminders_fire"], NOTE], /^reminders due:$/m],
  ["the server has no larger space", [{}, { recall: false }], [AWAKE, BESIDE.filter(n => !/openai/.test(n)), BASE, SEEN, NOTE], HIT],
  // Memory is paused: that is all that is asked, whoever asks.
  ["memory is paused", [{ "GET brain_settings": { paused: true } }], [AWAKE], /^\(memory is paused by its owner\)$/m],
  ["whether it is paused can't be read", [{ "GET brain_settings": FAILS }], [AWAKE], ERROR],
  ["it is paused by the time the reminder is spent", [{ "GET memory_cues due": [{ id: "1" }], "POST rpc/reminders_fire": { paused: true } }],
    [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN, ["POST rpc/reminders_fire"]], /^now: \S+\n\(memory is paused by its owner\)$/],
  // No clear yes from the account: nothing is counted and nothing goes to OpenAI.
  ...([["never answered", []], ["said no", [{ owner_id: OWNER, state: "declined", version: OPENAI_CONSENT_VERSION }]], ["took it back", [{ owner_id: OWNER, state: "withdrawn", version: OPENAI_CONSENT_VERSION }]],
    ["agreed to an older wording", [{ owner_id: OWNER, state: "agreed", version: "2026-01-01" }]], ["another account agreed", [{ owner_id: SESSION, state: "agreed", version: OPENAI_CONSENT_VERSION }]],
    ["the answer can't be read", FAILS]] as [string, unknown][])
    .map(([what, a]): [string, Parameters<typeof sweep>, string[][], RegExp] => [`OpenAI: ${what}`, [{ "GET openai_consent_now": a }], [AWAKE, BESIDE, BASE, SEEN, NOTE], HIT]),
  // A yes from the account but none from the day's limit: nothing goes to OpenAI.
  ...([["the service is at its limit", "service"], ["the account is at its share", "account"], ["it answers something else", true], ["it can't be counted", FAILS], ["the count is lost", LOST]] as [string, unknown][])
    .map(([what, a]): [string, Parameters<typeof sweep>, string[][], RegExp] => [`the day's limit: ${what}`, [{ "POST rpc/openai_spend_reserve": a }], [AWAKE, BESIDE, VECTOR[0], BASE, SEEN, NOTE], HIT]),
  // What a sweep needs and what it goes on without, wherever it is read.
  ["the match fails", [{ "POST rpc/brain_match_cues_large": FAILS }], [AWAKE, BESIDE, ...VECTOR, LARGE], ERROR],
  ["whether a reminder is due can't be read", [{ "GET memory_cues due": FAILS }], [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN], ERROR],
  ["the chat can't be read", [{ "GET brain_sessions": FAILS }], [AWAKE, BESIDE, ...VECTOR, LARGE, ["POST rpc/brain_touch_memories"]], HIT],
  ["the chat is another account's", [{ "GET brain_sessions": [] }], [AWAKE, BESIDE, ...VECTOR, LARGE, ["POST rpc/brain_touch_memories"]], HIT],
  ["the meeting room can't be read", [{ "GET rooms": FAILS }], [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN, NOTE], /recalled:[^]*\(whether a meeting room is open can't be read right now\)$/],
  ["strengthening and noting both fail", [{ "POST rpc/brain_touch_memories": FAILS, "POST session_recalls": LOST }], [AWAKE, BESIDE, ...VECTOR, LARGE, SEEN, NOTE], HIT],
];
for (const [what, args, waves, says] of TABLE) test(`a sweep, ${what}: ${waves.length} trip${waves.length === 1 ? "" : "s"}`, async t => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "warn", () => {});
  const got = await sweep(...args);
  assert.deepEqual(got.waves, waves);
  assert.match(got.text, says);
  assert.equal(got.isError, says === ERROR);
});
