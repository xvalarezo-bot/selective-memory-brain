// Dreams against the real server and local Supabase: a pass stages guesses
// for close, unlinked pairs and nothing else; re-runs, rejections, links and
// shared cues; invisibility until approval; approval making exactly one link;
// deleted and archived memories; pause; read-only connections; accounts and
// row-level security; the too-few guard; the caps; review on; concurrency;
// status and wake counts; export and import. All data is synthetic.
//
// The tests use the hash embedder, which matches shared words, with the
// harness's dream thresholds (0.6 related, 0.9 duplicate). The pairs below
// were chosen for it: CLOSE scores about 0.71, DUP about 0.91, KAYAK and
// SEDAN about 0.89, and every other pair under 0.45.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
let admin: ReturnType<typeof createClient>;
before(async () => {
  h = await startServer();
  admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
});
after(async () => { await h.stop(); });

const CLOSE = ["Synthetic: the beagle Biscuit hides under the bed during thunderstorms", "Synthetic: the beagle Biscuit shakes and hides when thunderstorms come"];
const DUP = ["Synthetic: greenhouse tomatoes want water every second morning", "Synthetic: greenhouse tomatoes want water every second morning in summer"];
const KAYAK = ["Synthetic: the kayak club paddles on Saturday mornings", "Synthetic: the kayak club paddles on Saturday mornings near the dam"];
const SEDAN = ["Synthetic: the old sedan needs new wiper blades", "Synthetic: the old sedan needs new wiper blades before winter"];
const FILLERS = [
  "Synthetic: quarterly tax folder lives in a blue cabinet",
  "Synthetic: violin lesson moved to Thursday evenings",
  "Synthetic: prefers aisle seats on long flights",
  "Synthetic: router sits in the hallway cupboard",
  "Synthetic: library card is for the central branch",
  "Synthetic: takes the 7:40 train most weekdays",
];
const WORDS = ["vexmoor", "quillant", "drovesk", "panthrel", "lumbrix", "torvane", "skelpin", "mordrak", "faybrel", "glintor",
  "hasquel", "brindov", "crelmop", "zuvarin", "yorpelt", "nivrask", "ostrabe", "plimbor", "rondquix", "sulvane"];
let cueN = 0;
/** One made-up cue word per memory, so no two memories share a cue unless a test says so. */
const freshCue = () => `${WORDS[cueN % WORDS.length]}${String.fromCharCode(97 + Math.floor(cueN++ / WORDS.length) % 26)}`;

type App = Awaited<ReturnType<typeof mcp>>;
async function app(u: User, name = "Claude", scope: "read" | "write" = "write", on = h): Promise<App> {
  return mcp(on, (await personalToken(on, u, scope, name)).token);
}
/** The owner saves memories in the web app (never staged), one fresh cue each unless given. */
async function seed(u: User, texts: string[], cues?: string[][], on = h): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, summary] of texts.entries()) {
    const r = await web(on, u, "/memories", { body: { summary, cues: cues?.[i] ?? [freshCue()] } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    ids.push(r.body.id);
  }
  return ids;
}
async function proposals(u: User): Promise<any[]> {
  const { data, error } = await admin.from("dream_proposals").select("*").eq("owner_id", u.id).order("score", { ascending: false });
  assert.ifError(error);
  return data ?? [];
}
async function linkRows(u: User): Promise<any[]> {
  const { data, error } = await admin.from("memory_links").select("*").eq("owner_id", u.id);
  assert.ifError(error);
  return data ?? [];
}
async function memRow(id: string): Promise<any> {
  const { data, error } = await admin.from("memories").select("id, status, strength, fire_count, last_fired_at").eq("id", id).single();
  assert.ifError(error);
  return data;
}
const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);
const run = (u: User, on = h) => web(on, u, "/dreams/run", { body: {} });

