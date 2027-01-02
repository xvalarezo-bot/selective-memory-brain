// The owner's side of brain_library_list, in real Chrome on the Review screen:
// what an app asks for is said before the yes, yes and no and stop do what
// they say, in English and Spanish, light and dark, on a 320 px phone, by
// keyboard, and with the names a screen reader reads. Everything is made up.
//
// Like chrome.test.ts it needs Chrome: in CI a missing Chrome fails it, on a
// machine without Chrome it is skipped and says so.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { admin, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { STRINGS } from "../../web/src/i18n.js";
import { LIBRARY_GONE, LIBRARY_PAGE_SIZE } from "../../src/library.js";

const CANDIDATES = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean) as string[];
const chromePath = CANDIDATES.find(p => existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";
const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

// Read at run time: web code imports without file extensions.
const { serverError } = await import("../../web/src/server-errors.ts" as string) as { serverError: (m: string, status: number, lang: string) => string };

let h: Harness, browser: Browser;
before(async () => { if (skip) return; h = await startServer(); browser = await chromium.launch({ executablePath: chromePath, headless: true }); });
after(async () => { if (skip) return; await browser?.close(); await h?.stop(); });

type Lang = "en" | "es";
/** A page signed in as the user, on Review. */
async function review(u: User, lang: Lang, opts: BrowserContextOptions = {}) {
  const ctx = await browser.newContext({ locale: "en-US", ...opts });
  await ctx.addInitScript({ content: `globalThis.__name = (f) => f; localStorage.setItem("lang", "${lang}")` });
  const p = await ctx.newPage(), problems: string[] = [];
  p.on("pageerror", e => problems.push(e.message));
  await p.goto(`${h.base}/`);
  await p.locator('input[type="email"]').first().fill(u.email);
  await p.locator('input[type="password"]').first().fill(u.password!);
  await p.getByTestId("beta-accept").check();
  await p.locator('form button[type="submit"]').first().click();
  await p.waitForURL(/\/memories$/, { timeout: 15_000 });
  await p.goto(`${h.base}/review`);
  await p.getByTestId("review-toggle").waitFor();
  return { p, ctx, problems };
}
async function person(active: number, archived: number): Promise<User> {
  const u = await signUp();
  await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  const { error } = await admin().from("memories").insert(Array.from({ length: active + archived }, (_, i) => ({
    owner_id: u.id, summary: `Synthetic item ${i}`, summary_norm: `synthetic item ${i}`, status: i < active ? "active" : "archived", archive_reason: i < active ? null : "FORGOTTEN" })));
  assert.ifError(error);
  return u;
}
const app = async (u: User, name: string) => mcp(h, (await personalToken(h, u, "read", name)).token);
const ask = async (c: Awaited<ReturnType<typeof app>>) => /\[([0-9a-f-]{36})\]/.exec((await c.call("brain_library_list")).text)![1];
const axe = async (p: Page, where: string): Promise<string[]> => {
  await p.evaluate(axeSource);
  return p.evaluate(async w => (await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, resultTypes: ["violations"] }))
    .violations.map((v: any) => `${w}: ${v.id} at ${v.nodes.map((n: any) => n.target.join(" ")).join(", ")}`), where);
};
const text = (p: Page, id: string) => p.getByTestId(id).innerText();

