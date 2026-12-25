// Making a standing rule, or changing one, needs a sign-in from the last few
// minutes, on every route that can do it. Taking a rule back doesn't. The real
// server and a local Supabase; every account and memory is made up.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { admin, freshSignIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { normalizeText } from "../../src/text.js";

const WINDOW_MS = 3000;
let h: Harness;
/** Accounts whose sign-in is no longer recent, made together so the wait is once. */
const aged: User[] = [];
before(async () => {
  h = await startServer({ reauthWindowMs: WINDOW_MS });
  aged.push(...await Promise.all(Array.from({ length: 8 }, () => signUp())));
  await new Promise(r => setTimeout(r, WINDOW_MS + 1500));
});
after(async () => { await h.stop(); });

async function seed(u: User, over: Record<string, unknown> = {}) {
  const summary = `Synthetic note ${randomUUID()}`;
  const { data, error } = await admin().from("memories").insert({ owner_id: u.id, summary, summary_norm: normalizeText(summary), body: "Synthetic details",
    type: "procedural", status: "active", salience: 0.9, owner_approved: true, ...over }).select("id").single();
  assert.ifError(error);
  return data!.id as string;
}
const row = async (id: string) => {
  const { data, error } = await admin().from("memories").select("summary, body, type, status, salience, owner_approved").eq("id", id).single();
  assert.ifError(error);
  return data!;
};
const stale = async () => aged.pop()!;
type Call = { path: string; method?: string; body?: unknown };
const send = (u: User, c: Call, headers: Record<string, string> = {}) => web(h, u, c.path, { ...c, headers, reauth: "none" });

/** Refused without a recent sign-in and nothing changed; done with a fresh one. */
async function guarded(u: User, id: string, c: Call) {
  const was = await row(id);
  const no = await send(u, c);
  assert.equal(no.status, 403, JSON.stringify(c));
  assert.equal(no.body.code, "reauth_required");
  assert.deepEqual(await row(id), was, "nothing changed");
  const yes = await send(u, c, { "X-Reauth": await freshSignIn(u) });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
}
async function free(u: User, c: Call) {
  const r = await send(u, c);
  assert.ok([200, 201, 204].includes(r.status), `${JSON.stringify(c)}: ${r.status} ${JSON.stringify(r.body)}`);
}
const patch = (id: string, body: object): Call => ({ path: `/memories/${id}`, method: "PATCH", body });

test("approving a memory as a standing rule needs a recent sign-in, taking it back doesn't", async () => {
  const u = await stale(), other = await signUp();
  const id = await seed(u, { owner_approved: false });
  const approve = { path: `/memories/${id}/standing-rule`, body: { approved: true } };
  for (const bad of [await freshSignIn(other), "junk"]) assert.equal((await send(u, approve, { "X-Reauth": bad })).status, 403, "only this account's own fresh sign-in counts");
  await guarded(u, id, approve);
  assert.equal((await row(id)).owner_approved, true);
  await free(u, approve);   // already a rule: nothing takes effect
  await free(u, { ...approve, body: { approved: false } });
  assert.equal((await row(id)).owner_approved, false);
});

test("one fresh sign-in approves several rules in a row", async () => {
  const u = await stale();
  const ids = [await seed(u, { owner_approved: false }), await seed(u, { owner_approved: false }), await seed(u, { status: "staged", owner_approved: false })];
  const headers = { "X-Reauth": await freshSignIn(u) };
  for (const c of [{ path: `/memories/${ids[0]}/standing-rule`, body: { approved: true } }, { path: `/memories/${ids[1]}/standing-rule`, body: { approved: true } },
    { path: `/memories/${ids[2]}/approve`, method: "POST" }]) assert.equal((await send(u, c, headers)).status, 200);
  for (const id of ids) assert.equal((await row(id)).owner_approved, true);
});

test("a new rule written by hand needs a recent sign-in, another kind of memory doesn't", async () => {
  const u = await stale();
  const write = (type: string, summary = `Synthetic ${type}`) => ({ path: "/memories", body: { summary, type, cues: ["synthetic"], salience: 0.9 } });
  const no = await send(u, write("procedural"));
  assert.equal(no.status, 403);
  assert.equal(no.body.code, "reauth_required");
  const { count } = await admin().from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.equal(count, 0, "nothing was written");
  await free(u, write("semantic"));
  assert.equal((await send(u, write("procedural"), { "X-Reauth": await freshSignIn(u) })).status, 201);
  // The rule said again as another kind of memory still lands on the rule.
  const { data: rule } = await admin().from("memories").select("id").eq("owner_id", u.id).eq("type", "procedural").single();
  await guarded(u, rule!.id, { path: "/memories", body: { summary: "Synthetic procedural", type: "semantic", cues: ["synthetic"], body: "Other synthetic details" } });
});