test("a pass stages a guess for a close unlinked pair and nothing for unrelated ones, once", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const [a, b] = await seed(u, CLOSE);
  await seed(u, FILLERS);

  const r = await claude.call("brain_dream", {});
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^compared 8 memories and staged 1 new dream \(0 already pending\)\./);
  assert.match(r.text, /Dreams are guesses, not facts: nothing was linked, merged or changed\. 1 dream now waits for the owner's review in the web app\./);
  assert.ok(!r.text.includes("beagle"), "apps learn counts, not what a dream proposes");

  const rows = await proposals(u);
  assert.equal(rows.length, 1);
  const [x, y] = pair(a, b);
  assert.equal(rows[0].a_id, x);
  assert.equal(rows[0].b_id, y);
  assert.equal(rows[0].kind, "related");
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[0].reason, "close in meaning, no link yet");
  assert.equal(rows[0].created_by, "Claude", "the pass records which app ran it");
  assert.ok(rows[0].score >= 0.6 && rows[0].score < 0.9, String(rows[0].score));
  assert.equal((await linkRows(u)).length, 0, "a dream is not a link");

  // Again, from another app and from the web: nothing new, no second row.
  const again = await (await app(u, "ChatGPT")).call("brain_dream", {});
  assert.match(again.text, /^compared 8 memories and found nothing new to propose\. 1 already pending\./);
  const w = await run(u);
  assert.equal(w.status, 200);
  assert.equal(w.body.outcome, "nothing_new");
  assert.equal(w.body.already_pending, 1);
  assert.equal((await proposals(u)).length, 1);

  // The owner sees both memories, the score, the reason; the count shows in /me, status and wake.
  const list = await web(h, u, "/dreams");
  assert.equal(list.body.dreams.length, 1);
  const d = list.body.dreams[0];
  assert.deepEqual([d.a.summary, d.b.summary].sort(), [...CLOSE].sort());
  assert.equal(d.a.status, "active");
  assert.equal((await web(h, u, "/me")).body.dream_pending_count, 1);
  assert.equal((await web(h, u, "/status")).body.dreams_pending, 1);
  assert.match((await claude.call("brain_status", {})).text, /dreams waiting for the owner's review: 1 /);
  assert.match((await claude.call("brain_wake", {})).text, /dreams waiting for the owner's review: 1 \(guesses only the owner can approve, in the web app\)/);
});

test("a very close pair is asked about as a possible duplicate, and approving it only links", async () => {
  const u = await signUp();
  const [a, b] = await seed(u, DUP);
  await seed(u, FILLERS.slice(0, 4));
  const r = await run(u);
  assert.equal(r.body.outcome, "staged");
  assert.equal(r.body.created, 1);
  const [p] = await proposals(u);
  assert.equal(p.kind, "duplicate");
  assert.match(p.reason, /may say the same thing/);
  assert.ok(p.score >= 0.9);

  const ok = await web(h, u, `/dreams/${p.id}/approve`, { body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.link.type, "related");
  assert.equal(ok.body.existed, false);
  const links = await linkRows(u);
  assert.equal(links.length, 1);
  assert.equal(links[0].status, "active");
  assert.equal(links[0].created_by, "web");
  assert.match(links[0].note, /^suggested by a dream \(similarity 0\.9\d\), approved by the owner$/);
  // Nothing destructive: both memories are still there and active.
  assert.equal((await memRow(a)).status, "active");
  assert.equal((await memRow(b)).status, "active");
  const after = (await proposals(u))[0];
  assert.equal(after.status, "approved");
  assert.equal(after.link_id, links[0].id);
  assert.ok(after.decided_at);
});

test("pairs that are linked (any type, approved or waiting) or share a cue are never proposed", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const [c1, c2] = await seed(u, CLOSE);
  const [k1, k2] = await seed(u, KAYAK);
  const [s1, s2] = await seed(u, SEDAN, [["wiper blades"], ["Wiper  Blades"]]);
  await seed(u, FILLERS.slice(0, 3));

  assert.equal((await claude.call("brain_link_add", { from: c2, to: c1, type: "contradicts" })).isError, false);
  // A link an app added while review is on still counts.
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } });
  const staged = await claude.call("brain_link_add", { from: k1, to: k2, type: "caused" });
  assert.match(staged.text, /staged for review/);
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: false } });

  const r = await run(u);
  assert.equal(r.body.outcome, "nothing_new", JSON.stringify(r.body));
  assert.equal((await proposals(u)).length, 0);
  void s1; void s2;
});

