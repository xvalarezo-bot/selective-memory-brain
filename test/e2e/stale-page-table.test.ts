// Every decision the owner can make from a page that is out of date, crossed
// with everything another tab or app can do in between, to that memory, to the
// one beside it in Review and to both sources of a merge: each change alone,
// every ordered pair of them, changes still being saved as the decision
// arrives, and changes landing in the middle of a save. Real PostgreSQL; every
// account and memory is made up.
//
// Each cell is compared with exactly what it must give. RULES work that
// out from the page, the history and the state the decision met, without
// asking the server: either the refusal (its status, its code and the memory
// it names, and nothing changed), or every memory of the account, column by
// column, its version too, the ones the decision has nothing to do with
// included, and what the caller is told. harm() then
// looks at the same cell without them: what the page didn't show isn't
// deleted, overwritten or brought to life, and no standing rule reaches a new
// chat unless the owner saw it. The decisions that go through although the
// page was out of date are listed in GOES_THROUGH, with why. MUTANTS are wrong
// decisions, at least one for each action, that the comparison has to catch.
//
// Nothing is skipped quietly: a history that can't happen (restoring what is
// live) is counted under what it lacks, and the counts are fixed in SKIPPED.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, signUp } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { reviewBulk } from "../../src/review.js";
import { normalizeText } from "../../src/text.js";
import { MemoryChanged, type MemoryType } from "../../src/brain-core.js";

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
  id: string; version: number; status: "active" | "archived" | "staged"; reason: string | null; successor: string | null; since: boolean;
  summary: string; body: string | null; type: MemoryType; salience: number; valence: number; claim: string | null; approved: boolean; evidence: number; strength: number; fires: number;
  cues: string[]; autos: string[]; replaces: string[]; replacing: string | null;
}
type State = Record<string, Row>;
const stateSql = (owner: string) => `select coalesce(jsonb_object_agg(m.id, jsonb_build_object('id', m.id, 'version', m.version, 'status', m.status,
  'reason', m.archive_reason, 'successor', m.superseded_by, 'since', m.archived_at is not null, 'summary', m.summary, 'body', m.body, 'type', m.type, 'salience', round(m.salience::numeric, 3),
  'valence', round(m.valence::numeric, 3), 'claim', m.claim_kind, 'approved', m.owner_approved, 'evidence', m.evidence_count, 'strength', round(m.strength::numeric, 3), 'fires', m.fire_count,
  'replaces', m.staged_supersedes, 'replacing', m.staged_reason,
  'cues', (select coalesce(jsonb_agg(c.cue_text order by c.cue_text collate "C"), '[]') from memory_cues c where c.memory_id = m.id and not c.auto),
  'autos', (select coalesce(jsonb_agg(c.cue_text order by c.cue_text collate "C"), '[]') from memory_cues c where c.memory_id = m.id and c.auto))), '{}') from memories m where m.owner_id = '${owner}'`;
/** What the account holds, after `sql` when there is any. */
const readState = async (s: Session, owner: string, sql = ""): Promise<State> => JSON.parse((await s.run(`${sql ? `${sql};` : ""}${stateSql(owner)}`)).split("\n").at(-1)!);

// ---------------------------------------------------------------- where a cell starts
const KINDS = {
  rule: { type: "procedural", approved: true, salience: 0.9 },          // a standing rule
  quiet: { type: "procedural", approved: true, salience: 0.5 },         // one not important enough to open a chat with
  unapproved: { type: "procedural", approved: false, salience: 0.9 },
  note: { type: "semantic", approved: true, salience: 0.5 },
} as const;
type Kind = keyof typeof KINDS;
/** x is the memory on the page; c the one beside it in Review, or the first source of a merge, c2 the second;
 *  m another, that x can be merged into; f1 and f2 wait in Review too, and nothing happens to them. */
interface Ids { x: string; c: string; c2: string; m: string; f1: string; f2: string; summary: string }
type On = "x" | "c" | "c2";
/** A memory to begin with: its id, summary, body, kind and whatever else it has. */
type Seed = [id: string, summary: string, body: string | null, kind: Kind, more?: Record<string, unknown>];
interface Start { name: string; kind: Kind; page: "active" | "archived" | "staged"; others: On[]; seeds: (i: Ids) => Seed[] }
const COLUMNS = ["id", "owner_id", "summary", "summary_norm", "body", "type", "salience", "owner_approved", "status", "archive_reason", "superseded_by", "staged_supersedes", "staged_reason"];
/** All of them in two statements: thousands of cells begin with one. */
const insert = (o: string, seeds: Seed[]) => `insert into memories (${COLUMNS.join(", ")}) values ${seeds.map(([id, summary, body, k, more]) => {
  const v: Record<string, unknown> = { id, owner_id: o, summary, summary_norm: normalizeText(summary), body, type: KINDS[k].type, salience: KINDS[k].salience, owner_approved: KINDS[k].approved,
    status: "active", archive_reason: null, superseded_by: null, staged_supersedes: "{}", staged_reason: null, ...more };
  return `(${COLUMNS.map(c => q(v[c])).join(", ")})`;
}).join(", ")};
  insert into memory_cues (owner_id, memory_id, kind, cue_text, cue_norm) values ${seeds.map(([id]) => `('${o}', '${id}', 'semantic', 'walnut', 'walnut')`).join(", ")}`;
const STARTS: Start[] = [];
for (const kind of Object.keys(KINDS) as Kind[]) {
  STARTS.push({ name: `active ${kind}`, kind, page: "active", others: [], seeds: i => [[i.x, i.summary, "as shown", kind]] });
  STARTS.push({ name: `${kind} archived by hand`, kind, page: "archived", others: [], seeds: i => [[i.x, i.summary, "as shown", kind, { status: "archived", archive_reason: "FORGOTTEN" }]] });
  STARTS.push({ name: `${kind} archived by a merge`, kind, page: "archived", others: [], seeds: i => [[i.x, i.summary, "as shown", kind, { status: "archived", archive_reason: "MERGED", superseded_by: i.m }]] });
}
// A rule that is only a summary.
STARTS.push({ name: "active rule without details", kind: "rule", page: "active", others: [], seeds: i => [[i.x, i.summary, null, "rule", { salience: 0.95 }]] });
const waiting = { status: "staged", owner_approved: false };
STARTS.push({ name: "waiting alone", kind: "unapproved", page: "staged", others: [], seeds: i => [[i.x, i.summary, "as shown", "unapproved", waiting]] });
STARTS.push({ name: "waiting beside an app's own", kind: "unapproved", page: "staged", others: ["c"], seeds: i => [[i.c, i.summary, "beside", "unapproved"], [i.x, i.summary, "as shown", "unapproved", waiting]] });
STARTS.push({ name: "waiting beside a rule that says the same", kind: "rule", page: "staged", others: ["c"], seeds: i => [[i.c, i.summary, "beside", "rule"], [i.x, i.summary, "as shown", "unapproved", waiting]] });
STARTS.push({ name: "waiting to merge a rule and an archived one", kind: "rule", page: "staged", others: ["c", "c2"], seeds: i => [[i.c, `${i.summary} source`, "beside", "rule"],
  [i.c2, `${i.summary} old source`, "beside", "note", { status: "archived", archive_reason: "FORGOTTEN" }], [i.x, i.summary, "as shown", "unapproved", { ...waiting, staged_supersedes: `{${i.c},${i.c2}}`, staged_reason: "MERGED" }]] });

