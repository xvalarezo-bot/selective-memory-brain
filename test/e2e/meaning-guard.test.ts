// The guard on the built-in model (src/meaning-guard.ts) through the real
// database, on that model's own vectors for a few made-up memories and
// messages (test/unit/minilm.ts). What a cue in another language adds is found
// by comparing an account that has them with one that never did.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, signUp, agreeToOpenAI, admin, type Harness, type User } from "./harness.js";
import { Brain, type BrainOptions } from "../../src/brain.js";
import { EMBEDDING_DIM, RECALL_DIM, toPgVector, type Embedder, type RecallEmbedder } from "../../src/embeddings.js";
import { seenAsForeign } from "../../src/meaning-guard.js";
import { normalizeText } from "../../src/text.js";
import { ENGLISH, FOREIGN, GREETINGS, MEMORIES, vectorOf } from "../unit/minilm.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

/** The built-in model, guarded or not. A message with a "/" has the vector of
 *  what comes after it: "¿y las llantas? / buenas noches". */
const model = (guarded: boolean): Embedder => ({ name: "sample", ...(guarded ? { foreign: seenAsForeign } : {}), embedMany: async t => t.map(x => vectorOf(x.split(" / ").at(-1)!)) });
const brain = (u: User, guarded = true, more: Partial<BrainOptions> = {}) =>
  new Brain(admin(), u.id, model(guarded), { semanticThreshold: 0.4, sweepLimit: 5, maxMemories: 0, ...more });
/** The larger model, where every cue is as close to every message. */
const larger = (down: boolean): Partial<BrainOptions> => {
  const embedder: RecallEmbedder = { name: "larger", dims: RECALL_DIM, embedMany: async t => { if (down) throw new Error("embedding API error 503"); return t.map(() => [1, ...new Array(RECALL_DIM - 1).fill(0)]); } };
  return { recall: { embedder, floor: 0.4, top: 2, startsAt: 0 } };
};

interface Item { summary: string; cues: string[]; status?: "archived"; /** Vectors of other texts, by cue. */ as?: Record<string, string> }
const three = MEMORIES.map((m): Item => ({ summary: m.summary, cues: [...m.en, m.es] })), english = MEMORIES.map((m): Item => ({ summary: m.summary, cues: m.en }));
/** As a save leaves them: the summary is one more cue, marked as added by the server. */
async function remember(u: User, items: Item[]): Promise<Map<string, string>> {
  const { data, error } = await admin().from("memories").insert(items.map(i => ({ owner_id: u.id, actor: "test", summary: i.summary, summary_norm: normalizeText(i.summary), created_at: "2026-12-01T00:00:00Z",
    status: i.status ?? "active", archive_reason: i.status ? "RETIRED" : null, archived_at: i.status ? new Date().toISOString() : null }))).select("id, summary");
  assert.equal(error, null, error?.message);
  const id = new Map((data ?? []).map((r: any) => [r.summary as string, r.id as string]));
  const { error: e } = await admin().from("memory_cues").insert(items.flatMap(i => [i.summary, ...i.cues].map((text, k) => ({ memory_id: id.get(i.summary)!, owner_id: u.id, kind: "semantic", cue_text: text,
    cue_norm: normalizeText(text), auto: k === 0, embedding: toPgVector(vectorOf(i.as?.[text] ?? text)), embedding_large: toPgVector([1, ...new Array(RECALL_DIM - 1).fill(0)]) }))));
  assert.equal(e, null, e?.message);
  return id;
}
const sweep = async (b: Brain, message: string, session: string | null = null) => (await b.sweep(message, session, new Date("2026-12-30T12:00:00Z"), { dryRun: true })).hits;
const woke = async (b: Brain, message: string, session: string | null = null) => (await sweep(b, message, session)).map(x => x.summary).sort();

test("a Spanish cue wakes nothing that the English ones don't, for any message, and changes no score", async () => {
  const [with3, plain] = [await signUp(), await signUp()];
  await remember(with3, three); await remember(plain, english);
  const show = (hits: Awaited<ReturnType<typeof sweep>>) => hits.map(x => [x.summary, x.matched_cue, x.similarity, Number(x.score.toFixed(6))]);
  for (const m of [...FOREIGN, ...ENGLISH]) assert.deepEqual(show(await sweep(brain(with3), m)), show(await sweep(brain(plain, false), m)), m);
  // The guard is what does it: without it each of the greetings wakes some.
  for (const m of GREETINGS) {
    assert.deepEqual(await woke(brain(with3), m), [], m);
    assert.ok((await woke(brain(with3, false), m)).length >= 3, m);
  }
});

test("English messages with a word or an accent other languages share keep their matches", async () => {
  const u = await signUp(); await remember(u, three);
  const cases: [message: string, wakes: [cue: string, close: number][]][] = [
    ["he started jogging", [["running shoes", 0.458]]], ["he left town", [["moved away", 0.547], ["leaving the company", 0.441]]],
    ["résumé help", [["CV advice", 0.505]]], ["he passed away", [["funeral", 0.504], ["moved away", 0.42]]],
  ];
  for (const [m, want] of cases) assert.deepEqual((await sweep(brain(u), m)).map(x => [x.matched_cue, x.similarity]), want, m);
});

test("a word of a Spanish cue lets that cue wake its memory, with or without the accent", async () => {
  const u = await signUp(); await remember(u, three);
  for (const [m, summary] of [["¿y las llantas? / buenas noches", 0], ["lo del corte / buen viaje", 3], ["¿cuándo es el énsayo? / buenos dias", 4], ["algo de ciencias / buenas tardes", 1]] as const)
    assert.deepEqual(await woke(brain(u), m), [MEMORIES[summary].summary], m);
  // The word has to be of a cue close enough: nothing here is.
  assert.deepEqual(await woke(brain(u), "llantas / おはよう"), []);
});