test("a rejected pair is never proposed again", async () => {
  const u = await signUp();
  const [a, b] = await seed(u, CLOSE);
  await seed(u, FILLERS);
  await run(u);
  const [p] = await proposals(u);
  assert.equal((await web(h, u, `/dreams/${p.id}/reject`, { body: {} })).status, 204);
  assert.equal((await web(h, u, `/dreams/${p.id}/reject`, { body: {} })).status, 404, "rejecting twice changes nothing");
  assert.equal((await web(h, u, `/dreams/${p.id}/approve`, { body: {} })).status, 409, "a rejected dream can't be approved");
  for (let i = 0; i < 2; i++) assert.equal((await run(u)).body.outcome, "nothing_new");
  const rows = await proposals(u);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "rejected");
  assert.deepEqual([rows[0].a_id, rows[0].b_id], pair(a, b));
  assert.equal((await web(h, u, "/dreams")).body.dreams.length, 0);
  assert.equal((await web(h, u, "/me")).body.dream_pending_count, 0);
});

test("a waiting dream is invisible to sweep, recall, search and the graph and strengthens nothing; approving makes one link", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const [a, b] = await seed(u, CLOSE, [["vexmoorish"], ["quillantic"]]);
  await seed(u, FILLERS);
  const before = [await memRow(a), await memRow(b)];
  await run(u);
  const [p] = await proposals(u);

  const wake = await claude.call("brain_wake", {});
  const session = /session_id: ([0-9a-f-]{36})/.exec(wake.text)![1];
  const sw = await claude.call("brain_sweep", { message: "vexmoorish", session_id: session, include_linked: true });
  assert.ok(sw.text.includes(a), sw.text);
  assert.ok(!sw.text.includes(b), "the dreamt partner does not come along");
  const rec = await claude.call("brain_recall", { query: "vexmoorish", include_linked: true });
  assert.ok(!rec.text.includes(b), rec.text);
  assert.match((await claude.call("brain_link_list", { id: a })).text, /\(no links\)/);
  assert.deepEqual((await web(h, u, "/links/among", { body: { ids: [a, b] } })).body.links, []);
  assert.deepEqual((await web(h, u, `/memories/${a}/links`)).body.links, []);
  const search = await web(h, u, "/search?q=quillantic");
  assert.ok(!JSON.stringify(search.body).includes(a));
  // The pass itself touched neither memory.
  const b0 = await memRow(b);
  assert.equal(b0.strength, before[1].strength);
  assert.equal(b0.fire_count, before[1].fire_count);
  assert.equal(b0.last_fired_at, before[1].last_fired_at);

  // Two approvals at once: one link, the same answer both times.
  const [r1, r2] = await Promise.all([
    web(h, u, `/dreams/${p.id}/approve`, { body: {} }), web(h, u, `/dreams/${p.id}/approve`, { body: {} }),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r1.body.link.id, r2.body.link.id);
  assert.deepEqual([r1.body.existed, r2.body.existed].sort(), [false, true]);
  assert.equal((await linkRows(u)).length, 1);
  assert.equal((await web(h, u, "/links/among", { body: { ids: [a, b] } })).body.links.length, 1);
  const linked = await claude.call("brain_sweep", { message: "vexmoorish", include_linked: true });
  assert.ok(linked.text.includes(b), "once approved, it is an ordinary link");
  // A third approval later still makes nothing new.
  assert.equal((await web(h, u, `/dreams/${p.id}/approve`, { body: {} })).body.existed, true);
  assert.equal((await linkRows(u)).length, 1);
});