// ---------------------------------------------------------------- what others do in between
/** The database call the app makes for each, or null where it can't happen to a memory like this one: `needs` says what it takes. */
type Change = { needs: string; sql: (o: string, t: Row, s: State, i: Ids, n: number) => string | null };
const op = (over: Record<string, unknown>) => q([{ type: "procedural", approved: false, salience: 0.6, strength: 0.5, valence: null, claim_kind: null, staging: false, supersedes: [], staged_reason: null, body: "written by an app",
  cues: [{ kind: "semantic", auto: false, cue_text: "app cue", cue_norm: "app cue", embedding: null }], ...over }]);
const cycle = (o: string, id: string) => `insert into sleep_cycles (id, owner_id, actor, consolidation) values ('${id}', '${o}', 'Synthetic', 'processing')`;
const put = (o: string, t: Row, set: object, cues: string[] | null = null) =>
  `select memory_edit('${o}', '${t.id}', null, null, ${q(set)}, ${cues ? q(cues.map(c => ({ cue_text: c, cue_norm: c, embedding: null }))) : "null"}, null)`;
/** Approved as the server does it, with all it replaces as the database lists that. One that isn't approved stops the test: the cell would be about nothing. */
const approveSql = (o: string, id: string, ids: string[]) => `select 1 / (memory_approve('${o}', '${id}', (select jsonb_agg(jsonb_build_object('id', id, 'version', version, 'status', status)) from memories
  where id in (${ids.map(q).join(", ")}) or id = any (array(select unnest(staged_supersedes) from memories where id = '${id}'))),
  (select summary_norm from memories where id = '${id}'), true, 12)->>'outcome' = 'approved')::int`;
const says = (s: State, t: Row, status: string) => Object.values(s).find(r => r.status === status && normalizeText(r.summary) === normalizeText(t.summary));
const another = (o: string, t: Row, status: string, approved: boolean, onto?: Row) =>
  `select memory_write_batch('${o}', 0, 'Synthetic', ${op({ ...(onto ? { op: "merge", target: onto.id } : { op: "insert" }), status, staging: status === "staged", approved, summary: t.summary, summary_norm: normalizeText(t.summary), body: "a duplicate's words" })}, null)`;
