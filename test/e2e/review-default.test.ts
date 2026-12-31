// New accounts start with Review off (20270129000000_review_off_at_sign_up):
// what an app saves is there for the next app at once, and what always waits
// for the owner still waits. Accounts made before it keep what they had.
// Made-up accounts on a local database only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { acceptDisclaimer, acceptTerms, admin, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";

const dbUrl = process.env.LOCAL_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const PSQL = [dbUrl, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"];
const psql = (q: string) => execFileSync("psql", PSQL, { input: q, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
/** One more psql session, so two can be open at once. */
function session(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("psql", PSQL, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d); p.on("error", reject);
    p.on("close", code => code === 0 ? resolve(out.trim()) : reject(new Error(err)));
    p.stdin.end(sql);
  });
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const UP = readFileSync("supabase/migrations/20270129000000_review_off_at_sign_up.sql", "utf8");
const DOWN = readFileSync("supabase/rollback/20270129000000_review_off_at_sign_up_down.sql", "utf8");
const applyUp = () => psql(`begin;\n${UP}\ncommit;`);
const recorded = "insert into supabase_migrations.schema_migrations (version, name) values ('20270129000000', 'review_off_at_sign_up') on conflict do nothing;";

let h: Harness;
before(async () => {
  for (const url of [process.env.SUPABASE_URL!, dbUrl]) assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname), "only a local database");
  h = await startServer({ sharing: true });
});
// Whatever a test did to the database, the next file finds it as the migrations leave it.
after(async () => { try { applyUp(); psql(recorded); } finally { await h.stop(); } });

const fresh = () => signUp({ review: "default" });
const app = async (u: User, name = "Claude") => mcp(h, (await personalToken(h, u, "write", name)).token);
const settings = async (u: User) => (await web(h, u, "/me")).body.settings as { paused: boolean; onboarded: boolean; review_writes: boolean };
/** The stored setting: "true", "false", or "no row". */
const stored = (id: string) => psql(`select coalesce((select review_writes::text from public.brain_settings where owner_id = '${id}'), 'no row')`);
let n = 0;
/** Saves a made-up memory as an app and says whether it went in or waits. */
async function saves(u: User): Promise<"straight in" | "waits"> {
  const c = await app(u, `App ${++n}`);
  try {
    const word = `kestrel${n}`, w = await c.call("brain_write", { actor: "Claude", memories: [{ summary: `Synthetic: the ${word} box is green`, cues: [`${word} box`] }] });
    assert.equal(w.isError, false, w.text);
    const [id] = idsIn(w.text), status = (await web(h, u, `/memories/${id}`)).body.status;
    const woke = (await c.call("brain_sweep", { message: `where is the ${word} box` })).text.includes("is green");
    assert.deepEqual([status, woke], status === "active" ? ["active", true] : ["staged", false], "what it says and what wakes agree");
    assert.equal(/staged for review/.test(w.text), status === "staged", w.text);
    return status === "active" ? "straight in" : "waits";
  } finally { await c.close(); }
}

// ------------------------------------------------------------ a new account
test("a new account's first memory reaches the second app with no approval: README steps 1 to 4", async () => {
  const u = await fresh();
  assert.deepEqual(await settings(u), { paused: false, onboarded: false, review_writes: false });
  const first = await app(u, "Claude"), second = await app(u, "ChatGPT");
  await first.call("brain_wake", { actor: "Claude" });
  const saved = await first.call("brain_write", { actor: "Claude", memories: [{ summary: `My test word is "purple umbrella", and it means the handoff worked`, cues: ["purple umbrella", "test word", "handoff", "palabra de prueba"] }] });
  assert.doesNotMatch(saved.text, /review|approv/i, "nothing to approve");
  // The second app, in a fresh chat, asks exactly what the README says.
  const wake = (await second.call("brain_wake", { actor: "ChatGPT" })).text;
  const woke = await second.call("brain_sweep", { actor: "ChatGPT", session_id: /session_id: (\S+)/.exec(wake)![1], message: `What does "purple umbrella" mean in my brain?` });
  assert.match(woke.text, /the handoff worked/);
  const me = (await web(h, u, "/me")).body;
  assert.deepEqual([me.memory_count, me.staged_count], [1, 0]);
  await first.close(); await second.close();
});

