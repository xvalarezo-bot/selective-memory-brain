// Every decision the owner can make from a page that is out of date, crossed
// with everything another tab or app can do to that memory in between: each
// change alone, every ordered pair of them, and changes still being saved as
// the decision arrives. Real PostgreSQL; every account and memory is made up.
//
// No cell has an expected answer written by hand. Each is checked against the
// same rules (check() below): what the page didn't show isn't deleted,
// overwritten or brought to life; no standing rule reaches a new chat unless
// the owner saw it; a merged memory keeps its successor; evidence is counted
// once; a refusal changes nothing. The few cells where a decision goes through
// although the page was out of date are listed in GOES_THROUGH, with why.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { admin, signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { reviewBulk } from "../../src/review.js";
import { normalizeText } from "../../src/text.js";
import type { MemoryType } from "../../src/brain-core.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const LANES = 8;

/** One database connection, kept open: what the other tab or app uses. */
class Session {
  private p: ChildProcessWithoutNullStreams;
  private out = ""; private err = ""; private n = 0;
  private wait: { mark: string; ok: (s: string) => void; no: (e: Error) => void } | null = null;
  constructor() {
    this.p = spawn("psql", [dbUrl, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"]);
    this.p.stderr.on("data", d => { this.err += d; });
    this.p.stdout.on("data", d => {
      this.out += d;
      const w = this.wait, at = w ? this.out.indexOf(w.mark) : -1;
      if (w && at >= 0) { const said = this.out.slice(0, at).trim(); this.out = this.out.slice(at + w.mark.length + 1); this.wait = null; w.ok(said); }
    });
    this.p.on("close", () => { this.wait?.no(new Error(this.err || "psql closed")); });
  }
  run(sql: string): Promise<string> {
    const mark = `<<${++this.n}>>`;
    return new Promise((ok, no) => { this.wait = { mark, ok, no }; this.p.stdin.write(`${sql};\n\\echo ${mark}\n`); });
  }
  end() { this.p.stdin.end(); }
}
const q = (v: unknown) => v === null ? "null" : `'${String(typeof v === "object" ? JSON.stringify(v) : v).replace(/'/g, "''")}'`;

interface Row {
  id: string; version: number; status: "active" | "archived" | "staged"; reason: string | null; successor: string | null;
  summary: string; body: string | null; type: MemoryType; salience: number; approved: boolean; evidence: number; cues: string[];
  replaces: string[]; replacing: string | null; strength: number;
}
type State = Record<string, Row>;
const readState = async (s: Session, owner: string): Promise<State> => JSON.parse(await s.run(`select coalesce(jsonb_object_agg(m.id, jsonb_build_object('id', m.id, 'version', m.version, 'status', m.status,
  'reason', m.archive_reason, 'successor', m.superseded_by, 'summary', m.summary, 'body', m.body, 'type', m.type, 'salience', round(m.salience::numeric, 3), 'approved', m.owner_approved,
  'evidence', m.evidence_count, 'strength', m.strength, 'replaces', m.staged_supersedes, 'replacing', m.staged_reason,
  'cues', (select coalesce(jsonb_agg(c.cue_text order by c.cue_text), '[]') from memory_cues c where c.memory_id = m.id and not c.auto))), '{}') from memories m where m.owner_id = '${owner}'`));

// ---------------------------------------------------------------- where a cell starts
const KINDS = {
  rule: { type: "procedural", approved: true, salience: 0.9 },          // a standing rule
  quiet: { type: "procedural", approved: true, salience: 0.5 },         // one not important enough to open a chat with
  unapproved: { type: "procedural", approved: false, salience: 0.9 },
  note: { type: "semantic", approved: true, salience: 0.5 },
} as const;
type Kind = keyof typeof KINDS;
/** x is the memory on the page; c the one beside it in Review; m another, that x can be merged into. */
interface Ids { x: string; c: string; c2: string; m: string; summary: string }
interface Start { name: string; kind: Kind; page: "active" | "archived" | "staged"; beside: boolean; sql: (o: string, i: Ids) => string }
const insert = (o: string, id: string, summary: string, body: string | null, k: Kind, more: Record<string, unknown> = {}) => {
  const v: Record<string, unknown> = { id, owner_id: o, summary, summary_norm: normalizeText(summary), body, type: KINDS[k].type, salience: KINDS[k].salience, owner_approved: KINDS[k].approved, ...more };
  return `insert into memories (${Object.keys(v).join(", ")}) values (${Object.values(v).map(q).join(", ")});
    insert into memory_cues (owner_id, memory_id, kind, cue_text, cue_norm) values ('${o}', '${id}', 'semantic', 'walnut', 'walnut')`;
};
const STARTS: Start[] = [];
for (const kind of Object.keys(KINDS) as Kind[]) {
  STARTS.push({ name: `active ${kind}`, kind, page: "active", beside: false, sql: (o, i) => insert(o, i.x, i.summary, "as shown", kind) });
  STARTS.push({ name: `${kind} archived by hand`, kind, page: "archived", beside: false, sql: (o, i) => insert(o, i.x, i.summary, "as shown", kind, { status: "archived", archive_reason: "FORGOTTEN" }) });
  STARTS.push({ name: `${kind} archived by a merge`, kind, page: "archived", beside: false, sql: (o, i) => insert(o, i.x, i.summary, "as shown", kind, { status: "archived", archive_reason: "MERGED", superseded_by: i.m }) });
}
/** A rule that is only a summary; run with one change, not two. */
const BARE: Start = { name: "active rule without details", kind: "rule", page: "active", beside: false, sql: (o, i) => insert(o, i.x, i.summary, null, "rule", { salience: 0.95 }) };
const waiting = { status: "staged", owner_approved: false };
STARTS.push({ name: "waiting alone", kind: "unapproved", page: "staged", beside: false, sql: (o, i) => insert(o, i.x, i.summary, "as shown", "unapproved", waiting) });
STARTS.push({ name: "waiting beside an app's own", kind: "unapproved", page: "staged", beside: true, sql: (o, i) => `${insert(o, i.c, i.summary, "beside", "unapproved")}; ${insert(o, i.x, i.summary, "as shown", "unapproved", waiting)}` });
STARTS.push({ name: "waiting beside a rule that says the same", kind: "rule", page: "staged", beside: true, sql: (o, i) => `${insert(o, i.c, i.summary, "beside", "rule")}; ${insert(o, i.x, i.summary, "as shown", "unapproved", waiting)}` });
STARTS.push({ name: "waiting to merge a rule and an archived one", kind: "rule", page: "staged", beside: true, sql: (o, i) => `${insert(o, i.c, `${i.summary} source`, "beside", "rule")}; ${insert(o, i.c2, `${i.summary} old source`, "beside", "note", { status: "archived", archive_reason: "FORGOTTEN" })};
  ${insert(o, i.x, i.summary, "as shown", "unapproved", { ...waiting, staged_supersedes: `{${i.c},${i.c2}}`, staged_reason: "MERGED" })}` });

// ---------------------------------------------------------------- what others do in between
/** The database call the app makes for each, or null where it can't happen to a memory like this one. */
type Change = (o: string, t: Row, s: State, i: Ids, n: number) => string | null;
const op = (over: Record<string, unknown>) => q([{ type: "procedural", approved: false, salience: 0.6, strength: 0.5, valence: null, claim_kind: null, staging: false, supersedes: [], staged_reason: null, body: "written by an app",
  cues: [{ kind: "semantic", auto: false, cue_text: "app cue", cue_norm: "app cue", embedding: null }], ...over }]);
const cycle = (o: string, id: string) => `insert into sleep_cycles (id, owner_id, actor, consolidation) values ('${id}', '${o}', 'Synthetic', 'processing')`;
const put = (o: string, t: Row, set: object, cues: string[] | null = null) =>
  `select memory_edit('${o}', '${t.id}', null, null, ${q(set)}, ${cues ? q(cues.map(c => ({ cue_text: c, cue_norm: c, embedding: null }))) : "null"}, null)`;
const approveSql = (o: string, id: string, ids: string[]) => `select memory_approve('${o}', '${id}', (select jsonb_agg(jsonb_build_object('id', id, 'version', version, 'status', status)) from memories where id in (${ids.map(q).join(", ")})),
  (select summary_norm from memories where id = '${id}'), true, 12)`;
const twin = (s: State, t: Row, status: string) => Object.values(s).find(r => r.id !== t.id && r.status === status && normalizeText(r.summary) === normalizeText(t.summary));
const CHANGES: Record<string, Change> = {
  "restore": (o, t, s) => t.status === "archived" && !twin(s, t, "active") ? `select memory_restore_capped('${o}', '${t.id}', 0, null)` : null,
  "archive": (o, t) => t.status === "active" ? put(o, t, { status: "archived", archive_reason: "FORGOTTEN", archived_at: new Date().toISOString() }) : null,
  "merge": (o, t, _s, _i, n) => {
    if (t.status !== "active") return null;
    const id = randomUUID();
    return `${insert(o, id, `Synthetic merge ${n} ${id}`, "merged", "unapproved", { ...waiting, staged_supersedes: `{${t.id}}`, staged_reason: "MERGED" })}; ${approveSql(o, id, [id, t.id])}`;
  },
  "supersede": (o, t) => t.status === "active" ? `select memory_write_batch('${o}', 0, 'Synthetic', ${op({ op: "insert", status: "active", summary: `Synthetic newer ${t.id}`, summary_norm: normalizeText(`Synthetic newer ${t.id}`), supersedes: [t.id] })}, null)` : null,
  "refute": (o, t, s, i) => { const c = randomUUID(); return t.status === "active" && s[i.m]?.status === "active" ? `${cycle(o, c)}; select memory_refute('${o}', '${i.m}', '${t.id}', '${c}', 0)` : null; },
  "sleep merge": (o, t, s, i) => {
    const c = randomUUID(), summary = `Synthetic sleep merge ${c}`;
    return t.status === "active" && s[i.m]?.status === "active" ? `${cycle(o, c)}; select consolidate_merge('${o}', 0, 'Synthetic', ${op({ op: "insert", status: "active", summary, summary_norm: normalizeText(summary) })}, null, '${c}', 0, '{${t.id},${i.m}}', true)` : null;
  },
  "app forgets it": (o, t) => t.status !== "staged" ? `update memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where owner_id = '${o}' and id = '${t.id}'` : null,
  "edit text": (o, t, _s, _i, n) => put(o, t, { body: `edited elsewhere ${n}` }),
  "edit summary": (o, t, _s, _i, n) => put(o, t, { summary: `${t.summary} v${n}`, summary_norm: normalizeText(`${t.summary} v${n}`) }),
  "edit cues": (o, t, _s, _i, n) => put(o, t, {}, [`cue elsewhere ${n}`]),
  "rule on": (o, t) => t.status !== "staged" && !t.approved ? put(o, t, { owner_approved: true }) : null,
  "rule off": (o, t) => t.approved ? put(o, t, { owner_approved: false }) : null,
  "approve": (o, t, s) => t.status === "staged" ? approveSql(o, t.id, [t.id, ...t.replaces, twin(s, t, "active")?.id ?? t.id]) : null,
  "delete": (o, t) => `delete from memories where owner_id = '${o}' and id = '${t.id}'`,
  "its successor is deleted": (o, t) => t.successor ? `delete from memories where owner_id = '${o}' and id = '${t.successor}'` : null,
  "app saves onto it": (o, t, _s, _i, n) => t.status !== "archived" ? `select memory_write_batch('${o}', 0, 'Synthetic', ${op({ op: "merge", status: t.status, target: t.id, staging: t.status === "staged", summary: t.summary, summary_norm: normalizeText(t.summary), body: `an app's words ${n}` })}, null)` : null,
};
const STATUS_CHANGES = ["restore", "archive", "merge", "supersede", "refute", "sleep merge", "app forgets it", "approve", "delete", "its successor is deleted"];

// ---------------------------------------------------------------- what the owner decides, from the page
const embedder = createEmbedder("hash");
const brainOf = (o: string) => new Brain(admin(), o, embedder, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0, confirmRule: async () => true });
type Action = { on: Start["page"][]; shows?: (page: State, i: Ids) => State; run: (o: string, page: State, i: Ids) => Promise<unknown> };
const seenOf = (r: Row) => ({ id: r.id, version: r.version, status: r.status });
/** What the web editor sends: every field, as the page had it, with what the owner changed. */
const save = (o: string, r: Row, over: object) => brainOf(o).update(r.id, { summary: r.summary, body: r.body, type: r.type, salience: r.salience, cues: r.cues, ...over, seen: seenOf(r) });
/** As reviewDuplicates() answers it (held to that by the first test here). */
const touches = (page: State, x: Row) => Object.values(page).filter(r => r.id === twin(page, x, "active")?.id || x.replaces.includes(r.id)).map(seenOf);
const approve = (replaceDuplicate: boolean) => (o: string, page: State, i: Ids) => brainOf(o).approve(i.x, { replaceDuplicate, seen: [seenOf(page[i.x]), ...touches(page, page[i.x])] });
const bulk = (action: string) => (o: string, page: State, i: Ids) => reviewBulk(admin(), o, { action, items: [{ kind: "memory", id: i.x, seen: page[i.x].version }] }, 5000, async () => true);
const typed = (o: string, i: Ids, body: string | null, seen: Row[]) => brainOf(o).write("web", [{ summary: i.summary, body, type: "procedural", salience: 0.95, cues: ["typed"] }], { seen: seen.map(seenOf) });
const ACTIONS: Record<string, Action> = {
  "edit text": { on: ["active", "archived", "staged"], run: (o, p, i) => save(o, p[i.x], { summary: `${p[i.x].summary} mine`, body: "my words" }) },
  "edit cues": { on: ["active", "archived", "staged"], run: (o, p, i) => save(o, p[i.x], { cues: ["my cue"] }) },
  "archive": { on: ["active"], run: (o, p, i) => brainOf(o).update(i.x, { status: "archived", seen: seenOf(p[i.x]) }) },
  "restore": { on: ["archived"], run: (o, p, i) => brainOf(o).update(i.x, { status: "active", seen: seenOf(p[i.x]) }) },
  "delete": { on: ["active", "archived"], run: (o, p, i) => brainOf(o).remove(i.x, seenOf(p[i.x])) },
  "rule on": { on: ["active", "archived"], run: (o, p, i) => brainOf(o).setOwnerApproved(i.x, true, seenOf(p[i.x])) },
  "rule off": { on: ["active", "archived"], run: (o, p, i) => brainOf(o).setOwnerApproved(i.x, false, seenOf(p[i.x])) },
  "approve": { on: ["staged"], run: approve(false) },
  "approve with replace": { on: ["staged"], run: approve(true) },
  "reject": { on: ["staged"], run: (o, p, i) => brainOf(o).reject(i.x, seenOf(p[i.x])) },
  "bulk approve": { on: ["staged"], run: bulk("approve") },
  "bulk reject": { on: ["staged"], run: bulk("reject") },
  // Typed as a new memory: the page shows nothing of the one already here, until it was refused once and shown.
  "save the same summary": { on: ["active", "archived"], shows: () => ({}), run: (o, _p, i) => typed(o, i, null, []) },
  "save other details": { on: ["active", "archived"], shows: () => ({}), run: (o, _p, i) => typed(o, i, "my words", []) },
  "save other details over the one shown": { on: ["active"], run: (o, p, i) => typed(o, i, "my words", [p[i.x]]) },
};

// ---------------------------------------------------------------- the rules every cell is held to
const words = (r: Row) => JSON.stringify([r.summary, r.body, r.type, r.salience, r.approved, r.cues, r.replaces, r.replacing]);
const looks = (r: Row) => JSON.stringify([r.status, r.reason, r.successor, words(r)]);
const rules = (s: State) => Object.values(s).filter(r => r.status === "active" && r.type === "procedural" && r.approved && r.salience >= 0.7).map(r => `${r.id} ${r.summary}`).sort();
const REPLACED = ["MERGED", "SUPERSEDED", "REFUTED"];
interface Cell { action: string; page: State; was: State; now: State; refused: boolean; i: Ids }
/** What went wrong in a cell, and, when a decision went through on a memory that wasn't as the page showed it, how it differed. */
function check({ action, page, was, now, refused, i }: Cell): { wrong: string[]; through: string[] } {
  const wrong: string[] = [], through: string[] = [];
  if (refused) {
    if (JSON.stringify(was) !== JSON.stringify(now)) wrong.push("refused, and changed something");
    return { wrong, through };
  }
  const by = action.startsWith("save ");
  for (const b of Object.values(was)) {
    const p = page[b.id], a = now[b.id], same = !!p && looks(p) === looks(b);
    if (!a) { if (!same) wrong.push("deleted, not as the page showed it"); continue; }
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    // Saying a note again makes it as important as it was typed, and touches none of its words. A rule isn't: it would open chats.
    if (by && b.type !== "procedural" && a.salience > b.salience && words({ ...a, cues: b.cues, salience: b.salience }) === words(b)) { through.push(`${action}: a note already here gets more important`); continue; }
    // Details typed for a rule that has none write over nothing, and its summary, which is what a new chat gets, stays.
    if (by && b.body === null && a.body === "my words" && words({ ...a, cues: b.cues, body: null }) === words(b)) { through.push(`${action}: a rule without details gets them`); continue; }
    const reworded = words({ ...a, cues: by ? b.cues : a.cues }) !== words(b);
    if (reworded && (!p || words(p) !== words(b))) wrong.push("wrote over words the page didn't show");
    if (a.status === "active" && b.status !== "active" && !same) wrong.push("brought to life, not as the page showed it");
    if (reworded && b.status === "active" && p?.status !== "active") wrong.push("changed a live memory the page didn't show live");
    if (reworded && b.status === "archived" && REPLACED.includes(b.reason!) && !same) wrong.push("the change went to a memory another one replaced");
    if (b.status !== "active" && a.status !== "active" && (a.successor !== b.successor || a.reason !== b.reason)) wrong.push("lost its successor");
    if (b.status === "active" && a.status !== "active" && !same) wrong.push("archived, not as the page showed it");
    // Evidence moves only into the memory an approval folds into, once, and by one for saying it again.
    const x = was[i.x], folded = a.id !== i.x && !now[i.x] && x ? x.evidence : 0;
    const merged = a.id === i.x && x?.replacing === "MERGED" ? x.replaces.reduce((n, id) => n + (was[id]?.status === "active" ? was[id].evidence : 0), 0) : 0;
    if (a.evidence !== b.evidence + (action.startsWith("approve") ? folded + merged : by ? 1 : 0)) wrong.push("evidence counted wrong");
    if (!same && !by) through.push(`${action}: page ${p ? p.status : "nothing"}, now ${b.status}${b.reason ? ` ${b.reason}` : ""}`);
  }
  for (const a of Object.values(now)) if (!was[a.id] && !by) wrong.push("made a memory nobody asked for");
  const had = rules(was);
  for (const r of rules(now)) {
    const id = r.slice(0, 36), p = page[id], b = was[id];
    if (had.includes(r) || (!b && by)) continue;
    if (!p || !b || words(p) !== words(b) || (b.status === "active" && p.status !== "active")) wrong.push("a standing rule reaches new chats without the owner having seen it");
  }
  return { wrong, through };
}
/** Decisions that go through although the memory isn't as the page showed it, and why that is right. */
const ASLEEP = "it was live on the page with these very words, and was only archived by hand: the change is kept, the memory stays asleep, and no app gets it until the owner restores it from a page that shows it";
const BARE_RULE = "they are the owner's own words and replace none, the summary that opens a chat stays, and it takes a recent sign-in";
const GOES_THROUGH: Record<string, string> = {
  "edit text: page active, now archived FORGOTTEN": ASLEEP,
  "edit cues: page active, now archived FORGOTTEN": ASLEEP,
  "rule on: page active, now archived FORGOTTEN": ASLEEP,
  "rule off: page active, now archived FORGOTTEN": ASLEEP,
  "save other details: a rule without details gets them": BARE_RULE,
  "save other details over the one shown: a rule without details gets them": BARE_RULE,
  "save the same summary: a note already here gets more important": "saying it again is how a note gets more important, its words stay, and notes never open a chat",
};

// ---------------------------------------------------------------- running it
const owners: string[] = [], sessions: Session[] = [];
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  for (let l = 0; l < LANES; l++) {
    const o = (await signUp()).id;
    owners.push(o); sessions.push(new Session());
    assert.ifError((await admin().from("brain_settings").upsert({ owner_id: o, review_writes: false })).error);
  }
});
after(() => { for (const s of sessions) s.end(); });

