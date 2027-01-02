// Buying the plan, ending it, and keeping up with Stripe, whatever comes late,
// twice, out of order, from a stranger or not at all. The real server and the
// local database; Stripe is a stand-in on this machine (fake-stripe.ts), and
// every customer and payment is made up.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { admin, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { FakeStripe, nowS, type Asked } from "./fake-stripe.js";
import { ALREADY, Billing, KEEPS_PAYING, NOT_SOLD, OPENING, PRICE_CHANGED } from "../../src/billing.js";

const DB = process.env.LOCAL_DB_URL!;
const psql = (sql: string) => execFileSync("psql", [DB, "-X", "-qtA", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const DAY = 86_400, TROUBLE = "Payments couldn't be reached just now, so nothing was changed. Try again in a moment.";

const stripe = new FakeStripe();
let h: Harness;
/** The same accounts with the plan no longer sold. */
let closed: Harness;
before(async () => {
  await stripe.start();
  h = await startServer({ maxMemories: 6, billing: stripe.config() });
  closed = await startServer({ maxMemories: 6, billing: stripe.config({ on: false }) });
  psql("insert into public.billing_places (n) select g from generate_series(1, 10) g on conflict do nothing");
});
after(async () => { await h.stop(); await closed.stop(); await stripe.stop(); });
beforeEach(() => { stripe.trouble = () => undefined; stripe.late = () => undefined; stripe.asked = []; stripe.resetPrices(); });

const post = (u: User, what: string, body: Record<string, unknown> = {}, on = h) => web(on, u, `/billing/${what}`, { body });
const buy = (u: User, every: "month" | "year" = "month", over = {}) => post(u, "checkout", { every, amount: every === "year" ? 9000 : 900, account: u.id, ...over });
const plan = async (u: User, on = h) => (await web(on, u, "/me")).body.plan;
const row = (u: User) => JSON.parse(psql(`select row_to_json(b) from public.billing_accounts b where owner_id = '${u.id}'`) || "null");
const event = (type: string, object: unknown, over = {}) => stripe.send(h.base, stripe.event(type, object), over);
const limit = async (u: User) => (await plan(u)).limit;
/** An account that bought the plan: the page was opened and paid on, and Stripe said so. */
async function customer(every: "month" | "year" = "month") {
  const u = await signUp(), page = await buy(u, every);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const { sub, charge } = stripe.pay(page.body.url);
  assert.equal((await event("customer.subscription.created", sub)).status, 200);
  return { u, sub, charge, cus: sub.customer as string };
}
const live = (cus: string) => [...stripe.subs.values()].filter(s => s.customer === cus && s.status !== "canceled");

// ------------------------------------------------------------------ buying
test("buying: the page is Stripe's, for the right price and account, and the plan is on once it is paid and not before", async () => {
  for (const [every, amount] of [["month", 900], ["year", 9000]] as const) {
    const u = await signUp(), page = await buy(u, every);
    assert.equal(page.status, 200);
    assert.match(page.body.url, /^https:\/\/checkout\.stripe\.com\//);
    const made = stripe.asked.find(a => a.path === "checkout/sessions")!;
    assert.deepEqual({ ...made.params, customer: "", expires_at: "" }, { mode: "subscription", customer: "", "line_items[0][price]": stripe.priceIds[every], "line_items[0][quantity]": "1",
      "payment_method_types[0]": "card", expires_at: "", success_url: `${h.base}/plan?paid=1`, cancel_url: `${h.base}/plan` });
    assert.ok(Math.abs(Number(made.params.expires_at) - nowS() - 3600) < 30, "the page lasts an hour");
    const c = stripe.customers.get(made.params.customer);
    assert.deepEqual([c.email, c.metadata], [u.email, { account: u.id }]);
    assert.equal(await limit(u), 3, "opening the page gives nothing");
    assert.equal((await post(u, "check")).body.plan.kind, "free", "nor does coming back without paying");
    const { sub } = stripe.pay(page.body.url);
    const now = (await post(u, "check")).body.plan;   // before any event
    assert.deepEqual([now.kind, now.limit, now.offer, now.customer], ["paid", 6, null, true]);
    assert.deepEqual(now.subscription, { status: "active", paid: true, money_back: false, amount, currency: "usd", every, every_count: 1,
      period_end: new Date(sub.items.data[0].current_period_end * 1000).toISOString().replace(".000Z", "+00:00"), ends_at: null });
    assert.deepEqual(await plan(u), now);
    stripe.asked = [];
  }
});

test("what is refused before Stripe is asked for a page", async () => {
  const u = await signUp(), other = await signUp();
  const cases: [Record<string, unknown>, number, string][] = [
    [{ every: "week" }, 400, "every must be month or year"], [{ amount: 1 }, 409, PRICE_CHANGED], [{ amount: 9000 }, 409, PRICE_CHANGED], [{ amount: undefined }, 409, PRICE_CHANGED],
    [{ account: other.id }, 409, "This page shows another account. Reload it and try again."]];
  for (const [over, status, error] of cases) assert.deepEqual(await buy(u, "month", over), { status, body: { error } });
  assert.equal(stripe.asked.length, 0);
  assert.equal((await web(h, null, "/billing/checkout", { body: {} })).status, 401);
  const token = (await personalToken(h, u)).token;
  for (const what of ["check", "checkout", "cancel", "portal"])
    assert.equal((await fetch(`${h.base}/api/billing/${what}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}" })).status, 401, `an app's token can't ${what}`);
});

test("a Stripe price that isn't the one the app shows is never sold", async () => {
  const good = stripe.prices.get("price_month"), cases: [string, any][] = [
    ["dearer", { unit_amount: 901 }], ["cheaper", { unit_amount: 9 }], ["another currency", { currency: "eur" }], ["retired", { active: false }], ["once", { type: "one_time", recurring: null }],
    ["each week", { recurring: { ...good.recurring, interval: "week" } }], ["every 3 months", { recurring: { ...good.recurring, interval_count: 3 } }], ["metered", { recurring: { ...good.recurring, usage_type: "metered" } }], ["tiered", { billing_scheme: "tiered" }]];
  const u = await signUp();
  for (const [what, over] of cases) {
    // A new server each time: a price that was looked at is believed for five minutes.
    const b = new Billing(admin(), stripe.config(), 6, h.base);
    stripe.prices.set("price_month", { ...good, ...over });
    await assert.rejects(b.checkout(u.id, u.email, "month", 900), { message: NOT_SOLD }, what);
  }
  assert.ok(!stripe.asked.some(a => a.method === "POST"), "nobody was made a customer");
});

test("nobody pays twice: two tabs, a second try, two taps at once, and a plan that is there already", async () => {
  const u = await signUp(), first = await buy(u), second = await buy(u, "year");
  assert.throws(() => stripe.pay(first.body.url), /can't be paid on/, "the first page is closed when the second opens");
  const { sub } = stripe.pay(second.body.url);
  // The event is late; the next try sees the plan all the same.
  assert.deepEqual(await buy(u), { status: 409, body: { error: ALREADY } });
  assert.equal(await limit(u), 6);
  assert.equal(live(sub.customer).length, 1);

  // Two taps at once, on a new account: one customer, and one page that can be paid on.
  const v = await signUp();
  let wait = true;
  stripe.asked = [];
  stripe.trouble = async a => { if (wait && a.path === "checkout/sessions") { wait = false; await new Promise(r => setTimeout(r, 400)); } };
  const taps = await Promise.all([buy(v), buy(v), buy(v)]);
  assert.deepEqual(taps.map(t => t.status).sort(), [200, 409, 409]);
  assert.equal(stripe.asked.filter(x => x.path === "checkout/sessions").length, 1, "the other two never ask for a page");
  for (const t of taps) if (t.status === 409) assert.equal(t.body.error, OPENING);
  assert.equal([...stripe.pages.values()].filter(p => p.status === "open" && p.customer === row(v).customer_id).length, 1);
  // Paid at the very moment another page is asked for: closing finds it paid, and no other is opened.
  const w = await signUp(), page = await buy(w);
  stripe.trouble = a => { if (a.path.endsWith("/expire")) { stripe.trouble = () => undefined; stripe.pay(page.body.url); } };
  assert.deepEqual(await buy(w), { status: 409, body: { error: ALREADY } });
});

test("every state but an ended one stops a second purchase", async () => {
  for (const [status, sells] of [["active", false], ["trialing", false], ["past_due", false], ["unpaid", false], ["paused", false], ["incomplete", false], ["canceled", true], ["incomplete_expired", true]] as const) {
    const { u, sub } = await customer();
    sub.status = status;
    const r = await buy(u);
    assert.deepEqual([r.status, r.body.error], sells ? [200, undefined] : [409, ALREADY], status);
  }
});

test("when opening a page fails half way, nothing can be paid by accident and the next try works", async () => {
  // A server that has looked at no price yet: one that it has is believed for five minutes.
  const h = await startServer({ maxMemories: 6, billing: stripe.config() });
  const buy = (u: User, every: "month" | "year" = "month") => post(u, "checkout", { every, amount: every === "year" ? 9000 : 900, account: u.id }, h);
  after(() => h.stop());
  const u = await signUp();
  for (const at of ["prices/price_year", "customers", "subscriptions", "checkout/sessions"]) for (const status of [0, 500, 429]) {
    stripe.trouble = a => a.path === at ? status : undefined;
    assert.deepEqual(await buy(u, "year"), { status: 503, body: { error: TROUBLE } }, `${at} ${status}`);
  }
  stripe.trouble = () => undefined;
  const ok = await buy(u, "year");
  assert.equal(ok.status, 200, "no claim is left behind");
  // The page before can't be closed: no second one.
  stripe.trouble = a => a.path.endsWith("/expire") ? 500 : undefined;
  assert.equal((await buy(u, "year")).status, 503);
  stripe.trouble = () => undefined;
  assert.equal([...stripe.pages.values()].filter(p => p.customer === row(u).customer_id && p.status === "open").length, 1);
  // A server that died holding the claim: free again after two minutes.
  psql(`update public.billing_accounts set claim = gen_random_uuid(), claimed_at = now() - interval '110 seconds' where owner_id = '${u.id}'`);
  assert.deepEqual(await buy(u), { status: 409, body: { error: OPENING } });
  psql(`update public.billing_accounts set claimed_at = now() - interval '121 seconds' where owner_id = '${u.id}'`);
  assert.equal((await buy(u)).status, 200);
  // One so slow that its claim was taken over hands out no page.
  stripe.late = a => { if (a.path === "checkout/sessions") psql(`update public.billing_accounts set claim = gen_random_uuid(), claimed_at = now() where owner_id = '${u.id}'`); };
  assert.deepEqual(await buy(u), { status: 409, body: { error: OPENING } });
  assert.equal([...stripe.pages.values()].filter(p => p.customer === row(u).customer_id && p.status === "open").length, 0, "its page was closed");
});

test("an answer that would send people to another site than Stripe's is refused", async () => {
  const u = await signUp();
  for (const url of ["https://checkout.stripe.com.evil.example/x", "http://checkout.stripe.com/x", "https://evilstripe.com/x", "https://user@checkout.stripe.com/x", "javascript:alert(1)", null]) {
    stripe.late = a => { if (a.path === "checkout/sessions") [...stripe.pages.values()].at(-1).url = url; };
    assert.equal((await buy(u)).status, 503, String(url));
  }
});

// ------------------------------------------------------------ Stripe's events
test("an event nobody signed changes nothing, and neither does what a signed one claims", async () => {
  const { u, sub } = await customer(), before = row(u);
  const claims = { ...sub, status: "canceled" }, body = JSON.stringify(stripe.event("customer.subscription.deleted", claims));
  stripe.asked = [];
  for (const signature of [null, "", "t=1,v1=00", stripe.sign(body, { secret: "whsec_other" }), stripe.sign(body, { t: nowS() - 301 }), stripe.sign(body, { scheme: "v0" }), stripe.sign(body + " ")])
    assert.deepEqual(await stripe.send(h.base, null, { body, signature }), { status: 400, text: '{"error":"not signed"}' }, String(signature));
  assert.equal(stripe.asked.length, 0, "Stripe isn't even asked");
  assert.deepEqual(row(u), before);
  // Signed, and wrong about the state: the state is read from Stripe.
  assert.equal((await stripe.send(h.base, null, { body })).status, 200);
  assert.deepEqual([row(u).status, await limit(u)], ["active", 6]);
  // The thin kind holds nothing to go by, and a body that is too big isn't read.
  assert.equal((await stripe.send(h.base, { id: "evt_1", object: "v2.core.event", type: "v1.customer.subscription.updated", related_object: { id: sub.id } })).status, 400);
  assert.equal((await stripe.send(h.base, null, { body: `{"x":"${"a".repeat(600_000)}"}` })).status, 413);
});

test("twice, late and out of order: the last state wins, whatever comes when", async () => {
  const { u, sub, charge } = await customer();
  const created = stripe.event("customer.subscription.created", structuredClone(sub));
  sub.cancel_at_period_end = true;
  const updated = stripe.event("customer.subscription.updated", structuredClone(sub));
  for (const e of [updated, created, created, updated, created]) assert.equal((await stripe.send(h.base, e)).status, 200);
  assert.ok(row(u).ends_at, "the old event, last, didn't bring the renewal back");
  sub.status = "canceled";
  const deleted = stripe.event("customer.subscription.deleted", structuredClone(sub));
  await Promise.all([deleted, created, updated, deleted, created].map(e => stripe.send(h.base, e)));
  assert.deepEqual([row(u).status, row(u).live, await limit(u)], ["canceled", false, 3]);
  await event("invoice.paid", { object: "invoice", customer: charge.customer });
  assert.equal(await limit(u), 3);
});

test("two reads of Stripe at once: the one that started first is not saved over the other, though it answers last", async () => {
  const { u, sub } = await customer();
  let letGo!: () => void, asked!: () => void;
  const held = new Promise<void>(r => { letGo = r; }), isHeld = new Promise<void>(r => { asked = r; });
  let first = true;
  // The first read sees the plan as active, and its answer is on its way for long.
  stripe.late = a => { if (first && a.path === "charges") { first = false; asked(); return held; } };
  const slow = event("customer.subscription.updated", sub);
  await isHeld;
  sub.status = "canceled";
  assert.equal((await event("customer.subscription.deleted", sub)).status, 200);
  assert.equal(row(u).live, false);
  letGo();
  assert.equal((await slow).status, 200);
  assert.deepEqual([row(u).live, await limit(u)], [false, 3]);
});

test("an event that can't be handled to the end gets a 500, and does its work when Stripe sends it again", async () => {
  const u = await signUp(), page = await buy(u), { sub } = stripe.pay(page.body.url), paid = stripe.event("checkout.session.completed", { object: "checkout.session", customer: sub.customer });
  for (const at of ["subscriptions", "charges"]) for (const status of [0, 401, 500]) {
    stripe.trouble = a => a.path === at ? status : undefined;
    const r = await stripe.send(h.base, paid);
    assert.deepEqual(r, { status: 500, text: '{"error":"try again"}' }, `${at} ${status}`);
    assert.equal(await limit(u), 3);
  }
  stripe.trouble = () => undefined;
  // Our own database fails just as the payment is to be saved.
  psql("alter function public.billing_save(uuid, text, bigint, jsonb) rename to billing_save_away; notify pgrst, 'reload schema'");
  try { await new Promise(r => setTimeout(r, 800)); assert.equal((await stripe.send(h.base, paid)).status, 500); }
  finally { psql("alter function public.billing_save_away(uuid, text, bigint, jsonb) rename to billing_save; notify pgrst, 'reload schema'"); await new Promise(r => setTimeout(r, 800)); }
  assert.equal(await limit(u), 3);
  assert.equal((await stripe.send(h.base, paid)).status, 200);
  assert.equal(await limit(u), 6);
});

test("one account's payment is never another's", async () => {
  const a = await customer(), b = await signUp();
  await buy(b);   // a customer that hasn't paid
  // Someone writes the other account's id wherever they can: in the event, or on a customer of their own.
  await event("customer.subscription.updated", { ...a.sub, metadata: { account: b.id }, client_reference_id: b.id });
  assert.deepEqual([await limit(a.u), await limit(b)], [6, 3]);
  const second = stripe.customer(b.id, a.u.email);
  stripe.subscribe(second.id);
  assert.equal((await event("customer.updated", second)).status, 200);
  assert.notEqual(row(b).customer_id, second.id, "an account that has a customer keeps it");
  assert.equal(await limit(b), 3);
  // Customers this server never made: another product's, a stranger's, one that names nobody, and one for an account that is gone.
  for (const c of [stripe.customer(""), stripe.customer("not-an-account"), stripe.customer("00000000-0000-0000-0000-000000000000"), { id: "cus_unknown", object: "customer" }])
    assert.equal((await event("customer.subscription.updated", { object: "subscription", customer: c.id })).status, 200);
  for (const o of [{ object: "product", id: "prod_1" }, { object: "charge", id: "ch_1", customer: null }, { object: "dispute", id: "dp_1", charge: "ch_unknown" }])
    assert.equal((await event("made.up", o)).status, 200, "what has nothing to do with an account is fine");
  assert.equal(psql("select count(*) from public.billing_accounts where customer_id in (" + [...stripe.customers.values()].filter(c => !c.deleted && !/^[0-9a-f-]{36}$/.test(c.metadata.account ?? "")).map(c => `'${c.id}'`).join(",") + ")"), "0");
});

test("a payment whose account forgot it, as after a rebuild from an older backup, finds its way back", async () => {
  const { u, sub, cus } = await customer();
  psql(`delete from public.billing_accounts where owner_id = '${u.id}'`);
  assert.equal(await limit(u), 3);
  // An event is enough...
  await event("customer.subscription.updated", sub);
  assert.deepEqual([row(u).customer_id, await limit(u)], [cus, 6]);
  // ...and so is trying to buy again: the same customer is found, and nothing is charged twice.
  psql(`delete from public.billing_accounts where owner_id = '${u.id}'`);
  assert.deepEqual(await buy(u), { status: 409, body: { error: ALREADY } });
  assert.deepEqual([row(u).customer_id, await limit(u)], [cus, 6]);
});

test("somebody who still pays for an account that was deleted some other way is pointed out in the log, and nothing at Stripe is touched", async () => {
  const { u, sub, cus } = await customer(), logged: string[] = [], real = console.error;
  assert.equal((await admin().auth.admin.deleteUser(u.id)).error, null);
  stripe.asked = [];
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try { assert.equal((await event("invoice.paid", { object: "invoice", customer: cus })).status, 200); } finally { console.error = real; }
  assert.match(logged.join("\n"), new RegExp(`the account of ${cus} at Stripe is gone, and it may still be paying`));
  assert.ok(stripe.asked.every(a => a.method === "GET") && sub.status === "active");
});

// ----------------------------------------------------- when money doesn't come
test("a renewal that fails keeps the plan while Stripe tries, turns it off when it gives up, and on again when it is paid", async () => {
  const { u, sub, cus } = await customer();
  for (const [status, kind, paid] of [["past_due", "paid", true], ["unpaid", "free", false], ["active", "paid", true], ["canceled", "free", undefined]] as const) {
    sub.status = status;
    await event("customer.subscription.updated", sub);
    const p = await plan(u);
    assert.deepEqual([p.kind, p.limit, p.subscription?.status, p.subscription?.paid], [kind, paid ? 6 : 3, status === "canceled" ? undefined : status, paid], status);
  }
  assert.equal(live(cus).length, 0);
});

test("a payment given back or disputed turns the plan off; part of it, one from before, or a dispute that was won doesn't", async () => {
  const cases: [string, (c: any) => void, boolean][] = [
    ["all given back", c => { c.refunded = true; }, false], ["part given back", c => { c.amount_refunded = 100; }, true],
    ["disputed", c => { stripe.dispute(c, "needs_response"); }, false], ["under review", c => { stripe.dispute(c, "under_review"); }, false], ["lost", c => { stripe.dispute(c, "lost"); }, false],
    ["won", c => { stripe.dispute(c, "won"); }, true], ["only asked about", c => { stripe.dispute(c, "warning_needs_response"); }, true],
    ["given back, with a newer payment", c => { c.refunded = true; stripe.charge(c.customer, { created: c.created + 30 * DAY }); }, true]];
  for (const [what, change, stays] of cases) {
    const { u, charge } = await customer();
    change(charge);
    await event("charge.updated", charge);
    const p = await plan(u);
    assert.deepEqual([p.kind, p.subscription.money_back], stays ? ["paid", false] : ["free", true], what);
  }
  // A dispute names its charge alone. Won in the end, the plan is back.
  const { u, charge } = await customer(), d = stripe.dispute(charge, "needs_response");
  await event("charge.dispute.created", d);
  assert.equal(await limit(u), 3);
  d.status = "won";
  await event("charge.dispute.closed", d);
  assert.equal(await limit(u), 6);
  // Given back and ended, then bought again: the old payment doesn't count against the new one.
  charge.refunded = true; charge.created -= 3600;
  for (const s of live(charge.customer)) s.status = "canceled";
  await event("charge.refunded", charge);
  assert.equal(await limit(u), 3);
  const again = await buy(u);
  await event("customer.subscription.created", stripe.pay(again.body.url).sub);
  assert.equal(await limit(u), 6);
});

test("events that never come: a few days after the period ends the server asks by itself, and someone who pays isn't cut off while Stripe can't be reached", async () => {
  const { u, sub } = await customer(), ends = (days: number) => psql(`update public.billing_accounts set period_end = now() + interval '${days} days' where owner_id = '${u.id}'`);
  const b = new Billing(admin(), stripe.config(), 6, h.base);
  sub.status = "canceled";   // and no word of it
  stripe.asked = [];
  for (const days of [3, -2]) { ends(days); assert.equal(await b.limitFor(u.id), 6, `${days}`); }
  assert.equal(stripe.asked.length, 0);
  ends(-4);
  stripe.trouble = () => 0;
  assert.equal(await b.limitFor(u.id), 6, "Stripe can't be reached");
  const asked = stripe.asked.length;
  assert.ok(asked > 0);
  assert.equal(await b.limitFor(u.id), 6);
  assert.equal(stripe.asked.length, asked, "and isn't asked at every save");
  stripe.trouble = () => undefined;
  assert.equal(await new Billing(admin(), stripe.config(), 6, h.base).limitFor(u.id), 3);
  // One that was renewed without a word is simply brought up to date.
  const v = await customer();
  psql(`update public.billing_accounts set period_end = now() - interval '4 days' where owner_id = '${v.u.id}'`);
  assert.equal(await b.limitFor(v.u.id), 6);
  assert.ok(Date.parse(row(v.u).period_end) > Date.now());
});

// ------------------------------------------------------------------ ending it
test("cancelling stops the payments to come, keeps what was paid for, and doing it twice changes nothing", async () => {
  const { u, sub } = await customer("year");
  const other = await signUp();
  assert.equal((await post(u, "cancel", { account: other.id })).status, 409, "a page that shows another account");
  assert.equal(sub.cancel_at_period_end, false);
  for (let i = 0; i < 2; i++) {
    const r = await post(u, "cancel", { account: u.id });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.plan.kind, r.body.plan.limit, r.body.plan.subscription.ends_at], ["paid", 6, r.body.plan.subscription.period_end]);
  }
  assert.equal(stripe.asked.filter(a => a.method === "POST" && a.path === `subscriptions/${sub.id}`).length, 1);
  sub.status = "canceled";   // the period is over
  await event("customer.subscription.deleted", sub);
  const p = await plan(u);
  assert.deepEqual([p.kind, p.limit, p.subscription, p.offer?.month], ["free", 3, null, 900], "free again, and it can be bought again");
  assert.equal((await post(other, "cancel", { account: other.id })).status, 200, "with nothing to cancel, nothing happens");
});

test("a plan that isn't paid for ends at once when cancelled, and when Stripe can't be reached nothing is said to be cancelled", async () => {
  for (const status of ["past_due", "unpaid", "incomplete", "paused"]) {
    const { u, sub } = await customer();
    sub.status = status;
    const r = await post(u, "cancel", { account: u.id });
    assert.deepEqual([sub.status, r.body.plan.kind, r.body.plan.subscription], ["canceled", "free", null], status);
  }
  const { u, sub } = await customer();
  for (const at of ["GET subscriptions", `POST subscriptions/${sub.id}`]) {
    stripe.trouble = a => `${a.method} ${a.path}` === at ? 500 : undefined;
    assert.deepEqual(await post(u, "cancel", { account: u.id }), { status: 503, body: { error: TROUBLE } });
  }
  assert.equal(sub.cancel_at_period_end, false);
});

test("the card and receipts are on Stripe's page, for the account's own customer, and only after signing in again", async () => {
  const { u, cus } = await customer(), none = await signUp();
  const soon = await startServer({ maxMemories: 6, billing: stripe.config(), reauthWindowMs: 1 });
  after(() => soon.stop());
  const first = await web(soon, u, "/billing/portal", { body: {}, reauth: "none" });
  assert.deepEqual([first.status, first.body.code], [403, "reauth_required"]);
  const r = await post(u, "portal");
  assert.deepEqual([r.status, r.body.url], [200, `https://billing.stripe.com/p/session/${cus}`]);
  assert.equal(stripe.asked.find(a => a.path === "billing_portal/sessions")!.params.customer, cus);
  assert.deepEqual(await post(none, "portal"), { status: 404, body: { error: "There are no payments on this account." } });
});

test("deleting the account ends its plan and its open page first; if that can't be done, nothing is deleted", async () => {
  const gone = (u: User) => psql(`select count(*) from auth.users where id = '${u.id}'`) === "0";
  const del = (u: User, on = h) => web(on, u, "/account", { method: "DELETE", body: { confirm: "delete my brain" } });
  const { u, cus } = await customer();
  for (const status of [0, 401, 500]) {
    stripe.trouble = a => a.method === "DELETE" ? status : undefined;
    assert.deepEqual(await del(u), { status: 503, body: { error: KEEPS_PAYING } });
    assert.ok(!gone(u) && live(cus).length === 1, "the account and its plan are as they were");
  }
  stripe.trouble = () => undefined;
  assert.equal((await del(u)).status, 204);
  assert.ok(gone(u));
  assert.deepEqual([live(cus).length, stripe.customers.get(cus).deleted], [0, true]);
  assert.equal((await event("customer.subscription.deleted", { object: "subscription", customer: cus })).status, 200, "what Stripe says afterwards is nobody's");
  // An open page can't be paid on once its account is gone.
  const v = await signUp(), page = await buy(v);
  assert.equal((await del(v)).status, 204);
  assert.throws(() => stripe.pay(page.body.url));
  // Without a customer, Stripe isn't asked; with one that is gone there, it's fine.
  const w = await signUp();
  stripe.trouble = () => 500;
  assert.equal((await del(w)).status, 204);
  stripe.trouble = () => undefined;
  const x = await customer();
  stripe.customers.delete(x.cus);
  assert.equal((await del(x.u)).status, 204);
  // A server whose Stripe settings were taken out can't end a plan, so it doesn't delete.
  const y = await customer(), bare = await startServer({ billing: { on: false, freeMemories: 3, refundDays: 0, stripe: null } });
  try { assert.deepEqual(await del(y.u, bare), { status: 503, body: { error: KEEPS_PAYING } }); } finally { await bare.stop(); }
});

test("a customer deleted by hand at Stripe: the account is free again, and can buy again", async () => {
  const { u, cus, sub } = await customer();
  stripe.customers.set(cus, { id: cus, object: "customer", deleted: true });
  sub.status = "canceled";
  // Before anyone hears of it: the try finds out, and the next one works.
  assert.equal((await buy(u)).status, 503);
  const again = await buy(u);
  assert.equal(again.status, 200);
  assert.notEqual(row(u).customer_id, cus);
  const v = await customer();
  stripe.customers.set(v.cus, { id: v.cus, object: "customer", deleted: true });
  v.sub.status = "canceled";
  await event("customer.deleted", { id: v.cus, object: "customer", deleted: true });
  assert.deepEqual([row(v.u).customer_id, await limit(v.u)], [null, 3]);
});

test("switched off again with people paying: nobody is limited or can buy, and whoever pays can see it, cancel and delete", async () => {
  const { u, sub } = await customer(), free = await signUp();
  assert.deepEqual([await plan(free, closed), (await web(closed, free, "/me")).body.memory_limit], [undefined, 6]);
  const p = await plan(u, closed);
  assert.deepEqual([p.kind, p.limit, p.offer, p.subscription.status], ["paid", 6, null, "active"]);
  assert.deepEqual(await post(free, "checkout", { every: "month", amount: 900, account: free.id }, closed), { status: 404, body: { error: NOT_SOLD } });
  assert.equal((await post(u, "cancel", { account: u.id }, closed)).status, 200);
  assert.equal(sub.cancel_at_period_end, true);
  sub.status = "canceled";
  assert.equal((await stripe.send(closed.base, stripe.event("customer.subscription.deleted", sub))).status, 200);
  assert.equal(await plan(u, closed), undefined);
  const v = await customer();
  assert.equal((await web(closed, v.u, "/account", { method: "DELETE", body: { confirm: "delete my brain" } })).status, 204);
  assert.equal(live(v.cus).length, 0);
});

test("the export holds the plan, and nothing that is secret, or Stripe's words, reaches a page or the log", async () => {
  const { u, cus } = await customer(), logged: string[] = [], real = console.error;
  const ex = (await web(h, u, "/export")).body;
  assert.deepEqual(ex.plan.map((p: any) => [p.customer_id, p.status, p.amount, p.every]), [[cus, "active", 900, "month"]]);
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    stripe.trouble = (a: Asked) => a.path === "subscriptions" ? 500 : undefined;
    const pages = [JSON.stringify((await post(u, "check")).body), (await event("invoice.paid", { object: "invoice", customer: cus })).text];
    assert.ok(logged.some(l => l.includes("Stripe answered 500 (made_up_trouble)")), logged.join("\n"));
    for (const text of [...logged, ...pages]) assert.ok(![stripe.key, stripe.webhookSecret, "secret detail", cus, u.email].some(s => text.includes(s)), text);
  } finally { console.error = real; }
});

test("no app is told of a plan, a price or a payment page", async () => {
  const { u } = await customer(), c = await mcp(h, (await personalToken(h, u)).token);
  const tools = JSON.stringify((await c.client.listTools()).tools);
  assert.doesNotMatch(tools, /stripe|subscription|upgrade|billing|paid plan|\$\d/i);
  for (const t of ["brain_wake", "brain_status"]) assert.doesNotMatch((await c.call(t, t === "brain_wake" ? { actor: "Synthetic" } : {})).text, /stripe|subscription|upgrade|billing|paid/i);
});
