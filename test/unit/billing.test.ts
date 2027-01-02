// The paid plan, without a server: the settings, the signature on Stripe's
// events, and what a customer's subscriptions and payments come to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DEFAULT_FREE_MEMORIES, KEPT_FREE, PLAN, billingConfig } from "../../src/billing.js";
import { NO_PLAN, SIGNATURE_SECONDS, eventSubject, lastPayment, mainSubscription, planState, takesMoney, verifiedEvent } from "../../src/stripe.js";
import { LEGAL_DOCS, legalMarkdown, legalPage, refundsMarkdown } from "../../src/legal.js";
import { INSTRUCTIONS } from "../../src/mcp-catalog.js";
import { STRINGS } from "../../web/src/i18n.js";
import { brainFull, memoryLimit } from "../../src/brain-core.js";

const ALL = { BILLING: "on", STRIPE_SECRET_KEY: "sk_test_madeup1", STRIPE_WEBHOOK_SECRET: "whsec_madeup2", STRIPE_PRICE_MONTHLY: "price_m", STRIPE_PRICE_YEARLY: "price_y", BILLING_REFUND_DAYS: "14" };
const STRIPE = { key: "sk_test_madeup1", webhookSecret: "whsec_madeup2", prices: { month: "price_m", year: "price_y" } };

test("what was decided: $9 a month, $90 a year, 1,000 memories free, and the first 10 accounts", () => {
  assert.deepEqual({ ...PLAN }, { month: 900, year: 9000, currency: "usd" });
  assert.equal(DEFAULT_FREE_MEMORIES, 1000);
  assert.equal(KEPT_FREE, 10);
  const sql = readFileSync("supabase/migrations/20270202000000_billing.sql", "utf8");
  assert.match(sql, new RegExp(`check \\(n between 1 and ${KEPT_FREE}\\)`));
  assert.match(sql, new RegExp(`limit ${KEPT_FREE};`));
  for (const lang of ["en", "es"] as const) assert.match(legalMarkdown("docs", "terms", lang), new RegExp(`(first|primeras) ${KEPT_FREE} `));
});

test("the settings: off by default, whole or refused, and never repeated in an error", () => {
  const cases: [string, Record<string, string>, unknown][] = [
    ["nothing set", {}, null],
    ["off", { BILLING: "off" }, null],
    ["all", ALL, { on: true, freeMemories: 1000, refundDays: 14, stripe: STRIPE }],
    ["another free limit", { ...ALL, FREE_MAX_MEMORIES: "500" }, { on: true, freeMemories: 500, refundDays: 14, stripe: STRIPE }],
    ["no refunds, said on purpose", { ...ALL, BILLING_REFUND_DAYS: "0" }, { on: true, freeMemories: 1000, refundDays: 0, stripe: STRIPE }],
    ["switched off with its keys: whoever pays can still cancel", { ...ALL, BILLING: "off" }, { on: false, freeMemories: 1000, refundDays: 14, stripe: STRIPE }],
    ["unset with its keys", { ...ALL, BILLING: "", BILLING_REFUND_DAYS: "" }, { on: false, freeMemories: 1000, refundDays: 0, stripe: STRIPE }],
    ["a live key has the same shape", { ...ALL, STRIPE_SECRET_KEY: "rk_live_madeup" }, { on: true, freeMemories: 1000, refundDays: 14, stripe: { ...STRIPE, key: "rk_live_madeup" } }],
    ["a typo", { ...ALL, BILLING: "yes" }, /BILLING must be on or off/],
    ...["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_MONTHLY", "STRIPE_PRICE_YEARLY"].flatMap(k => [
      [`on without ${k}`, { ...ALL, [k]: "" }, new RegExp(`needs ${k}`)], [`half set up without ${k}`, { ...ALL, BILLING: "off", [k]: " " }, new RegExp(`needs ${k}`)],
      [`${k} in the wrong shape`, { ...ALL, [k]: "hunter2" }, new RegExp(`^Error: ${k} must look like`)]] as [string, Record<string, string>, RegExp][]),
    ["the publishable key in place of the secret one", { ...ALL, STRIPE_SECRET_KEY: "pk_test_x" }, /STRIPE_SECRET_KEY must look like/],
    ["one price twice", { ...ALL, STRIPE_PRICE_YEARLY: "price_m" }, /must be two prices/],
    ["no word on refunds", { ...ALL, BILLING_REFUND_DAYS: "" }, /BILLING_REFUND_DAYS must be a whole number/],
    ["refunds in words", { ...ALL, BILLING_REFUND_DAYS: "two weeks" }, /BILLING_REFUND_DAYS must be/],
    ["a free limit of nothing", { ...ALL, FREE_MAX_MEMORIES: "0" }, /FREE_MAX_MEMORIES must be/],
    ["a free limit as large as the plan's", { ...ALL, FREE_MAX_MEMORIES: "10000" }, /must be below MAX_MEMORIES_PER_ACCOUNT/],
  ];
  for (const [what, env, want] of cases) {
    if (want instanceof RegExp) assert.throws(() => billingConfig(10_000, env), e => want.test(String(e)) && !/hunter2|pk_test_x|madeup/.test(String(e)), what);
    else assert.deepEqual(billingConfig(10_000, env), want, what);
  }
  assert.equal(billingConfig(0, { ...ALL, FREE_MAX_MEMORIES: "20000" })!.freeMemories, 20000, "a server with no limit of its own can have any free one");
});

