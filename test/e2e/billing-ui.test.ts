// The plan, as people see it, in real Chrome: what it costs and how it ends are
// said before anyone pays, in English and Spanish, light and dark, on a 320 px
// phone, by keyboard, and for a screen reader. Stripe is a stand-in
// (fake-stripe.ts), and its own pages are made up here. Nothing is real.
//
// Like chrome.test.ts it needs Chrome: in CI a missing Chrome fails it, on a
// machine without Chrome it is skipped and says so.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { admin, signUp, startServer, type Harness, type User } from "./harness.js";
import { FakeStripe } from "./fake-stripe.js";
import { STRINGS } from "../../web/src/i18n.js";

const CANDIDATES = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean) as string[];
const chromePath = CANDIDATES.find(p => existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";
const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const psql = (sql: string) => execFileSync("psql", [process.env.LOCAL_DB_URL!, "-X", "-qtA", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8" }).trim();

const stripe = new FakeStripe();
let h: Harness, browser: Browser;
before(async () => {
  if (skip) return;
  await stripe.start();
  h = await startServer({ maxMemories: 10_000, billing: stripe.config({ freeMemories: 1000 }) });
  psql("insert into public.billing_places (n) select g from generate_series(1, 10) g on conflict do nothing");
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
});
after(async () => { if (skip) return; await browser?.close(); await h?.stop(); await stripe.stop(); });

type Lang = "en" | "es";
async function person(memories: number): Promise<User> {
  const u = await signUp();
  await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  for (let at = 0; at < memories; at += 500) {
    const { error } = await admin().from("memories").insert(Array.from({ length: Math.min(500, memories - at) }, (_, i) => ({ owner_id: u.id, summary: `Synthetic item ${at + i}`, summary_norm: `synthetic item ${at + i}`, status: "active" })));
    assert.ifError(error);
  }
  return u;
}
/** A page signed in as the user. What would be Stripe's pages says only which one it is. */
async function signedIn(u: User, lang: Lang, opts: BrowserContextOptions = {}) {
  const ctx = await browser.newContext({ locale: "en-US", ...opts });
  await ctx.addInitScript({ content: `globalThis.__name = (f) => f; if (location.origin === "${h.base}") localStorage.setItem("lang", "${lang}")` });
  await ctx.route(/^https:\/\/[a-z]+\.stripe\.com\//, r => r.fulfill({ contentType: "text/html", body: "<title>made up</title>" }));
  const p = await ctx.newPage(), problems: string[] = [];
  p.on("pageerror", e => problems.push(e.message));
  await p.goto(`${h.base}/`);
  await p.locator('input[type="email"]').first().fill(u.email);
  await p.locator('input[type="password"]').first().fill(u.password!);
  await p.getByTestId("beta-accept").check();
  await p.locator('form button[type="submit"]').first().click();
  await p.waitForURL(/\/memories$/, { timeout: 15_000 });
  return { p, ctx, problems };
}
const axe = async (p: Page, where: string): Promise<string[]> => {
  await p.evaluate(axeSource);
  return p.evaluate(async w => (await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, resultTypes: ["violations"] }))
    .violations.map((v: any) => `${w}: ${v.id} at ${v.nodes.map((n: any) => n.target.join(" ")).join(", ")}`), where);
};
const says = async (p: Page, id: string, wants: string[], what: string) => {
  const card = await p.getByTestId(id).innerText();
  for (const want of wants) assert.ok(card.includes(want), `${what}: "${want}" in\n${card}`);
};
const dated = (lang: Lang, s: number) => new Date(s * 1000).toLocaleDateString(lang, { dateStyle: "long" });

test("a full free account finds its way to the plan, sees what it agrees to, pays at Stripe, and cancels here", { skip, timeout: 120_000 }, async () => {
  for (const lang of ["en", "es"] as const) {
    const t = STRINGS[lang].plan, u = await person(1000), { p, ctx, problems } = await signedIn(u, lang);
    try {
      // Told on every page, with the way there.
      await says(p, "brain-full", [t.fullNote], lang);
      await p.getByTestId("brain-full").getByRole("link").click();
      await p.waitForURL(/\/plan$/);
      assert.equal(await p.getByTestId("brain-full").count(), 0, "not said twice on the page itself");
      assert.equal((await p.getByRole("heading", { level: 1 }).innerText()).trim(), t.title);
      assert.equal(await p.getByTestId("plan-kind").innerText(), t.kinds.free);
      assert.equal(await p.getByTestId("plan-used").innerText(), t.used("1,000", "1,000"));
      await says(p, "plan-full", [t.full], lang);
      // Before anyone pays: what it gives, both prices, that it renews, how to cancel, refunds, and who takes the card.
      await says(p, "plan-offer", [t.offer("10,000"), t.buy("$9", "month"), t.buy("$90", "year"), t.renewal, t.howToCancel, t.refunds(14), t.stripe], lang);
      for (const [doc, name] of [["terms", STRINGS[lang].beta.terms], ["refunds", t.refundsLink]]) assert.equal(await p.getByTestId("plan-offer").getByRole("link", { name }).getAttribute("href"), `/legal/${doc}?lang=${lang}`);
      assert.ok(!(await p.getByTestId("plan-page").innerText()).includes(t.receipts), "no receipts before there is a payment");

      // By keyboard, to Stripe's page for the year.
      await p.getByTestId("plan-year").focus();
      await p.keyboard.press("Enter");
      await p.waitForURL(/^https:\/\/checkout\.stripe\.com\//);
      const { sub } = stripe.pay(p.url());
      await p.goto(`${h.base}/plan?paid=1`);
      await p.getByText(t.paidNow).waitFor();
      assert.equal(new URL(p.url()).search, "", "a reload doesn't ask again");
      const end = dated(lang, sub.items.data[0].current_period_end);
      assert.equal(await p.getByTestId("plan-kind").innerText(), t.kinds.paid);
      assert.equal(await p.getByTestId("plan-used").innerText(), t.used("1,000", "10,000"));
      await says(p, "plan-subscription", [t.price("$90", "year"), t.renews(end)], lang);
      assert.equal(await p.getByTestId("plan-offer").count(), 0);

      // Cancelling: asked once, can be put aside, and then says until when.
      await p.getByTestId("plan-cancel").click();
      await says(p, "plan-subscription", [t.cancelAsk(end)], lang);
      await p.getByRole("button", { name: t.keep }).click();
      assert.equal(sub.cancel_at_period_end, false);
      await p.getByTestId("plan-cancel").click();
      await p.getByTestId("plan-cancel-yes").click();
      await p.getByTestId("plan-notice").getByText(t.cancelled(end)).waitFor();
      assert.equal(sub.cancel_at_period_end, true);
      await p.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "plan-notice");
      await says(p, "plan-subscription", [t.ends(end)], lang);
      assert.equal(await p.getByTestId("plan-cancel").count(), 0);
      await p.getByTestId("plan-portal").click();
      await p.waitForURL(/^https:\/\/billing\.stripe\.com\//);
      // Deleting the account says what becomes of the plan.
      await p.goto(`${h.base}/privacy`);
      await p.getByText(t.deleteNote).waitFor();
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  }
});

test("when it doesn't go as planned, the page says so and nothing is paid", { skip, timeout: 90_000 }, async () => {
  const t = STRINGS.en.plan, u = await person(3), { p, ctx, problems } = await signedIn(u, "en");
  try {
    await p.goto(`${h.base}/plan?paid=1`);   // anyone can open this address
    await p.getByText(t.checking).waitFor();
    assert.equal(await p.getByTestId("plan-kind").innerText(), t.kinds.free);
    await p.getByText(t.notYet).waitFor({ timeout: 25_000 });
    stripe.trouble = () => 500;
    await p.getByTestId("plan-month").click();
    await p.getByText("Payments couldn't be reached just now, so nothing was changed. Try again in a moment.").waitFor();
    assert.equal(new URL(p.url()).pathname, "/plan");
    stripe.trouble = () => undefined;
    // Every state a subscription can be in has its own words, and they are true.
    const cus = psql(`select customer_id from public.billing_accounts where owner_id = '${u.id}'`) || stripe.customer(u.id, u.email).id;
    psql(`insert into public.billing_accounts (owner_id, customer_id) values ('${u.id}', '${cus}') on conflict (owner_id) do update set customer_id = '${cus}'`);
    const { sub, charge } = stripe.subscribe(cus), end = dated("en", sub.items.data[0].current_period_end);
    const states: [() => void, "paid" | "free", string][] = [
      [() => { sub.status = "past_due"; }, "paid", t.pastDue], [() => { sub.status = "unpaid"; }, "free", t.unpaid],
      [() => { sub.status = "active"; charge.refunded = true; }, "free", t.refunded(end)], [() => { sub.cancel_at_period_end = true; }, "free", t.endsRefunded(end)], [() => { charge.refunded = false; }, "paid", t.ends(end)]];
    for (const [change, kind, words] of states) {
      change();
      await stripe.send(h.base, stripe.event("customer.subscription.updated", sub));
      await p.goto(`${h.base}/plan`);
      await p.getByTestId("plan-subscription").waitFor();
      await says(p, "plan-subscription", [words], words);
      assert.equal(await p.getByTestId("plan-kind").innerText(), t.kinds[kind], words);
      assert.equal(await p.getByTestId("plan-offer").count(), 0, "a second one is never offered");
    }
    assert.deepEqual(problems, []);
  } finally { stripe.trouble = () => undefined; await ctx.close(); }
});

test("one of the first 10 reads that it stays free, and is offered nothing", { skip, timeout: 60_000 }, async () => {
  for (const lang of ["en", "es"] as const) {
    const t = STRINGS[lang].plan, u = await person(1000);
    psql(`update public.billing_places set owner_id = '${u.id}' where n = ${lang === "en" ? 1 : 2}`);
    const { p, ctx } = await signedIn(u, lang);
    try {
      assert.equal(await p.getByTestId("brain-full").count(), 0);
      await p.goto(`${h.base}/plan`);
      await p.getByText(t.keptFree).waitFor();
      assert.equal(await p.getByTestId("plan-used").innerText(), t.used("1,000", "10,000"));
      for (const id of ["plan-offer", "plan-subscription", "plan-portal"]) assert.equal(await p.getByTestId(id).count(), 0, id);
    } finally { await ctx.close(); }
  }
});

test("it fits a 320 px phone and a desktop, light and dark, in both languages, and passes axe", { skip, timeout: 120_000 }, async () => {
  const u = await person(1000), bad: string[] = [];
  const shots = process.env.SHOTS_DIR;
  for (const lang of ["en", "es"] as const) for (const [width, scheme] of [[320, "dark"], [1280, "light"]] as const) {
    const { p, ctx } = await signedIn(u, lang, { viewport: { width, height: 800 }, colorScheme: scheme });
    try {
      const look = async (what: string) => {
        bad.push(...await axe(p, `${lang} ${width} ${scheme} ${what}`));
        const wide = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (wide > 0) bad.push(`${lang} ${width} ${what}: ${wide} px too wide`);
        for (const b of await p.locator('[data-testid="plan-page"] button:visible').all()) { const box = (await b.boundingBox())!; if (box.height < 24 || box.x < 0 || box.x + box.width > width) bad.push(`${lang} ${width} ${what}: a button doesn't fit`); }
        if (shots) await p.screenshot({ path: `${shots}/${what}-${lang}-${width}.png`, fullPage: true });
      };
      await p.getByTestId("brain-full").waitFor();
      await look("full");
      await p.goto(`${h.base}/plan`);
      await p.getByTestId("plan-offer").waitFor();
      await look("offer");
      psql(`insert into public.billing_accounts (owner_id, customer_id, status, live, paid, amount, currency, every, every_count, period_end) values ('${u.id}', 'cus_looks', 'active', true, true, 900, 'usd', 'month', 1, now() + interval '9 days') on conflict (owner_id) do nothing`);
      await p.reload();
      await p.getByTestId("plan-cancel").click();
      await look("cancelling");
    } finally { psql(`delete from public.billing_accounts where owner_id = '${u.id}'`); await ctx.close(); }
  }
  assert.deepEqual(bad, []);
});