test("approving after a memory was deleted is refused cleanly; archiving keeps the dream and marks it", async () => {
  const u = await signUp();
  const [c1] = await seed(u, CLOSE);
  const [k1] = await seed(u, KAYAK);
  await seed(u, FILLERS.slice(0, 4));
  assert.equal((await run(u)).body.created, 2);
  const rows = await proposals(u);
  const close = rows.find(r => r.a_id === c1 || r.b_id === c1);
  const kayak = rows.find(r => r.a_id === k1 || r.b_id === k1);

  assert.equal((await web(h, u, `/memories/${c1}`, { method: "DELETE" })).status, 204);
  const gone = await web(h, u, `/dreams/${close.id}/approve`, { body: {} });
  assert.equal(gone.status, 404);
  assert.match(gone.body.error, /no dream with that id waiting for review \(if one of its memories was deleted, the dream went with it\)/);
  assert.equal((await linkRows(u)).length, 0);

  assert.equal((await web(h, u, `/memories/${k1}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
  const list = (await web(h, u, "/dreams")).body.dreams;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, kayak.id);
  const archivedSide = list[0].a.id === k1 ? list[0].a : list[0].b;
  assert.equal(archivedSide.status, "archived", "the dream says its memory is archived");
  // An archived memory is not scanned, so a new pass proposes nothing with it.
  assert.equal((await run(u)).body.created, 0);
});

test("while paused a pass is refused and apps see no dreams; the owner still sees them", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  await seed(u, CLOSE);
  await seed(u, FILLERS);
  await run(u);
  const [p] = await proposals(u);
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });

  const r = await claude.call("brain_dream", {});
  assert.equal(r.isError, true);
  assert.match(r.text, /paused/);
  assert.equal((await run(u)).status, 423);
  assert.ok(!/dream/.test((await claude.call("brain_wake", {})).text));
  assert.ok(!/dream/.test((await claude.call("brain_status", {})).text));
  assert.equal((await web(h, u, "/dreams")).body.dreams.length, 1, "the owner still sees it");
  assert.equal((await web(h, u, `/dreams/${p.id}/approve`, { body: {} })).status, 423);
  assert.equal((await linkRows(u)).length, 0);

  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
  assert.equal((await web(h, u, `/dreams/${p.id}/approve`, { body: {} })).status, 200);
});

test("a read-only connection can't dream", async () => {
  const u = await signUp();
  await seed(u, CLOSE);
  await seed(u, FILLERS);
  const ro = await app(u, "Reader", "read");
  const { tools } = await ro.client.listTools();
  assert.ok(!tools.some(t => t.name === "brain_dream"));
  const r = await ro.call("brain_dream", {});
  assert.equal(r.isError, true);
  assert.equal((await proposals(u)).length, 0);
});

test("dreams never cross accounts", async () => {
  const u1 = await signUp(), u2 = await signUp();
  const [a1] = await seed(u1, CLOSE);
  await seed(u1, FILLERS);
  // u2 has the other half of the pair and the same fillers: no pair of its own.
  const [b2] = await seed(u2, [CLOSE[1]]);
  await seed(u2, FILLERS);
  await run(u1);
  assert.equal((await run(u2)).body.outcome, "nothing_new");
  const [p1] = await proposals(u1);
  assert.equal((await proposals(u2)).length, 0);

  // u2 can neither see, approve nor reject u1's dream.
  assert.equal((await web(h, u2, "/dreams")).body.dreams.length, 0);
  assert.equal((await web(h, u2, `/dreams/${p1.id}/approve`, { body: {} })).status, 404);
  assert.equal((await web(h, u2, `/dreams/${p1.id}/reject`, { body: {} })).status, 404);
  assert.equal((await proposals(u1))[0].status, "pending");

  // Row-level security: each user reads only their own rows and can write none.
  const as = (u: User) => createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, {
    auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${u.jwt}` } } });
  assert.equal((await as(u1).from("dream_proposals").select("id")).data?.length, 1);
  assert.equal((await as(u2).from("dream_proposals").select("id")).data?.length, 0);
  const upd = await as(u1).from("dream_proposals").update({ status: "approved" }).eq("id", p1.id).select("id");
  assert.ok(upd.error || !upd.data?.length, "owners can't change rows directly");
  const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
  assert.equal((await anon.from("dream_proposals").select("id")).data?.length ?? 0, 0);

  // The database itself refuses a pair across two accounts.
  const [x, y] = pair(a1, b2);
  const cross = await (admin.from("dream_proposals") as any).insert({ owner_id: u1.id, a_id: x, b_id: y, kind: "related", score: 0.7, reason: "test", created_by: "test" });
  assert.ok(cross.error, "a cross-account pair is impossible");
});