test("a summary in Spanish has a say only when the memory was given no cues", async () => {
  const u = await signUp();
  await remember(u, [{ summary: "nieve en las llantas", cues: [] }, { summary: "La nieve de ayer", cues: ["snow tires"], as: { "La nieve de ayer": "nieve en las llantas" } }]);
  assert.deepEqual(await woke(brain(u), "mucha nieve / buenas noches"), ["nieve en las llantas"]);
});

test("a cue said word for word wakes its memory whatever its language", async () => {
  const u = await signUp(); await remember(u, [...three, { summary: "The wedding song", cues: ["para que no"], as: { "The wedding song": "snow tires", "para que no": "snow tires" } }]);
  const hits = await sweep(brain(u), "quiero oír para que no otra vez / buenas noches");
  assert.deepEqual(hits.map(x => [x.summary, x.match]), [["The wedding song", "exact"]]);
});

test("the right memory is found behind any number of foreign cues that are closer, and no more than five wake", async () => {
  const u = await signUp(), near = ["nieve en las llantas", "proyecto de ciencias", "se fue de la ciudad"];
  // "buenas noches" is 0.43 to 0.47 from these, and the English cue here is made to be 0.41 from it.
  const q = vectorOf("buenas noches"), far = vectorOf("snow tires"), d = far.reduce((s, x, i) => s + x * q[i], 0), off = far.map((x, i) => x - d * q[i]), n = Math.hypot(...off);
  await remember(u, Array.from({ length: 180 }, (_, k): Item => ({ summary: `Note ${k}`, cues: [`nota ${k}`], as: { [`Note ${k}`]: "snow tires", [`nota ${k}`]: near[k % 3] } })));
  const [id] = (await remember(u, [{ summary: "The right one", cues: ["said in English"], as: { "The right one": "snow tires", "said in English": "snow tires" } }])).values();
  const { error } = await admin().from("memory_cues").update({ embedding: toPgVector(q.map((x, i) => 0.41 * x + Math.sqrt(1 - 0.41 ** 2) * off[i] / n)) }).eq("memory_id", id).eq("cue_text", "said in English");
  assert.equal(error, null, error?.message);
  assert.deepEqual((await sweep(brain(u), "buenas noches")).map(x => [x.id, x.similarity]), [[id, 0.41]]);
  assert.equal((await sweep(brain(u, false), "buenas noches")).some(x => x.id === id), false);
  // The same crowd, and a cue word for word far from the message.
  await remember(u, [{ summary: "The phrase", cues: ["ni modo pues"], as: { "The phrase": "snow tires", "ni modo pues": "snow tires" } }]);
  assert.deepEqual((await sweep(brain(u), "ni modo pues / buenas noches")).map(x => x.summary).sort(), ["The phrase", "The right one"]);
  assert.equal((await sweep(brain(u), "nota de voz / buenas noches")).length, 5);
  // Asked twice more, turned and without a vector: both leave out what this chat has seen and weigh words, as the first does.
  const db = admin(), asked: Record<string, unknown>[] = [], rpc = db.rpc.bind(db);
  db.rpc = ((name: string, args: Record<string, unknown>) => { if (name === "brain_match_cues") asked.push(args); return rpc(name, args); }) as typeof db.rpc;
  const { session_id } = await brain(u).wake("test");
  await new Brain(db, u.id, model(true), { semanticThreshold: 0.4, sweepLimit: 5, maxMemories: 0 }).sweep("hola / buenas noches", session_id, new Date(), { dryRun: true });
  assert.deepEqual(asked.map(x => [x.p_session, x.p_message, x.p_limit]), Array(3).fill([session_id, "hola / buenas noches", 50]));
  assert.deepEqual([asked.filter(x => x.p_embedding === null).length, new Set(asked.map(x => x.p_embedding)).size], [1, 3]);
});

test("archived, already seen or another account's: none of them wake", async () => {
  const [u, other] = [await signUp(), await signUp()];
  await remember(u, [{ ...three[0], status: "archived" }]); await remember(other, three);
  assert.deepEqual(await woke(brain(u), "¿y las llantas? / buenas noches"), []);
  await remember(u, [{ ...three[0], summary: "snow tires" }]);
  const { session_id } = await brain(u).wake("test");
  assert.deepEqual((await brain(u).sweep("¿y las llantas? / buenas noches", session_id)).hits.map(x => x.summary), ["snow tires"]);
  assert.deepEqual((await brain(u).sweep("¿y las llantas? / buenos dias", session_id)).hits, []);
});

test("the larger model wakes as it did, and its fallback to the built-in one is guarded", async () => {
  const u = await signUp(); await agreeToOpenAI(u.id); await remember(u, three);
  for (const m of GREETINGS) {
    assert.equal((await woke(brain(u, true, larger(false)), m)).length, 2, m);
    assert.deepEqual(await woke(brain(u, true, larger(true)), m), [], m);
  }
  assert.deepEqual(await woke(brain(u, true, larger(true)), "he left town"), ["getting promoted", "moving boxes"]);
});

test("a deliberate search is not guarded", async () => {
  const u = await signUp(); await remember(u, three);
  for (const m of GREETINGS) assert.deepEqual((await brain(u).search(m)).map(x => [x.id, x.score]), (await brain(u, false).search(m)).map(x => [x.id, x.score]), m);
});