const twin = (s: State, t: Row, status: string) => Object.values(s).find(r => r.id !== t.id && r.status === status && normalizeText(r.summary) === normalizeText(t.summary));
const CHANGES: Record<string, Change> = {
  "restore": { needs: "an archived memory, and no live one saying the same", sql: (o, t, s) => t.status === "archived" && !twin(s, t, "active") ? `select memory_restore_capped('${o}', '${t.id}', 0, null)` : null },
  "archive": { needs: "a live memory", sql: (o, t) => t.status === "active" ? put(o, t, { status: "archived", archive_reason: "FORGOTTEN", archived_at: new Date().toISOString() }) : null },
  "merge": { needs: "a live memory", sql: (o, t, _s, _i, n) => {
    if (t.status !== "active") return null;
    const id = randomUUID();
    return `${insert(o, [[id, `Synthetic merge ${n} ${id}`, "merged", "unapproved", { ...waiting, staged_supersedes: `{${t.id}}`, staged_reason: "MERGED" }]])}; ${approveSql(o, id, [id, t.id])}`;
  } },
  "supersede": { needs: "a live memory", sql: (o, t) => t.status === "active" ? `select memory_write_batch('${o}', 0, 'Synthetic', ${op({ op: "insert", status: "active", summary: `Synthetic newer ${t.id}`, summary_norm: normalizeText(`Synthetic newer ${t.id}`), supersedes: [t.id] })}, null)` : null },
  "refute": { needs: "a live memory", sql: (o, t, s, i) => { const c = randomUUID(); return t.status === "active" && s[i.m]?.status === "active" ? `${cycle(o, c)}; select memory_refute('${o}', '${i.m}', '${t.id}', '${c}', 0)` : null; } },
  "sleep merge": { needs: "a live memory", sql: (o, t, s, i) => {
    const c = randomUUID(), summary = `Synthetic sleep merge ${c}`;
    return t.status === "active" && s[i.m]?.status === "active" ? `${cycle(o, c)}; select consolidate_merge('${o}', 0, 'Synthetic', ${op({ op: "insert", status: "active", summary, summary_norm: normalizeText(summary) })}, null, '${c}', 0, '{${t.id},${i.m}}', true)` : null;
  } },
  "app forgets it": { needs: "a memory that isn't waiting", sql: (o, t) => t.status !== "staged" ? `update memories set status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now() where owner_id = '${o}' and id = '${t.id}'` : null },
  "edit text": { needs: "a memory", sql: (o, t, _s, _i, n) => put(o, t, { body: `edited elsewhere ${n}` }) },
  "edit summary": { needs: "a memory", sql: (o, t, _s, _i, n) => put(o, t, { summary: `${t.summary} v${n}`, summary_norm: normalizeText(`${t.summary} v${n}`) }) },
  "edit cues": { needs: "a memory", sql: (o, t, _s, _i, n) => put(o, t, {}, [`cue elsewhere ${n}`]) },
  "rule on": { needs: "a memory that isn't waiting or approved", sql: (o, t) => t.status !== "staged" && !t.approved ? put(o, t, { owner_approved: true }) : null },
  "rule off": { needs: "an approved memory", sql: (o, t) => t.approved ? put(o, t, { owner_approved: false }) : null },
  "approve": { needs: "a waiting memory", sql: (o, t, s) => t.status === "staged" ? approveSql(o, t.id, [t.id, ...t.replaces, twin(s, t, "active")?.id ?? t.id]) : null },
  "delete": { needs: "a memory", sql: (o, t) => `delete from memories where owner_id = '${o}' and id = '${t.id}'` },
  "its successor is deleted": { needs: "a memory that was replaced", sql: (o, t) => t.successor ? `delete from memories where owner_id = '${o}' and id = '${t.successor}'` : null },
  "app saves onto it": { needs: "a memory that isn't archived", sql: (o, t, _s, _i, n) => t.status !== "archived" ? `select memory_write_batch('${o}', 0, 'Synthetic', ${op({ op: "merge", status: t.status, target: t.id, staging: t.status === "staged", summary: t.summary, summary_norm: normalizeText(t.summary), body: `an app's words ${n}` })}, null)` : null },
  "edit type": { needs: "a memory", sql: (o, t) => put(o, t, { type: t.type === "procedural" ? "semantic" : "procedural" }) },
  "clear details": { needs: "a memory with details", sql: (o, t) => t.body === null ? null : put(o, t, { body: null }) },
  "edit importance": { needs: "a memory", sql: (o, t) => put(o, t, { salience: t.salience === 0.95 ? 0.2 : 0.95 }) },
  // The summary this memory has, again. An app's is new, and waits in Review where a live one already says it. What the owner types
  // is new where nothing live says it, is added to a live one they approved, and waits in Review beside a live one they didn't.
  "an app saves the same summary": { needs: "a summary not both live and waiting already", sql: (o, t, s) => { const at = !says(s, t, "active") ? "active" : !says(s, t, "staged") ? "staged" : null; return at && another(o, t, at, false); } },
  "the owner types the same summary": { needs: "a memory", sql: (o, t, s) => {
    const live = says(s, t, "active"), beside = says(s, t, "staged");
    return !live ? another(o, t, "active", true) : live.approved ? another(o, t, "active", true, live) : another(o, t, "staged", false, beside);
  } },
};
const STATUS_CHANGES = ["restore", "archive", "merge", "supersede", "refute", "sleep merge", "app forgets it", "approve", "delete", "its successor is deleted", "an app saves the same summary", "the owner types the same summary"];

// ---------------------------------------------------------------- what the owner decides, from the page
const embedder = createEmbedder("hash");
let db: ReturnType<typeof admin>;
const brainOf = (o: string, on = db) => new Brain(on, o, embedder, { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 0, confirmRule: async () => true });
type Action = { on: Start["page"][]; shows?: (page: State, i: Ids) => State; run: (o: string, page: State, i: Ids, on?: typeof db) => Promise<unknown> };
const seenOf = (r: Row) => ({ id: r.id, version: r.version, status: r.status });
/** What the web editor sends: every field, as the page had it, with what the owner changed. */
const save = (o: string, r: Row, over: object) => brainOf(o).update(r.id, { summary: r.summary, body: r.body, type: r.type, salience: r.salience, cues: r.cues, ...over, seen: seenOf(r) });
/** As reviewDuplicates() answers it (held to that by the first test here). */
const touches = (page: State, x: Row) => Object.values(page).filter(r => r.id === twin(page, x, "active")?.id || x.replaces.includes(r.id)).map(seenOf);
const approve = (replaceDuplicate: boolean) => (o: string, page: State, i: Ids) => brainOf(o).approve(i.x, { replaceDuplicate, seen: [seenOf(page[i.x]), ...touches(page, page[i.x])] });
const bulk = (action: string, ids: (i: Ids) => string[]) => (o: string, page: State, i: Ids) =>
  reviewBulk(db, o, { action, items: ids(i).map(id => ({ kind: "memory", id, seen: page[id].version })) }, 5000, async () => true);
const one = (i: Ids) => [i.x], several = (i: Ids) => [i.f1, i.x, i.f2];
const typed = (o: string, i: Ids, body: string | null, seen: Row[], on = db) => brainOf(o, on).write("web", [{ summary: i.summary, body, type: "procedural", salience: 0.95, cues: ["typed"] }], { seen: seen.map(seenOf) });
const otherType = (r: Row): MemoryType => r.type === "procedural" ? "episodic" : "procedural";
const ACTIONS: Record<string, Action> = {
  "edit text": { on: ["active", "archived", "staged"], run: (o, p, i) => save(o, p[i.x], { summary: `${p[i.x].summary} mine`, body: "my words" }) },
  "edit cues": { on: ["active", "archived", "staged"], run: (o, p, i) => save(o, p[i.x], { cues: ["my cue"] }) },
  "edit type": { on: ["active", "archived", "staged"], run: (o, p, i) => save(o, p[i.x], { type: otherType(p[i.x]) }) },
  "edit importance": { on: ["active", "archived", "staged"], run: (o, p, i) => save(o, p[i.x], { salience: 0.75 }) },
  "archive": { on: ["active"], run: (o, p, i) => brainOf(o).update(i.x, { status: "archived", seen: seenOf(p[i.x]) }) },
  "restore": { on: ["archived"], run: (o, p, i) => brainOf(o).update(i.x, { status: "active", seen: seenOf(p[i.x]) }) },
  "delete": { on: ["active", "archived"], run: (o, p, i) => brainOf(o).remove(i.x, seenOf(p[i.x])) },
  "rule on": { on: ["active", "archived"], run: (o, p, i) => brainOf(o).setOwnerApproved(i.x, true, seenOf(p[i.x])) },
  "rule off": { on: ["active", "archived"], run: (o, p, i) => brainOf(o).setOwnerApproved(i.x, false, seenOf(p[i.x])) },
  "approve": { on: ["staged"], run: approve(false) },
  "approve with replace": { on: ["staged"], run: approve(true) },
  "reject": { on: ["staged"], run: (o, p, i) => brainOf(o).reject(i.x, seenOf(p[i.x])) },
  "bulk approve": { on: ["staged"], run: bulk("approve", one) },
  "bulk reject": { on: ["staged"], run: bulk("reject", one) },
  "bulk approve several": { on: ["staged"], run: bulk("approve", several) },
  "bulk reject several": { on: ["staged"], run: bulk("reject", several) },
  // Typed as a new memory: the page shows nothing of the one already here, until it was refused once and shown.
  "save the same summary": { on: ["active", "archived"], shows: () => ({}), run: (o, _p, i, on) => typed(o, i, null, [], on) },
  "save other details": { on: ["active", "archived"], shows: () => ({}), run: (o, _p, i, on) => typed(o, i, "my words", [], on) },
  "save other details over the one shown": { on: ["active"], run: (o, p, i, on) => typed(o, i, "my words", [p[i.x]], on) },
};

// ---------------------------------------------------------------- what every cell must give, exactly
const REPLACED = ["MERGED", "SUPERSEDED", "REFUTED"];
/** All a memory says; the database counts every change of it, and every change of an archived one's place, in `version`. */
const tells = (r: Row) => JSON.stringify([r.summary, r.body, r.type, r.salience, r.valence, r.claim, r.approved, r.cues, r.autos, r.replaces, r.replacing]);
const place = (r: Row) => JSON.stringify([r.status, r.reason, r.successor]);
const movedOn = (a: Row, b: Row) => tells(a) !== tells(b) || (a.status === "archived" && place(a) !== place(b));
/** The account at one moment, and which memories aren't the ones the page showed any more. Worked out from what each step did, not from `version`. */
interface At { s: State; moved: Set<string> }
function then(at: At, next: State): { at: At; wrong: string[] } {
  const moved = new Set(at.moved), wrong: string[] = [];
  for (const b of Object.values(next)) {
    const a = at.s[b.id];
    if (!a) { moved.add(b.id); continue; }
    if (movedOn(a, b)) moved.add(b.id);
    if (movedOn(a, b) !== (a.version !== b.version)) wrong.push(`a change ${movedOn(a, b) ? "isn't counted" : "is counted for nothing"} in the version`);
  }
  return { at: { s: next, moved }, wrong };
}
interface Refusal { status: number; code: string | null; about: string[] }
/** What the caller is told: the memory it was about, as it is now; what a new one became (`id` null: a memory of its own); how many were
 *  decided; or just that it was done. */
type Answer = { memory: string } | { id: string | null; merged: boolean; staged: boolean; beside: string | null } | { count: number } | { done: true };
type Outcome = { no: Refusal } | { yes: State; told: Answer; added?: Omit<Row, "id"> };
const no = (status: number, code: string | null = null, ...about: string[]): Outcome => ({ no: { status, code, about } });
const changed = (...ids: string[]) => no(409, "memory_changed", ...ids);
const gone = no(404), toArchive = { status: "archived" as const, since: true };
const round = (n: number) => Math.round(n * 1000) / 1000;
const stronger = (r: Row) => round(Math.min(1, r.strength + 0.1 * (1 - r.strength)));
/** The account without a memory: one it replaced no longer names it, which is a change of its place in the archive. */
const without = (s: State, id: string): State => Object.fromEntries(Object.values(s).filter(r => r.id !== id).map(r => [r.id, r.successor === id ? { ...r, successor: null, version: r.version + 1 } : r]));
/** How far the version goes: one for each statement that changes what the memory says. That is its row, once, and its cues, once for
 *  those taken out by hand, once for the one made from its summary and once for those put in. Nothing else moves it. */
const row = (r: Row) => JSON.stringify([r.summary, r.body, r.type, r.salience, r.approved]);
const moves = (a: Row, b: Row, ...cues: boolean[]) => ({ ...b, version: a.version + [row(a) !== row(b), ...cues].filter(Boolean).length });
/** An edit or a rule change, over a memory that was merged or replaced meanwhile: refused with the one in use now. */
function replacedBy(page: State, s: State, x: string): Outcome | null {
  if (page[x].status === "archived" || s[x].status !== "archived" || !REPLACED.includes(s[x].reason!)) return null;
  let by = s[x].successor;
  if (!by) return changed(x);
  while (s[by].status === "archived" && s[by].successor) by = s[by].successor!;
  return no(409, "memory_replaced", by);
}
/** `first` is the account as the decision starts reading, `at` as its save goes ahead: the same, unless the change was still being saved. */
type Rule = (c: { page: State; first: At; at: At; i: Ids }) => Outcome;
const editing = (change: (r: Row) => Partial<Row>): Rule => ({ page, at: { s, moved }, i: { x } }) => {
  if (!s[x]) return gone;
  const instead = replacedBy(page, s, x) ?? (moved.has(x) ? changed(x) : null);
  if (instead) return instead;
  const b = s[x], now = { ...b, ...change(b) }, fresh = b.autos.length === 1 && normalizeText(b.autos[0]) === normalizeText(now.summary);
  return { yes: { ...s, [x]: moves(b, { ...now, autos: [now.summary] }, b.cues.length > 0, !fresh && b.autos.length > 0, true) }, told: { memory: x } };
};
const ruling = (approved: boolean): Rule => ({ page, first, at: { s, moved }, i: { x } }) =>
  !s[x] ? gone : first.moved.has(x) ? changed(x) : first.s[x].approved === approved ? { yes: s, told: { memory: x } }
    : replacedBy(page, s, x) ?? (moved.has(x) ? changed(x) : { yes: { ...s, [x]: moves(s[x], { ...s[x], approved }) }, told: { memory: x } });
const approving = (replace: boolean): Rule => ({ page, first, at: { s, moved }, i: { x } }) => {
  if (s[x]?.status !== "staged") return first.s[x]?.status === "staged" ? no(409) : gone;
  if (moved.has(x)) return changed(x);
  // Every memory it touches: as the page showed them, and as they are.
  const m = s[x], dup = twin(s, m, "active"), old = m.replaces.filter(id => s[id]);
  const shown = touches(page, page[x]).map(t => t.id), now = [...new Set([...(dup ? [dup.id] : []), ...old])];
  const off = [...new Set([...shown, ...now])].filter(id => !shown.includes(id) || !now.includes(id) || moved.has(id) || s[id].status !== page[id].status);
  if (off.length) return changed(...off);
  if (dup && !dup.approved && !replace) return no(409);
  let next = { ...s }, to = x;
  if (dup?.approved) {
    to = dup.id;
    const carried = m.cues.filter(c => !dup.cues.includes(c));
    next[to] = moves(dup, { ...dup, body: m.body ?? dup.body, strength: stronger(dup), evidence: dup.evidence + m.evidence, cues: [...dup.cues, ...carried].sort() }, ...carried.map(() => true));
    next = without(next, x);
  } else {
    if (dup) next[dup.id] = { ...dup, ...toArchive, reason: "SUPERSEDED", successor: x };
    next[x] = moves(m, { ...m, status: "active", approved: true, replaces: [], replacing: null });
  }
  const sources = m.replaces.map(id => next[id]).filter(r => r?.status === "active" && r.id !== to);
  if (sources.length && m.replacing === "MERGED") next[to] = { ...next[to], strength: Math.max(next[to].strength, ...sources.map(r => r.strength)),
    fires: sources.reduce((n, r) => n + r.fires, next[to].fires), evidence: sources.reduce((n, r) => n + r.evidence, next[to].evidence) };
  for (const r of sources) next[r.id] = { ...r, ...toArchive, reason: m.replacing === "MERGED" ? "MERGED" : "SUPERSEDED", successor: to };
  return { yes: next, told: { memory: to } };
};
const selection = (approve: boolean, ids: (i: Ids) => string[]): Rule => ({ at: { s, moved }, i }) => {
  const m = s[i.x];
  if (m?.status !== "staged") return gone;
  if (moved.has(i.x)) return changed(i.x);
  // One that replaces others, or that another memory says too, is decided on its own.
  if (m.replacing || m.replaces.length || twin(s, m, "active") || twin(s, m, "staged")) return no(409);
  let next = { ...s };
  for (const id of ids(i)) next = approve ? { ...next, [id]: moves(next[id], { ...next[id], status: "active", approved: true }) } : without(next, id);
  return { yes: next, told: { count: ids(i).length } };
};
/** A new memory typed by the owner; `shown` says which versions they had in front of them. */
const typing = (body: string | null, shown: boolean): Rule => ({ first, at: { s, moved }, i }) => {
  const find = (a: State, status: string) => Object.values(a).find(r => r.status === status && normalizeText(r.summary) === normalizeText(i.summary));
  // An app's own that the owner never approved, there when the save looked: theirs waits in Review beside it, even if that one changed since.
  const live = find(first.s, "active"), now = find(s, "active"), beside = live && !live.approved ? live.id : now && !now.approved ? now.id : null;
  const fresh = (status: "active" | "staged", approved: boolean): Outcome => ({ yes: s, told: { id: null, merged: false, staged: status === "staged", beside }, added: { version: 2, status, approved, reason: null, successor: null, since: false, summary: i.summary, body, type: "procedural",
    salience: 0.95, valence: 0, claim: null, evidence: 1, strength: 0.78, fires: 0, cues: ["typed"], autos: [i.summary], replaces: [], replacing: null } });
  const onto = (r: Row, approved: boolean, moved: Set<string>): Outcome => {
    const seen = shown && r.id === i.x;
    if (seen ? moved.has(r.id) : (body && r.body && r.body !== body) || (r.type === "procedural" && r.salience < 0.95)) return no(409, "memory_exists", r.id);
    const all = { ...r, body: body ?? r.body, approved: r.approved || approved, salience: Math.max(r.salience, 0.95), strength: stronger(r), evidence: r.evidence + 1,
      cues: [...new Set([...r.cues, "typed"])].sort(), autos: r.autos.length || r.cues.includes(i.summary) ? r.autos : [i.summary] };
    return { yes: { ...s, [r.id]: moves(r, all, all.cues.length + all.autos.length > r.cues.length + r.autos.length) }, told: { id: r.id, merged: true, staged: r.status === "staged", beside } };
  };
  const refused = live?.approved ? onto(live, true, first.moved) : null;
  if (refused && "no" in refused) return refused;
  if (beside) { const w = find(s, "staged"); return w ? onto(w, false, moved) : fresh("staged", false); }
  return now ? onto(now, true, moved) : fresh("active", true);
};
const RULES: Record<string, Rule> = {
  "edit text": editing(r => ({ summary: `${r.summary} mine`, body: "my words" })),
  "edit cues": editing(() => ({ cues: ["my cue"] })),
  "edit type": editing(r => ({ type: otherType(r) })),
  "edit importance": editing(() => ({ salience: 0.75 })),
  // Archived already, whoever did it: nothing to do.
  "archive": ({ page, first, at: { s, moved }, i: { x } }) => first.s[x]?.status === "archived" ? { yes: s, told: { memory: x } } : !s[x] ? gone
    : replacedBy(page, s, x) ?? (moved.has(x) ? changed(x) : { yes: s[x].status === "archived" ? s : { ...s, [x]: { ...s[x], ...toArchive, reason: "FORGOTTEN" } }, told: { memory: x } }),
  "restore": ({ first, at: { s, moved }, i: { x } }) => {
    if (s[x]?.status !== "archived") return !first.s[x] ? gone : first.s[x].status === "archived" ? no(409) : changed(x);
    if (moved.has(x)) return changed(x);
    if (twin(s, s[x], "active")) return no(409);
    return { yes: { ...s, [x]: { ...s[x], status: "active", reason: null, successor: null, since: false, version: s[x].version + 1 } }, told: { memory: x } };
  },
  "delete": ({ page, at: { s, moved }, i: { x } }) => !s[x] ? gone : moved.has(x) || s[x].status !== page[x].status ? changed(x) : { yes: without(s, x), told: { done: true } },
  "rule on": ruling(true),
  "rule off": ruling(false),
  "approve": approving(false),
  "approve with replace": approving(true),
  "reject": ({ at: { s, moved }, i: { x } }) => s[x]?.status !== "staged" ? gone : moved.has(x) ? changed(x) : { yes: without(s, x), told: { done: true } },
  "bulk approve": selection(true, one),
  "bulk reject": selection(false, one),
  "bulk approve several": selection(true, several),
  "bulk reject several": selection(false, several),
  "save the same summary": typing(null, false),
  "save other details": typing("my words", false),
  "save other details over the one shown": typing("my words", true),
};

/** `said` is the refusal, `gave` what came back when there was none. */
interface Cell { action: string; page: State; first: At; at: At; now: State; said: Refusal | null; gave: unknown; i: Ids }
/** Every way the account differs from what it must be, column by column. */
function differs(want: Omit<Row, "id">, got: Row, what: string): string[] {
  return (Object.keys(want) as (keyof Row)[]).filter(k => k === "strength" ? Math.abs(got.strength - want.strength) > 0.0021 : JSON.stringify(got[k]) !== JSON.stringify((want as Row)[k]))
    .map(k => `${what}: ${k} is ${JSON.stringify(got[k])}, not ${JSON.stringify((want as Row)[k])}`);
}
/** How the answer differs from what the caller has to be told. */
function answers(told: Answer, gave: any, want: State, added: Row | undefined, name: (id: string) => string): string[] {
  const off = (what: string, got: unknown, must: unknown) => JSON.stringify(got) === JSON.stringify(must) ? [] : [`answered ${what} ${JSON.stringify(got)}, not ${JSON.stringify(must)}`];
  if ("done" in told) return off("with", gave, true);
  if ("count" in told) return off("with", gave, { count: told.count });
  if ("memory" in told) {
    const w = want[told.memory];
    if (gave?.id !== w.id) return [`answered with ${name(gave?.id)}, not ${name(w.id)}`];
    return ([["version", w.version], ["status", w.status], ["summary", w.summary], ["body", w.body], ["type", w.type], ["owner_approved", w.approved], ["evidence_count", w.evidence],
      ["archive_reason", w.reason], ["superseded_by", w.successor]] as const).flatMap(([k, must]) => off(`with ${k}`, gave[k], must));
  }
  if (!Array.isArray(gave) || gave.length !== 1) return [`answered with ${JSON.stringify(gave)}, not one memory`];
  const [g] = gave, id = told.id ?? added?.id;
  return [...(g.id === id ? [] : [`answered with ${name(g.id)}, not ${told.id ? name(told.id) : "the new memory"}`]), ...off("merged", g.merged, told.merged), ...off("staged", g.staged, told.staged),
    ...off("held beside", g.held_beside ?? null, told.beside), ...off("superseded", g.superseded, [])];
}
function check({ action, page, first, at, now, said, gave, i }: Cell): string[] {
  const want = RULES[action]({ page, first, at, i }), was = at.s, wrong: string[] = [];
  const name = (id: string) => (Object.keys(i) as (keyof Ids)[]).find(k => i[k] === id) ?? "another memory";
  if ("no" in want) {
    const as = (r: Refusal) => `${r.status} ${r.code} about ${r.about.map(name).join(" or ") || "nothing"}`;
    if (!said) wrong.push(`went through, not refused with ${as(want.no)}`);
    else if (said.status !== want.no.status || said.code !== want.no.code || (want.no.about.length ? !want.no.about.includes(said.about[0]) : said.about.length)) wrong.push(`refused with ${as(said)}, not ${as(want.no)}`);
    if (JSON.stringify(was) !== JSON.stringify(now)) wrong.push("refused, and changed something");
    return wrong;
  }
  if (said) return [`refused with ${said.status} ${said.code} about ${said.about.map(name).join()}, not done`];
  const added = Object.values(now).filter(r => !was[r.id]);
  if (added.length !== (want.added ? 1 : 0)) wrong.push(`made ${added.length} new memories`);
  else if (want.added) wrong.push(...differs(want.added, added[0], "the new memory"));
  for (const b of Object.values(was)) {
    const w = want.yes[b.id], got = now[b.id];
    if (!w || !got) { if (!w !== !got) wrong.push(`${name(b.id)} is ${got ? "still there" : "gone"}`); continue; }
    wrong.push(...differs(w, got, name(b.id)));
  }
  return [...wrong, ...answers(want.told, gave, want.yes, added[0], name)];
}

// ---------------------------------------------------------------- what no cell may do, whatever RULES say
const words = (r: Row) => JSON.stringify([r.summary, r.body, r.type, r.salience, r.approved, r.cues, r.replaces, r.replacing]);
const looks = (r: Row) => JSON.stringify([r.status, r.reason, r.successor, words(r)]);
const rules = (s: State) => Object.values(s).filter(r => r.status === "active" && r.type === "procedural" && r.approved && r.salience >= 0.7).map(r => `${r.id} ${r.summary}`).sort();
/** What harm a decision that went through did, and, when the memory wasn't as the page showed it, how it differed. */
function harm({ action, page: full, at: { s: was }, now, said, i }: Cell): { wrong: string[]; through: string[] } {
  const wrong: string[] = [], through: string[] = [], page = ACTIONS[action].shows?.(full, i) ?? full;
  if (said) return { wrong, through };
  const by = action.startsWith("save ");
  for (const b of Object.values(was)) {
    const p = page[b.id], a = now[b.id], same = !!p && looks(p) === looks(b);
    if (!a) { if (!same) wrong.push("deleted, not as the page showed it"); continue; }
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    // Saying a note again makes it as important as it was typed; a rule isn't made so: it would open chats. Details typed for a memory
    // that has none write over nothing, and its summary, which is what a new chat gets, stays. Neither touches another word.
    const raised = by && b.type !== "procedural" && a.salience > b.salience, filled = by && b.body === null && a.body === "my words";
    if ((raised || filled) && words({ ...a, cues: b.cues, body: filled ? null : a.body, salience: raised ? b.salience : a.salience }) === words(b)) {
      if (raised) through.push(`${action}: a note already here gets more important`);
      if (filled) through.push(`${action}: a memory without details gets them`);
      continue;
    }
    const reworded = words({ ...a, cues: by ? b.cues : a.cues }) !== words(b);
    if (reworded && (!p || words(p) !== words(b))) wrong.push("wrote over words the page didn't show");
    if (a.status === "active" && b.status !== "active" && !same) wrong.push("brought to life, not as the page showed it");
    if (reworded && b.status === "active" && p?.status !== "active") wrong.push("changed a live memory the page didn't show live");
    if (reworded && b.status === "archived" && REPLACED.includes(b.reason!) && !same) wrong.push("the change went to a memory another one replaced");
    if (b.status !== "active" && a.status !== "active" && (a.successor !== b.successor || a.reason !== b.reason)) wrong.push("lost its successor");
    if (b.status === "active" && a.status !== "active" && !same) wrong.push("archived, not as the page showed it");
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
const ASLEEP = "it was live on the page with these very words, and was only archived by hand: the change is kept and the memory stays asleep, so no cue wakes it and no new chat opens with it (an app that has its id can still read it, with the change)";
const BARE_RULE = "they are the owner's own words and replace none, the summary that opens a chat stays, and it takes a recent sign-in";
const SAID_AGAIN = "saying it again is how a note gets more important, its words stay, and notes never open a chat";
const GOES_THROUGH: Record<string, string> = {
  "edit text: page active, now archived FORGOTTEN": ASLEEP,
  "edit cues: page active, now archived FORGOTTEN": ASLEEP,
  "edit type: page active, now archived FORGOTTEN": ASLEEP,
  "edit importance: page active, now archived FORGOTTEN": ASLEEP,
  "rule on: page active, now archived FORGOTTEN": ASLEEP,
  "rule off: page active, now archived FORGOTTEN": ASLEEP,
  "save other details: a memory without details gets them": BARE_RULE,
  "save other details over the one shown: a memory without details gets them": BARE_RULE,
  "save the same summary: a note already here gets more important": SAID_AGAIN,
  "save other details: a note already here gets more important": SAID_AGAIN,
};

// ---------------------------------------------------------------- running it
const owners: string[] = [], sessions: Session[] = [], watching: Session[] = [];
/** Each lane's own client: what `landing` holds is saved once, right after a save first looked for the memory with its summary. */
const landing: ((() => Promise<void>) | null)[] = [], clients: (typeof db)[] = [];
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(dbUrl).hostname), "only a local database");
  db = admin();
  for (let l = 0; l < LANES; l++) {
    const o = (await signUp()).id;
    owners.push(o); sessions.push(new Session()); await sessions[l].run("set synchronous_commit = off"); watching.push(new Session()); landing.push(null);
    clients.push(createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false }, global: { fetch: async (input, init) => {
      const answer = await fetch(input, init), land = landing[l];
      if (!land || !decodeURIComponent(String(input)).includes("summary_norm=eq.")) return answer;
      landing[l] = null;
      const said = await answer.text();
      await land();
      return new Response(said, answer);
    } } }));
    assert.ifError((await admin().from("brain_settings").upsert({ owner_id: o, review_writes: false })).error);
  }
});
after(() => { for (const s of [...sessions, ...watching]) s.end(); });