test("what an app does on a new account takes effect at once, and what it archives can be restored", async () => {
  const u = await fresh(), c = await app(u);
  const ok = async (name: string, args: Record<string, unknown>) => { const r = await c.call(name, { actor: "Claude", ...args }); assert.equal(r.isError, false, `${name}: ${r.text}`); assert.doesNotMatch(r.text, /staged|waits? for/i, name); return r.text; };
  const [a, b] = idsIn(await ok("brain_write", { memories: [{ summary: "Synthetic: the ferry leaves at nine", cues: ["ferry time"] }, { summary: "Synthetic: the ferry dock has moved", cues: ["ferry dock"] }] }));
  const [link] = idsIn(await ok("brain_link_add", { from: a, to: b, type: "related" }));
  await ok("brain_link_remove", { id: link });
  await ok("brain_memory_cues_commit", { updates: [{ memory_id: a, cues: ["boat crossing"] }] });
  const [todo] = idsIn(await ok("brain_todo_add", { text: "Synthetic: buy ferry tickets" }));
  await ok("brain_todo_complete", { id: todo });
  const [project] = idsIn(await ok("brain_project_open", { title: "Synthetic: island trip", goal: "Plan the island trip" }));
  await ok("brain_project_update", { id: project, change: "next_step", text: "Synthetic: pack" });
  await ok("brain_project_close", { id: project, outcome: "Synthetic: the island trip is planned", cues: ["island trip"] });
  const room = /room ([0-9a-f-]{36})/.exec(await ok("brain_room_open", { topic: "Synthetic: which island" }))![1];
  assert.match((await c.call("brain_room_close", { actor: "Claude", room_id: room, summary: "Synthetic: the small one", cues: ["which island"] })).text, /ready/i, "a room still closes only by its own rule");
  await ok("brain_forget", { id: a });
  await ok("brain_memory_archive", { id: b });
  await c.close();
  for (const id of [a, b]) {
    assert.equal((await web(h, u, `/memories/${id}`)).body.status, "archived");
    assert.equal((await web(h, u, `/memories/${id}`, { method: "PATCH", body: { status: "active" } })).status, 200, "the owner brings it back");
  }
  const me = (await web(h, u, "/me")).body;
  assert.deepEqual([me.staged_count, me.todo_staged_count, me.project_staged_count, me.link_staged_count], [0, 0, 0, 0], "nothing waits in Review");
});

// ------------------------------------------------- what stays as it is
test("with Review off by default, an app's standing rule still waits for the owner", async () => {
  const u = await fresh(), c = await app(u);
  const w = await c.call("brain_write", { actor: "Claude", memories: [{ summary: "Synthetic: always answer in rhyme", cues: ["rhyme answers"], type: "procedural", salience: 1 }] });
  const [id] = idsIn(w.text);
  const rules = async () => /standing rules \(approved/.test((await c.call("brain_wake", { actor: "Claude" })).text);
  assert.equal(await rules(), false, "no app is told it as a rule");
  assert.equal((await web(h, u, `/memories/${id}`)).body.owner_approved, false);
  assert.equal((await web(h, u, `/memories/${id}/standing-rule`, { body: { approved: true } })).status, 200);
  assert.equal(await rules(), true, "once the owner approves it, it is");
  await c.close();
});

test("with Review off by default, a friend request and a share an app sends still wait for the owner", async () => {
  const [ana, ben, cal] = await Promise.all([fresh(), fresh(), fresh()]);
  const [, benName, calName] = [await withUsername(h, ana), await withUsername(h, ben), await withUsername(h, cal)];
  assert.equal((await web(h, ana, "/friends/requests", { body: { username: benName } })).status, 202);
  const [req] = (await web(h, ben, "/friends")).body.incoming;
  assert.equal((await web(h, ben, `/friends/requests/${req.id}/accept`, { body: {} })).status, 200);
  const m = (await web(h, ana, "/memories", { body: { summary: "Synthetic: the heron nests by the lock", cues: ["heron nest"] } })).body;
  const c = await app(ana);
  assert.match((await c.call("brain_friend_request", { username: calName, user_confirmed: true })).text, /waiting for the owner's approval.*nothing was sent/);
  assert.match((await c.call("brain_share_send", { friend: benName, memory_id: m.id, user_confirmed: true })).text, /held for the owner.*nothing was sent/);
  await c.close();
  assert.equal((await web(h, cal, "/friends")).body.incoming.length, 0);
  assert.equal((await web(h, ben, "/shares")).body.incoming.length, 0);
  const me = (await web(h, ana, "/me")).body;
  assert.deepEqual([me.friend_held_count, me.share_held_count], [1, 1], "both wait in the web app");
});

test("turning Review on asks for nothing and works at once; turning it off asks for the password", async () => {
  const short = await startServer({ reauthWindowMs: 1500 });
  try {
    const u = await fresh();
    await sleep(2500);   // the sign-in is no longer recent
    const set = (on: boolean, headers = {}) => web(short, u, "/settings", { method: "PATCH", body: { review_writes: on }, reauth: "none", headers });
    assert.equal((await set(true)).status, 200);
    assert.equal(await saves(u), "waits");
    const refused = await set(false);
    assert.deepEqual([refused.status, refused.body.code, stored(u.id)], [403, "reauth_required", "true"]);
  } finally { await short.stop(); }
});

test("Pause wins on a new account: nothing is saved or recalled", async () => {
  const u = await fresh(), c = await app(u);
  await c.call("brain_write", { actor: "Claude", memories: [{ summary: "Synthetic: the attic key is brass", cues: ["attic key"] }] });
  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { paused: true } })).status, 200);
  const w = await c.call("brain_write", { actor: "Claude", memories: [{ summary: "Synthetic: the cellar key is iron", cues: ["cellar key"] }] });
  assert.equal(w.isError, true); assert.match(w.text, /paused/);
  assert.doesNotMatch((await c.call("brain_sweep", { message: "attic key" })).text, /brass/);
  await c.close();
  assert.equal(psql(`select count(*) from public.memories where owner_id = '${u.id}'`), "1");
});