type Step = { change: string; on: "x" | "c" };
interface Plan { start: Start; steps: Step[]; action: string; open: boolean }
async function begin(s: Session, o: string, start: Start): Promise<{ i: Ids; page: State }> {
  const i: Ids = { x: randomUUID(), c: randomUUID(), c2: randomUUID(), m: randomUUID(), summary: `Synthetic ${randomUUID()}` };
  await s.run(`delete from memories where owner_id = '${o}'; delete from sleep_cycles where owner_id = '${o}'; ${insert(o, i.m, `${i.summary} other`, "another memory", "note")}; ${start.sql(o, i)}`);
  return { i, page: await readState(s, o) };
}
/** Histories that can't happen from a start (restoring what is live, say): found once, skipped for every other action. */
const impossible = new Set<string>();
/** Runs one cell; null when its history can't happen, or the decision was made before the change it was to wait for. */
async function runCell(lane: number, { start, steps, action, open }: Plan): Promise<Cell | null> {
  const history = start.name + JSON.stringify(steps);
  if (impossible.has(history)) return null;
  const o = owners[lane], s = sessions[lane], { i, page } = await begin(s, o, start);
  let was = page, holding = false;
  try {
    for (const [n, step] of steps.entries()) {
      const t = was[i[step.on]], sql = t && CHANGES[step.change](o, t, was, i, n + 1);
      if (!sql) { impossible.add(history); return null; }
      if (open && n === steps.length - 1) { await s.run("begin"); holding = true; }
      await s.run(sql);
      was = await readState(s, o);
    }
    let settled = false;
    const deciding = ACTIONS[action].run(o, page, i).then(done => done === false, (e: any) => {
      if (![400, 403, 404, 409].includes(e?.status)) throw e;
      return true;
    }).finally(() => { settled = true; });
    if (holding) {
      // Until the decision waits for the change, or is done without waiting.
      while (!settled && await s.run("select exists (select 1 from pg_stat_activity where wait_event_type = 'Lock' and pg_backend_pid() = any(pg_blocking_pids(pid)))") !== "t") await new Promise(r => setTimeout(r, 2));
      const first = settled;
      await s.run("commit"); holding = false;
      if (first && !(await deciding)) return null;   // it came first, so nothing was in between
    }
    const refused = await deciding;
    return { action, page: ACTIONS[action].shows?.(page, i) ?? page, was, now: await readState(s, o), refused, i };
  } finally { if (holding) await s.run("rollback"); }
}
const stepsFor = (start: Start): Step[] => Object.keys(CHANGES).flatMap(change => start.beside ? [{ change, on: "x" as const }, { change, on: "c" as const }] : [{ change, on: "x" as const }]);
const title = (p: Plan) => `${p.start.name} | ${p.steps.map(s => `${s.change}${s.on === "c" ? " (the other)" : ""}`).join(", then ") || "nothing"}${p.open ? " (still saving)" : ""} | ${p.action}`;
async function table(plans: Plan[]) {
  const wrong = new Map<string, string[]>(), through = new Map<string, number>();
  let cells = 0, refused = 0, at = 0;
  await Promise.all(owners.map(async (o, lane) => {
    while (at < plans.length) {
      const p = plans[at++], cell = await runCell(lane, p);
      if (!cell) continue;
      cells++;
      if (cell.refused) refused++;
      const r = check(cell);
      // The rules as brain_wake itself gives them, wherever the decision moved them.
      if (JSON.stringify(rules(cell.was)) !== JSON.stringify(rules(cell.now))) {
        const w = await brainOf(o).wake("Synthetic app", new Date());
        assert.deepEqual(w.standing_rules.map(x => `${x.id} ${x.summary}`).sort(), rules(cell.now), title(p));
      }
      if (!p.steps.length && cell.refused && !["approve", "bulk approve", "bulk reject", "save the same summary", "save other details"].includes(p.action)) r.wrong.push("refused with nothing in between");
      if (r.wrong.length) wrong.set(title(p), [...new Set(r.wrong)]);
      for (const t of new Set(r.through)) through.set(t, (through.get(t) ?? 0) + 1);
    }
  }));
  return { cells, refused, wrong, through };
}
function report(name: string, t: Awaited<ReturnType<typeof table>>) {
  console.log(`# ${name}: ${t.cells} cells, ${t.refused} refused, ${t.wrong.size} wrong`);
  const kinds = new Map<string, number>();
  for (const w of t.wrong.values()) for (const k of w) kinds.set(k, (kinds.get(k) ?? 0) + 1);
  for (const [k, n] of kinds) console.log(`#   ${n} x ${k}`);
  for (const [k, n] of [...t.through].sort()) console.log(`#   goes through: ${k} (${n})`);
  assert.deepEqual([...t.wrong].slice(0, 40).map(([k, v]) => `${k}: ${v.join("; ")}`), []);
  assert.deepEqual([...t.through.keys()].filter(k => !GOES_THROUGH[k]), [], "every decision that goes through anyway is listed with its reason");
}
const plansFor = (start: Start, histories: Step[][], open: boolean): Plan[] =>
  histories.flatMap(steps => Object.keys(ACTIONS).filter(a => ACTIONS[a].on.includes(start.page)).map(action => ({ start, steps, action, open })));

