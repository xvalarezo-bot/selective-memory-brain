import { test } from "node:test";
import assert from "node:assert/strict";
import { asTyped, counted, seenAsForeign, sharesWord, turned, type Cue, type Match } from "../../src/meaning-guard.js";
import { createEmbedder } from "../../src/embeddings.js";
import { checkRules, type RuleSet } from "../../scripts/foreign-cues/check.js";
import * as heldOut from "../../scripts/foreign-cues/held-out.js";
import { ENGLISH as LEARNED_ENGLISH, FOREIGN as LEARNED_FOREIGN } from "../../scripts/foreign-cues/texts.js";
import { ENGLISH, FOREIGN, MEMORIES, vectorOf } from "./minilm.js";

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
const enCues = MEMORIES.flatMap(m => [m.summary, ...m.en]), esCues = MEMORIES.map(m => m.es);

test("the built-in model's vectors tell a cue in another language from one in English", () => {
  assert.deepEqual(enCues.filter(c => seenAsForeign(vectorOf(c))), []);
  assert.deepEqual(esCues.filter(c => !seenAsForeign(vectorOf(c))), []);
  // And only that model's: no other one is guarded.
  assert.equal(createEmbedder("local").foreign, seenAsForeign);
  assert.equal(createEmbedder("hash").foreign, undefined);
  assert.equal(createEmbedder("openai").foreign, undefined);
});

/** The nine memories as one rule set, on the model's real vectors. */
const SET: RuleSet = { name: "sample", memories: MEMORIES.map(m => ({ en: [m.summary, ...m.en], other: m.es })), offTopic: { foreign: FOREIGN }, english: ENGLISH,
  pairs: [["he started jogging", "running routine"], ["he left town", "moved away"], ["résumé help", "CV advice"], ["he passed away", "death in the family"], ["he passed away", "moved away"]], spanish: [] };

test("the two rules hold on real vectors, and are broken without the guard or with one that takes all cues for foreign", async () => {
  const model = { name: "sample", embedMany: async (t: string[]) => t.map(vectorOf) };
  const kept = await checkRules({ ...model, foreign: seenAsForeign }, 0.4, SET);
  assert.deepEqual(kept.broken, []);
  assert.ok(kept.lines.includes("  foreign: English cues only, as on main 0, with the other cue 24, guarded 0 of 35"), kept.lines.join("\n"));
  assert.ok(kept.lines.includes("rule 2: 5 of 5 English pairs that match on main still do (5 written)"), kept.lines.join("\n"));
  const without = await checkRules(model, 0.4, SET);
  assert.match(without.broken.join(), /^sample: \d+ extra wakes, more than 1 in 100 messages$/);
  const all = await checkRules({ ...model, foreign: () => true }, 0.4, SET);
  assert.match(all.broken.join("\n"), /^sample: 4 English pairs lost\nsample: \d+ of \d+ English matches lost, more than 1 in 50$/);
});

test("the held-out set has nothing the direction was learned from", () => {
  const learned = new Set([...LEARNED_ENGLISH, ...LEARNED_FOREIGN].map(t => t.toLowerCase()));
  const held = [...heldOut.MEMORIES.flatMap(m => [m.summary, ...m.cues, m.other]), ...heldOut.SPANISH_MEMORIES.flatMap(m => [m.summary, ...m.cues, m.en, m.es]), ...Object.values(heldOut.OFF_TOPIC).flat(), ...heldOut.ENGLISH_PAIRS.flat()];
  assert.deepEqual(held.filter(t => learned.has(t.toLowerCase())), []);
  assert.equal(heldOut.MEMORIES.length, 40);
  assert.ok(heldOut.MEMORIES.every(m => m.cues.length === 3 && m.other) && heldOut.SPANISH_MEMORIES.every(m => m.cues.length === 3 && m.en && m.es) && heldOut.ENGLISH_PAIRS.every(p => p.length === 2 && p[1]));
});

// What the database answers for a message, and the memories' cues.
const MESSAGE = "buenas noches", at = vectorOf(MESSAGE);
const near = (sim: number, like: string) => { // a vector that close to the message, on the same side as `like`
  const v = vectorOf(like), off = v.map((x, i) => x - dot(v, at) * at[i]), n = Math.hypot(...off);
  return at.map((x, i) => sim * x + Math.sqrt(1 - sim * sim) * off[i] / n);
};
const row = (id: string, best: number, more: Partial<Match> = {}): Match => ({ memory_id: id, cue_text: "?", exact: false, similarity: best, best_similarity: best, lexical: 0, activation: best, ...more });
const cue = (id: string, text: string, sim: number, foreign: boolean, auto = false): Cue => ({ memory_id: id, cue_text: text, auto, vec: near(sim, foreign ? "nieve en las llantas" : "snow tires") });
/** A foreign text near this message is on the foreign side, and an English one isn't, whatever their distance. */
const run = (message: string, rows: Match[], cues: Cue[]) => counted(message, at, 0.4, rows, cues, v => dot(v, vectorOf("nieve en las llantas")) > dot(v, vectorOf("snow tires")))
  .map(r => [r.memory_id, r.cue_text, Number(r.similarity!.toFixed(3)), Number(r.activation.toFixed(3))]);

