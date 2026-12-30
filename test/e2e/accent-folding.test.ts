// Cues match with or without accents (20270127000000_accent_folding), in both
// matchers. Made-up memories with hand-made vectors, so each case controls how
// close in meaning every cue is, and what is left is the spelling.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { startServer, signUp, agreeToOpenAI, admin, type Harness, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { EMBEDDING_DIM, RECALL_DIM, createEmbedder, toPgVector } from "../../src/embeddings.js";
import { normalizeText } from "../../src/text.js";

const dbUrl = process.env.LOCAL_DB_URL!;
const psql = (q: string) => execFileSync("psql", [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"], { input: q, encoding: "utf8", maxBuffer: 1 << 26 }).trim();
const UP = readFileSync("supabase/migrations/20270127000000_accent_folding.sql", "utf8");
const DOWN = readFileSync("supabase/rollback/20270127000000_accent_folding_down.sql", "utf8");
const applyUp = () => psql(`begin;\n${UP}\ncommit;`);
const ACCENT = `'[\\u00C0-\\u024F\\u1E00-\\u1EFF\\u0300-\\u036F]'`;

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

let axis = 1;
/** Unit vectors whose similarity to the query (axis 0) is `s`, for both spaces. */
function near(s: number) {
  const k = axis++, make = (dim: number) => { const v = new Array(dim).fill(0); v[0] = s; v[k % (dim - 1) + 1] = Math.sqrt(1 - s * s); return toPgVector(v); };
  return { embedding: make(EMBEDDING_DIM), embedding_large: make(RECALL_DIM) };
}
const query = (dim: number) => `[1${",0".repeat(dim - 1)}]`;

/** `more` goes on the memory itself: its strength, salience and dates. */
interface Item { cue: string; sim?: number; cues?: string[]; more?: object }
async function remember(u: User, items: Item[]): Promise<string[]> {
  const tag = axis;
  const { data, error } = await admin().from("memories").insert(items.map((i, k) => ({ owner_id: u.id, actor: "test", summary: `Record ${tag} ${k}`, summary_norm: `record ${tag} ${k}`, ...i.more }))).select("id");
  assert.equal(error, null, error?.message);
  const ids = data!.map(r => r.id as string);
  const { error: e } = await admin().from("memory_cues").insert(items.flatMap((i, k) => [i.cue, ...(i.cues ?? [])].map((c, n) => ({
    memory_id: ids[k], owner_id: u.id, kind: "semantic", cue_text: c, cue_norm: normalizeText(c), ...near((i.sim ?? 0.1) * (1 - 0.1 * n)) }))));
  assert.equal(e, null, e?.message);
  return ids;
}
type Row = { memory_id: string; cue_text: string; exact: boolean; similarity: number; best_similarity: number; lexical: number; activation: number };
const MATCHERS = { base: ["brain_match_cues", EMBEDDING_DIM], larger: ["brain_match_cues_large", RECALL_DIM] } as const;
type Matcher = keyof typeof MATCHERS;
async function match(which: Matcher, u: User, message: string, more: object = {}): Promise<Row[]> {
  const [fn, dim] = MATCHERS[which];
  const { data, error } = await admin().rpc(fn, { p_owner: u.id, p_embedding: query(dim), p_message_norm: normalizeText(message), p_threshold: 0.4, p_limit: 50, p_message: message, ...more });
  assert.equal(error, null, error?.message);
  return data as Row[];
}
const both = async (name: string, run: (which: Matcher) => Promise<void>) => { for (const w of Object.keys(MATCHERS) as Matcher[]) await test(`${name} (${w} matcher)`, () => run(w)); };
const filler = (n = 20): Item[] => Array.from({ length: n }, (_, i) => ({ cue: `weekly notes about errands batch ${i}` }));

const SPELLINGS: [cue: string, message: string, wakes: boolean, why: string][] = [
  ["reunión", "a qué hora es la reunión", true, "as saved"],
  ["reunión", "a que hora es la reunion", true, "accent left out"],
  ["reunion", "a qué hora es la reunión", true, "saved without, typed with"],
  ["REUNIÓN", "la reunion", true, "capitals"],
  ["reunión", "la reunio\u0301n y la reunion", true, "an accent typed as a separate mark"],
  ["la próxima semana en Mérida", "voy la proxima semana en Merida", true, "a phrase"],
  ["pingüino", "un pinguino", true, "ü"],
  ["crème brûlée", "creme brulee tonight", true, "French"],
  ["São Tomé", "back from Sao Tome", true, "Portuguese"],
  ["phở bò", "a bowl of pho bo", true, "two marks on one letter"],
  ["reunión", "las reuniones", false, "another word"],
  ["cumpleaños", "el cumpleanos de Ana", true, "n typed for ñ"],
  ["CUMPLEAÑOS", "el cumpleanos de Ana", true, "n typed for Ñ"],
  ["mañana reunión", "manana reunion", true, "ñ and accent, neither typed"],
  ["mañana reunión", "mañana reunion", true, "ñ typed, accent not"],
  ["mañana reunión", "manana reunión", true, "accent typed, ñ not"],
  ["año", "cumple un año", true, "ñ as saved"],
  ["ano", "cumple un año", false, "a typed ñ is never an n"],
  ["cumpleanos", "el cumpleaños de Ana", false, "nor for a cue saved without it"],
  ["ano", "dolor en el ano", true, "n as saved"],
  ["かき", "かぎ を なくした", false, "が is not か"],
  ["はは", "ぱぱ です", false, "ぱ is not は"],
  ["ハハ", "パパ です", false, "nor in katakana"],
  ["パパ", "パパ です", true, "Japanese as saved, between spaces"],
  ["パパ", "パパです", false, "Japanese inside a sentence has no spaces, so it doesn't match: as before"],
  ["и", "й", false, "Cyrillic letters stay apart"],
  ["άλφα", "αλφα", false, "Greek stays as it is"],
  ["łódź", "lodz", false, "ł is a letter of its own, not an l with a mark"],
  ["łódź", "łodz", true, "but its neighbours lose theirs"],
  ["smørrebrød", "smorrebrod", false, "ø too"],
  ["straße", "strasse", false, "and ß"],
];
await both("which spellings wake a cue, kept or not kept", async which => {
  const u = await signUp();
  for (const [cue, message, wakes, why] of SPELLINGS) {
    // Two memories, one over the floor by its own meaning and one under it.
    // Under it, only the cue spelled as typed counts, as before.
    const [over, under] = await remember(u, [{ cue, sim: 0.5 }, { cue, sim: 0.39 }]);
    const woke = async () => Object.fromEntries((await match(which, u, message)).map(r => [r.memory_id, r.exact]));
    const asTyped = ` ${normalizeText(message)} `.includes(` ${normalizeText(cue)} `);
    const want = { [over]: wakes, ...(asTyped ? { [under]: true } : {}) };
    assert.deepEqual(await woke(), want, `${why}: "${cue}" on "${message}"`);
    // As a cue saved before the migration, or loaded by a restore, has it.
    psql(`begin; set local session_replication_role = replica; update public.memory_cues set cue_fold = null where owner_id = '${u.id}'; commit;`);
    assert.deepEqual(await woke(), want, `${why}, nothing kept: "${cue}" on "${message}"`);
    await admin().from("memories").delete().in("id", [over, under]);
  }
});

const sem = (r: Row) => 1 - (1 - Math.max(0, r.best_similarity)) * (1 - 0.5 * r.lexical);
const withBonus = (r: Row, cover: number) => 1 - (1 - (0.25 + 0.25 * cover)) * (1 - sem(r));
// The larger space keeps half-precision vectors, so 0.6 comes back as 0.6002.
const close = (a: number, b: number, why: string) => assert.ok(Math.abs(a - b) < 1e-3, `${why}: ${a}, expected ${b}`);

await both("a folded match over the floor earns the whole exact bonus when nobody's cue is spelled as typed", async which => {
  for (const [cue, as, other] of [["reunión anual", "la reunión anual", "la reunion anual"], ["reunion anual", "la reunion anual", "la reunión anual"], ["mañana libre", "la mañana libre", "la manana libre"]]) {
    const u = await signUp();
    const [id] = await remember(u, [{ cue, sim: 0.5 }, ...filler()]);
    const typed = (await match(which, u, as)).find(r => r.memory_id === id)!;
    const bare = (await match(which, u, other)).find(r => r.memory_id === id)!;
    close(typed.activation, withBonus(typed, 2 / 3), cue);
    assert.ok(typed.lexical > 0);
    close(bare.lexical, typed.lexical, `${other}: the rare words count the same`);
    close(bare.activation, typed.activation, `${other}: and so does the match`);
  }
});

await both("the spelling as typed comes first: the look-alike wakes but gains nothing", async which => {
  for (const [typed, other, message] of [["papá", "papa", "mi papá llega hoy"], ["papa", "papá", "la papa está cara"], ["cana", "caña", "me salió una cana"]]) {
    const u = await signUp();
    // The look-alike is even closer in meaning, so any bonus of its own would put it first.
    const [right, wrong] = await remember(u, [{ cue: typed, sim: 0.5 }, { cue: other, sim: 0.6 }, ...filler()]);
    const rows = await match(which, u, message);
    assert.deepEqual(rows.map(r => r.memory_id), [right, wrong], message);
    close(rows[0].activation, withBonus(rows[0], 1 / normalizeText(message).split(" ").length), "bonus for the word as typed");
    assert.equal(rows[1].lexical, 0, "the look-alike's word was not the one typed");
    assert.equal(rows[1].exact, false, "and is no match: it is here on its meaning");
    assert.ok(rows[1].activation <= 0.85 * rows[0].activation - 0.05, "far enough behind for any strength and salience");
  }
});

await both("an archived memory's spelling, or another account's, takes nothing from anyone", async which => {
  const [u, someone] = [await signUp(), await signUp()];
  const [id, gone] = await remember(u, [{ cue: "papá", sim: 0.5 }, { cue: "papa", sim: 0.5 }]);
  await remember(someone, [{ cue: "papa", sim: 0.5 }]);
  await admin().from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", gone);
  const rows = await match(which, u, "mi papa llega hoy");
  assert.deepEqual(rows.map(r => r.memory_id), [id]);
  close(rows[0].activation, withBonus(rows[0], 1 / 4), "full bonus");
});

await both("rare words and identifiers follow the same rule", async which => {
  const u = await signUp();
  const [four, three] = await remember(u, [{ cue: "acta de la sesión 4", sim: 0.5 }, { cue: "notas de la sesión 3", sim: 0.5 }, ...filler()]);
  for (const message of ["qué pasó en la sesión 4", "que paso en la sesion 4"]) {
    const rows = await match(which, u, message);
    assert.deepEqual(rows.map(r => r.memory_id), [four, three], message);
    close(rows[1].activation, sem(rows[1]) * 0.8, `${message}: session 3 is not session 4`);
  }
});

await both("a word typed both ways counts as the spelling someone has saved", async which => {
  // papà is no more like the papa typed here than pepe is.
  const lexical = await Promise.all(["papà", "pepe"].map(async third => {
    const u = await signUp();
    const [id] = await remember(u, [{ cue: "cena con papa", sim: 0.5 }, { cue: `cena con ${third}`, sim: 0.5 }, ...filler()]);
    return (await match(which, u, "papa o papá")).find(r => r.memory_id === id)!.lexical;
  }));
  assert.ok(lexical[0] > 0 && lexical[0] === lexical[1], String(lexical));
});

await both("a memory this chat has seen stays out, however its cue is spelled", async which => {
  const u = await signUp();
  const [id] = await remember(u, [{ cue: "reunión", sim: 0.5 }]);
  const { data: s } = await admin().from("brain_sessions").insert({ owner_id: u.id, actor: "test" }).select("id").single();
  assert.equal((await match(which, u, "la reunion", { p_session: s!.id })).length, 1);
  await admin().from("session_recalls").insert({ session_id: s!.id, memory_id: id, owner_id: u.id });
  assert.equal((await match(which, u, "la reunion", { p_session: s!.id })).length, 0);
});

// What an app gets, through the real sweep and search: the server ranks a sweep
// again, by strength and salience, and cuts it at five. Each message has one
// memory with the cue as typed, far in meaning, weak, old and unimportant, and
// 1 to 20 with the cue in another spelling, strong, new and important.
class AtQuery { constructor(readonly dims: number) {} readonly name = "at-query"; embedMany = async (t: string[]) => t.map(() => [1, ...new Array(this.dims - 1).fill(0)]); }
const app = (which: Matcher, u: User) => new Brain(admin(), u.id, new AtQuery(EMBEDDING_DIM), { semanticThreshold: 0.4, sweepLimit: 5,
  ...(which === "larger" ? { recall: { embedder: new AtQuery(RECALL_DIM), floor: 0.4, top: 2, startsAt: 0 } } : {}) } as ConstructorParameters<typeof Brain>[3]);
const WEAK = { strength: 0, salience: 0, created_at: "2020-01-01T00:00:00Z", last_fired_at: "2020-01-01T00:00:00Z" }, STRONG = { strength: 1, salience: 1, created_at: new Date().toISOString(), last_fired_at: new Date().toISOString() };
const PAIRS: [typed: string, other: string, message: string][] = [
  ["papa", "papá", "papa"], ["papá", "papa", "papá"], ["papa", "papá", "la cena de papa es hoy"],
  ["ano", "año", "ano"], ["año", "ano", "año"], ["si", "sí", "si"], ["sí", "si", "sí"],
  ["la reunión anual de ventas", "la reunion anual de ventas", "cuándo es la reunión anual de ventas"],
  ["la reunion anual de ventas", "la reunión anual de ventas", "cuando es la reunion anual de ventas"],
  ["papa", "mi papá", "mi papa"], ["mi papa", "papá", "mi papa"],
];
const COPIES = [1, 2, 5, 20], FAR = 0.1, UNDER = 0.39, OVER = 0.95;
/** How many of `n` memories close in meaning a lane lets in beside a typed match. */
const room = (which: Matcher, lane: "sweep" | "recall", n: number, sim: number, taken: number) => lane === "recall"
  ? (sim >= 0.25 ? Math.min(n, 10 - taken) : 0) : sim < 0.4 ? 0 : which === "larger" ? Math.min(n, 2) : Math.min(n, 5 - taken);
await both("the memory with the cue as typed is always there and first, however many others there are", async which => {
  const u = await signUp(); await agreeToOpenAI(u.id);
  for (const [typed, other, message] of PAIRS) for (const n of COPIES) for (const sim of [FAR, UNDER, OVER]) {
    const [right, ...rest] = await remember(u, [{ cue: typed, sim: FAR, more: WEAK }, ...Array.from({ length: n }, () => ({ cue: other, sim, more: STRONG }))]);
    for (const kept of [true, false]) {
      if (!kept) psql(`begin; set local session_replication_role = replica; update public.memory_cues set cue_fold = null where owner_id = '${u.id}'; commit;`);
      const got = { sweep: (await app(which, u).sweep(message, null, new Date(), { dryRun: true })).hits, recall: await app(which, u).search(message) };
      for (const lane of ["sweep", "recall"] as const) {
        const why = `${lane} "${message}": ${typed} against ${n} x ${other} at ${sim}, ${kept ? "kept" : "nothing kept"}`;
        assert.equal(got[lane][0]?.id, right, `${why}: first`);
        assert.equal(got[lane][0].match, "exact", why);
        assert.equal(got[lane].length, 1 + room(which, lane, n, sim, 1), `${why}: how many`);
        assert.ok(got[lane].slice(1).every(x => rest.includes(x.id) && x.match === "semantic"), `${why}: the others are here on meaning`);
      }
    }
    await admin().from("memories").delete().eq("owner_id", u.id);
  }
});

await both("every memory with the cue as typed comes before every other spelling, the weakest too", async which => {
  const u = await signUp(); await agreeToOpenAI(u.id);
  const [best, last] = await remember(u, [{ cue: "papa", sim: OVER, more: STRONG }, { cue: "papa", sim: FAR, more: WEAK }, ...Array.from({ length: 6 }, () => ({ cue: "papá", sim: 0.8, more: STRONG }))]);
  for (const hits of [(await app(which, u).sweep("papa", null, new Date(), { dryRun: true })).hits, await app(which, u).search("papa")])
    assert.deepEqual(hits.slice(0, 2).map(x => x.id), [best, last]);
});

await both("when the typed one is out of reach, the others still need the floor", async which => {
  for (const gone of ["seen in this chat", "archived", "another account's"] as const) for (const n of COPIES) for (const sim of [FAR, UNDER, OVER]) {
    const [u, someone] = [await signUp(), await signUp()]; await agreeToOpenAI(u.id);
    const [typed] = await remember(gone === "another account's" ? someone : u, [{ cue: "papa", sim: OVER, more: STRONG }]);
    await remember(u, Array.from({ length: n }, () => ({ cue: "papá", sim })));
    if (gone === "archived") await admin().from("memories").update({ status: "archived", archive_reason: "RETIRED", archived_at: new Date().toISOString() }).eq("id", typed);
    const { data: s } = await admin().from("brain_sessions").insert({ owner_id: u.id, actor: "test" }).select("id").single();
    if (gone === "seen in this chat") await admin().from("session_recalls").insert({ session_id: s!.id, memory_id: typed, owner_id: u.id });
    const hits = (await app(which, u).sweep("papa", s!.id, new Date(), { dryRun: true })).hits;
    // Seen: papa is still the owner's spelling, so papá wakes on meaning alone,
    // and in the larger space the one seen holds a place in the top two.
    // Archived or not theirs: papá is a match, for every copy over the floor.
    const seen = gone === "seen in this chat";
    const want = sim < 0.4 ? 0 : seen && which === "larger" ? null : Math.min(n, 5);
    const why = `${gone}, ${n} x papá at ${sim}`;
    if (want === null) assert.ok(hits.length <= 2, why); else assert.equal(hits.length, want, why);
    assert.ok(hits.every(x => x.id !== typed && x.match === (seen ? "semantic" : "exact")), why);
  }
});

await both("ignoring accents lifts nothing over a cue spelled as typed, whole cue or rare word", async which => {
  const u = await signUp();
  // Another word, matched without its accent, and a rare word without its own.
  const [typed, whole, word] = await remember(u, [{ cue: "papa", sim: 0.35 }, { cue: "reunión", sim: 0.45 }, { cue: "lista de la excursión escolar", sim: 0.45 }, ...filler()]);
  const rows = await match(which, u, "papa reunion excursion");
  assert.deepEqual([rows.length, rows[0].memory_id], [3, typed]);
  for (const id of [whole, word]) assert.ok(rows.find(r => r.memory_id === id)!.activation <= Math.max(0.4501, 0.85 * rows[0].activation - 0.05), "its meaning, or held behind");
  // Alone, both gain from it: only the memory spelled as typed holds them back.
  await admin().from("memories").delete().eq("id", typed);
  const alone = await match(which, u, "papa reunion excursion");
  assert.ok(alone.find(r => r.memory_id === whole)!.activation > 0.6);
  assert.ok(alone.find(r => r.memory_id === word)!.activation > 0.45);
});

await both("without a vector only a cue as typed counts, as there is no meaning to hold another to", async which => {
  const u = await signUp();
  const [typed] = await remember(u, [{ cue: "reunion" }, { cue: "camión" }]);
  assert.deepEqual((await match(which, u, "la reunion del camion", { p_embedding: null })).map(r => r.memory_id), [typed]);
});

// The matchers from before, under other names, on the same rows: text with no
// accents, Japanese, and accents spelled the same way everywhere give exactly
// the rows they gave before, scores included.
test("nothing changes where spelling isn't the question: same rows as the matchers before", async () => {
  const u = await signUp();
  const words = "garden meeting budget invoice printer passport review branch reunión cumpleaños camión café pr 9 pr 31 phase 2 8f16096abc 会議 かぎ パパ straße selective-memory".split(" ");
  let seed = 7;
  const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >>> 12) % n; };
  const text = (n: number) => Array.from({ length: n }, () => words[pick(words.length)]).join(" ");
  await remember(u, Array.from({ length: 60 }, () => ({ cue: text(1 + pick(4)), cues: [text(2)], sim: (5 + pick(80)) / 100 })));
  const body = (file: string, name: string) => { const s = readFileSync(`supabase/migrations/${file}`, "utf8"), i = s.search(new RegExp(`create (or replace )?function public\\.${name}\\(`)); return s.slice(i, s.indexOf("$$;", i) + 3); };
  psql([body("20261231000000_sweep_exact_half.sql", "brain_match_cues"), body("20270110000000_recall_large_halfvec.sql", "brain_match_cues_large_rows"), body("20270110000000_recall_large_halfvec.sql", "brain_match_cues_large")]
    .map(s => s.replace(/public\.(brain_match_cues\w*)/g, "public.before_$1")).join("\n"));
  try {
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
    let rows = 0;
    for (let k = 0; k < 60; k++) {
      const m = text(1 + pick(9)), args = (dim: number) => `'${u.id}', ${lit(query(dim))}, ${lit(normalizeText(m))}, 0.4, 50, null, ${lit(m)}`;
      for (const [name, a] of [["brain_match_cues", args(EMBEDDING_DIM)], ["brain_match_cues_large", `${args(RECALL_DIM)}, 2`], ["brain_match_cues_large", `${args(RECALL_DIM)}, null`]]) {
        const [now, then] = ["", "before_"].map(p => psql(`select coalesce(json_agg(x), '[]') from (select memory_id, cue_text, exact, similarity, lexical, round(activation::numeric, 9) as activation from public.${p}${name}(${a})) x`));
        assert.equal(now, then, `${name}: ${m}`);
        rows += JSON.parse(now).length;
      }
    }
    assert.ok(rows > 500, `${rows} rows compared`);

    // And where it is the question, with every word in several spellings, against
    // the same matchers: what is spelled as typed scores exactly as before; what
    // is new is over the floor; and nothing stands above a cue spelled as typed
    // that didn't stand there before, whatever strength and salience do.
    const v = await signUp();
    const spellings = "papa papá año ano reunión reunion caña cana mañana manana sí si camión camion jardín jardin café cafe lección leccion plan garden".split(" ");
    const saved = spellings.filter(w => !["reunion", "camión", "manana", "jardin", "cafe", "leccion"].includes(w));
    const say = (n: number, from = spellings) => Array.from({ length: n }, () => from[pick(from.length)]).join(" ");
    await remember(v, Array.from({ length: 45 }, () => ({ cue: say(1 + pick(3), saved), cues: pick(2) ? [say(1, saved)] : [], sim: (5 + pick(80)) / 100 })));
    let [typedRows, added, behind] = [0, 0, 0];
    for (let k = 0; k < 80; k++) {
      const m = say(1 + pick(4)), args = (dim: number) => `'${v.id}', ${lit(query(dim))}, ${lit(normalizeText(m))}, 0.4, 50, null, ${lit(m)}`;
      const calls = [["brain_match_cues", args(EMBEDDING_DIM)], ["brain_match_cues_large", `${args(RECALL_DIM)}, 2`], ["brain_match_cues_large", `${args(RECALL_DIM)}, null`]];
      const all = JSON.parse(psql(`select json_build_array(${calls.flatMap(([name, a]) => ["", "before_"].map(p => `(select coalesce(json_agg(x), '[]') from public.${p}${name}(${a}) x)`)).join(", ")})`)) as Row[][];
      for (const [i, [name]] of calls.entries()) {
        const [now, then] = [all[2 * i], all[2 * i + 1]].map(rows => new Map(rows.map(r => [r.memory_id, r])));
        for (const [id, was] of then) {
          assert.ok(now.has(id), `${name}: ${m}: nothing is lost`);
          if (was.exact) { assert.ok(Math.abs(now.get(id)!.activation - was.activation) < 1e-9 && now.get(id)!.exact, `${name}: ${m}: "${was.cue_text}" is spelled as typed`); typedRows++; }
        }
        for (const [id, r] of now) {
          if (r.exact && !then.get(id)?.exact) { assert.ok(r.similarity >= 0.4, `${name}: ${m}: ${r.cue_text} is a new match`); added++; }
          assert.ok(r.exact || then.has(id), `${name}: ${m}: ${r.cue_text} is here for nothing`);
          if (then.get(id)?.exact) continue;
          for (const [other, t] of then) if (t.exact) {
            const above = (x: Row, y: Row) => x.activation + 0.05 > 0.85 * y.activation;
            if (above(r, t)) assert.ok(then.has(id) && r.activation <= then.get(id)!.activation + 1e-9, `${name}: ${m}: ${r.cue_text} over ${now.get(other)!.cue_text}`); else behind++;
          }
        }
      }
    }
    assert.ok(typedRows > 300 && added > 50 && behind > 500, `${typedRows} as typed, ${added} new, ${behind} behind`);
  } finally {
    psql("drop function if exists public.before_brain_match_cues(uuid, extensions.vector, text, double precision, integer, uuid, text), public.before_brain_match_cues_large(uuid, extensions.vector, text, double precision, integer, uuid, text, integer), public.before_brain_match_cues_large_rows(uuid, extensions.vector, text, double precision, integer, uuid, text, integer, uuid[], double precision[])");
  }
});

