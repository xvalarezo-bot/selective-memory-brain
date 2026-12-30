// The guard on the built-in model (src/meaning-guard.ts) through the real
// database: what a message in another language may wake by meaning. The vectors
// are made by hand, so closeness never tells the memories apart, as happens
// with that model's own vectors for Spanish.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, signUp, agreeToOpenAI, admin, type Harness, type User } from "./harness.js";
import { Brain, type BrainOptions } from "../../src/brain.js";
import { EMBEDDING_DIM, RECALL_DIM, toPgVector, type Embedder, type RecallEmbedder } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

/** Every message is the same vector; how close a cue is to it is set per cue. */
class Same implements Embedder, RecallEmbedder {
  readonly name = "same";
  constructor(readonly dims: number, readonly englishOnly?: boolean, private readonly down = false) {}
  async embedMany(texts: string[]) {
    if (this.down) throw new Error("embedding API error 503");
    return texts.map(() => at(1, this.dims));
  }
}
const at = (sim: number, dims: number) => [sim, Math.sqrt(1 - sim * sim), ...new Array(dims - 2).fill(0)];
const brain = (u: User, englishOnly = true, more: Partial<BrainOptions> = {}) =>
  new Brain(admin(), u.id, new Same(EMBEDDING_DIM, englishOnly), { semanticThreshold: 0.4, sweepLimit: 5, maxMemories: 0, ...more });
const larger = (down: boolean): Partial<BrainOptions> => ({ recall: { embedder: new Same(RECALL_DIM, undefined, down), floor: 0.4, top: 2, startsAt: 0 } });

interface Item { summary: string; cues: string[]; sim?: number; status?: "archived" }
/** As a save leaves them: the summary is one more cue, marked as added by the server. */
async function remember(u: User, items: Item[]): Promise<string[]> {
  const { data, error } = await admin().from("memories").insert(items.map(i => ({ owner_id: u.id, actor: "test", summary: i.summary, summary_norm: normalizeText(i.summary),
    status: i.status ?? "active", archive_reason: i.status ? "RETIRED" : null, archived_at: i.status ? new Date().toISOString() : null }))).select("id, summary");
  assert.equal(error, null, error?.message);
  const id = new Map((data ?? []).map((r: any) => [r.summary as string, r.id as string]));
  const cue = (i: Item, text: string, auto: boolean) => ({ memory_id: id.get(i.summary)!, owner_id: u.id, kind: "semantic", cue_text: text, cue_norm: normalizeText(text),
    auto, embedding: toPgVector(at(i.sim ?? 0.8, EMBEDDING_DIM)), embedding_large: toPgVector(at(i.sim ?? 0.8, RECALL_DIM)) });
  const { error: e } = await admin().from("memory_cues").insert(items.flatMap(i => [cue(i, i.summary, true), ...i.cues.map(c => cue(i, c, false))]));
  assert.equal(e, null, e?.message);
  return items.map(i => id.get(i.summary)!);
}
const woke = async (b: Brain, message: string, session: string | null = null) =>
  (await b.sweep(message, session, new Date(), { dryRun: true })).hits.map(x => x.id).sort();

const BIKE: Item = { summary: "The bike has a flat tire and is at the repair shop", cues: ["flat tire on the bike", "pick up my bike", "la llanta de la bicicleta"] };
const LEASE: Item = { summary: "The lease ends in June", cues: ["when does the lease end", "apartment lease", "el año del contrato"] };
const DENTIST: Item = { summary: "The dentist moved the appointment to Friday", cues: ["dentist appointment", "tooth cleaning", "cita con el dentista"] };
const OFF_TOPIC = ["Hola, ¿cómo estás?", "¿Qué película me recomiendas para esta noche?", "Explícame cómo funciona un volcán", "quiero hacer una sopa rápida con lo que hay en casa",
  "bro dame una idea para el cumple de mi hermana", "Quelle est la capitale du Pérou ?", "今日の夕食は何がいいですか"];