test("what waited in Review stays there when Review goes off, and can still be approved or rejected", async () => {
  const u = await signUp({ review: "on" }), c = await app(u);
  const [keep, drop] = idsIn((await c.call("brain_write", { actor: "Claude", memories: [{ summary: "Synthetic: the canoe is red", cues: ["canoe colour"] }, { summary: "Synthetic: the kayak is blue", cues: ["kayak colour"] }] })).text);
  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { review_writes: false } })).status, 200);
  assert.equal((await web(h, u, "/me")).body.staged_count, 2);
  const woke = async () => /canoe is red/.test((await c.call("brain_sweep", { message: "canoe colour" })).text);
  assert.equal(await woke(), false, "it doesn't slip in");
  assert.equal((await web(h, u, `/memories/${keep}/approve`, { body: {} })).status, 200);
  assert.ok((await web(h, u, `/memories/${drop}/reject`, { body: {} })).status < 300);
  assert.equal(await woke(), true);
  assert.equal((await web(h, u, "/me")).body.staged_count, 0);
  await c.close();
});

// ------------------------------- accounts made before, during and after it
/** Accepts what a sign-up in the web app accepts, for an account made another way. */
async function ready(id: string, email: string, password: string): Promise<User> {
  await acceptTerms(id); await acceptDisclaimer(id);
  const { createClient } = await import("@supabase/supabase-js");
  const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  assert.ifError(error);
  return { id, email, password, jwt: data.session!.access_token };
}
const made = async (confirmed = true) => {
  const email = `e2e-${randomUUID()}@example.com`, password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: confirmed });
  assert.ifError(error);
  return { id: data.user!.id, email, password };
};

test("every account made before the migration keeps what it has, whichever way its setting was held", async () => {
  psql(DOWN);
  const [on, off, none, unconfirmed] = [await signUp({ review: "on" }), await signUp(), await fresh(), await made(false)];
  assert.deepEqual([on, off, none, unconfirmed].map(u => stored(u.id)), ["true", "false", "no row", "no row"]);
  assert.equal((await settings(none)).review_writes, true);
  applyUp();
  assert.deepEqual([on, off, none, unconfirmed].map(u => stored(u.id)), ["true", "false", "no row", "no row"], "nothing stored changed");
  assert.deepEqual([(await settings(on)).review_writes, (await settings(off)).review_writes, (await settings(none)).review_writes], [true, false, true]);
  // The first row such an account gets, from whatever writes it first, says what it was told.
  const firsts: Record<string, (u: User) => Promise<unknown>> = {
    "an app's save": u => saves(u),
    "the tour": u => web(h, u, "/onboarding/tour", { body: { account: u.id } }),
    "finishing onboarding": u => web(h, u, "/settings", { method: "PATCH", body: { onboarded: true } }),
    "a pause": u => web(h, u, "/settings", { method: "PATCH", body: { paused: true } }).then(() => web(h, u, "/settings", { method: "PATCH", body: { paused: false } })),
    "the to-do order": async u => { const t = (await web(h, u, "/todos", { body: { text: "Synthetic: one" } })).body; await web(h, u, "/todos/order", { method: "PUT", body: { ids: [t.id] } }); },
    "the owner's own memory": u => web(h, u, "/memories", { body: { summary: "Synthetic: mine", cues: ["mine alone"] } }),
  };
  for (const [what, first] of Object.entries(firsts)) {
    const u = await fresh();
    psql(`delete from public.brain_settings where owner_id = '${u.id}'`);   // as an account made before it
    await first(u);
    assert.equal(stored(u.id), "true", what);
    assert.equal(await saves(u), "waits", `${what}: and an app's save waits`);
  }
  assert.equal(await saves(on), "waits"); assert.equal(await saves(off), "straight in"); assert.equal(await saves(none), "waits");
  // Confirming the address later makes no new account of it.
  assert.ifError((await admin().auth.admin.updateUserById(unconfirmed.id, { email_confirm: true })).error);
  assert.equal(await saves(await ready(unconfirmed.id, unconfirmed.email, unconfirmed.password)), "waits");
});