test("with too few memories a pass stages nothing and says so", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  await seed(u, [...CLOSE, ...FILLERS.slice(0, 2)]);
  const r = await claude.call("brain_dream", {});
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^not enough memories yet: a dream pass needs at least 5 active memories and found 4\. Nothing was staged\./);
  assert.equal((await run(u)).body.outcome, "too_few");
  assert.equal((await proposals(u)).length, 0);
});

test("the caps hold: new per pass, waiting in all, and memories scanned", async () => {
  const capped = await startServer({ dreams: { ...h.cfg.dreams, maxNew: 2, maxPending: 3 } });
  try {
    const u = await signUp();
    await seed(u, [...CLOSE, ...DUP, ...KAYAK, ...SEDAN, ...FILLERS], undefined, capped);
    const r1 = await run(u, capped);
    assert.equal(r1.body.created, 2);
    // Closest first.
    const firstScores = (await proposals(u)).map(p => p.score);
    assert.ok(Math.min(...firstScores) >= 0.85, String(firstScores));
    const r2 = await run(u, capped);
    assert.equal(r2.body.created, 1, "only room for one more waiting");
    assert.equal(r2.body.pending, 3);
    const r3 = await run(u, capped);
    assert.equal(r3.body.outcome, "inbox_full");
    assert.equal((await proposals(u)).length, 3);
  } finally { await capped.stop(); }

  const narrow = await startServer({ dreams: { ...h.cfg.dreams, maxScan: 6 } });
  try {
    const u = await signUp();
    // The pair saved first falls outside the six most recent memories.
    await seed(u, CLOSE, undefined, narrow);
    await seed(u, [...KAYAK, ...FILLERS.slice(0, 4)], undefined, narrow);
    const r = await run(u, narrow);
    assert.equal(r.body.scanned, 6);
    assert.equal(r.body.created, 1);
    assert.ok((await proposals(u))[0].reason);
    const k = (await web(narrow, u, "/dreams")).body.dreams[0];
    assert.deepEqual([k.a.summary, k.b.summary].sort(), [...KAYAK].sort());
  } finally { await narrow.stop(); }
});

test("dreams stage the same with review on or off, and wait for the owner either way", async () => {
  const u = await signUp();
  await seed(u, [...CLOSE, ...FILLERS]);
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: false } });
  const r = await (await app(u, "Claude")).call("brain_dream", {});
  assert.match(r.text, /staged 1 new dream/);
  assert.equal((await proposals(u))[0].status, "pending", "waits even with review off");
  assert.equal((await linkRows(u)).length, 0);

  const u2 = await signUp();
  await seed(u2, [...KAYAK, ...FILLERS]);
  await web(h, u2, "/settings", { method: "PATCH", body: { review_writes: true } });
  const r2 = await (await app(u2, "Claude")).call("brain_dream", {});
  assert.match(r2.text, /staged 1 new dream/);
  assert.equal((await proposals(u2))[0].status, "pending");
});

test("passes run at the same time apply once", async () => {
  const u = await signUp();
  await seed(u, [...CLOSE, ...KAYAK, ...FILLERS]);
  const results = await Promise.all([run(u), run(u), run(u), run(u)]);
  assert.ok(results.every(r => r.status === 200));
  assert.equal(results.reduce((n, r) => n + r.body.created, 0), 2);
  assert.equal((await proposals(u)).length, 2);
});