test("the versions Review sends are the ones the page was given", async () => {
  for (const start of STARTS.filter(s => s.page === "staged")) {
    const { i, page } = await begin(sessions[0], owners[0], start);
    const given = (await brainOf(owners[0]).reviewDuplicates()).touches[i.x] ?? [];
    const sort = (l: { id: string }[]) => [...l].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(sort(touches(page, page[i.x])), sort(given), start.name);
  }
});
test("one change in between, or none", async () => {
  const t = await table([...STARTS, BARE].flatMap(s => plansFor(s, [[], ...stepsFor(s).map(x => [x])], false)));
  report("one change", t);
  assert.deepEqual(Object.keys(GOES_THROUGH).filter(k => !t.through.has(k)), [], "nothing is listed that doesn't happen");
});
test("one change still being saved as the decision arrives", async () => report("still saving", await table([...STARTS, BARE].flatMap(s => plansFor(s, stepsFor(s).map(x => [x]), true)))));
test("every two changes in between, in either order", async () => report("two changes", await table(STARTS.flatMap(s => plansFor(s, stepsFor(s).flatMap(a => stepsFor(s).map(b => [a, b])), false)))));
test("two changes, the second still being saved, wherever the first or the second moves a status", async () => report("two, still saving", await table(STARTS.flatMap(s =>
  plansFor(s, stepsFor(s).flatMap(a => stepsFor(s).map(b => [a, b])).filter(h => h.some(x => STATUS_CHANGES.includes(x.change))), true)))));
