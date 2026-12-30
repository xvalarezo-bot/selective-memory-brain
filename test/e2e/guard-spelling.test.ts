// PR 111's rule, through the guard on the built-in model: a memory with a cue
// spelled as typed comes before those with the same word in another spelling
// ("papa" before "papá"), whatever the guard takes from their scores. The
// vectors are made by hand, so that each cue is as close to the message, and
// as foreign to the model, as a case needs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { startServer, signUp, admin, type Harness, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { EMBEDDING_DIM, toPgVector } from "../../src/embeddings.js";
import { BYTES } from "../../src/foreign-direction.js";
import { seenAsForeign, sharesWord } from "../../src/meaning-guard.js";
import { normalizeText } from "../../src/text.js";

const psql = (q: string) => execFileSync("psql", [process.env.LOCAL_DB_URL!, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"], { input: q, encoding: "utf8", maxBuffer: 1 << 26 }).trim();
let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });
/** The matcher as it is, but without its limit of 50, for one session of psql:
 *  what it says of every memory. */
const EVERY = `do $do$ declare d text := pg_get_functiondef('public.brain_match_cues'::regproc); begin
  assert position('least(p_limit, 50)' in d) > 0;
  execute replace(replace(d, 'public.brain_match_cues(', 'pg_temp.match_every('), 'least(p_limit, 50)', 'p_limit'); end $do$;`;

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
const unit = (v: number[]) => { const n = Math.hypot(...v); return v.map(x => x / n); };
/** Towards the texts in other languages, and a message at right angles to it. */
const FOREIGN = unit([...new Int8Array(new Uint8Array(Buffer.from(BYTES, "base64")).buffer)].slice(0, EMBEDDING_DIM));
const Q = unit(FOREIGN.map((x, i) => (i === 0 ? 1 : 0) - FOREIGN[0] * x));
let saved = 0, seed = Number(process.env.SEED ?? 1);
const random = () => { // mulberry32
  let t = (seed = (seed + 0x6d2b79f5) | 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(l: T[]) => l[Math.floor(random() * l.length)];
/** How close each cue was made to the message, by memory. */
const made = new Map<string, Cue[]>();
/** A cue that close to the message, on the foreign side of the model or not. */
function vector(sim: number, foreign: boolean): number[] {
  const own = unit(Array.from({ length: EMBEDDING_DIM }, () => random() - 0.5)), flat = unit(own.map((x, i) => x - dot(own, FOREIGN) * FOREIGN[i] - dot(own, Q) * Q[i])), side = foreign ? 0.6 : -0.3;
  const v = Q.map((x, i) => sim * x + Math.sqrt(1 - sim * sim) * (side * FOREIGN[i] + Math.sqrt(1 - side * side) * flat[i]));
  assert.equal(seenAsForeign(v), foreign);
  return v;
}
interface Cue { text: string; sim: number; foreign: boolean }
const f = (text: string, sim: number): Cue => ({ text, sim, foreign: true }), e = (text: string, sim: number): Cue => ({ text, sim, foreign: false });
async function remember(u: User, items: { cues: Cue[]; more?: object }[]): Promise<string[]> {
  const { data, error } = await admin().from("memories").insert(items.map(i => { const s = `Record ${++saved}`; return { owner_id: u.id, actor: "test", summary: s, summary_norm: normalizeText(s), ...STRONG, ...i.more }; })).select("id");
  assert.equal(error, null, error?.message);
  const { error: err } = await admin().from("memory_cues").insert(items.flatMap((i, k) => i.cues.map(c => ({ memory_id: data![k].id, owner_id: u.id, kind: "semantic", cue_text: c.text, cue_norm: normalizeText(c.text), embedding: toPgVector(vector(c.sim, c.foreign)) }))));
  assert.equal(err, null, err?.message);
  data!.forEach((r, k) => made.set(r.id, items[k].cues));
  return data!.map(r => r.id as string);
}
/** What a sweep shows is true: the cue is that memory's, as close to the message
 *  as it says, and nothing under the floor is shown by meaning. */
function honest(hits: Hit[], why: string): void {
  for (const x of hits) {
    const c = made.get(x.id)!.filter(c => c.text === x.matched_cue);
    assert.ok(c.some(c => Math.abs(c.sim - x.similarity!) < 6e-4), `${why}: "${x.matched_cue}" said ${x.similarity}, is ${c.map(c => c.sim)}`);
    assert.ok(x.match === "exact" || x.similarity! >= 0.4, `${why}: "${x.matched_cue}" at ${x.similarity}`);
  }
}
type Hit = Awaited<ReturnType<Brain["sweep"]>>["hits"][number];
/** The same memories swept as on main: without the guard. */
const plain = (u: User) => new Brain(admin(), u.id, { name: "by hand", embedMany: async t => t.map(() => Q) }, OPTIONS);
const OPTIONS = { semanticThreshold: 0.4, sweepLimit: 5, maxMemories: 0 };
const dry = async (b: Brain, message: string) => (await b.sweep(message, null, new Date(), { dryRun: true })).hits;
/** Whether what woke this memory counts: a cue in English, one with a word of the message, or one said word for word. */
const counts = (message: string, x: Hit) => x.match === "exact" || made.get(x.id)!.some(c => c.text === x.matched_cue && (!c.foreign || sharesWord(message, [c.text])));
/** Everything main shows on a cue that counts is still shown, or its place went to matches ranked above it. */
async function keeps(u: User, message: string, why: string): Promise<Hit[]> {
  const [now, main] = [await dry(app(u), message), await dry(plain(u), message)];
  honest(now, why);
  const full = (x: Hit) => now.length === OPTIONS.sweepLimit && now.every(y => y.score >= x.score && counts(message, y));
  assert.deepEqual(main.filter(x => counts(message, x) && !now.some(y => y.id === x.id) && !full(x)).map(x => x.matched_cue), [], `${why}: lost`);
  return now;
}
const app = (u: User, sweepLimit = 5) => new Brain(admin(), u.id, { name: "by hand", foreign: seenAsForeign, embedMany: async t => t.map(() => Q) }, { semanticThreshold: 0.4, sweepLimit, maxMemories: 0 });
const WEAK = { strength: 0, salience: 0, created_at: "2020-01-01T00:00:00Z", last_fired_at: "2020-01-01T00:00:00Z" }, STRONG = { strength: 1, salience: 1, created_at: new Date().toISOString(), last_fired_at: new Date().toISOString() };
/** Memories about something else, with a foreign cue that close to the message. The matcher returns 50 at most. */
const crowd = (n: number, sim: number) => Array.from({ length: n }, (_, k) => ({ cues: [f(`nota suelta ${k}`, sim)] }));

const PAIRS: [typed: string, other: string, message: string][] = [
  ["papa", "papá", "papa"], ["papá", "papa", "papá"], ["papa", "papá", "la cena de papa es hoy"], ["cana", "caña", "cana"], ["caña", "cana", "caña"],
  ["ano", "año", "ano"], ["año", "ano", "año"], ["si", "sí", "si"], ["sí", "si", "sí"], ["la reunión anual de ventas", "la reunion anual de ventas", "cuándo es la reunión anual de ventas"],
  ["la reunion anual de ventas", "la reunión anual de ventas", "cuando es la reunion anual de ventas"], ["papa", "mi papá", "mi papa"], ["mi papa", "papá", "mi papa"],
];
// What else the two kinds of memory have, beside the cue in question.
const TYPED: [string, Cue[]][] = [["alone", []], ["with a closer foreign cue", [f("algo del campo", 0.9)]], ["with a closer English cue", [e("something else", 0.35)]], ["with both", [f("algo del campo", 0.95), e("something else", 0.3)]]];
const OTHER: [string, (sim: number) => Cue[]][] = [["on its own", () => []], ["with a close English cue", sim => [e("another matter", Math.max(0.45, sim))]], ["with a foreign and an English one", () => [f("otra cosa", 0.97), e("another matter", 0.6)]]];

test("the memory with the cue as typed is always there and first", async () => {
  const u = await signUp();
  for (const [typed, other, message] of PAIRS) for (const [t, more] of TYPED) for (const [o, beside] of OTHER) for (const [n, sim] of [[1, 0.95], [5, 0.95], [6, 0.5], [20, 0.95]] as const) {
    if (n !== 5 && o !== "with a close English cue") continue;
    const foreign = random() < 0.5, ids = await remember(u, [{ cues: [{ text: typed, sim: 0.1, foreign }, ...more], more: WEAK }, ...Array.from({ length: n }, () => ({ cues: [{ text: other, sim, foreign }, ...beside(sim)], more: STRONG }))]);
    const { hits } = await app(u).sweep(message, null, new Date(), { dryRun: true }), why = `"${message}": ${typed} ${t} against ${n} x ${other} ${o} at ${sim}`;
    assert.deepEqual([hits[0]?.id, hits[0]?.match], [ids[0], "exact"], why);
    honest(hits, why);
    // The others wake beside it on a cue that counts: English, or with a word of the message.
    assert.ok(hits.slice(1).every(x => ids.includes(x.id) && x.match === "semantic"), why);
    if (o !== "on its own") assert.equal(hits.length, Math.min(5, n + 1), why);
    await admin().from("memories").delete().in("id", ids);
  }
});

test("every memory with the cue as typed comes before every other spelling, the weakest too", async () => {
  const u = await signUp();
  const [best, last] = await remember(u, [{ cues: [f("papa", 0.95)], more: STRONG }, { cues: [f("papa", 0.1), f("algo del campo", 0.9)], more: WEAK }, ...Array.from({ length: 6 }, () => ({ cues: [f("papá", 0.8), e("another matter", 0.7)], more: STRONG }))]);
  assert.deepEqual((await dry(app(u), "papa")).slice(0, 2).map(x => x.id), [best, last]);
});

test("another spelling under the floor is no match, however many foreign cues are closer; one over it says how close it is", async () => {
  for (const n of [0, 49, 50, 51, 100]) for (const near of [0.82, 0.6]) {
    const u = await signUp(); if (n) await remember(u, crowd(n, near));
    for (const sim of [0.39, 0.38, 0.31]) {
      const [id] = await remember(u, [{ cues: [f("ano", 0.55), e("reunión", sim)] }]);
      assert.deepEqual(await dry(app(u), "año reunion"), [], `${sim} among ${n} at ${near}`);
      await admin().from("memories").delete().eq("id", id);
    }
    // Past the 50 matches read, a valid one can be missed. Main, which reads 15, misses it from there on.
    const [id] = await remember(u, [{ cues: [f("ano", 0.55), e("reunión", 0.45)] }]), hits = await keeps(u, "año reunion", `${n} at ${near}`), out = n >= 50 && near === 0.82;
    assert.deepEqual(hits.map(x => [x.id, x.match, x.matched_cue, x.similarity]), out ? [] : [[id, "exact", "reunión", 0.45]], `${n} at ${near}`);
    if (n >= 15 && near === 0.82) assert.equal((await dry(plain(u), "año reunion")).some(x => x.id === id), false);
  }
});

test("behind a crowd of closer foreign cues: all that main shows on a cue that counts, and no other spelling ahead of the one as typed", async () => {
  for (const n of [10, 14, 45, 60]) for (const [typed, other] of [["papa", "papá"], ["papá", "papa"], ["ano", "año"], ["año", "ano"]]) {
    const u = await signUp(), [id] = await remember(u, [{ cues: [f(typed, 0.1), f("algo del campo", 0.3)], more: WEAK }, ...Array.from({ length: 3 }, () => ({ cues: [f(other, 0.5), e("another matter", 0.45)] })), ...crowd(n, 0.75)]), hits = await keeps(u, typed, `${typed} behind ${n}`);
    if (n < 50) assert.equal(hits[0]?.id, id, `${typed} behind ${n}`); else assert.deepEqual(hits, []);
  }
});

test("when the typed one is seen or archived, the others wake as they do without the guard", async () => {
  for (const gone of ["seen", "archived"] as const) {
    const u = await signUp();
    const [typed, ...rest] = await remember(u, [{ cues: [f("papa", 0.1), f("algo del campo", 0.9)] }, ...Array.from({ length: 6 }, () => ({ cues: [f("papá", 0.3), e("another matter", 0.6)], more: STRONG }))]);
    const { data: s } = await admin().from("brain_sessions").insert({ owner_id: u.id, actor: "test" }).select("id").single();
    if (gone === "seen") await admin().from("session_recalls").insert({ session_id: s!.id, memory_id: typed, owner_id: u.id });
    else await admin().from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", typed);
    const { hits } = await app(u).sweep("papa", s!.id, new Date(), { dryRun: true });
    assert.equal(hits.length, 5, gone);
    assert.ok(hits.every(x => rest.includes(x.id) && x.match === "semantic" && x.similarity === 0.6), gone);
  }
});

test("no memory that the matcher keeps behind a typed cue gets ahead of it, in random accounts and messages", async () => {
  const WORDS = [["papa", "papá"], ["ano", "año"], ["cana", "caña"], ["reunion", "reunión"], ["pena", "peña"], ["jardin", "jardín"]], FRAMES = ["_", "_", "mi _", "la cena de _", "_ del lunes", "lista para _", "_ 4", "_ 7"], REST = ["weekly notes", "red bicycle", "algo del campo", "otra cosa", "the blue folder", "nada nuevo"];
  let pairs = 0;
  for (const size of [12, 45, 90, 140, 250]) {
    const u = await signUp(), cue = () => ({ text: random() < 0.55 ? pick(FRAMES).replace("_", pick(pick(WORDS))) : `${pick(REST)} ${Math.floor(random() * 99)}`, sim: random() < 0.5 ? 0.4 + random() * 0.55 : random() * 0.4, foreign: random() < 0.6 });
    const cues = Array.from({ length: size }, () => { const l = Array.from({ length: 1 + Math.floor(random() * 4) }, cue); return l.filter((c, i) => l.findIndex(x => x.text === c.text) === i); });
    const kind = cues.map(() => random() < 0.5), ids = await remember(u, cues.map((c, i) => ({ cues: c, more: kind[i] ? STRONG : WEAK }))), strong = new Set(ids.filter((_, i) => kind[i])), of = new Map(ids.map((id, k) => [id, cues[k].map(c => ` ${normalizeText(c.text)} `)]));
    for (let k = 0; k < 14; k++) {
      const message = `${pick(["", "oye", "what about"])} ${pick(FRAMES).replace("_", pick(pick(WORDS)))} ${random() < 0.4 ? pick(pick(WORDS)) : ""}`.trim(), said = ` ${normalizeText(message)} `;
      const by = new Map(psql(`${EVERY} select memory_id, activation from pg_temp.match_every('${u.id}', '${toPgVector(Q)}', '${normalizeText(message)}', 0.4, 1000, null, '${message}')`).split("\n").map(l => l.split("|")).map(([id, a]) => [id, Number(a)]));
      const { hits } = await app(u, 100).sweep(message, null, new Date(), { dryRun: true }), typed = [...by].filter(([id]) => of.get(id)!.some(c => said.includes(c)));
      // A score never rises, and one with a cue as typed keeps its own.
      for (const x of hits) {
        const own = by.get(x.id)! * (strong.has(x.id) ? 1 : 0.85) + (strong.has(x.id) ? 0.05 : 0), same = typed.some(([id]) => id === x.id);
        assert.ok(x.score < own + 1e-5 && (!same || x.score > own - 1e-5), `"${message}" in ${size}: [${of.get(x.id)}] ${own} became ${x.score}`);
      }
      // Every memory with a cue as typed is there if the matcher has it among its 50.
      const first = new Set([...by].slice(0, 50).map(([id]) => id));
      assert.deepEqual(typed.filter(([id]) => first.has(id) !== hits.some(x => x.id === id)).map(([id]) => of.get(id)), [], `"${message}" in ${size}`);
      honest(hits, `"${message}" in ${size}`);
      await keeps(u, message, `"${message}" in ${size}`);
      // Behind by brain_stay_behind's distance, which strength and importance can't make up for.
      hits.forEach((r, i) => { const own = by.get(r.id)!; for (const [t, ahead] of typed) if (own <= 0.85 * ahead - 0.06 - 0.01 * (1 - own) + 1e-9) {
        pairs++;
        assert.ok(first.has(t) && hits.findIndex(x => x.id === t) < i, `"${message}" in ${size}: [${of.get(t)}] and [${of.get(r.id)}] ahead of it`);
      } });
    }
  }
  assert.ok(pairs > 100, `${pairs} pairs compared`);
});