test("the owner reads what is asked, says yes by keyboard, watches it, and stops it; the app gets exactly that", { skip, timeout: 90_000 }, async () => {
  for (const lang of ["en", "es"] as const) {
    const t = STRINGS[lang].library, u = await person(LIBRARY_PAGE_SIZE, 2), c = await app(u, "ChatGPT"), id = await ask(c);
    const { p, ctx, problems } = await review(u, lang);
    try {
      await p.getByTestId("library-waiting").waitFor();
      const card = await text(p, "library-waiting");
      for (const want of [t.asks("ChatGPT"), t.what(LIBRARY_PAGE_SIZE + 2, LIBRARY_PAGE_SIZE, 2), t.terms, t.yes, t.no]) assert.ok(card.includes(want), `${lang}: ${want}\n${card}`);
      assert.equal((await p.getByTestId("review-badge").innerText()).trim(), "1", "the menu counts it");
      assert.ok(!(await p.locator("main").innerText()).includes(STRINGS[lang].review.emptyTitle), "not called empty while something waits");
      // A screen reader hears which app the button is about.
      const yes = p.getByRole("button", { name: t.yes });
      assert.equal(await yes.evaluate(b => document.getElementById(b.getAttribute("aria-describedby")!)!.textContent), t.asks("ChatGPT"));
      // By keyboard alone: from the heading to Yes, then No.
      await p.getByRole("heading", { level: 1 }).click();
      let reached = "";
      for (let i = 0; i < 6 && reached !== "library-approve"; i++) { await p.keyboard.press("Tab"); reached = await p.evaluate(() => (document.activeElement as HTMLElement)?.dataset.testid ?? ""); }
      assert.equal(reached, "library-approve", "Yes is among the first stops after the title");
      await p.keyboard.press("Tab");
      assert.equal(await p.evaluate(() => (document.activeElement as HTMLElement).dataset.testid), "library-deny");
      await p.keyboard.press("Shift+Tab");
      await p.keyboard.press("Enter");
      await p.getByTestId("library-approved").waitFor();
      assert.equal(await text(p, "library-notice"), t.approved("ChatGPT"));
      assert.equal(await p.getByTestId("library-notice").evaluate(n => !!n.closest("[aria-live=polite]")), true, "read out");
      assert.equal(await p.evaluate(() => document.activeElement?.id), "library-asks", "the keyboard's place is kept when its button goes");
      await p.keyboard.press("Tab");
      assert.equal(await p.evaluate(() => (document.activeElement as HTMLElement).dataset.testid), "library-stop");
      assert.ok((await text(p, "library-approved")).includes(t.reached(0, LIBRARY_PAGE_SIZE + 2)));
      await p.getByTestId("review-badge").waitFor({ state: "detached" });
      assert.equal((await c.call("brain_library_list", { request_id: id, page: 1 })).isError, false);
      await p.reload();
      await p.getByText(t.reached(LIBRARY_PAGE_SIZE, LIBRARY_PAGE_SIZE + 2)).waitFor();
      await p.getByTestId("library-stop").click();
      await p.getByText(t.stopped("ChatGPT")).waitFor();
      assert.equal(await p.getByTestId("library-approved").count(), 0);
      assert.equal((await c.call("brain_library_list", { request_id: id, page: 2 })).isError, true);
      // No.
      const second = await ask(c);
      await p.reload();
      await p.getByTestId("library-deny").click();
      await p.getByText(t.denied("ChatGPT")).waitFor();
      assert.equal(await p.getByTestId("library-waiting").count(), 0);
      assert.equal((await c.call("brain_library_list", { request_id: second, page: 1 })).isError, true);
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); await c.close(); }
  }
});

test("read to the end it says so, and a request answered elsewhere, run out or blocked by a pause says why", { skip, timeout: 90_000 }, async () => {
  for (const lang of ["en", "es"] as const) {
    const t = STRINGS[lang].library, u = await person(1, 0), c = await app(u, "Claude"), id = await ask(c);
    const { p, ctx, problems } = await review(u, lang);
    try {
      await p.getByTestId("library-waiting").waitFor();
      assert.ok((await text(p, "library-waiting")).includes(t.what(1, 1, 0)));
      // Answered in another tab: this one learns it, and shows how it stands. Everything it reads on its own is in first.
      await p.waitForLoadState("networkidle");
      assert.equal((await web(h, u, `/library/${id}/deny`, { body: {} })).status, 204);
      await p.getByTestId("library-approve").click();
      await p.getByText(serverError(LIBRARY_GONE, 404, lang)).waitFor();
      assert.equal(await p.getByTestId("library-waiting").count(), 0);
      const next = await ask(c);
      await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });
      await p.reload();
      await p.getByText(t.paused).waitFor();
      assert.equal(await p.getByTestId("library-approve").isDisabled(), true);
      assert.equal(await p.getByTestId("library-deny").isDisabled(), false);
      await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
      await web(h, u, `/library/${next}/approve`, { body: {} });
      await p.reload();
      await p.getByText(t.mayRead("Claude")).waitFor();
      // The app reads while this tab is out of sight: no count changes, and the screen is right once it is back.
      const back = (now: string) => p.evaluate(v => { Object.defineProperty(document, "visibilityState", { configurable: true, value: v }); document.dispatchEvent(new Event("visibilitychange")); }, now);
      await back("hidden");
      assert.equal((await c.call("brain_library_list", { request_id: next, page: 1 })).isError, false);
      await back("visible");
      await p.getByText(t.hasRead("Claude")).waitFor();
      const done = await text(p, "library-done");
      for (const want of [t.reached(1, 1), t.again, t.stop]) assert.ok(done.includes(want), `${lang}: ${want}\n${done}`);
      // The whole library was that page, and it can be given again: Stop is still there, and ends it.
      assert.equal((await c.call("brain_library_list", { request_id: next, page: 1 })).isError, false);
      await p.getByTestId("library-stop").click();
      await p.getByText(t.stopped("Claude")).waitFor();
      assert.equal(await p.getByTestId("library-done").count(), 0);
      assert.equal((await c.call("brain_library_list", { request_id: next, page: 1 })).isError, true);
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); await c.close(); }
  }
});