test("off topic in another language wakes nothing on the built-in model, and an English message wakes as before", async () => {
  const u = await signUp(), all = (await remember(u, [BIKE, LEASE, DENTIST])).sort();
  for (const m of OFF_TOPIC) {
    assert.deepEqual(await woke(brain(u), m), [], m);
    // The same message on a model that isn't marked, so the guard is what stops it.
    assert.deepEqual(await woke(brain(u, false), m), all, m);
  }
  for (const m of ["what's a good movie for tonight", "tell me about volcanoes", "swim class"]) assert.deepEqual(await woke(brain(u), m), all, m);
});

test("a word of one of its cues still wakes a memory, with or without the accent, in either language", async () => {
  const u = await signUp(), [bike, lease, dentist] = await remember(u, [BIKE, LEASE, DENTIST]);
  for (const [message, id] of [["¿Ya arreglaron la llanta?", bike], ["tengo que ir por el bike mañana", bike], ["¿Cuándo es mi cita?", dentist],
    ["¿En qué ano termina?", lease], ["¿En qué año termina?", lease], ["se me olvidó lo del lease", lease]] as const)
    assert.deepEqual(await woke(brain(u), message), [id], message);
});

test("a word that is only in the summary counts when the memory was given no cue, and not when it was", async () => {
  const u = await signUp(), [bare] = await remember(u, [{ summary: "Compré pintura verde", cues: [] }, { summary: "La pintura del garaje", cues: ["garage color", "painting day"] }]);
  assert.deepEqual(await woke(brain(u), "¿Dónde quedó la pintura?"), [bare]);
});

test("a cue said word for word wakes its memory whatever the language", async () => {
  // "de la" is no telling word, so only the phrase itself can wake it.
  const u = await signUp(), [it] = await remember(u, [{ summary: "Song for the wedding", cues: ["para que no"], sim: 0.1 }, BIKE]);
  const { hits } = await brain(u).sweep("quiero oír para que no otra vez", null, new Date(), { dryRun: true });
  assert.deepEqual(hits.map(x => [x.id, x.match]), [[it, "exact"]]);
});

test("the right memory is found behind 49 closer ones, and no more than five wake", async () => {
  const u = await signUp();
  await remember(u, Array.from({ length: 49 }, (_, k) => ({ summary: `Note ${k}`, cues: [`plain note ${k}`], sim: 0.9 })));
  const [far] = await remember(u, [{ ...BIKE, sim: 0.45 }]);
  assert.deepEqual(await woke(brain(u), "¿Ya arreglaron la llanta?"), [far]);
  await remember(u, Array.from({ length: 7 }, (_, k) => ({ summary: `Llanta ${k}`, cues: [`llanta número ${k}`], sim: 0.95 })));
  const hits = await woke(brain(u), "¿Ya arreglaron la llanta?");
  assert.equal(hits.length, 5);
});

test("under the floor, archived, already seen or another account's: a shared word wakes none of them", async () => {
  const [u, other] = [await signUp(), await signUp()];
  await remember(u, [{ ...BIKE, sim: 0.39 }, { ...BIKE, summary: "Old tire note", status: "archived" }]);
  await remember(other, [BIKE]);
  assert.deepEqual(await woke(brain(u), "¿Ya arreglaron la llanta?"), []);
  const [again] = await remember(u, [{ ...BIKE, summary: "New tire" }]), { session_id } = await brain(u).wake("test");
  assert.deepEqual((await brain(u).sweep("¿Ya arreglaron la llanta?", session_id)).hits.map(x => x.id), [again]);
  assert.deepEqual((await brain(u).sweep("¿Y la llanta?", session_id)).hits, []);
});

test("the larger model wakes as it did, and its fallback to the built-in one is guarded", async () => {
  const u = await signUp(); await agreeToOpenAI(u.id);
  await remember(u, [BIKE, LEASE, DENTIST]);
  for (const m of OFF_TOPIC) {
    assert.equal((await woke(brain(u, true, larger(false)), m)).length, 2, m);
    assert.deepEqual(await woke(brain(u, true, larger(true)), m), [], m);
  }
  assert.equal((await woke(brain(u, true, larger(true)), "¿Ya arreglaron la llanta?")).length, 1);
});

test("a deliberate search is not guarded", async () => {
  const u = await signUp(), all = (await remember(u, [BIKE, LEASE, DENTIST])).sort();
  for (const m of OFF_TOPIC) assert.deepEqual((await brain(u).search(m)).map(x => x.id).sort(), all, m);
});