test("changing a rule's text, or raising its importance, needs a recent sign-in", async () => {
  const u = await stale();
  await guarded(u, await seed(u), patch(await seed(u), { summary: "Synthetic: other words" }));
  for (const body of [{ summary: "Synthetic: new words" }, { body: "Synthetic: new details" }]) { const id = await seed(u); await guarded(u, id, patch(id, body)); }
  const low = await seed(u, { salience: 0.3 });
  await guarded(u, low, patch(low, { salience: 0.9 }));
  const id = await seed(u);
  const was = await row(id);
  await free(u, patch(id, { cues: ["synthetic"] }));
  await free(u, patch(id, { summary: was.summary, body: was.body, type: was.type, salience: was.salience, cues: ["synthetic", "walnut"] }));
  await free(u, patch(id, { salience: 0.4 }));
  await free(u, patch(id, { type: "semantic" }));
});

test("an approved memory turned into a rule needs a recent sign-in", async () => {
  const u = await stale();
  const id = await seed(u, { type: "semantic" });
  await free(u, patch(id, { summary: "Synthetic: edited, still not a rule" }));
  await guarded(u, id, patch(id, { type: "procedural" }));
  const waiting = await seed(u, { type: "semantic", owner_approved: false });
  await free(u, patch(waiting, { type: "procedural", body: "Synthetic: not approved, so not a rule" }));
  // Approval given to another kind would carry over, so it is asked for then.
  const plain = await seed(u, { type: "semantic", owner_approved: false });
  await guarded(u, plain, { path: `/memories/${plain}/standing-rule`, body: { approved: true } });
});

test("restoring an archived rule, or changing it while archived, needs a recent sign-in; archiving doesn't", async () => {
  const u = await stale();
  const id = await seed(u);
  await free(u, patch(id, { status: "archived" }));
  await guarded(u, id, patch(id, { body: "Synthetic: changed while archived" }));
  await guarded(u, id, patch(id, { status: "active" }));
  assert.equal((await row(id)).status, "active");
  const other = await seed(u, { type: "semantic", status: "archived" });
  await free(u, patch(other, { status: "active" }));
  const unapproved = await seed(u, { status: "archived", owner_approved: false });
  await free(u, patch(unapproved, { status: "active" }));
  await free(u, { path: `/memories/${id}`, method: "DELETE" });
});

test("approving a waiting rule in Review needs a recent sign-in, one at a time or in bulk", async () => {
  const u = await stale();
  const staged = (over = {}) => seed(u, { status: "staged", owner_approved: false, ...over });
  const one = await staged();
  await guarded(u, one, { path: `/memories/${one}/approve`, method: "POST" });
  assert.equal((await row(one)).owner_approved, true);
  await free(u, { path: `/memories/${await staged({ type: "semantic" })}/approve`, method: "POST" });
  await free(u, { path: `/memories/${await staged()}/reject`, method: "POST" });

  const rule = await staged(), note = await staged({ type: "semantic" }), note2 = await staged({ type: "semantic" });
  const bulk = (action: string, ...ids: string[]) => ({ path: "/review/bulk", body: { action, items: ids.map(id => ({ kind: "memory", id })) } });
  await free(u, bulk("approve", note2));
  await guarded(u, rule, bulk("approve", note, rule));
  assert.equal((await row(note)).status, "active", "the whole selection was approved together");
  await free(u, bulk("reject", await staged()));
});

test("a waiting memory that would give a rule its text needs a recent sign-in", async () => {
  const u = await stale();
  const ruleId = await seed(u, { body: null });
  const { summary } = await row(ruleId);
  const id = await seed(u, { summary, summary_norm: normalizeText(summary), type: "semantic", status: "staged", owner_approved: false, body: "Synthetic: other details" });
  const no = await send(u, { path: `/memories/${id}/approve`, body: { replace: true } });
  assert.equal(no.status, 403);
  assert.equal((await row(ruleId)).body, null);
});

test("the database refuses a bulk approval holding a rule nobody confirmed, and changes nothing", async () => {
  const u = await signUp();
  const rule = await seed(u, { status: "staged", owner_approved: false }), note = await seed(u, { status: "staged", type: "semantic", owner_approved: false });
  const call = (p_rules: boolean | null) => admin().rpc("review_bulk_rules", { p_owner: u.id, p_action: "approve",
    p_items: [{ kind: "memory", id: note }, { kind: "memory", id: rule }], p_max_per_memory: 50, p_max_links: 5000, p_rules });
  for (const p_rules of [false, null]) assert.equal((await call(p_rules)).error?.code, "PT403");
  assert.deepEqual([(await row(rule)).status, (await row(note)).status], ["staged", "staged"]);
  const { data, error } = await call(true);
  assert.ifError(error);
  assert.equal(data, 2);
});

test("an app still can't make a rule, and is never asked to sign in", async () => {
  const u = await signUp();
  const { token } = await personalToken(h, u);
  await new Promise(r => setTimeout(r, WINDOW_MS + 1500));
  const client = await mcp(h, token);
  try {
    const r = await client.call("brain_write", { memories: [{ summary: "Synthetic app habit", type: "procedural", cues: ["synthetic"], salience: 0.9 }] });
    assert.ok(!r.isError, r.text);
  } finally { await client.close(); }
  const { data } = await admin().from("memories").select("owner_approved").eq("owner_id", u.id);
  assert.deepEqual(data, [{ owner_approved: false }]);
});