test("a memory is scored on the closest cue that counts, and left out when none reaches the floor", () => {
  assert.deepEqual(run("hola", [row("a", 0.6), row("b", 0.55), row("c", 0.5), row("d", 0.45)], [
    cue("a", "llantas", 0.6, true), cue("a", "tires", 0.42, false), // moves down to its English cue
    cue("b", "coro", 0.55, true), cue("b", "choir", 0.39, false), // its English cue is under the floor
    cue("c", "roof", 0.5, false), cue("c", "techo", 0.3, true), // as it was
    cue("d", "boda", 0.45, true),
  ]), [["c", "?", 0.5, 0.5], ["a", "tires", 0.42, 0.42]]);
});

test("a word in common lets that one cue count, and a foreign summary only where there is no other cue", () => {
  const rows = [row("a", 0.6), row("b", 0.6), row("c", 0.6)];
  assert.deepEqual(run("¿y las llantas?", rows, [
    cue("a", "llantas nuevas", 0.5, true), cue("a", "la otra cosa", 0.6, true),
    cue("b", "Llantas de Ana", 0.6, true, true), cue("b", "carro", 0.55, true),
    cue("c", "Llantas de Leo", 0.6, true, true),
  ]), [["c", "?", 0.6, 0.6], ["a", "llantas nuevas", 0.5, 0.5]]);
});

test("a cue word for word keeps its memory, scored without what a foreign cue added; rare words and identifiers still weigh", () => {
  // 0.5 for a cue that is the whole message, then 0.8 for another identifier.
  const exact = row("a", 0.6, { exact: true, cue_text: "ok", similarity: 0.1, lexical: 0.5, activation: 0.8 * (1 - 0.5 * 0.4 * 0.75) });
  assert.deepEqual(run("ok", [exact], [cue("a", "ok", 0.1, false), cue("a", "llantas", 0.6, true)]), [["a", "ok", 0.1, Number((0.8 * (1 - 0.5 * 0.9 * 0.75)).toFixed(3))]]);
  const rare = row("a", 0.6, { lexical: 0.5, activation: 0.8 * (1 - 0.4 * 0.75) });
  assert.deepEqual(run("hola", [rare], [cue("a", "llantas", 0.6, true), cue("a", "tires", 0.45, false)]), [["a", "tires", 0.45, Number((0.8 * (1 - 0.55 * 0.75)).toFixed(3))]]);
  assert.deepEqual(run("ok", [row("a", 0.6, { exact: true, cue_text: "ok", similarity: 0, best_similarity: null, activation: 0.5 })], [{ ...cue("a", "ok", 0, false), vec: null }]), [["a", "ok", 0, 0.5]]);
});

test("asked again with foreign cues further away: none of the English cues at the floor can fall out, and they come first", () => {
  for (const m of [...FOREIGN, ...ENGLISH]) {
    const q = vectorOf(m), t = turned(q, 0.4), close = enCues.filter(c => dot(q, vectorOf(c)) >= 0.4);
    assert.ok(Math.abs(Math.hypot(...t.vec) - 1) < 1e-9);
    assert.deepEqual(close.filter(c => dot(t.vec, vectorOf(c)) < t.floor), [], m);
  }
  const gap = (q: number[]) => Math.min(...enCues.slice(0, 1).map(c => dot(q, vectorOf(c)))) - Math.max(...esCues.map(c => dot(q, vectorOf(c))));
  assert.ok(gap(turned(at, 0.4).vec) > gap(at) + 0.1);
});

test("a cue spelled another way is no cue word for word under that lower floor", () => {
  const r = row("a", 0.3, { exact: true, cue_text: "papá", activation: 1 - 0.5 * 0.7 });
  assert.deepEqual([asTyped("papá", r).exact, asTyped("papa", r).exact], [true, false]);
  assert.ok(Math.abs(asTyped("papa", r).activation - 0.3) < 1e-9);
});

test("a shared word: a telling one, with or without accents, a typed n for a saved ñ and never the reverse", () => {
  const cases: [message: string, cue: string, want: boolean][] = [
    ["¿ya está mi vestido?", "vestido azul", true],
    ["¿por qué el cielo es azul?", "vestido azul", true],
    ["¿cuál es la capital de Mongolia?", "vestido azul", false],
    ["quiero ir al jardin", "jardín botánico", true],
    ["quiero ir al jardín", "jardin botanico", true],
    ["la contrasena del correo", "contraseña", true],
    ["este año no", "molestia en el ano", false],
    ["para el que lo tiene", "el que lo tiene", false],
    ["with the avec und", "avec le the", false],
    ["¿y el PR 9?", "PR 9 merged", true],
    ["¿y el PR 9?", "PR 31 merged", false],
    ["¿y el PR 31?", "PR 3 merged", false],
    ["el filtro qx20", "QX-20", true],
    ["¿a las 3?", "Tuesday at 3", false],
    ["合鍵を誰に渡したっけ", "合鍵", true],
    ["ガス給湯器のエラーが消えない", "ガス給湯器", true],
    ["カスが出た", "ガス", false],
    ["今日はいい天気", "合鍵", false],
    ["¿qué hay de nuevo?", "", false],
  ];
  for (const [message, cue, want] of cases) assert.equal(sharesWord(message, [cue]), want, `${message} / ${cue}`);
  assert.equal(sharesWord("¿ya está mi vestido?", ["la costurera", "vestido azul"]), true);
  assert.equal(sharesWord("¿ya está mi vestido?", []), false);
});