test("in the browser itself: no word of a yes outlives it, and the keyboard keeps its place when the last request goes, however slow the list", { skip, timeout: 90_000 }, async () => {
  for (const lang of ["en", "es"] as const) {
    const t = STRINGS[lang].library, u = await person(1, 0), c = await app(u, "Claude"), first = await ask(c);
    const { p, ctx, problems } = await review(u, lang);
    const on = () => p.evaluate(() => { const e = document.activeElement as HTMLElement; return e.id || e.dataset.testid || e.tagName; });
    try {
      // Yes here, Stop in another tab, and back.
      await p.getByTestId("library-approve").press("Enter");
      await p.getByText(t.approved("Claude")).waitFor();
      assert.equal(await on(), "library-asks");
      await p.waitForLoadState("networkidle");
      assert.equal((await web(h, u, `/library/${first}/stop`, { body: {} })).status, 204);
      await p.getByTestId("review-toggle").focus();
      await p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await p.getByTestId("library-asks").waitFor({ state: "detached" });
      assert.ok(!(await p.locator("main").innerText()).includes(t.approved("Claude")));
      assert.equal(await on(), "review-toggle", "and the keyboard is left where it was");
      // Stop on the only request, read to the end, while the list after it takes its time, fails, or comes at once.
      for (const how of ["slow", "failed", "fast"] as const) {
        const id = await ask(c);
        await web(h, u, `/library/${id}/approve`, { body: {} });
        await c.call("brain_library_list", { request_id: id, page: 1 });
        await p.reload();
        await p.getByTestId("library-done").waitFor();
        await p.waitForLoadState("networkidle");
        let go!: () => void;
        const wait = new Promise<void>(r => { go = r; });
        if (how !== "fast") await p.route("**/api/library", async r => { await wait; await (how === "failed" ? r.fulfill({ status: 500, json: { error: "down" } }) : r.continue()); });
        await p.getByTestId("library-stop").press("Enter");
        await p.getByText(t.stopped("Claude")).waitFor();
        assert.equal(await on(), "library-asks", `${lang}, ${how}: meanwhile`);
        go();
        if (how === "failed") await p.getByTestId("error-retry").waitFor();
        await p.waitForLoadState("networkidle");
        assert.equal(await on(), "library-asks", `${lang}, ${how}`);
        assert.equal(await text(p, "library-notice"), t.stopped("Claude"));
        await p.unroute("**/api/library");
      }
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); await c.close(); }
  }
});

test("on a 320 px phone and a desktop, light and dark, English and Spanish: it fits, 44 px buttons, and axe finds nothing", { skip, timeout: 120_000 }, async () => {
  const u = await person(3, 1), wrong: string[] = [];
  // The longest name a connection can have, with no space to break at.
  const long = await app(u, "W".repeat(64)), short = await app(u, "Claude"), through = await app(u, "Gemini");
  const done = await ask(through);
  await web(h, u, `/library/${done}/approve`, { body: {} });
  assert.equal((await through.call("brain_library_list", { request_id: done, page: 1 })).isError, false);
  await ask(long);
  await web(h, u, `/library/${await ask(short)}/approve`, { body: {} });
  for (const lang of ["en", "es"] as const) for (const colorScheme of ["light", "dark"] as const) {
    const { p, ctx, problems } = await review(u, lang, { colorScheme, viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    try {
      for (const id of ["library-waiting", "library-approved", "library-done"]) await p.getByTestId(id).waitFor();
      for (const width of [320, 390, 1280]) {
        const at = `${lang} ${colorScheme} ${width}px`;
        await p.setViewportSize({ width, height: 760 });
        const over = await p.evaluate(() => {
          const out: string[] = [], W = document.documentElement.clientWidth;
          if (document.documentElement.scrollWidth > W) out.push(`the page is ${document.documentElement.scrollWidth}px wide`);
          for (const e of document.querySelectorAll('[data-testid="library-asks"], [data-testid="library-asks"] *')) { const r = e.getBoundingClientRect(); if (r.width && (r.right > W + 1 || r.left < -1)) out.push(`${e.tagName} ${e.className} ${Math.round(r.left)}..${Math.round(r.right)}`); }
          return out;
        });
        wrong.push(...over.map(o => `${at}: ${o}`));
        if (width < 600) for (const id of ["library-approve", "library-deny", "library-stop"]) for (const at of await p.getByTestId(id).all()) {
          const b = (await at.boundingBox())!;
          if (b.height < 44 || b.width < 44) wrong.push(`${lang} ${width}px: ${id} is ${b.width}x${b.height}`);
        }
        wrong.push(...await axe(p, at));
        if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/library-${lang}-${colorScheme}-${width}.png`, fullPage: false });
      }
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  }
  assert.deepEqual(wrong, []);
  await long.close(); await short.close(); await through.close();
});