test("export holds every dream; import restores the rejections only", async () => {
  const u = await signUp();
  await seed(u, [...CLOSE, ...KAYAK, ...FILLERS]);
  await run(u);
  const rows = await proposals(u);
  assert.equal(rows.length, 2);
  await web(h, u, `/dreams/${rows[0].id}/reject`, { body: {} });
  const exp = (await web(h, u, "/export")).body;
  assert.equal(exp.dream_proposals.length, 2);
  assert.deepEqual(exp.dream_proposals.map((d: any) => d.status).sort(), ["pending", "rejected"]);

  const u2 = await signUp();
  const imp = await web(h, u2, "/import", { body: exp });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.equal(imp.body.dream_rejections, 1);
  const restored = await proposals(u2);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].status, "rejected");
  // The rejected pair stays rejected; the other is found again by a new pass.
  const r = await run(u2);
  assert.equal(r.body.created, 1);
  const after = await proposals(u2);
  assert.deepEqual(after.map(p => p.status).sort(), ["pending", "rejected"]);
  // Importing the same file again adds no second rejection.
  const again = await web(h, u2, "/import", { body: exp });
  assert.equal(again.body.dream_rejections, 0);
});

// All ten pairs pass the hash embedder threshold. Six are duplicate guesses
// and four (the longer fifth summary) are related guesses.
async function tenGuesses(u: User) {
  await seed(u, ["one", "two", "three", "four", "five with blue gloves and a long spade"]
    .map(n => "Synthetic: the garden team meets at the north entrance on Saturday morning for session " + n));
  assert.equal((await run(u)).body.created, 10);
  const dreams = (await web(h, u, "/dreams")).body.dreams;
  assert.equal(dreams.length, 10);
  assert.equal(dreams.filter((d: any) => d.kind === "duplicate").length, 6);
  assert.ok(dreams.every((d: any) => d.bulk_eligible));
  return dreams.map((d: any) => ({ kind: "dream", id: d.id }));
}

test("bulk approval of ten dream guesses only creates ten related links", async () => {
  const u = await signUp(), other = await signUp();
  const items = await tenGuesses(u);
  const snapshot = async () => {
    const { data, error } = await admin.from("memories").select("*").eq("owner_id", u.id).order("id");
    assert.ifError(error);
    return data;
  };
  const before = await snapshot();
  assert.deepEqual((await web(h, other, "/dreams")).body.dreams, []);
  const body = { action: "approve", items };
  assert.equal((await web(h, other, "/review/bulk", { body })).status, 404);
  assert.deepEqual(await web(h, u, "/review/bulk", { body }), { status: 200, body: { count: 10 } });
  assert.deepEqual(await snapshot(), before);
  const links = await linkRows(u);
  assert.equal(links.length, 10);
  assert.ok(links.every(l => l.type === "related" && l.status === "active"));
  assert.ok((await proposals(u)).every(p => p.status === "approved" &&
    links.some(l => l.id === p.link_id && l.from_id === p.a_id && l.to_id === p.b_id)));
  assert.deepEqual(await linkRows(other), []);
});

test("paused bulk approval matches single approval and bulk rejection suppresses both kinds on later passes", async () => {
  const u = await signUp();
  const items = await tenGuesses(u);
  const pause = (paused: boolean) => web(h, u, "/settings", { method: "PATCH", body: { paused } });
  await pause(true);
  assert.equal((await web(h, u, `/dreams/${items[0].id}/approve`, { body: {} })).status, 423);
  assert.equal((await web(h, u, "/review/bulk", { body: { action: "approve", items } })).status, 423);
  assert.deepEqual(await web(h, u, "/review/bulk", { body: { action: "reject", items } }),
    { status: 200, body: { count: 10 } });
  await pause(false);
  for (let i = 0; i < 2; i++) assert.equal((await run(u)).body.outcome, "nothing_new");
  const rows = await proposals(u);
  assert.equal(rows.length, 10);
  assert.ok(rows.every(p => p.status === "rejected" && !p.link_id));
  assert.deepEqual(await linkRows(u), []);
});
