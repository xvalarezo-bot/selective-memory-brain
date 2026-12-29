// Cues match with or without accents (20270127000000_accent_folding), in both
// matchers. Made-up memories with hand-made vectors, so each case controls how
// close in meaning every cue is, and what is left is the spelling.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { startServer, signUp, admin, type Harness, type User } from "./harness.js";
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

interface Item { cue: string; sim?: number; cues?: string[] }
async function remember(u: User, items: Item[]): Promise<string[]> {
  const tag = axis;
  const { data, error } = await admin().from("memories").insert(items.map((i, k) => ({ owner_id: u.id, actor: "test", summary: `Record ${tag} ${k}`, summary_norm: `record ${tag} ${k}` }))).select("id");
  assert.equal(error, null, error?.message);
  const ids = data!.map(r => r.id as string);
  const { error: e } = await admin().from("memory_cues").insert(items.flatMap((i, k) => [i.cue, ...(i.cues ?? [])].map((c, n) => ({
    memory_id: ids[k], owner_id: u.id, kind: "semantic", cue_text: c, cue_norm: normalizeText(c), ...near((i.sim ?? 0.1) * (1 - 0.1 * n)) }))));
  assert.equal(e, null, e?.message);
  return ids;
}
type Row = { memory_id: string; cue_text: string; exact: boolean; best_similarity: number; lexical: number; activation: number };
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

// Far in meaning (0.1, below the floor), so only the spelling can wake these.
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
    const [id] = await remember(u, [{ cue }]);
    const woke = async () => (await match(which, u, message)).filter(r => r.memory_id === id).map(r => [r.exact, r.cue_text]);
    const want = wakes ? [[true, cue]] : [];
    assert.deepEqual(await woke(), want, `${why}: "${cue}" on "${message}"`);
    // As a cue saved before the migration, or loaded by a restore, has it.
    psql(`begin; set local session_replication_role = replica; update public.memory_cues set cue_fold = null where memory_id = '${id}'; commit;`);
    assert.deepEqual(await woke(), want, `${why}, nothing kept: "${cue}" on "${message}"`);
    await admin().from("memories").delete().eq("id", id);
  }
});

const sem = (r: Row) => 1 - (1 - Math.max(0, r.best_similarity)) * (1 - 0.5 * r.lexical);
const withBonus = (r: Row, cover: number) => 1 - (1 - (0.25 + 0.25 * cover)) * (1 - sem(r));
// The larger space keeps half-precision vectors, so 0.6 comes back as 0.6002.
const close = (a: number, b: number, why: string) => assert.ok(Math.abs(a - b) < 1e-3, `${why}: ${a}, expected ${b}`);

await both("a folded match earns the whole exact bonus when nobody's cue is spelled as typed", async which => {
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
    close(rows[1].activation, 0.6, "it ranks on meaning alone, as before");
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

await both("a memory this chat has seen stays out, however its cue is spelled", async which => {
  const u = await signUp();
  const [id] = await remember(u, [{ cue: "reunión" }]);
  const { data: s } = await admin().from("brain_sessions").insert({ owner_id: u.id, actor: "test" }).select("id").single();
  assert.equal((await match(which, u, "la reunion", { p_session: s!.id })).length, 1);
  await admin().from("session_recalls").insert({ session_id: s!.id, memory_id: id, owner_id: u.id });
  assert.equal((await match(which, u, "la reunion", { p_session: s!.id })).length, 0);
});

// The matchers from before, under other names, on the same rows: text with no
// accents, Japanese, and accents spelled the same way everywhere give exactly
// the rows they gave before, scores included.
test("nothing changes where spelling isn't the question: same rows as the matchers before", async () => {
  const u = await signUp();
  const words = "garden meeting budget invoice printer passport review branch reunión cumpleaños camión café pr 9 pr 31 phase 2 8f16096abc 会議 かぎ パパ straße selective-memory".split(" ");
  let seed = 7;
  const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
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
  const [id] = await remember(u, [{ cue: "reunión" }]);
  const files = () => psql("select string_agg(c.relname || ' ' || pg_relation_filenode(c.oid) || ' ' || pg_relation_size(c.oid), ';' order by c.relname) from pg_class c where c.oid = 'public.memory_cues'::regclass or c.oid in (select indexrelid from pg_index where indrelid = 'public.memory_cues'::regclass)");
  const rowsAt = () => psql("select md5(string_agg(ctid::text || xmin::text, ',' order by ctid)) from public.memory_cues");
  const source = (file: string, name: string) => { const s = readFileSync(file, "utf8"), i = s.search(new RegExp(`function public\\.${name}\\(`)), a = s.indexOf("as $$", i) + 5; return s.slice(a, s.indexOf("$$;", a)); };
  const live = (name: string) => psql(`select prosrc from pg_proc where oid = (select max(oid) from pg_proc where proname = '${name}')`);
  const wakes = async (message: string) => (await brain(u).sweep(message, null, new Date(), { dryRun: true })).hits.map(x => x.id);
  const before = [files(), rowsAt()];
  psql(DOWN);
  try {
    for (const [name, file] of [["brain_match_cues", "20261231000000_sweep_exact_half"], ["brain_match_cues_large_rows", "20270110000000_recall_large_halfvec"]])
      assert.equal(live(name), source(`supabase/migrations/${file}.sql`, name).trim(), name);
    assert.equal(psql("select count(*) from information_schema.columns where table_name = 'memory_cues' and column_name = 'cue_fold'"), "0");
    psql("notify pgrst, 'reload schema'");
    assert.deepEqual(await wakes("la reunión"), [id]);
    assert.deepEqual(await wakes("zzz reunion"), []);
  } finally { applyUp(); }
  assert.deepEqual([files(), rowsAt()], before);
  assert.equal(psql("select count(cue_fold) from public.memory_cues"), "0", "no row was filled in");
  assert.deepEqual(await wakes("zzz reunion"), [id]);
});

test("only the server's role may call the new functions", () => {
  for (const f of ["brain_fold(text)", "brain_fold_terms(text[])"]) for (const [role, may] of [["anon", "f"], ["authenticated", "f"], ["service_role", "t"]])
    assert.equal(psql(`select has_function_privilege('${role}', 'public.${f}', 'execute')`), may, `${role} ${f}`);
});
