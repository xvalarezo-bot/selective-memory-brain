// Two windows of one real browser, the real server and the local Supabase: what one
// window does to the sign-in, and what the other one shows and sends. Each test runs
// in Google Chrome and in Firefox (Playwright's build of it), because the two pass a
// change of the storage on at different moments.
//
// Last, the no-account demo at /demo, in one window: here because this file has both browsers.
//
// CI installs Firefox for this file (.github/workflows/ci.yml), and a missing browser
// fails it there. On a machine without one, its tests are skipped and say so.
import { test, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium, firefox, type Browser, type Page } from "playwright-core";
import { acceptDisclaimer, admin, signUp, startServer, web, type Harness } from "./harness.js";

const chromePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => p && existsSync(p));
const BROWSERS: Record<string, { there: boolean; launch: () => Promise<Browser> }> = {
  Chrome: { there: !!chromePath, launch: () => chromium.launch({ executablePath: chromePath, headless: true }) },
  Firefox: { there: existsSync(firefox.executablePath()), launch: () => firefox.launch({ headless: true }) },
};
for (const [name, b] of Object.entries(BROWSERS)) if (!b.there && process.env.CI) throw new Error(`${name} was not found on the CI runner`);

let h: Harness;
let browser: Browser;
before(async () => { if (Object.values(BROWSERS).some(b => b.there)) h = await startServer(); }, { timeout: 60_000 });
after(async () => { await h?.stop(); });

/** The account a request goes out as. */
const sentAs = (r: { headers(): Record<string, string> }): string | null => {
  const token = r.headers()["authorization"]?.replace(/^Bearer /, ""); return token ? JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).email : null;
};
/** What the first window reads of the sign-in comes `lag` ms after the other one wrote it, as Firefox can: what it writes itself, at once. */
const slowStorage = (lag: number) => `(() => {
  const { getItem, setItem, removeItem } = Storage.prototype, known = {}, mine = k => k.endsWith("-auth-token");
  Storage.prototype.getItem = function (k) {
    const v = getItem.call(this, k); if (!mine(k)) return v;
    const s = known[k] ??= { v, since: 0 }; if (v === s.v) return v;
    if (s.next !== v) { s.next = v; s.since = performance.now(); }
    if (performance.now() - s.since < ${lag}) return s.v;
    s.v = v; return v;
  };
  Storage.prototype.setItem = function (k, v) { setItem.call(this, k, v); if (mine(k)) known[k] = { v: String(v), since: 0 }; };
  Storage.prototype.removeItem = function (k) { removeItem.call(this, k); if (mine(k)) known[k] = { v: null, since: 0 }; };
})();`;
const TESTS: [string, (t: TestContext) => Promise<void>][] = [];
/** The same test in each browser. */
const both = (name: string, run: (t: TestContext) => Promise<void>) => { TESTS.push([name, run]); };

