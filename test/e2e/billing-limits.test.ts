// How much a free account may hold, on every way in, and the first 10 accounts,
// which stay free with the full limit. The real server and the local database;
// made-up accounts, and a stand-in for Stripe (fake-stripe.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";
import { FakeStripe } from "./fake-stripe.js";

const DB = process.env.LOCAL_DB_URL!;
const psql = (sql: string) => execFileSync("psql", [DB, "-X", "-qtA", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const FREE = 3, PAID = 6;
const FULL = (max: number, what = "") => `this brain holds at most ${max} active memories${what}; archive some first (ones that wait for review count too)`;
const NOTHING_SAVED = ", so nothing in this write was saved";

const stripe = new FakeStripe();
let h: Harness, off: Harness;
/** Every place among the first 10 is taken, by nobody: the accounts made after this are ordinary ones. */
const allPlacesTaken = () => psql("insert into public.billing_places (n) select g from generate_series(1, 10) g on conflict do nothing");
before(async () => {
  await stripe.start();
  h = await startServer({ maxMemories: PAID, sharing: true, billing: stripe.config({ freeMemories: FREE }) });
  off = await startServer({ maxMemories: PAID });
  allPlacesTaken();
});
after(async () => { allPlacesTaken(); await h.stop(); await off.stop(); await stripe.stop(); });

const app = async (u: User, on = h) => mcp(on, (await personalToken(on, u)).token);
const counts = async (u: User) => {
  const { data } = await admin().from("memories").select("status").eq("owner_id", u.id);
  const c = { active: 0, staged: 0, archived: 0 } as Record<string, number>;
  for (const m of data!) c[m.status]++;
  return c;
};
let n = 0;
const WORDS = ["kayak", "lantern", "violin", "glacier", "pepper", "saddle", "harbor", "thimble", "cactus", "anchor"];
const fresh = () => { const w = WORDS[n % WORDS.length]; return { summary: `Synthetic ${w} number ${++n}`, cues: [`${w} ${n}`] }; };
/** Adds memories, past any limit: the server without plans has the larger one. */
async function fill(u: User, many: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < many; i++) {
    const r = await web(off, u, "/memories", { body: fresh() });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    ids.push(r.body.id);
  }
  return ids;
}
/** As if the account had paid. */
const pays = (u: User) => psql(`insert into public.billing_accounts (owner_id, status, live, paid) values ('${u.id}', 'active', true, true)
  on conflict (owner_id) do update set status = 'active', live = true, paid = true`);
const placeOf = (u: { id: string }) => psql(`select n from public.billing_places where owner_id = '${u.id}'`);

// ------------------------------------------------------------- every way in
interface Way { name: string; /** What must be there first, besides the memories that fill the brain. */ set?: (u: User, ids: string[]) => Promise<any>; go: (u: User, ready: any) => Promise<{ ok: boolean; said: string }>; says: RegExp | string; adds?: number }
const ok = (r: { status: number; body: any }) => ({ ok: r.status < 300, said: r.body?.error ?? "" });
const said = (r: { text: string; isError: boolean }) => ({ ok: !r.isError, said: r.text });
const WAYS: Way[] = [
  { name: "an app saves", go: async u => said(await (await app(u)).call("brain_write", { memories: [fresh()] })), says: FULL(FREE, NOTHING_SAVED) },
  { name: "an app saves with Review on", set: async u => { await admin().from("brain_settings").update({ review_writes: true }).eq("owner_id", u.id); },
    go: async u => said(await (await app(u)).call("brain_write", { memories: [fresh()] })), says: FULL(FREE, NOTHING_SAVED) },
  { name: "an app's checkpoint", go: async u => said(await (await app(u)).call("brain_checkpoint", { memories: [fresh()] })), says: FULL(FREE, NOTHING_SAVED) },
  { name: "the web page", go: async u => ok(await web(h, u, "/memories", { body: fresh() })), says: FULL(FREE, NOTHING_SAVED) },
  { name: "bringing back an archived one", set: async u => {
    const [id] = await fill(u, 1);
    await web(off, u, `/memories/${id}`, { method: "PATCH", body: { status: "archived" } });
    return id;
  }, go: async (u, id) => ok(await web(h, u, `/memories/${id}`, { method: "PATCH", body: { status: "active" } })), says: FULL(FREE) },
  { name: "accepting what a friend shared", set: async u => {
    const friend = await signUp(), [mine, theirs] = [await withUsername(h, u), await withUsername(h, friend)];
    await web(h, friend, "/friends/requests", { body: { username: mine } });
    const req = (await web(h, u, "/friends")).body.incoming.find((r: any) => r.from.username === theirs);
    await web(h, u, `/friends/requests/${req.id}/accept`, { body: {} });
    const m = await web(h, friend, "/memories", { body: fresh() });
    return (await web(h, friend, "/shares", { body: { friend: mine, memory_id: m.body.id } })).body.id;
  }, go: async (u, id) => ok(await web(h, u, `/shares/${id}/accept`, { body: {} })), says: FULL(FREE) },
  { name: "closing a project, which saves its outcome", set: async u => /\[([0-9a-f-]{36})\]/.exec((await (await app(u)).call("brain_project_open", { title: "Synthetic shed", goal: "Build it" })).text)![1],
    go: async (u, id) => said(await (await app(u)).call("brain_project_close", { id, outcome: "Synthetic: the shed is built", cues: ["garden shed"] })), says: FULL(FREE, NOTHING_SAVED) },
  { name: "closing a meeting room, which saves its summary", set: async u => /room ([0-9a-f-]{36})/.exec((await (await app(u)).call("brain_room_open", { topic: "Synthetic picnic" })).text)![1],
    go: async (u, id) => ok(await web(h, u, `/rooms/${id}/close`, { body: { summary: "Synthetic: the picnic is on Sunday", cues: ["synthetic picnic"] } })), says: FULL(FREE, NOTHING_SAVED) },
  { name: "importing a file", go: async u => {
    const r = await web(h, u, "/import", { body: { version: 1, memories: [fresh()].map(m => ({ ...m, type: "semantic", status: "active" })) } });
    return { ok: r.status < 300 && !r.body.failed, said: JSON.stringify(r.body) };
  }, says: /the import stopped after 0 of 1 memories \(this brain holds at most 3 active memories.*importing the same file again finishes it/ },
];
for (const w of WAYS) test(`${w.name}: refused at the free limit, allowed below it and on the paid plan`, async () => {
  const at = async (many: number, plan?: "paid") => {
    const u = await signUp(), ids = await fill(u, many), ready = await w.set?.(u, ids);
    if (plan) pays(u);
    const before = await counts(u), r = await w.go(u, ready), now = await counts(u);
    return { ...r, added: now.active + now.staged - before.active - before.staged, archived: now.archived - before.archived };
  };
  const [full, room, paid, paidFull] = [await at(FREE), await at(FREE - 1), await at(FREE, "paid"), await at(PAID, "paid").catch(e => e as Error)];
  assert.equal(full.ok, false, full.said);
  if (typeof w.says === "string") assert.ok(full.said.includes(w.says), full.said); else assert.match(full.said, w.says);
  assert.doesNotMatch(full.said, /\bplan\b|paid|upgrade|price|\$/i, "no app and no chat is told to sell anything");
  assert.deepEqual([full.added, full.archived], [0, 0], "nothing was saved, and nothing lost");
  assert.deepEqual([room.ok, room.added], [true, 1], room.said);
  assert.deepEqual([paid.ok, paid.added], [true, 1], paid.said);
  // The paid plan has a limit too. (Two of the ways need a seventh memory first, which doesn't fit.)
  if (!(paidFull instanceof Error)) assert.deepEqual([paidFull.ok, paidFull.added], [false, 0], paidFull.said);
});

test("a restore in pieces stops at the limit, keeps what fit, and carries on once there is room", async () => {
  const u = await signUp();
  await fill(u, FREE - 1);
  const piece = (k: string) => ({ memories: [{ summary: `Synthetic restored ${k}`, cues: [`restored ${k}`], type: "semantic", status: "active" }] });
  const run = await web(h, u, "/import/runs", { body: { fingerprint: createHash("sha256").update(randomUUID()).digest("hex"), pieces: 2, memory_pieces: 2, memories: 2 } });
  const put = (i: number) => web(h, u, `/import/runs/${run.body.id}/pieces/${i}`, { method: "PUT", body: piece(String(i)) });
  assert.equal((await put(0)).status, 200);
  const stopped = await put(1);
  assert.match(stopped.body.error, /^piece 2 stopped after 0 of its 1 memories \(this brain holds at most 3 active memories/);
  assert.match((await web(h, u, `/import/runs/${run.body.id}`)).body.failed[0].message, /^this brain was full, so the restore stopped at piece 2\. Archive some/);
  assert.equal((await counts(u)).active, FREE);
  pays(u);
  const again = await put(1);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((await counts(u)).active, FREE + 1);
});

test("over the limit: nothing is taken away, and everything that adds no memory goes on working", async () => {
  const u = await signUp(), ids = await fill(u, FREE + 2), c = await app(u);
  assert.match((await c.call("brain_wake", { actor: "Synthetic" })).text, /session_id/);
  const { data: one } = await admin().from("memories").select("summary").eq("id", ids[0]).single();
  assert.match((await c.call("brain_recall", { id: ids[0] })).text, new RegExp(one!.summary));
  // One for one.
  const replace = { ...fresh(), claim_kind: "FACT", supersedes: [ids[0]] };
  const r = await c.call("brain_checkpoint", { memories: [replace] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(await counts(u), { active: FREE + 2, staged: 0, archived: 1 });
  // One for none, and two for one: refused, and then the one that was to go stays.
  for (const memories of [[fresh()], [{ ...fresh(), claim_kind: "FACT", supersedes: [ids[1]] }, fresh()]]) {
    const no = await c.call("brain_checkpoint", { memories });
    assert.ok(no.isError && no.text.includes(FULL(FREE, NOTHING_SAVED)), no.text);
  }
  assert.deepEqual(await counts(u), { active: FREE + 2, staged: 0, archived: 1 });
  // Saying a known thing again, editing, and sleep's merges.
  const { data: left } = await admin().from("memories").select("id, summary").eq("owner_id", u.id).eq("status", "active").order("created_at");
  const known = await c.call("brain_write", { memories: [{ summary: left![0].summary, cues: ["paddle club"] }] });
  assert.equal(known.isError, false, known.text);
  assert.equal((await web(h, u, `/memories/${left![1].id}`, { method: "PATCH", body: { body: "Synthetic detail." } })).status, 200);
  const cycle = /sleep cycle ([0-9a-f-]{36})/.exec((await c.call("brain_sleep")).text)![1];
  const merged = await c.call("brain_consolidate_commit", { cycle_id: cycle, merges: [{ ids: [left![0].id, left![1].id], summary: "Synthetic: two in one", cues: ["two in one", "merged"] }] });
  assert.equal(merged.isError, false, merged.text);
  assert.equal((await counts(u)).active, FREE + 1);
  // Archiving, deleting and the export.
  assert.equal((await web(h, u, `/memories/${left![2].id}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
  assert.equal((await web(h, u, `/memories/${left![3].id}`, { method: "DELETE" })).status, 204);
  assert.equal((await counts(u)).active, FREE - 1);
  assert.equal((await web(h, u, "/export")).status, 200);
  assert.equal((await c.call("brain_write", { memories: [fresh()] })).isError, false, "and there is room again");
});

test("with Review on, a change that waits counts while it waits, and saying yes to it needs no room", async () => {
  const u = await signUp({ review: "on" }), [first] = await fill(u, FREE - 1), c = await app(u);
  assert.equal((await c.call("brain_write", { memories: [{ ...fresh(), claim_kind: "FACT", supersedes: [first] }] })).isError, false);
  const { data } = await admin().from("memories").select("id").eq("owner_id", u.id).eq("status", "staged").single();
  assert.equal((await c.call("brain_write", { memories: [fresh()] })).isError, true, "two active and one waiting are three");
  assert.equal((await web(h, u, `/memories/${data!.id}/approve`, { body: {} })).status, 200);
  assert.deepEqual(await counts(u), { active: FREE - 1, staged: 0, archived: 1 });
});

test("many saves at once never pass the limit", async () => {
  const u = await signUp(), c = await app(u);
  await fill(u, FREE - 1);
  const rs = await Promise.all([...Array(4)].flatMap(() => [c.call("brain_write", { memories: [fresh()] }).then(r => !r.isError), web(h, u, "/memories", { body: fresh() }).then(r => r.status === 201)]));
  assert.equal(rs.filter(Boolean).length, 1);
  assert.equal((await counts(u)).active, FREE);
});

test("switched off, as it is unless someone sets it: the full limit for everyone, and no trace of a plan", async () => {
  const u = await signUp();
  await fill(u, PAID);
  const me = await web(off, u, "/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.memory_limit, PAID);
  assert.ok(!("plan" in me.body));
  for (const what of ["check", "checkout", "cancel", "portal"]) assert.equal((await web(off, u, `/billing/${what}`, { body: {} })).status, 404, what);
  assert.equal((await fetch(`${off.base}/stripe/webhook`, { method: "POST", body: "{}" })).status, 404);
  const health = await (await fetch(`${off.base}/health`)).json() as any;
  assert.deepEqual([health.billing, "billing_ready" in health], ["off", false]);
  assert.match(await (await fetch(`${off.base}/legal/refunds?lang=en`)).text(), /there is no paid plan today/);
  const onHealth = await (await fetch(`${h.base}/health`)).json() as any;
  assert.deepEqual([onHealth.billing, onHealth.billing_ready], ["on", true]);
  assert.match(await (await fetch(`${h.base}/legal/refunds?lang=en`)).text(), /\$9 /);
});

test("what the page is told: free with its limit, paid, and free for good", async () => {
  const plan = async (u: User) => { const b = (await web(h, u, "/me")).body; assert.equal(b.memory_limit, b.plan.limit); return b.plan; };
  const u = await signUp();
  await fill(u, 1);
  const offer = { month: 900, year: 9000, currency: "usd" }, base = { used: 1, free_limit: FREE, paid_limit: PAID, refund_days: 14, subscription: null, customer: false };
  assert.deepEqual(await plan(u), { ...base, kind: "free", limit: FREE, offer });
  psql(`update public.billing_places set owner_id = '${u.id}' where n = 4`);
  assert.deepEqual(await plan(u), { ...base, kind: "kept_free", limit: PAID, offer: null });
  await fill(u, FREE);
  assert.equal((await (await app(u)).call("brain_write", { memories: [fresh()] })).isError, false, "past the free limit");
  const asked = stripe.asked.length, buy = await web(h, u, "/billing/checkout", { body: { every: "month", amount: 900, account: u.id } });
  assert.deepEqual([buy.status, buy.body.error], [409, "This account stays free, with the full limit. There is nothing to buy."]);
  assert.equal(stripe.asked.length, asked, "Stripe was asked nothing");
});

test("if the plan can't be read, the save is refused and says so, and reading goes on", async () => {
  const u = await signUp(), c = await app(u), [id] = await fill(u, 1);
  psql("alter function public.billing_plan(uuid) rename to billing_plan_away; notify pgrst, 'reload schema'");
  try {
    await new Promise(r => setTimeout(r, 800));
    assert.match((await c.call("brain_write", { memories: [fresh()] })).text, /your plan couldn't be checked just now, so nothing was saved; try again in a moment/);
    assert.equal((await web(h, u, "/memories", { body: fresh() })).status, 503);
    assert.equal((await c.call("brain_recall", { id })).isError, false);
    const me = await web(h, u, "/me");
    assert.equal(me.status, 200);
    assert.ok(!("plan" in me.body));
  } finally { psql("alter function public.billing_plan_away(uuid) rename to billing_plan; notify pgrst, 'reload schema'"); await new Promise(r => setTimeout(r, 800)); }
  assert.equal((await counts(u)).active, 1);
});

// ------------------------------------------------------------- the first 10
const empty = () => psql("delete from public.billing_places");
const taken = () => Number(psql("select count(*) from public.billing_places"));
const make = async (confirm: boolean) => {
  const { data, error } = await admin().auth.admin.createUser({ email: `e2e-${randomUUID()}@example.com`, password: `pw-${randomUUID()}`, email_confirm: confirm });
  assert.ifError(error);
  return data.user!;
};
const confirm = async (id: string) => assert.ifError((await admin().auth.admin.updateUserById(id, { email_confirm: true })).error);

test("a dozen and two accounts at once: ten get a place each, one to ten, and the others none", async () => {
  empty();
  const made = await Promise.all([...Array(14)].map(() => make(true)));
  const places = made.map(placeOf).filter(Boolean).map(Number).sort((a, b) => a - b);
  assert.deepEqual(places, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(taken(), 10);
});

test("for the last place, one waits for the other, and only one gets it", async () => {
  for (const first of ["commits", "fails"] as const) {
    empty();
    psql("insert into public.billing_places (n) select g from generate_series(1, 9) g");
    const [a, b] = [await make(false), await make(false)];
    const p = spawn("psql", [DB, "-X", "-qtA", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "inherit"] });
    const ended = new Promise(r => p.on("exit", r)), got = new Promise<void>(r => p.stdout.on("data", d => { if (String(d).includes("held")) r(); }));
    p.stdin.write(`begin; update auth.users set email_confirmed_at = now() where id = '${a.id}'; select 'held';\n`);
    await got;
    let done = false;
    const second = confirm(b.id).then(() => { done = true; });
    for (let i = 0; i < 100 && psql("select count(*) from pg_locks where locktype = 'advisory' and not granted") === "0"; i++) await new Promise(r => setTimeout(r, 30));
    assert.equal(done, false, "it waits");
    p.stdin.end(first === "commits" ? "commit;\n" : "rollback;\n");
    await Promise.all([ended, second]);
    assert.deepEqual([placeOf(a), placeOf(b)], first === "commits" ? ["10", ""] : ["", "10"], first);
  }
});

test("an account without a confirmed email takes no place until it is confirmed, and confirming again takes no second one", async () => {
  empty();
  const a = await make(false), b = await make(true);
  assert.deepEqual([placeOf(a), placeOf(b)], ["", "1"]);
  await confirm(a.id);
  assert.equal(placeOf(a), "2");
  psql(`update auth.users set email_confirmed_at = now() where id in ('${a.id}', '${b.id}')`);
  assert.equal(taken(), 2);
});

test("a deleted account's place is used up: nobody moves in, and nobody moves up", async () => {
  empty();
  const users = [await signUp(), await signUp()];
  const r = await web(h, users[0], "/account", { method: "DELETE", body: { confirm: "delete my brain" } });
  assert.equal(r.status, 204, JSON.stringify(r.body));
  assert.equal(psql("select n || ':' || coalesce(owner_id::text, 'gone') from public.billing_places order by n"), `1:gone\n2:${users[1].id}`);
  const next = await make(true);
  assert.equal(placeOf(next), "3");
  psql("insert into public.billing_places (n) select g from generate_series(4, 10) g");
  const made = await Promise.all([make(true), make(true)]);
  assert.deepEqual(made.map(placeOf), ["", ""]);
});

test("a place that can't be given never stops a sign-up", async () => {
  empty();
  psql("alter table public.billing_places add constraint made_up_trouble check (n > 99) not valid");
  let u: User;
  try { u = await signUp(); } finally { psql("alter table public.billing_places drop constraint made_up_trouble"); }
  assert.equal(placeOf(u), "");
  assert.equal((await web(h, u, "/me")).status, 200);
});

test("nobody but the server reads a plan or a place, and not even the server gives one", async () => {
  const u = await signUp(), rest = async (key: string, path: string, init: { method?: string; body?: unknown } = {}) =>
    (await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { apikey: process.env.SUPABASE_ANON_KEY!, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: init.body ? JSON.stringify(init.body) : undefined })).status;
  const none = "00000000-0000-0000-0000-000000000000";
  const calls: [string, unknown][] = [["billing_plan", { p_owner: u.id }], ["billing_customer", { p_owner: u.id, p_customer: "cus_x" }], ["billing_ask", { p_owner: u.id }],
    ["billing_save", { p_owner: u.id, p_customer: "cus_x", p_ticket: 1, p: {} }], ["billing_claim", { p_owner: u.id, p_claim: none }], ["billing_claim_done", { p_owner: u.id, p_claim: none, p_checkout: null }],
    ["billing_forget", { p_owner: u.id, p_customer: "cus_x" }], ["billing_place_take", {}]];
  for (const [who, key] of [["nobody", process.env.SUPABASE_ANON_KEY!], ["the account itself", u.jwt]] as const) {
    for (const t of ["billing_accounts", "billing_places"]) {
      assert.ok([401, 403].includes(await rest(key, `${t}?select=*`)), `${who} reads ${t}`);
      assert.ok([401, 403].includes(await rest(key, t, { body: { owner_id: u.id } })), `${who} writes ${t}`);
      assert.ok([401, 403].includes(await rest(key, `${t}?owner_id=eq.${u.id}`, { method: "PATCH", body: { owner_id: u.id } })), `${who} changes ${t}`);
    }
    for (const [fn, args] of calls) assert.ok([401, 403, 404].includes(await rest(key, `rpc/${fn}`, { body: args })), `${who} calls ${fn}`);
  }
  for (const r of [await admin().from("billing_places").insert({ n: 9, owner_id: u.id }), await admin().from("billing_places").update({ owner_id: u.id }).eq("n", 9), await admin().from("billing_places").delete().gte("n", 0)])
    assert.equal(r.error?.code, "42501", "the server can't give a place, move one or take one");
});

test("undone and put in again, the database is the same; the first 10 are then the earliest confirmed accounts; and it isn't undone while someone pays", async () => {
  const DOWN = readFileSync("supabase/rollback/20270202000000_billing_down.sql", "utf8"), UP = readFileSync("supabase/migrations/20270202000000_billing.sql", "utf8");
  const again = () => psql(`begin;\n${UP}\ninsert into supabase_migrations.schema_migrations (version, name) values ('20270202000000', 'billing') on conflict do nothing;\nnotify pgrst, 'reload schema';\ncommit;`);
  const schema = (without = "") => psql(`select string_agg(x, E'\\n' order by x) from (
    select format('%s %s %s', table_name, column_name, data_type) x from information_schema.columns where table_schema = 'public'
    union all select p.oid::regprocedure || md5(prosrc) || coalesce(proacl::text, '') from pg_proc p where pronamespace = 'public'::regnamespace
    union all select conrelid::regclass || conname || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace
    union all select relname || relrowsecurity || coalesce(relacl::text, '') from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
    union all select tgrelid::regclass || pg_get_triggerdef(oid) from pg_trigger where not tgisinternal and tgrelid = 'auth.users'::regclass
    union all select indexdef from pg_indexes where schemaname = 'public') s${without}`);
  const full = schema(), u = await signUp();
  pays(u);
  assert.throws(() => psql(DOWN), /an account still has a subscription: cancel it at Stripe first; nothing was changed/);
  assert.equal(schema(), full);
  psql("update public.billing_accounts set live = false, paid = false");
  for (let i = 0; i < 10; i++) await make(true);   // enough for all ten places
  // Four accounts older than any other here; one of them never confirmed its email.
  const old = [await make(true), await make(true), await make(false), await make(true)];
  for (const [i, year] of [2003, 2001, 2000, 2002].entries()) psql(`update auth.users set created_at = '${year}-01-01' where id = '${old[i].id}'`);
  try {
    psql(`${DOWN}\nnotify pgrst, 'reload schema';`);
    const gone = schema(" where x ilike '%billing%'");
    assert.equal(gone, "", "nothing of it is left");
    // The two functions it changed are word for word what the migration before wrote.
    const before = (file: string, fn: string) => { const s = readFileSync(`supabase/migrations/${file}`, "utf8"), i = s.indexOf(`create or replace function public.${fn}(`); return s.slice(s.indexOf("$$", i) + 2, s.indexOf("$$;", i)); };
    for (const [file, fn] of [["20270130000000_approve_keeps_update.sql", "memory_write_batch"], ["20270116000000_resume_impossible_merge.sql", "consolidate_merge"]])
      assert.equal(psql(`select md5(prosrc) from pg_proc where proname = '${fn}' and pronamespace = 'public'::regnamespace`), createHash("md5").update(before(file, fn)).digest("hex"), fn);
    await new Promise(r => setTimeout(r, 800));
    assert.equal((await web(off, u, "/memories", { body: fresh() })).status, 201, "a server without plans works without the tables");
    await signUp();
  } finally { again(); await new Promise(r => setTimeout(r, 800)); }
  assert.equal(schema(), full);
  assert.deepEqual(old.map(placeOf), ["3", "1", "", "2"], "by when they signed up");
  assert.equal(taken(), 10);
  await confirm(old[2].id);
  assert.equal(placeOf(old[2]), "", "too late: all ten are taken");
});