test("an event counts only if its exact bytes were signed with our secret, in the last few minutes", () => {
  const now = 1_800_000_000_000, t = now / 1000, body = '{"type":"invoice.paid","n":1}', secret = "whsec_madeup";
  const sig = (at: number, s = secret, b = body) => createHmac("sha256", s).update(`${at}.${b}`).digest("hex");
  const cases: [string, string | undefined, string, boolean][] = [
    ["signed now", `t=${t},v1=${sig(t)}`, body, true],
    ["with Stripe's extra parts around it", `t=${t},v0=${sig(t, "x")},v1=${sig(t)},secret=whsec_***x,destination=we_1,payload=ab`, body, true],
    ["two secrets while one is changed, ours second", `t=${t},v1=${sig(t, "whsec_new")},v1=${sig(t)}`, body, true],
    ["at the edge of the time allowed", `t=${t - SIGNATURE_SECONDS},v1=${sig(t - SIGNATURE_SECONDS)}`, body, true],
    ["too old: caught and sent again later", `t=${t - SIGNATURE_SECONDS - 1},v1=${sig(t - SIGNATURE_SECONDS - 1)}`, body, false],
    ["from the future", `t=${t + SIGNATURE_SECONDS + 1},v1=${sig(t + SIGNATURE_SECONDS + 1)}`, body, false],
    ["old, with a new time written on it", `t=${t},v1=${sig(t - 9999)}`, body, false],
    ["another secret", `t=${t},v1=${sig(t, "whsec_other")}`, body, false],
    ["the fake scheme only", `t=${t},v0=${sig(t)}`, body, false],
    ["a changed body", `t=${t},v1=${sig(t)}`, body.replace("1", "2"), false],
    ["the same JSON in other bytes", `t=${t},v1=${sig(t)}`, body.replace(",", ", "), false],
    ["no time", `v1=${sig(t)}`, body, false], ["two times", `t=${t - 1},t=${t},v1=${sig(t)}`, body, false],
    ["no signature", `t=${t}`, body, false], ["cut short", `t=${t},v1=${sig(t).slice(0, 63)}`, body, false],
    ["nothing", undefined, body, false], ["empty", "", body, false],
    ["signed, but not JSON", `t=${t},v1=${sig(t, secret, "{")}`, "{", false],
  ];
  for (const [what, header, raw, ok] of cases) assert.equal(verifiedEvent(Buffer.from(raw), header, secret, now) !== null, ok, what);
});