both("two windows: a box ticked by one account is empty for the next, ticks end after a day in the window left open, and a tour skipped with no connection stays skipped", async () => {
  const [a, b] = [await signUp(), await signUp()];
  const reg: any = await (await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Synthetic app", redirect_uris: ["https://app.example.com/callback"] }) })).json();
  const at = `${h.base}/connect?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://app.example.com/callback", state: "s", code_challenge: "x".repeat(43), code_challenge_method: "S256" })}`;
  const ctx = await browser.newContext();
  try {
    const signIn = async (p: Page, u: { email: string; password?: string }) => {
      await p.getByLabel("Email").first().fill(u.email); await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
      await p.getByTestId("signed-in-email").filter({ hasText: u.email }).waitFor({ timeout: 15_000 });
    };
    const gone = async (p: Page, key: string) => {
      for (const end = Date.now() + 10_000; await p.evaluate(k => Object.keys(localStorage).some(x => x.startsWith(k)), key);) { assert.ok(Date.now() < end, `${key} is still there`); await p.waitForTimeout(100); }
    };
    const one = await ctx.newPage(), two = await ctx.newPage();
    await one.goto(at); await signIn(one, a);
    await one.getByTestId("beta-accept").check();
    // The other window changes who is signed in; this one only hears of it.
    await two.goto(at); await two.getByRole("button", { name: "Sign out", exact: true }).click(); await signIn(two, b);
    await one.getByTestId("signed-in-email").filter({ hasText: b.email }).waitFor({ timeout: 15_000 });
    assert.equal(await one.getByTestId("beta-accept").isChecked(), false);
    await one.getByRole("button", { name: "Allow read and write", exact: true }).click();
    await one.locator("#beta-accept-first").waitFor();
    assert.equal((await admin().from("disclaimer_acceptances").select("id").eq("screen", "mcp_consent").in("owner_id", [a.id, b.id])).data!.length, 0);
    // Written by the other window, which then closes, with two seconds of its day left.
    await two.evaluate(() => localStorage.setItem("pending-legal-accept", JSON.stringify({ email: "x@example.com", lang: "en", at: Date.now() - 24 * 3600_000 + 2000 })));
    await two.close();
    await gone(one, "pending-legal-accept");
    // No connection for the tour's save: skipped, reloaded, and saved once there is one.
    await one.route("**/api/onboarding/tour", r => r.abort());
    await one.goto(`${h.base}/`); await one.getByTestId("tour-skip").click();
    await one.getByRole("heading", { name: "Save one thing worth remembering" }).waitFor();
    await one.reload(); await one.getByRole("heading", { name: "Save one thing worth remembering" }).waitFor();
    assert.equal(await one.getByTestId("tour").count(), 0);
    await one.unroute("**/api/onboarding/tour"); await one.reload();
    await gone(one, "pending-tour-done-");
    assert.equal((await web(h, b, "/me")).body.tour_done, true);
    // Skipped with no connection, then connected again on the same page: saved with no reload.
    await one.goto(at); await one.getByRole("button", { name: "Sign out", exact: true }).click(); await signIn(one, a);
    await one.goto(`${h.base}/`); await one.getByTestId("tour").waitFor();
    await ctx.setOffline(true); await one.getByTestId("tour-skip").click();
    await one.getByRole("heading", { name: "Save one thing worth remembering" }).waitFor();
    assert.equal((await web(h, a, "/me")).body.tour_done, false);
    await ctx.setOffline(false); await gone(one, "pending-tour-done-");
    assert.equal((await web(h, a, "/me")).body.tour_done, true);
  } finally { await ctx.close(); }
});

both("two windows: a sign-in answered after the other window signed in as someone else leaves that account in both", async () => {
  const [a, b] = [await signUp(), await signUp()], ctx = await browser.newContext();
  try {
    const [one, two] = [await ctx.newPage(), await ctx.newPage()];
    const send = async (p: Page, u: { email: string; password?: string }) => {
      await p.getByLabel("Email").first().fill(u.email); await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
    };
    let go!: () => void, reached!: () => void; const wait = new Promise<void>(r => { go = r; }), answered = new Promise<void>(r => { reached = r; });
    await one.route("**/auth/v1/token?grant_type=password", async route => { const response = await route.fetch(); reached(); await wait; await route.fulfill({ response }); });
    for (const p of [one, two]) await p.goto(`${h.base}/`);
    await send(one, a); await answered; await send(two, b);
    for (const p of [one, two]) await p.getByTestId("signed-in-email").filter({ hasText: b.email }).waitFor({ timeout: 15_000 });
    go(); await one.getByTestId("other-kept").waitFor();
    for (const p of [one, two]) { await p.reload(); await p.getByTestId("signed-in-email").filter({ hasText: b.email }).waitFor({ timeout: 15_000 }); }
  } finally { await ctx.close(); }
});

// Half a second, and longer than the page waits before it says that it is waiting.
for (const lag of [500, 4500]) both(`two windows: one that hears of a confirmation link or a plain sign-in ${lag} ms before it can read it follows, with no error`, async () => {
  const a = await signUp(), email = `e2e-link-${randomUUID()}@example.com`, ctx = await browser.newContext();
  const { data, error } = await admin().auth.admin.generateLink({ type: "signup", email, password: `pw-${randomUUID()}` }); assert.ifError(error);
  // Past the accept screen, which doesn't name the account.
  await acceptDisclaimer(data.user!.id);
  try {
    const [one, two] = [await ctx.newPage(), await ctx.newPage()];
    // The first window reads what the other one wrote late, as Firefox can: what it writes itself, at once.
    await one.addInitScript({ content: slowStorage(lag) });
    const signIn = async (p: Page) => {
      await p.getByLabel("Email").first().fill(a.email); await p.getByLabel("Password").first().fill(a.password!);
      await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
    };
    const shows = (p: Page, who: string) => p.getByTestId("signed-in-email").filter({ hasText: who }).waitFor({ timeout: 15_000 });
    await one.goto(`${h.base}/`); await signIn(one); await shows(one, a.email);
    await one.evaluate(() => { (window as any).problems = 0; new MutationObserver(() => { if (document.querySelector('[data-testid="start-problem"]')) (window as any).problems++; }).observe(document.body, { childList: true, subtree: true }); });
    // A confirmation link in the second window, over the first account; then a sign-out and a plain sign-in there.
    await two.goto(`${h.base}/auth/confirm?token_hash=${data.properties!.hashed_token}&type=signup`);
    const waits = lag > 3000 ? one.getByTestId("catching-up").waitFor({ timeout: 30_000 }) : null;
    await two.getByTestId("confirm-button").click();
    if (lag > 3000) {
      // Nothing goes out while it waits, as the account before or as nobody, also when the window is looked at again.
      await waits; const sent: (string | null)[] = [], on = (r: any) => { if (r.url().includes("/api/")) sent.push(sentAs(r)); };
      one.on("request", on); await one.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await shows(one, email); one.off("request", on); assert.deepEqual(sent.filter(x => x !== email), []);
    }
    await shows(two, email); await shows(one, email);
    await two.getByRole("button", { name: "Sign out", exact: true }).first().click(); await one.getByRole("tab", { name: "Sign in" }).waitFor();
    await signIn(two); await shows(two, a.email); await shows(one, a.email);
    assert.equal(await one.evaluate(() => (window as any).problems), 0, "no error, not even for a moment");
  } finally { await ctx.close(); }
});

both("two windows: one that was busy while the other signed out and in as someone else, and hears of both at once, follows by itself", async () => {
  const [a, b] = [await signUp(), await signUp()], ctx = await browser.newContext();
  try {
    const [one, two] = [await ctx.newPage(), await ctx.newPage()];
    const signIn = async (p: Page, u: { email: string; password?: string }) => {
      await p.getByLabel("Email").first().fill(u.email); await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
    };
    const shows = (p: Page, who: string) => p.getByTestId("signed-in-email").filter({ hasText: who }).waitFor({ timeout: 20_000 });
    await one.goto(`${h.base}/`); await signIn(one, a); await shows(one, a.email);
    await two.goto(`${h.base}/`); await shows(two, a.email);
    // Nothing runs in the first window for eight seconds: what the second one says waits for it.
    const busy = one.evaluate(() => { for (const end = Date.now() + 8_000; Date.now() < end;); });
    await two.getByRole("button", { name: "Sign out", exact: true }).first().click(); await two.getByRole("tab", { name: "Sign in" }).waitFor();
    await signIn(two, b); await shows(two, b.email); await busy;
    await shows(one, b.email); assert.equal(await one.getByTestId("catching-up").count(), 0);
  } finally { await ctx.close(); }
});

both("two windows: a sign-in that comes while another one is waited for gets its own moment for its news", async () => {
  const [a, c] = [await signUp(), await signUp()], ctx = await browser.newContext(), elsewhere = await browser.newContext();
  try {
    const signIn = async (p: Page, u: { email: string; password?: string }) => {
      await p.goto(`${h.base}/`); await p.getByLabel("Email").first().fill(u.email); await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
      await p.getByTestId("signed-in-email").filter({ hasText: u.email }).waitFor({ timeout: 20_000 });
    };
    // The newest sign-in is a real one, made in a browser of its own.
    const its = await elsewhere.newPage(); await signIn(its, c);
    const [key, stored] = await its.evaluate(() => { const k = Object.keys(localStorage).find(x => x.endsWith("-auth-token"))!; return [k, localStorage.getItem(k)!]; });
    const claims = JSON.parse(Buffer.from(JSON.parse(stored).access_token.split(".")[1], "base64url").toString());
    const [one, two] = [await ctx.newPage(), await ctx.newPage()]; await signIn(one, a);
    // A page of the site without the app: it stores and tells what this test says, and the auth client's news never comes.
    await two.goto(`${h.base}/robots.txt`);
    const tell = (who: string, session: string | null) => two.evaluate(([key, who, session]) => {
      if (session) localStorage.setItem(key!, session);
      const ch = new BroadcastChannel(`${key}-order`); ch.postMessage({ key: who, at: Date.now() }); setTimeout(() => ch.close(), 200);
    }, [key, who, session]);
    await one.evaluate(([key, email]) => {
      const w = window as any; w.told = []; w.shown = 0;
      new BroadcastChannel(`${key}-order`).onmessage = () => { w.told.push(performance.now()); };
      new MutationObserver(() => { if (!w.shown && document.querySelector('[data-testid="signed-in-email"]')?.textContent === email) w.shown = performance.now(); }).observe(document.body, { childList: true, subtree: true, characterData: true });
    }, [key, c.email]);
    // One that can't be read, for longer than its news is waited for (250 ms); then the newest one, there to read at once.
    await tell(`${randomUUID()}:${randomUUID()}`, null); await one.waitForFunction(() => (window as any).told.length === 1);
    await one.waitForTimeout(600); assert.equal(await one.getByTestId("signed-in-email").count(), 0);
    await tell(`${claims.sub}:${claims.session_id}`, stored);
    await one.getByTestId("signed-in-email").filter({ hasText: c.email }).waitFor({ timeout: 20_000 });
    const waited = await one.evaluate(() => (window as any).shown - (window as any).told[1]); assert.ok(waited >= 200, `shown after ${Math.round(waited)} ms`);
  } finally { await ctx.close(); await elsewhere.close(); }
});

both("two windows: simultaneous sign-ins converge automatically or through Reload, with no acceptance for the loser", async t => {
  const users = [await signUp(), await signUp()], ctx = await browser.newContext();
  try {
    const pages = [await ctx.newPage(), await ctx.newPage()], accepted: (string | null)[] = [];
    let go!: () => void; const both = new Promise<void>(r => { go = r; }), answered: Promise<void>[] = [];
    for (const p of pages) {
      p.on("request", r => { if (/\/api\/(?:disclaimer|legal)\/accept/.test(r.url())) accepted.push(sentAs(r)); });
      answered.push(new Promise(ok => { void p.route("**/auth/v1/token?grant_type=password", async route => { const response = await route.fetch(); ok(); await both; await route.fulfill({ response }); }); }));
      await p.goto(`${h.base}/`);
    }
    for (const [i, p] of pages.entries()) {
      await p.getByLabel("Email").first().fill(users[i].email); await p.getByLabel("Password").first().fill(users[i].password!);
      await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
    }
    await Promise.all(answered); go();
    const stored = (p: Page) => p.evaluate(() => { const k = Object.keys(localStorage).find(k => k.endsWith("-auth-token")); return k ? JSON.parse(localStorage.getItem(k)!).user.email as string : null; });
    for (const p of pages) {
      // The window whose own sign-in went asks for the other account's yes, unless the other window has sent it by then.
      const gate = p.getByTestId("beta-gate"), app = p.getByTestId("signed-in-email"), waiting = p.getByTestId("catching-up");
      await app.or(gate).or(waiting).first().waitFor({ timeout: 15_000 });
      if (await waiting.isVisible()) {
        // Two written in the same millisecond, and the storage kept the other one than the windows
        // agreed on: no account is shown on a timer. Reload goes by what is stored, without accepting the loser.
        const winner = await stored(p); t.diagnostic("a window needed Reload");
        assert.deepEqual(accepted.filter(x => x !== winner), []);
        await waiting.getByRole("button", { name: "Reload the page", exact: true }).click();
        await app.or(gate).first().waitFor({ timeout: 15_000 });
      }
      if (await gate.isVisible()) await p.getByTestId("beta-accept").click();
      await app.filter({ hasText: (await stored(p))! }).waitFor({ timeout: 15_000 });
    }
    const [one, two] = [await stored(pages[0]), await stored(pages[1])]; assert.equal(one, two);
    for (const p of pages) assert.equal(await p.getByTestId("signed-in-email").textContent(), one);
    // These accounts have accepted before, so their app opens at once. What was ticked goes out 3 seconds after the sign-in.
    for (const end = Date.now() + 10_000; !accepted.length && Date.now() < end;) await pages[0].waitForTimeout(100);
    // Once, for the account that stayed, and nothing more in the time that the other window's would have taken.
    await pages[0].waitForTimeout(3_500); assert.deepEqual(accepted, [one]);
  } finally { await ctx.close(); }
});

const signIn = async (p: Page, u: { email: string; password?: string }) => {
  await p.getByLabel("Email").first().fill(u.email); await p.getByLabel("Password").first().fill(u.password!);
  await p.getByTestId("beta-accept").check(); await p.locator('form button[type="submit"]').first().click();
};
const shows = (p: Page, who: string) => p.getByTestId("signed-in-email").filter({ hasText: who }).waitFor({ timeout: 20_000 });
/** A password reset link for this account, as its email carries it. */
const resetLink = async (u: { email: string }) => {
  const { data, error } = await admin().auth.admin.generateLink({ type: "recovery", email: u.email }); if (error) throw error;
  return `${h.base}/auth/confirm?token_hash=${data.properties!.hashed_token}&type=recovery`;
};
for (const how of ["the page's own button", "the browser's reload"]) both(`two windows: a window that waits during a password reset, reloaded by ${how}, asks for the new password, and so does a new one`, async () => {
  const [a, b] = [await signUp(), await signUp()], ctx = await browser.newContext(); const posts: string[] = [];
  const notes = (p: Page) => p.on("request", r => { if (r.url().includes("/api/") && r.method() !== "GET") posts.push(`${r.method()} ${new URL(r.url()).pathname} as ${sentAs(r)}`); });
  const asks = (p: Page) => p.getByTestId("recover-page").filter({ hasText: b.email }).waitFor({ timeout: 20_000 });
  try {
    const [one, two] = [await ctx.newPage(), await ctx.newPage()]; await one.addInitScript({ content: slowStorage(60_000) });
    await one.goto(`${h.base}/`); await signIn(one, a); await shows(one, a.email);
    // The first account's own ticks have gone out before anything is counted.
    await one.waitForFunction(() => sessionStorage.getItem("pending-disclaimer-accept") === null, null, { timeout: 15_000 });
    await two.goto(await resetLink(b)); await two.getByTestId("confirm-button").click(); await asks(two);
    const waiting = one.getByTestId("catching-up"); await waiting.waitFor({ timeout: 20_000 });
    for (const p of [one, two]) notes(p);
    await Promise.all([one.waitForEvent("load"), how === "the browser's reload" ? one.reload() : waiting.getByRole("button", { name: "Reload the page", exact: true }).click()]);
    await asks(one); const three = await ctx.newPage(); notes(three); await three.goto(`${h.base}/`); await asks(three);
    // It stays so past the time after which other things go out; and again after another reload.
    await one.waitForTimeout(4_000); for (const p of [one, three]) { await asks(p); assert.equal(await p.getByTestId("signed-in-email").count(), 0); }
    await one.reload(); await asks(one); assert.deepEqual(posts, []);
    // Saved in the window that opened the link: the others go on to the introduction, and nobody asks again.
    const next = `new-${randomUUID()}`; for (const label of ["New password", "Repeat new password"]) await two.getByLabel(label, { exact: true }).fill(next);
    await two.getByRole("button", { name: "Save new password", exact: true }).click(); await two.getByTestId("recover-saved").waitFor({ timeout: 20_000 });
    for (const p of [one, three]) await shows(p, b.email);
    await two.reload(); for (const p of [one, two, three]) { await shows(p, b.email); assert.equal(await p.getByTestId("recover-page").count(), 0); }
    await three.close(); await one.close();
    await two.getByRole("button", { name: "Sign out", exact: true }).first().click(); await two.getByRole("tab", { name: "Sign in" }).waitFor();
    await signIn(two, { email: b.email, password: next }); await shows(two, b.email); await two.reload(); await shows(two, b.email); assert.equal(await two.getByTestId("recover-page").count(), 0);
  } finally { await ctx.close(); }
});

both("two windows: a password reset that is cancelled or signed out of leaves no window asking", async () => {
  const b = await signUp(), ctx = await browser.newContext();
  try {
    const [one, two] = [await ctx.newPage(), await ctx.newPage()], form = (p: Page) => p.getByRole("tab", { name: "Sign in" }).waitFor({ timeout: 20_000 }), asks = (p: Page) => p.getByTestId("recover-page").waitFor({ timeout: 20_000 });
    await one.goto(`${h.base}/`); await form(one);
    await two.goto(await resetLink(b)); await two.getByTestId("confirm-button").click(); await asks(two); await asks(one);
    await one.getByTestId("recover-page").getByRole("button").last().click(); await form(one); await form(two);
    await signIn(one, b); await shows(one, b.email); await shows(two, b.email); for (const p of [one, two]) assert.equal(await p.getByTestId("recover-page").count(), 0);
  } finally { await ctx.close(); }
});

both("the demo: a Spanish fact is saved and wakes in another app, the language in use can be clicked, and Start over empties the box", async () => {
  const ctx = await browser.newContext({ locale: "en-US" });
  try {
    const p = await ctx.newPage(), problems: string[] = [];
    p.on("pageerror", e => problems.push(e.message));
    await p.goto(`${h.base}/demo`);
    const box = p.locator("#msg"), say = async (text: string) => { await box.fill(text); await box.press("Enter"); }, app = (name: string) => p.locator("#apps").getByRole("button", { name, exact: true });
    const seen = async () => ({ page: (await p.locator("main").innerText()), lang: await p.locator("html").getAttribute("lang"), app: await p.locator("#apps [aria-pressed=true]").allTextContents(), draft: await box.inputValue() });
    await p.locator("[data-lang=es]").click();
    const opened = await seen();
    await say("Como tofu cada viernes");
    assert.equal(await p.locator("#mems li b").first().textContent(), "Como tofu cada viernes");
    await app("ChatGPT").click(); await say("¿Qué tofu como?");
    assert.deepEqual(await p.locator("#mems li.on b").allTextContents(), ["Como tofu cada viernes"]);
    assert.equal(await p.locator("#log .ai").last().textContent(), "Esto es lo que me has contado que encaja: Como tofu cada viernes.");
    // The language already in use, by mouse and by keyboard, with something typed and the same brain off.
    await p.locator("#same").click(); await box.fill("a medias");
    const before = await seen();
    assert.match(before.page, /11/); assert.equal(before.draft, "a medias");
    await p.locator("[data-lang=es]").click(); assert.deepEqual(await seen(), before);
    await p.locator("[data-lang=es]").press("Enter"); assert.deepEqual(await seen(), before);
    await p.locator("#reset").click();
    assert.deepEqual(await seen(), opened); assert.equal(opened.draft, "");
    await say("Cuando viajo llevo a Canela"); assert.equal(await p.locator("#mems li").count(), 11);
    await box.fill("When I travel I need an aisle seat."); await p.locator("[data-lang=en]").click();
    assert.equal(await p.locator("#mems li").count(), 10);
    assert.equal(await box.inputValue(), "When I travel I need an aisle seat.", "a change of language keeps what is not sent");
    await box.press("Enter"); assert.equal(await p.locator("#mems li b").first().textContent(), "When I travel I need an aisle seat.");
    assert.deepEqual(problems, []);
  } finally { await ctx.close(); }
});

for (const [name, b] of Object.entries(BROWSERS)) {
  test(`${name}: opens`, { skip: b.there ? false : `${name} is not installed here` }, async () => { browser = await b.launch(); });
  for (const [what, run] of TESTS) test(`${what} (${name})`, { skip: b.there ? false : `${name} is not installed here` }, run);
  test(`${name}: closes`, { skip: b.there ? false : `${name} is not installed here` }, async () => { await browser.close(); });
}