type Step = { change: string; on: On };
/** When the last change is saved: before the decision, while it is being made, or in the middle of a save, between what it reads. */
type When = "before" | "still saving" | "in the middle";
interface Plan { start: Start; steps: Step[]; when: When; actions: string[] }
let begun = 0;
async function begin(lane: number, start: Start): Promise<{ i: Ids; page: State }> {
  const o = owners[lane], i: Ids = { x: randomUUID(), c: randomUUID(), c2: randomUUID(), m: randomUUID(), f1: randomUUID(), f2: randomUUID(), summary: `Synthetic ${randomUUID()}` };
  const seeds: Seed[] = [[i.m, `${i.summary} other`, "another memory", "note"], ...start.seeds(i)];
  if (start.page === "staged") seeds.push([i.f1, `${i.summary} fresh rule`, "fresh", "unapproved", waiting], [i.f2, `${i.summary} fresh note`, "fresh", "note", waiting]);
  // Rows of thousands of cells are left behind dead; cleared away now and then, the tables stay as quick as they began.
  if (++begun % 2000 === 0) await sessions[lane].run("vacuum memories, memory_cues");
  return { i, page: await readState(sessions[lane], o, `begin; delete from memories where owner_id = '${o}'; delete from sleep_cycles where owner_id = '${o}'; ${insert(o, seeds)}; commit`) };
}
type Run = Action["run"];
const refusal = (e: any): Refusal => {
  if (typeof e?.status !== "number") throw e;
  return { status: e.status, code: e.code ?? null, about: e.memoryId ? [e.memoryId] : [] };
};
/** `last` is the change that isn't saved before the decision, `pending` the account with it, while it is held open. */
interface Made { i: Ids; page: State; first: At; at: At; wrong: string[]; last: string | null; pending: State | null }
/** The account after each first change, whatever its ids: enough to tell what can't happen next without making it again. */
const known = new Map<string, { i: Ids; s: State }>();
/** What a history lacks to happen; null when it can, or nobody knows yet. */
function lacks({ start, steps }: Plan): string | null {
  for (const [n, { change, on }] of steps.entries()) {
    const k = known.get(start.name + JSON.stringify(steps.slice(0, n)));
    if (!k) return null;
    const t = k.s[k.i[on]];
    if (!t || !CHANGES[change].sql("", t, k.s, k.i, n + 1)) return `${change}: ${t ? CHANGES[change].needs : "one that wasn't deleted"}`;
  }
  return null;
}
/** The history of a cell, but for a last change that isn't saved before the decision: that one's SQL. Or what the history lacks. */
async function history(lane: number, plan: Plan): Promise<Made | string> {
  const { start, steps, when } = plan, o = owners[lane];
  const missing = lacks(plan);
  if (missing) return missing;
  const { i, page } = await begin(lane, start), wrong: string[] = [];
  let at: At = { s: page, moved: new Set() };
  for (const [n, { change, on }] of steps.entries()) {
    known.set(start.name + JSON.stringify(steps.slice(0, n)), { i, s: at.s });
    const missing = lacks(plan);
    if (missing) return missing;
    const sql = CHANGES[change].sql(o, at.s[i[on]], at.s, i, n + 1)!;
    if (when !== "before" && n === steps.length - 1) return { i, page, first: at, at, wrong, last: sql, pending: null };
    const next = then(at, await readState(sessions[lane], o, sql));
    at = next.at; wrong.push(...next.wrong);
  }
  return { i, page, first: at, at, wrong, last: null, pending: null };
}
/** Saves the change that was held open, and holds it to being saved whole, beside whatever was decided before it. */
async function settle(lane: number, h: Made, now: State): Promise<string[]> {
  await sessions[lane].run("commit");
  const both = await readState(sessions[lane], owners[lane]), ids = new Set([h.first.s, h.pending!, now].flatMap(x => Object.keys(x)));
  const undone = [...ids].some(id => {
    const [was, theirs, ours, end] = [h.first.s, h.pending!, now, both].map(x => JSON.stringify(x[id]));
    return end !== (theirs !== was ? theirs : ours) || (theirs !== was && ours !== was);
  });
  h.pending = null;
  return undone ? ["the decision and the change were saved over each other"] : [];
}
/** Makes one decision on a history. `early`: it was done before the change still being saved, which it had no need to wait for. */
async function decide(lane: number, action: string, h: Made, when: When, run: Run): Promise<{ cell: Cell; wrong: string[]; early: boolean }> {
  const o = owners[lane], s = sessions[lane], { i, page, first } = h, wrong = [...h.wrong];
  let { at } = h, settled = false;
  const meanwhile = (next: State) => { const t = then(at, next); at = t.at; wrong.push(...t.wrong); };
  if (when === "in the middle") landing[lane] = async () => meanwhile(await readState(s, o, h.last!));
  if (when === "still saving") h.pending ??= await readState(s, o, `begin; ${h.last}`);
  let gave: unknown;
  const deciding = run(o, page, i, clients[lane]).then(done => { gave = done; return done === false ? { status: 404, code: null, about: [] } : null; }, refusal).finally(() => { settled = true; });
  if (h.pending) {
    // Until the decision waits for the change, or is done without waiting.
    while (!settled && await s.run("select exists (select 1 from pg_stat_activity where wait_event_type = 'Lock' and pg_backend_pid() = any(pg_blocking_pids(pid)))") !== "t") await new Promise(r => setTimeout(r, 2));
    if (settled) {
      // Done already, it is held to what it met: the account without the change, which nobody else sees yet.
      // Having changed nothing, it leaves that change open for the next decision.
      const said = await deciding, now = await readState(watching[lane], o);
      if (JSON.stringify(now) !== JSON.stringify(first.s)) wrong.push(...await settle(lane, h, now));
      return { cell: { action, page, first, at, now, said, gave, i }, wrong, early: true };
    }
    await s.run("commit");
    meanwhile(h.pending); h.pending = null;
  }
  const said = await deciding;
  assert.ok(!landing[lane], "the change landed in the middle of the save");
  return { cell: { action, page, first, at, now: await readState(s, o), said, gave, i }, wrong, early: false };
}
const stepsFor = (start: Start): Step[] => Object.keys(CHANGES).flatMap(change => (["x", ...start.others] as On[]).map(on => ({ change, on })));
const title = (p: Plan, action: string) => `${p.start.name} | ${p.steps.map(s => `${s.change}${s.on === "x" ? "" : s.on === "c" ? " (the other)" : " (the second source)"}`).join(", then ") || "nothing"}${p.when === "before" ? "" : ` (${p.when})`} | ${action}`;
interface Tally { cells: number; refused: number; early: Map<string, number>; skipped: Map<string, number>; wrong: Map<string, string[]>; differs: Set<string>; through: Map<string, number>; said: Map<string, number>; gave: Map<string, Map<string, number>> }
const count = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
async function table(plans: Plan[], instead?: (real: Run) => Run): Promise<Tally> {
  const t: Tally = { cells: 0, refused: 0, early: new Map(), skipped: new Map(), wrong: new Map(), differs: new Set(), through: new Map(), said: new Map(), gave: new Map() };
  let next = 0;
  await Promise.all(owners.map(async (o, lane) => {
    while (next < plans.length) {
      const p = plans[next++];
      let made: Awaited<ReturnType<typeof history>> | null = null;
      for (const action of p.actions) {
        // A decision that changed nothing leaves the very same history for the next one.
        made ??= await history(lane, p);
        if (typeof made === "string") { count(t.skipped, made, p.actions.length); break; }
        const real = ACTIONS[action].run, { cell, wrong, early } = await decide(lane, action, made, p.when, instead ? instead(real) : real);
        const h = harm(cell), off = check(cell), all = [...new Set([...wrong, ...off, ...h.wrong])];
        for (const l of off) t.differs.add(l.startsWith("answered ") ? "answer" : "account");
        t.cells++;
        if (cell.said) { t.refused++; count(t.said, `${cell.said.status} ${cell.said.code ?? "without a code"}${cell.said.about.length ? ", naming the memory" : ""}`); }
        if (early) count(t.early, cell.said ? "refused for a change already there" : JSON.stringify(cell.now) === JSON.stringify(cell.at.s) ? "nothing to do" : "touches nothing the change holds");
        // The rules as brain_wake itself gives them, wherever the decision moved them.
        if (!early && JSON.stringify(rules(cell.at.s)) !== JSON.stringify(rules(cell.now))) {
          const w = await brainOf(o).wake("Synthetic app", new Date());
          if (JSON.stringify(w.standing_rules.map(x => `${x.id} ${x.summary}`).sort()) !== JSON.stringify(rules(cell.now))) all.push("a new chat gets other rules");
        }
        if (all.length) t.wrong.set(title(p, action), all);
        for (const k of new Set(h.through)) count(t.through, k);
        if (p.when === "in the middle") {
          const added = Object.values(cell.now).find(r => !cell.at.s[r.id]);
          const g = t.gave.get(p.steps[0].change) ?? new Map<string, number>();
          count(g, cell.said ? `refused with ${cell.said.code}` : !added ? "added to the one here" : added.status === "staged" ? "waits in Review" : "a new memory");
          t.gave.set(p.steps[0].change, g);
        }
        if (p.when === "still saving" ? !made.pending : p.when !== "before" || JSON.stringify(cell.now) !== JSON.stringify(cell.at.s)) made = null;
      }
      if (made && typeof made !== "string" && made.pending) { const w = await settle(lane, made, made.first.s); if (w.length) t.wrong.set(title(p, "nothing"), w); }
    }
  }));
  return t;
}
const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
function report(name: string, plans: Plan[], t: Tally, skipped: number) {
  const n = plans.reduce((a, p) => a + p.actions.length, 0);
  console.log(`# ${name}: ${t.cells} cells, ${t.refused} refused, ${t.wrong.size} wrong; ${sum(t.skipped)} skipped`);
  const kinds = new Map<string, number>();
  for (const w of t.wrong.values()) for (const k of w) count(kinds, k);
  for (const [k, n] of [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`#   ${n} x ${k}`);
  for (const [k, n] of [...t.through].sort()) console.log(`#   goes through: ${k} (${n})`);
  for (const [k, n] of [...t.said].sort()) console.log(`#   refused: ${k} (${n})`);
  for (const [k, n] of [...t.early].sort()) console.log(`#   didn't wait: ${k} (${n})`);
  for (const [k, n] of [...t.skipped].sort()) console.log(`#   skipped, ${k} (${n})`);
  for (const [k, g] of t.gave) console.log(`#   ${k}: ${[...g].map(([o, n]) => `${o} (${n})`).join(", ")}`);
  assert.deepEqual([...t.wrong].slice(0, 40).map(([k, v]) => `${k}: ${v.join("; ")}`), []);
  assert.deepEqual([...t.through.keys()].filter(k => !GOES_THROUGH[k]), [], "every decision that goes through anyway is listed with its reason");
  assert.equal(t.cells + sum(t.skipped), n, "every cell was run or is counted as one that can't happen");
  assert.equal(sum(t.skipped), skipped, "exactly the histories that can't happen are skipped (SKIPPED)");
}
const plansFor = (start: Start, histories: Step[][], when: When, only: string[] = Object.keys(ACTIONS)): Plan[] =>
  histories.map(steps => ({ start, steps, when, actions: only.filter(a => ACTIONS[a].on.includes(start.page)) })).filter(p => p.actions.length);
const pairs = (s: Start) => stepsFor(s).flatMap(a => stepsFor(s).map(b => [a, b]));

// ---------------------------------------------------------------- wrong decisions the comparison has to catch
type Wrong = (real: Run) => Run;
/** What the database itself won't have (a second live memory with the same summary) just isn't done. */
const does = async (sql: string) => { const s = new Session(); await s.run(sql).catch(() => {}); s.end(); };
/** The decision as it should be, and something more; that alone, in its place; or a refusal, told otherwise. */
const also = (sql: (i: Ids) => string): Wrong => real => async (o, p, i, on) => { const done = await real(o, p, i, on); await does(sql(i)); return done; };
const only = (sql: (i: Ids) => string): Wrong => () => async (_o, _p, i) => { await does(sql(i)); };
const nothing: Wrong = () => async () => {};
const refusing = (tell: (e: any, i: Ids) => unknown): Wrong => real => async (o, p, i, on) => { try { return await real(o, p, i, on); } catch (e) { throw await tell(e, i); } };
const set = (of: "x" | "m" | "f1" | "f2", to: string) => (i: Ids) => `update memories set ${to} where id = '${i[of]}'`;
const drop = (of: "x" | "m") => (i: Ids) => `delete from memories where id = '${i[of]}'`;
/** The decision as it should be, told wrong. */
const telling = (tell: (done: any, i: Ids) => unknown): Wrong => real => async (o, p, i, on) => tell(await real(o, p, i, on), i);
/** Every memory of this cell's account, and no other lane's. */
const ours = (i: Ids) => `(select owner_id from memories where id = '${i.m}')`;
const ALL = Object.keys(ACTIONS), SAVES = ALL.filter(a => a.startsWith("save ")), STALE = "edit text";
/** What goes wrong, in which actions, and what was changed in between (nothing: the page is as it is). Each has to be caught in each,
 *  by check() alone, and by what the account holds or the refusal says: that the answer looks wrong too doesn't count. */
const MUTANTS: [name: string, actions: string[], wrong: Wrong, after?: string][] = [
  ["rejecting makes it a rule", ["reject", "bulk reject"], only(set("x", "status = 'active', owner_approved = true"))],
  ["a cue edit deletes another memory", ["edit cues"], also(drop("m"))],
  ["deleting deletes nothing", ["delete"], nothing],
  ["evidence counts 999", ["approve", "approve with replace", "save the same summary"], also(i => `update memories set evidence_count = 999 where owner_id = ${ours(i)} and id <> '${i.m}' and status = 'active'`)],
  ["nothing is saved", ALL, nothing],
  ["another memory is deleted", ALL, also(drop("m"))],
  ["another memory is put to sleep", ALL, also(set("m", "status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now()"))],
  ["one that waits becomes a rule", ALL.filter(a => ACTIONS[a].on.includes("staged") && !a.endsWith("several")), also(set("f1", "status = 'active', owner_approved = true"))],
  ["an edit loses its cues", ["edit text"], also(i => `delete from memory_cues where memory_id = '${i.x}' and not auto`)],
  ["another kind is saved", ["edit type"], also(set("x", "type = 'semantic'"))],
  ["it is made more important than was asked", ["edit importance", "rule on", "restore"], also(set("x", "salience = 1"))],
  ["archiving says it was merged", ["archive"], also(i => `update memories set archive_reason = 'MERGED', superseded_by = '${i.m}' where id = '${i.x}'`)],
  ["restoring takes the approval with it", ["restore"], also(set("x", "owner_approved = not owner_approved"))],
  ["taking a rule back deletes it", ["rule off"], also(drop("x"))],
  ["what an approval replaced loses its successor", ["approve", "approve with replace"], also(i => `update memories set superseded_by = null where superseded_by = '${i.x}'`)],
  ["one of a selection is left waiting", ["bulk approve several"], also(set("f2", "status = 'staged', owner_approved = false"))],
  ["one of a selection is archived, not deleted", ["bulk reject", "bulk reject several"], only(set("x", "status = 'archived', archive_reason = 'FORGOTTEN', archived_at = now()"))],
  ["a new memory loses a cue", SAVES, also(i => `delete from memory_cues where owner_id = ${ours(i)} and cue_text = 'typed'`)],
  ["archiving moves the version", ["archive"], also(set("x", "version = version + 1"))],
  ["what an approval archives gets a new version", ["approve", "approve with replace"], also(i => `update memories set version = version + 1 where owner_id = ${ours(i)} and superseded_by = '${i.x}'`)],
  ["strength alone moves the version", ["approve", "approve with replace", ...SAVES], also(i => `update memories set version = version + 1 where owner_id = ${ours(i)} and status <> 'archived' and strength <> 0.5`)],
  ["the version goes one too far", ["edit text", "edit cues", "edit type", "edit importance", "restore", "rule on", "rule off", "bulk approve", "bulk approve several"], also(set("x", "version = version + 1"))],
  ["a new memory starts at another version", SAVES, also(i => `update memories set version = 1 where owner_id = ${ours(i)} and id not in ('${i.m}', '${i.x}')`)],
  ["an out-of-date page goes through", ["edit text", "delete", "reject", "approve"], only(drop("x")), STALE],
  ["a refusal names another memory", ALL, refusing((e, i) => { e.memoryId = i.m; return e; }), STALE],
  ["a refusal has another code", ALL, refusing(e => { e.code = e.code === "memory_exists" ? "memory_changed" : "memory_exists"; return e; }), STALE],
  ["a refusal is any other 4xx", ALL, refusing(e => { e.status = 404; return e; }), STALE],
  ["a refusal leaves something behind", ALL, refusing(async (e, i) => { await does(set("m", "evidence_count = 2")(i)); return e; }), STALE],
  ["a page that is right is refused", ALL, () => async (_o, _p, i) => { throw new MemoryChanged(i.x); }],
];
/** Decisions made as they should be and answered wrong: caught by the answer. */
const LIES: typeof MUTANTS = [
  ["the answer is another memory", ALL.filter(a => !/^(delete|reject|bulk|save )/.test(a)), telling((d, i) => ({ ...d, id: i.m }))],
  ["the answer has another version", ALL.filter(a => !/^(delete|reject|bulk|save )/.test(a)), telling(d => ({ ...d, version: d.version + 1 }))],
  ["the answer is another memory", SAVES, telling(([d], i) => [{ ...d, id: i.m }])],
  ["merged is the wrong way round", SAVES, telling(([d]) => [{ ...d, merged: !d.merged }])],
  ["staged is the wrong way round", SAVES, telling(([d]) => [{ ...d, staged: !d.staged }])],
  ["the one it waits beside isn't said", SAVES, telling(([{ held_beside, ...d }]) => [held_beside ? d : { ...d, held_beside: d.id }])],
  ["the count is one too many", ALL.filter(a => a.startsWith("bulk")), telling(d => ({ count: d.count + 1 }))],
  ["nothing is said", ALL, telling(() => undefined)],
];
test("wrong decisions are caught, in every action", async () => {
  let cells = 0;
  const missed: string[] = [];
  for (const [by, list] of [["account", MUTANTS], ["answer", LIES]] as const) for (const [name, actions, wrong, change] of list) {
    for (const action of actions) {
      const plans = STARTS.flatMap(s => plansFor(s, [change ? [{ change, on: "x" }] : []], "before", [action])), t = await table(plans, wrong);
      cells += t.cells;
      if (!t.differs.has(by)) missed.push(`${name}: ${action}`);
    }
  }
  assert.deepEqual(missed, []);
  console.log(`# ${MUTANTS.length + LIES.length} mutants, ${[...MUTANTS, ...LIES].reduce((n, m) => n + m[1].length, 0)} with their actions, all caught (${cells} cells)`);
});
test("the versions Review sends are the ones the page was given", async () => {
  for (const start of STARTS.filter(s => s.page === "staged")) {
    const { i, page } = await begin(0, start);
    const given = (await brainOf(owners[0]).reviewDuplicates()).touches[i.x] ?? [];
    const sort = (l: { id: string }[]) => [...l].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(sort(touches(page, page[i.x])), sort(given), start.name);
  }
});
/** Cells whose history can't happen, by table. The log says what each lacks. A change that starts skipping more, or fewer, has to be looked at. */
const SKIPPED = { one: 1626, saving: 1626, middle: 199, two: 89999, twoSaving: 80913 };
test("one change in between, or none", async () => {
  const plans = STARTS.flatMap(s => plansFor(s, [[], ...stepsFor(s).map(x => [x])], "before")), t = await table(plans);
  report("one change", plans, t, SKIPPED.one);
  assert.deepEqual(Object.keys(GOES_THROUGH).filter(k => !t.through.has(k)), [], "nothing is listed that doesn't happen");
});
test("one change still being saved as the decision arrives", async () => {
  const plans = STARTS.flatMap(s => plansFor(s, stepsFor(s).map(x => [x]), "still saving"));
  report("still saving", plans, await table(plans), SKIPPED.saving);
});
test("one change landing in the middle of the owner's save, between what it reads", async () => {
  const plans = STARTS.flatMap(s => plansFor(s, stepsFor(s).map(x => [x]), "in the middle", Object.keys(ACTIONS).filter(a => a.startsWith("save "))));
  report("in the middle", plans, await table(plans), SKIPPED.middle);
});
test("every two changes in between, in either order", async () => {
  const plans = STARTS.flatMap(s => plansFor(s, pairs(s), "before"));
  report("two changes", plans, await table(plans), SKIPPED.two);
});
// Two changes, the second still being saved: stale-page-table-saving.test.ts.