const END = 1_800_000_000, ISO = new Date(END * 1000).toISOString();
const sub = (over: Record<string, unknown> = {}) => ({ id: "sub_1", status: "active", created: 100, cancel_at_period_end: false, cancel_at: null,
  items: { data: [{ current_period_end: END, price: { unit_amount: 900, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] }, ...over });
const base = { amount: 900, currency: "usd", every: "month", every_count: 1, period_end: ISO, ends_at: null, money_back: false };

test("what every state of a subscription comes to", () => {
  const states: [string, boolean, boolean][] = [ // status, still there, counts as paid
    ["active", true, true], ["trialing", true, true], ["past_due", true, true], ["unpaid", true, false], ["paused", true, false],
    ["incomplete", true, false], ["incomplete_expired", false, false], ["canceled", false, false], ["a_new_one", false, false]];
  for (const [status, live, paid] of states) {
    assert.deepEqual(planState(sub({ status }), false), { ...base, status, live, paid }, status);
    assert.deepEqual(planState(sub({ status }), true), { ...base, status, live, paid: false, money_back: live }, `${status}, money back`);
  }
  assert.deepEqual(planState(null, false), NO_PLAN);
  assert.equal(planState(sub({ cancel_at_period_end: true }), false).ends_at, ISO, "cancelled here");
  assert.equal(planState(sub({ cancel_at: END - 60 }), false).ends_at, new Date((END - 60) * 1000).toISOString(), "cancelled on Stripe's page");
  assert.equal(planState(sub({ status: "canceled", cancel_at_period_end: true }), false).ends_at, null, "over is over");
});

test("with several subscriptions the one that counts is the paid one, then one that hasn't ended, then the newest", () => {
  const s = (status: string, created: number) => sub({ id: `${status}${created}`, status, created });
  const cases: [any[], string | null][] = [
    [[], null], [[s("canceled", 9), s("active", 1)], "active1"], [[s("unpaid", 9), s("active", 1)], "active1"],
    [[s("canceled", 9), s("incomplete", 1)], "incomplete1"], [[s("active", 1), s("active", 2)], "active2"], [[s("canceled", 1), s("canceled", 2)], "canceled2"]];
  for (const [subs, want] of cases) assert.equal(mainSubscription(subs)?.id ?? null, want, JSON.stringify(subs.map(x => x.id)));
});

test("the payment that counts is the newest that went through for this subscription", () => {
  const c = (id: string, created: number, over = {}) => ({ id, created, status: "succeeded", paid: true, ...over }), s = sub({ created: 10_000 });
  assert.equal(lastPayment(s, []), null);
  assert.equal(lastPayment(s, [c("a", 10_001), c("b", 20_000)]).id, "b");
  assert.equal(lastPayment(s, [c("a", 10_001), c("failed", 20_000, { status: "failed", paid: false })]).id, "a", "a failed renewal isn't one");
  assert.equal(lastPayment(s, [c("old", 100, { refunded: true })]), null, "one from an earlier subscription isn't this one's");
  assert.equal(lastPayment(s, [c("first", 9_990)]).id, "first", "the first is made with the subscription, give or take");
});

test("which disputes take the money, and who an event is about", () => {
  for (const [status, takes] of [["needs_response", true], ["under_review", true], ["lost", true], ["won", false], ["warning_needs_response", false], ["warning_under_review", false], ["warning_closed", false]] as const)
    assert.equal(takesMoney({ status }), takes, status);
  const about: [unknown, unknown][] = [
    [{ object: "customer", id: "cus_1" }, { customer: "cus_1" }], [{ object: "subscription", id: "sub_1", customer: "cus_1" }, { customer: "cus_1" }],
    [{ object: "invoice", customer: { id: "cus_1", object: "customer" } }, { customer: "cus_1" }], [{ object: "dispute", id: "dp_1", charge: "ch_1" }, { charge: "ch_1" }],
    [{ object: "charge", id: "ch_1", customer: null }, null], [{ object: "product", id: "prod_1" }, null], [undefined, null],
    [{ object: "invoice", customer: "cus_1/../../charges" }, null], [{ object: "dispute", charge: "../customers" }, null]];
  for (const [object, want] of about) assert.deepEqual(eventSubject({ data: { object } }), want, JSON.stringify(object));
});

test("an account's limit is its plan's where there is one, and the server's where there is none", async () => {
  assert.equal(await memoryLimit({ maxMemories: 7 }), 7);
  assert.equal(await memoryLimit({}), 0);
  assert.equal(await memoryLimit({ maxMemories: 7, planLimit: async () => 3 }), 3);
  assert.equal(await memoryLimit({ maxMemories: 7, planLimit: async () => 0 }), 0);
});

test("the refunds page is true with the plan off and on, in both languages", () => {
  const sale = { free: 1000, full: 10_000, refundDays: 14 };
  for (const lang of ["en", "es"] as const) {
    const off = refundsMarkdown("docs", lang, null), on = refundsMarkdown("docs", lang, sale);
    assert.equal(off, legalMarkdown("docs", "refunds", lang), "off: as it is written");
    assert.match(off, lang === "en" ? /there is no paid plan today and we don't ask for a card/ : /hoy no hay plan de pago y no pedimos tarjeta/);
    assert.doesNotMatch(off, /\$\d/, "no price while nothing is sold");
    for (const want of ["$9 ", "$90 ", "1,000", "10,000", "14 ", "10 "]) assert.ok(on.includes(want), `${lang}: ${want}`);
    assert.doesNotMatch(on, /no paid plan|no hay plan de pago/);
    const rest = (s: string) => s.replace(/## (The plans today|Los planes hoy)\n[\s\S]*?\n## /, "## ");
    assert.equal(rest(on), rest(off), "only that part changes");
    assert.match(refundsMarkdown("docs", lang, { ...sale, refundDays: 0 }), lang === "en" ? /we don't refund a period that has started/ : /no devolvemos un período que ya empezó/);
    assert.match(refundsMarkdown("docs", lang, { ...sale, refundDays: 1 }), lang === "en" ? /within 1 day of/ : /en el día siguiente a un pago/);
    assert.match(refundsMarkdown("docs", lang, { ...sale, full: 0 }), lang === "en" ? /as many memories as you like/ : /todos los recuerdos que quieras/);
    assert.match(legalPage("docs", "refunds", lang, null, sale), /<li><strong>(Paid|De pago)<\/strong>: \$9 /);
    // Nothing anywhere still says that it is free for everyone, or that nobody can pay.
    for (const d of Object.keys(LEGAL_DOCS) as (keyof typeof LEGAL_DOCS)[]) if (d !== "refunds")
      assert.doesNotMatch(legalMarkdown("docs", d, lang), /free during the beta|no paid plan|gratis durante la beta|no hay plan de pago|we don't ask for a card|no pedimos tarjeta/i, `${d} ${lang}`);
  }
});

test("whoever agreed to the Terms before is told of the plan, and where the page sends people to cancel is what the menu says", () => {
  for (const lang of ["en", "es"] as const) {
    assert.match(STRINGS[lang].legal.noteBody, lang === "en" ? /paid plan.*first 10 accounts stay free/ : /plan de pago.*primeras 10 cuentas siguen gratis/);
    for (const d of ["terms", "refunds"] as const) assert.ok(legalMarkdown("docs", d, lang).includes(`${lang === "en" ? "under" : "en"} ${STRINGS[lang].shell.nav.plan},`), `${d} ${lang}`);
  }
});

test("what apps show in their chats never speaks of a plan, a price or an upgrade", () => {
  const sells = /\bplans?\b.*\b(paid|price|month|year)\b|\bpaid\b|\bpric(e|ing)\b|upgrade|subscri|stripe|billing|\$\d/i;
  for (const text of [brainFull(1000), brainFull(1000, ", so nothing in this write was saved"), INSTRUCTIONS]) assert.doesNotMatch(text, sells);
});