test("an account made after it has its answer stored from its first moment, whichever way it is made, and keeps it", async () => {
  applyUp();
  const viaSignUp = await fresh(), viaAdmin = await made(), unconfirmed = await made(false);
  assert.deepEqual([viaSignUp, viaAdmin, unconfirmed].map(u => stored(u.id)), ["false", "false", "false"]);
  for (const step of [{ onboarded: true }, { paused: true }, { paused: false }]) assert.equal((await web(h, viaSignUp, "/settings", { method: "PATCH", body: step })).body.review_writes, false);
  await web(h, viaSignUp, "/onboarding/tour", { body: { account: viaSignUp.id } });
  assert.equal(await saves(viaSignUp), "straight in");
  assert.equal(await saves(await ready(viaAdmin.id, viaAdmin.email, viaAdmin.password)), "straight in");
  // Applying it a second time changes nobody.
  const kept = await signUp({ review: "on" });
  applyUp();
  assert.deepEqual([stored(viaSignUp.id), stored(kept.id)], ["false", "true"]);
});

/** A sign-up as Supabase Auth's own role makes it: one row in auth.users. */
const row = (id: string) => `insert into auth.users (id, email, aud, role) values ('${id}', '${id}@example.com', 'authenticated', 'authenticated');`;

test("a sign-up at the very moment it is applied ends up on one side, never between", async () => {
  psql(DOWN);
  const before = randomUUID(), during = randomUUID();
  // The first is under way: the migration waits for it, and it is an account made before.
  const open = session(`begin; ${row(before)} select pg_sleep(1.5); commit;`);
  await sleep(500);
  const t = Date.now(), up = session(`begin;\n${UP}\nselect pg_sleep(1); commit;`).then(() => Date.now() - t);
  await sleep(200);
  // The second starts while the migration is not yet in place: it waits, and is a new account.
  const late = session(row(during));
  await Promise.all([open, late]);
  assert.ok(await up >= 1800, "the migration waited for the open sign-up");
  assert.deepEqual([stored(before), stored(during)], ["no row", "false"]);
  psql(`delete from auth.users where id in ('${before}', '${during}')`);
});

test("held up for longer than 5 seconds, it gives up and changes nothing", async () => {
  psql(DOWN);
  const id = randomUUID(), open = session(`begin; ${row(id)} select pg_sleep(6.5); commit;`);
  await sleep(500);
  await assert.rejects(session(`begin;\n${UP}\ncommit;`), /lock timeout/);
  await open;
  assert.equal(psql("select count(*) from pg_proc where proname = 'settings_at_sign_up'"), "0");
  applyUp();
  assert.equal(stored((await made()).id), "false", "run again, it goes in");
  psql(`delete from auth.users where id = '${id}'`);
});

test("if the row can't be written, the sign-up still works and Review is on", async () => {
  applyUp();
  psql("alter table public.brain_settings add constraint synthetic_refusal check (review_writes) not valid");
  let u: User;
  try { u = await fresh(); assert.equal(stored(u.id), "no row"); }
  finally { psql("alter table public.brain_settings drop constraint synthetic_refusal"); }
  assert.equal((await settings(u)).review_writes, true);
  assert.equal(await saves(u), "waits");
});

test("only the sign-up itself runs it: no app or signed-in person can", async () => {
  applyUp();
  assert.equal(psql("select string_agg(r || ':' || has_function_privilege(r, 'public.settings_at_sign_up()', 'execute'), ' ') from unnest(array['anon','authenticated']) r"), "anon:false authenticated:false");
});

test("the rollback gives new accounts Review on again and changes no account that exists", async () => {
  applyUp();
  const [born, on] = [await fresh(), await signUp({ review: "on" })];
  psql(recorded); psql(DOWN);
  assert.deepEqual([stored(born.id), stored(on.id)], ["false", "true"]);
  assert.equal(await saves(born), "straight in");
  const later = await fresh();
  assert.equal(stored(later.id), "no row"); assert.equal(await saves(later), "waits");
  assert.equal(psql("select count(*) from supabase_migrations.schema_migrations where version = '20270129000000'"), "0", "so a later push puts it back");
  applyUp();
  assert.deepEqual([stored(later.id), stored((await fresh()).id)], ["true", "false"]);
});
