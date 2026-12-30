import { test } from "node:test";
import assert from "node:assert/strict";
import { ARMS, ARM_NAMES, HELD_OUT, NEW_PAIRS, OFF_TOPIC, SETS, WORD_ASKS, type Pair, type Two } from "../../scripts/bilingual-cases.js";
import { buildArms, byMeaning, tables } from "../../scripts/eval/bilingual.js";
import { CONCEPTS, bare } from "../../scripts/accent-cases.js";
import { cueProblem, normalizeText } from "../../src/text.js";

// The cases of scripts/eval/bilingual.ts are a fair comparison: the same number
// of cues in every arm, and no cue that repeats a word of the message it is
// scored on.

const PAIRS = Object.values(SETS).flat();
/** The words of a text that carry meaning, cut to four letters so that
 *  "suitcases" and "suitcase" count as the same. */
const stems = (s: string) => new Set(normalizeText(bare(s)).split(" ").filter(w => w.length > 2 && cueProblem(w) === null).map(w => w.slice(0, 4)));
const echo = (cue: string, ask: string) => { const a = stems(ask); return [...stems(cue)].filter(w => a.has(w)); };
const echoes = (pairs: Pair[], cues: (p: Pair, l: Two) => string[]) =>
  pairs.flatMap(p => (["en", "es"] as const).flatMap(l => cues(p, l).flatMap(c => (["en", "es"] as const).flatMap(a => echo(c, p[a].ask).map(w => `${p.id}: "${c}" repeats ${w}`)))));

test("no new cue repeats a word of its message, in either language", () => {
  assert.deepEqual(echoes(SETS.new, (p, l) => p[l].cues), []);
  assert.deepEqual(echoes(SETS.pr111, (p, l) => p[l].cues.slice(2)), []);
  // The check itself sees one.
  assert.deepEqual(echo("orange peels", "can I throw the orange peels in there?"), ["oran", "peel"]);
});

test("the two cues each concept had before are unchanged, and the ones that repeat a word are known", () => {
  for (const c of CONCEPTS) for (const l of ["en", "es"] as const) {
    const p = SETS.pr111.find(x => x.id === c.id)!;
    assert.deepEqual(p[l].cues.slice(0, 2), c[l].cues);
    assert.deepEqual([p[l].ask, p[l].summary], [c[l].ask, c[l].summary]);
  }
  assert.deepEqual(echoes(SETS.pr111, (p, l) => p[l].cues.slice(0, 2)), ['passport: "documentos de viaje" repeats viaj', 'aquarium: "la pecera" repeats pece']);
});

test("every cue is one the server takes, and none is the summary or repeats another", () => {
  assert.equal(NEW_PAIRS.length, 20);
  assert.equal(new Set(PAIRS.map(p => p.id)).size, 40);
  for (const p of PAIRS) for (const l of ["en", "es"] as const) {
    const all = [...p.en.cues, ...p.es.cues].map(normalizeText);
    for (const c of p[l].cues) { assert.equal(cueProblem(c), null, c); assert.notEqual(normalizeText(c), normalizeText(p[l].summary)); }
    assert.equal(new Set(p[l].cues.map(normalizeText)).size, 4, p.id);
    // What makes an arm bilingual has to differ between the languages.
    assert.equal(new Set([...p.en.cues.slice(0, 2), ...p.es.cues.slice(0, 2)].map(normalizeText)).size + (p.id === "printer" ? 1 : 0), 4, `${p.id}: ${all}`);
  }
});

test("every arm but the first gives four cues, all from the right language", () => {
  const own = ["o1", "o2", "o3", "o4"], other = ["x1", "x2", "x3", "x4"];
  assert.deepEqual(Object.fromEntries(ARM_NAMES.map(a => [a, ARMS[a](own, other)])), {
    two: ["o1", "o2"], "same 4": ["o1", "o2", "o3", "o4"], "3+1": ["o1", "o2", "o3", "x1"], "2+2": ["o1", "o2", "x1", "x2"],
  });
  assert.deepEqual([OFF_TOPIC.en.length, OFF_TOPIC.es.length], [15, 15]);
});

test("the arms ask the same messages of the same memories, and only the cues differ", () => {
  const { brains, cases } = buildArms();
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  // 4 arms x (40 pairs x 2 memories x 2 asks + 20 Spanglish x 2 + 4 accounts x 30 off topic)
  assert.equal(cases.length, 4 * (160 + 40 + 120));
  const shape = (arm: string) => cases.filter(c => c.brain.startsWith(`${arm}|`)).map(c => [c.id.slice(arm.length), c.message, c.want]);
  for (const arm of ARM_NAMES) {
    assert.deepEqual(shape(arm), shape("two"), arm);
    for (const s of ["pr111|en", "pr111|es", "new|en", "new|es"]) {
      const mine = brains[`${arm}|${s}`], two = brains[`two|${s}`];
      assert.deepEqual(mine.map(m => [m.id, m.summary]), two.map(m => [m.id, m.summary]));
      for (const m of mine.slice(0, 20)) assert.equal(m.cues.length, arm === "two" ? 2 : 4);
      assert.deepEqual(mine.slice(20), two.slice(20));
    }
  }
});