const brain = (u: User) => new Brain(admin(), u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5 });

test("duplicates are judged as before: two memories, or two cues, that differ by an accent are two", async () => {
  const u = await signUp();
  const write = (summary: string, cues: string[]) => brain(u).write("test", [{ summary, cues }]);
  await write("Mi papá cocina los domingos", ["papá", "papa"]);
  await write("Mi papa cocina los domingos", ["domingos en casa"]);
  const { memories } = await brain(u).list();
  assert.deepEqual(memories.map(m => m.summary).sort(), ["Mi papa cocina los domingos", "Mi papá cocina los domingos"]);
  assert.deepEqual(memories.find(m => m.summary.includes("papá"))!.cues!.filter(c => !c.auto).map(c => c.cue_text).sort(), ["papa", "papá"]);
  // And the sweep an app makes finds the memory whose cue it is.
  const s = await brain(u).sweep("la cena de papa", null, new Date(), { dryRun: true });
  assert.equal(s.hits.length, 1);
  assert.equal(s.hits[0].matched_cue, "papa", "of the two cues that match, the one spelled as typed is shown");
});

test("the kept form is filled for a cue with an accent and for no other, and follows an edit", async () => {
  const u = await signUp();
  const [id] = await remember(u, [{ cue: "Reunión de mañana", cues: ["plain words", "会議 パパ"] }]);
  const kept = () => psql(`select coalesce(string_agg(cue_norm || '=' || coalesce(cue_fold, '-'), ';' order by cue_norm collate "C"), '') from public.memory_cues where memory_id = '${id}'`);
  assert.equal(kept(), "plain words=-;reunión de mañana=reunion de mañana;会議 パパ=-");
  const edit = (from: string, to: string) => admin().from("memory_cues").update({ cue_text: to, cue_norm: to }).eq("memory_id", id).eq("cue_norm", from);
  await edit("reunión de mañana", "junta"); await edit("plain words", "camión");
  assert.equal(kept(), "camión=camion;junta=-;会議 パパ=-");
  // Nobody can put a wrong one there.
  await admin().from("memory_cues").update({ cue_fold: "wrong" }).eq("memory_id", id);
  assert.equal(kept(), "camión=camion;junta=-;会議 パパ=-");
  // Every way a cue was saved by the tests that ran on this database before.
  assert.equal(psql(`select count(*) from public.memory_cues where cue_fold is not null and cue_fold <> public.brain_fold(cue_norm) or cue_fold is not null and cue_norm !~ ${ACCENT}`), "0");
});

