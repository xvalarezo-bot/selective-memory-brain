import { test } from "node:test";
import assert from "node:assert/strict";
import { notEnglish, sharesWord } from "../../src/meaning-guard.js";
import { createEmbedder } from "../../src/embeddings.js";
import { HELD_OUT, OFF_TOPIC, SETS, WORD_ASKS } from "../../scripts/bilingual-cases.js";
import { ACCENTED, CONCEPTS, QUIET, WITH_ENYE, bare } from "../../scripts/accent-cases.js";
import { RECALL_CASES } from "../../scripts/recall-cases.js";
import { DREAM_CASES } from "../../scripts/dream-cases.js";

const wrong = (want: boolean, list: string[]) => list.filter(m => notEnglish(m) !== want);
const PAIRS = Object.values(SETS).flat();

test("every English message of the evals reads as English, so nothing changes for it", () => {
  assert.deepEqual(wrong(false, [...OFF_TOPIC.en, ...HELD_OUT.en, ...PAIRS.map(p => p.en.ask), ...CONCEPTS.map(c => c.en.summary), ...Object.values(WORD_ASKS).map(w => w.en),
    ...RECALL_CASES.flatMap(c => [...c.fires, ...c.quiet]), ...(Object.values(DREAM_CASES).flat(2) as string[])]), []);
});

test("messages in other languages don't, with accents or without; three short ones pass as English", () => {
  const es = [...OFF_TOPIC.es, ...HELD_OUT.es, ...PAIRS.map(p => p.es.ask), ...Object.values(WORD_ASKS).map(w => w.es), ...ACCENTED.slice(0, 19).map(e => e.message), ...WITH_ENYE.map(e => e.message)];
  assert.deepEqual(wrong(true, es), []);
  assert.deepEqual(wrong(true, es.map(m => bare(m).replace(/[¿¡]/g, ""))), ["si, dale"]);
  assert.deepEqual(wrong(true, [...QUIET.ja, ...HELD_OUT.other]), []);
  assert.deepEqual(wrong(true, [...QUIET.sg, ...CONCEPTS.map(c => c.sg.ask), ...HELD_OUT.sg]), ["gracias bro, that works", "ok pero en inglés please"]);
});

test("names, accents and shorthand inside English stay English", () => {
  assert.deepEqual(wrong(false, ["flights to Las Vegas", "Los Angeles weather", "El Paso hotels", "who is José García", "fix the café lights", "déjà vu again", "PR 9 status", "deploy failed",
    "no problem, go on", "die hard movies", "brain_sweep timeouts in prod", "", "42", "👍"]), []);
  assert.deepEqual(wrong(true, ["necesito los recibos", "donde deje las llaves", "clase de natación", "где мои ключи", "내 열쇠 어디 있어"]), []);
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

test("only the built-in model is marked as knowing English alone", () => {
  assert.equal(createEmbedder("local").englishOnly, true);
  assert.equal(createEmbedder("hash").englishOnly, undefined);
});
