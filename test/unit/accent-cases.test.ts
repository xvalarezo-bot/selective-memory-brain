import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCENTED, ACCENT_TWINS, CONCEPTS, ENYE_TWINS, JAPANESE, LANGS, QUIET, WITH_ENYE, bare } from "../../scripts/accent-cases.js";
import { build } from "../../scripts/eval/accents.js";
import { cueProblem, normalizeText } from "../../src/text.js";

// The cases of scripts/eval/accents.ts say what they claim to say, so a number
// from it means what its line says.

const holds = (message: string, cue: string) => ` ${normalizeText(message)} `.includes(` ${normalizeText(cue)} `);

test("bare() is what a keyboard without accents types, and leaves other scripts alone", () => {
  assert.equal(bare("¿Mañana, papá? Crème brûlée, pingüino, Ñandú"), "¿Manana, papa? Creme brulee, pinguino, Nandu");
  assert.equal(bare("パパが橋で箸を"), "パパが橋で箸を");
});

test("cue cases: the cue is word for word in the message as saved, is lost typed bare, and isn't in the summary", () => {
  for (const [list, enye] of [[ACCENTED, false], [WITH_ENYE, true]] as const) for (const e of list) {
    assert.ok(holds(e.message, e.cue), e.cue);
    assert.ok(!holds(bare(e.message), e.cue), e.cue);
    assert.ok(!holds(bare(e.summary), bare(e.cue)), e.cue);
    assert.equal(/ñ/i.test(e.cue), enye, e.cue);
    assert.equal(/[áéíóúüèùûãõëç]/i.test(e.cue), !enye, e.cue);
    assert.equal(cueProblem(e.cue), null);
  }
});

test("Japanese cue cases: the cue is inside the message, not in the summary, and bare() changes nothing", () => {
  for (const e of JAPANESE) {
    assert.ok(e.message.includes(e.cue) && !e.summary.includes(e.cue), e.cue);
    assert.equal(bare(e.message + e.cue), e.message + e.cue);
  }
});

test("look-alikes: the same letters once bare, each message holds its own word and not the other", () => {
  for (const [list, enye] of [[ACCENT_TWINS, false], [ENYE_TWINS, true]] as const) for (const { marked, plain } of list) {
    assert.equal(bare(marked.cue), plain.cue);
    assert.equal(/ñ/.test(marked.cue), enye, marked.cue);
    assert.ok(holds(marked.message, marked.cue) && !holds(marked.message, plain.cue), marked.cue);
    assert.ok(holds(plain.message, plain.cue) && !holds(plain.message, marked.cue), plain.cue);
    for (const c of [marked.cue, plain.cue]) assert.equal(cueProblem(c), null, c);
  }
});

test("every group is big enough that one case is worth 7 points at most, and ids don't repeat", () => {
  const { cases, brains } = build();
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  const groups = new Map<string, number>();
  for (const c of cases) groups.set(`${c.section}: ${c.group}`, (groups.get(`${c.section}: ${c.group}`) ?? 0) + 1);
  for (const [g, n] of groups) assert.ok(n >= 15, `${g} has ${n}`);
  for (const c of cases) for (const id of [c.want, c.never]) if (id) assert.ok(brains[c.brain].some(m => m.id === id), c.id);
  for (const l of LANGS) assert.equal(QUIET[l].length, 15);
  assert.equal(CONCEPTS.length, 20);
});