test("the migration writes no row and rebuilds no index; undoing it brings the matchers before back, and the server works at every step", async () => {
  const u = await signUp();
  const [id] = await remember(u, [{ cue: "reunión", sim: 0.5 }]);
  const files = () => psql("select string_agg(c.relname || ' ' || pg_relation_filenode(c.oid) || ' ' || pg_relation_size(c.oid), ';' order by c.relname) from pg_class c where c.oid = 'public.memory_cues'::regclass or c.oid in (select indexrelid from pg_index where indrelid = 'public.memory_cues'::regclass)");
  const rowsAt = () => psql("select md5(string_agg(ctid::text || xmin::text, ',' order by ctid)) from public.memory_cues");
  const source = (file: string, name: string) => { const s = readFileSync(file, "utf8"), i = s.search(new RegExp(`function public\\.${name}\\(`)), a = s.indexOf("as $$", i) + 5; return s.slice(a, s.indexOf("$$;", a)); };
  const live = (name: string) => psql(`select prosrc from pg_proc where oid = (select max(oid) from pg_proc where proname = '${name}')`);
  const wakes = async (message: string) => (await app("base", u).sweep(message, null, new Date(), { dryRun: true })).hits.map(x => [x.id, x.match]);
  const before = [files(), rowsAt()];
  psql(DOWN);
  try {
    for (const [name, file] of [["brain_match_cues", "20261231000000_sweep_exact_half"], ["brain_match_cues_large_rows", "20270110000000_recall_large_halfvec"]])
      assert.equal(live(name), source(`supabase/migrations/${file}.sql`, name).trim(), name);
    assert.equal(psql("select count(*) from information_schema.columns where table_name = 'memory_cues' and column_name = 'cue_fold'"), "0");
    psql("notify pgrst, 'reload schema'");
    assert.deepEqual(await wakes("la reunión"), [[id, "exact"]]);
    assert.deepEqual(await wakes("la reunion"), [[id, "semantic"]]);
  } finally { applyUp(); }
  assert.deepEqual([files(), rowsAt()], before);
  assert.equal(psql("select count(cue_fold) from public.memory_cues"), "0", "no row was filled in");
  assert.deepEqual(await wakes("la reunion"), [[id, "exact"]]);
});

test("only the server's role may call the new functions", () => {
  for (const f of ["brain_fold(text)", "brain_fold_terms(text[])", "brain_stay_behind(double precision, double precision)"]) for (const [role, may] of [["anon", "f"], ["authenticated", "f"], ["service_role", "t"]])
    assert.equal(psql(`select has_function_privilege('${role}', 'public.${f}', 'execute')`), may, `${role} ${f}`);
});