test("the tables count what they say: a made-up model that hears one language at a time", async () => {
  // Every text is a point of its own topic and language. The same topic is 0.8
  // alike within a language and 0.3 across, so only a cue in the language of
  // the message can reach the floor. What must come out is then known exactly.
  const { cases, brains } = buildArms();
  const at = new Map<string, [string, Two]>();
  for (const x of PAIRS) for (const l of ["en", "es"] as const) for (const t of [x[l].summary, x[l].ask, ...x[l].cues]) at.set(t, [x.id, l]);
  at.delete("KX-41"); // the one cue that is the same in both languages
  const topics = [...new Set(PAIRS.map(x => x.id))];
  const embedder = { name: "made-up", dims: 1, embedMany: async (texts: string[]) => texts.map(t => {
    const v = new Array(topics.length * 3 + 1).fill(0), here = at.get(t);
    if (!here) { v[v.length - 1] = 1; return v; }
    const k = topics.indexOf(here[0]) * 3;
    v[k] = Math.sqrt(0.3); v[k + (here[1] === "en" ? 1 : 2)] = Math.sqrt(0.7);
    return v;
  }) };
  const out = await byMeaning(embedder as never, 0.4, 2);
  const line = (from: number, start: string) => out.slice(from).find(l => l.startsWith(start))!.slice(start.length).trim().split(/\s{2,}/);
  const sweep = out.indexOf("== both sets: sweep hit@2");
  assert.deepEqual(line(sweep, "English asks, English memory"), ["40/40 100%", "40/40 100%", "40/40 100%", "40/40 100%"]);
  assert.deepEqual(line(sweep, "English asks, Spanish memory"), ["0/40 0%", "0/40 0%", "40/40 100%", "40/40 100%"]);
  assert.deepEqual(line(sweep, "Spanish asks, English memory"), ["0/40 0%", "0/40 0%", "40/40 100%", "40/40 100%"]);
  assert.ok(out.includes("3+1  English asks, Spanish memory: +40 -0 of 40"));
  assert.ok(out.includes("2+2  Spanish asks, Spanish memory: +0 -0 of 40"));
  assert.ok(cases.length && Object.keys(brains).length === 16);
});

test("tables: third place is no sweep hit, and a lost message shows as lost", () => {
  const row = (arm: string, sweep: number | null, id = "x", group = "English asks, English memory", woke = sweep ?? 0) => ({ id: `${arm}|new|en|${group}|${id}`, section: "", group, woke, sweep, recall: 1, sweepScore: null, recallScore: null, never: null, sweepSim: null, neverSim: null });
  const out = tables({ embedder: "hash", matcher: "m", rows: [row("two", 2), row("same 4", 1), row("3+1", 3), row("2+2", null),
    ...["two", "same 4", "3+1", "2+2"].map(a => row(a, null, "missed by all")),
    row("same 4", null, "1", "Spanish asks, English memory, off topic"), row("2+2", null, "1", "Spanish asks, English memory, off topic", 2)] });
  const k = out.indexOf("== both sets: sweep hit@2");
  assert.match(out[k + 2], /1\/2 50%\s+1\/2 50%\s+0\/2 0%\s+0\/2 0%$/);
  assert.ok(out.includes("3+1  English asks, English memory: +0 -1 of 2"));
  const under = (title: string, start: string) => { const i = out.findIndex(l => l.startsWith(`== ${title}`)); return out.slice(i).find(l => l.startsWith(start))!.slice(start.length).trim().split(/\s{2,}/); };
  assert.deepEqual(under("both sets: wrong memories woken per message", "English asks, English memory"), ["0.50", "0.00", "1.00", "0.00"]);
  assert.deepEqual(under("both sets: off-topic messages", "Spanish message, English memory"), ["0/0 NaN%", "0/1 0%", "0/0 NaN%", "1/1 100%"]);
});

test("the held-out messages are new, and some share a word with a cue by chance", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(HELD_OUT).map(([k, l]) => [k, l.length])), { en: 30, es: 30, sg: 10, other: 15 });
  const all = Object.values(HELD_OUT).flat(), seen = new Set([...OFF_TOPIC.en, ...OFF_TOPIC.es, ...PAIRS.flatMap(x => [x.en.ask, x.es.ask])]);
  assert.equal(new Set(all).size, 85);
  assert.deepEqual(all.filter(m => seen.has(m)), []);
  // "¿por qué el cielo es azul?" and "vestido azul": a guard that asks for a
  // shared word has to be tried on messages that share one for no reason.
  const words = (t: string) => normalizeText(bare(t)).split(" ").filter(w => cueProblem(w) === null);
  const cues = new Set(PAIRS.flatMap(x => [...x.en.cues, ...x.es.cues]).flatMap(words));
  const shared = (list: string[]) => [...new Set(list.flatMap(words).filter(w => cues.has(w)))].sort();
  assert.deepEqual(Object.fromEntries(Object.entries(HELD_OUT).map(([k, l]) => [k, shared(l)])), {
    en: ["blue", "chapel", "rules", "table", "three"], es: ["azul", "capilla", "huevo", "reglas", "tres"], sg: ["tres"], other: ["azul", "tres"],
  });
});

test("the word messages share a word with the first cue, and two hold a whole cue", () => {
  assert.deepEqual(Object.keys(WORD_ASKS), NEW_PAIRS.map(x => x.id));
  const whole: string[] = [];
  for (const x of NEW_PAIRS) for (const l of ["en", "es"] as const) {
    const ask = WORD_ASKS[x.id][l];
    assert.ok(echo(x[l].cues[0], ask).length, `${x.id} ${l}`);
    if (x[l].cues.some(c => ` ${normalizeText(ask)} `.includes(` ${normalizeText(c)} `))) whole.push(`${x.id} ${l}`);
  }
  assert.deepEqual(whole, ["haircut en", "compost es"]);
});
