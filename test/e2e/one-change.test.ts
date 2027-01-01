// Review and Memories make one change at a time. While its answer is awaited the
// page can't be pressed or typed in; afterwards it works again, and the focus is
// where it was. Real Chrome, because only a browser keeps a person out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { normalizeText } from "../../src/text.js";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";

const chromePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => p && existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

let h: Harness;
let browser: Browser;
before(async () => {
  if (skip) return;
  h = await startServer();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
}, { timeout: 60_000 });
after(async () => { await browser?.close(); await h?.stop(); });

async function signedIn(): Promise<{ u: User; ctx: BrowserContext; p: Page }> {
  const u = await signUp();
  const { error } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (error) throw new Error(error.message);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  p.on("dialog", d => void d.accept());
  await p.goto(`${h.base}/`);
  await p.getByLabel("Email").first().fill(u.email);
  await p.getByLabel("Password").first().fill(u.password!);
  await p.getByTestId("beta-accept").check();
  await p.locator('form button[type="submit"]').first().click();
  await p.waitForURL(/\/memories$/, { timeout: 15_000 });
  return { u, ctx, p };
}
/** Holds the next request that fits until let go; `answer` in place of the server's, when given. */
async function hold(p: Page, method: string, path: RegExp, answer?: { status: number; body: string }) {
  let arrived!: () => void, go!: () => void, used = false;
  const here = new Promise<void>(r => { arrived = r; }), on = new Promise<void>(r => { go = r; });
  await p.route("**/api/**", async r => {
    if (used || r.request().method() !== method || !path.test(new URL(r.request().url()).pathname)) return r.fallback();
    used = true; arrived(); await on;
    if (answer) await r.fulfill({ status: answer.status, contentType: "application/json", body: answer.body }); else await r.continue();
  });
  return { here, go: () => go() };
}
/** A press at the middle of something, as a person would: nothing waits for it to be ready. */
async function pressAt(p: Page, l: ReturnType<Page["locator"]>) { const b = (await l.boundingBox())!; await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2); }
const free = (p: Page) => p.waitForFunction(() => !document.querySelector("[inert]"));

test("Review: while an approval is awaited neither mouse nor keyboard starts anything; refused, the page works again and keeps the focus", { skip, timeout: 60_000 }, async () => {
  const { u, ctx, p } = await signedIn();
  try {
    for (const summary of ["Synthetic: the sled is in the barn", "Synthetic: the skates need laces"]) {
      const { error } = await admin().from("memories").insert({ owner_id: u.id, type: "semantic", status: "staged", summary, summary_norm: normalizeText(summary), salience: 0.5, actor: "Claude" });
      if (error) throw new Error(error.message);
    }
    await p.goto(`${h.base}/review`);
    await p.getByTestId("review-pick").nth(1).waitFor();
    const title = () => p.locator("#proposed-title").textContent();
    const first = await title();
    const approve = p.getByTestId("review-item").getByRole("button", { name: "Approve", exact: true });
    const req = await hold(p, "POST", /\/approve$/, { status: 500, body: '{"error":"internal error"}' });
    await approve.focus(); await p.keyboard.press("Enter");
    await req.here;
    await pressAt(p, p.getByTestId("review-pick").nth(1));
    await pressAt(p, p.getByTestId("review-item").locator(".actions .btn").nth(1));
    for (let i = 0; i < 40; i++) { await p.keyboard.press("Tab"); assert.equal(await p.evaluate(() => !!document.activeElement?.closest("[inert]")), false, "Tab stays out of it"); }
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    assert.deepEqual([await title(), await p.getByTestId("review-item").locator("form").count()], [first, 0], "still on the same one, and not being edited");
    req.go(); await free(p);
    assert.equal(await p.evaluate(() => document.activeElement?.textContent), "Approve", "the focus is back on the button");
    await pressAt(p, p.getByTestId("review-pick").nth(1));
    assert.notEqual(await title(), first);
    await approve.click();
    await p.waitForFunction(() => document.querySelectorAll('[data-testid="review-pick"]').length === 1);
    await free(p);
  } finally { await ctx.close(); }
});

test("Memories: while an archive is awaited its editor can't be opened; answered, it can", { skip, timeout: 60_000 }, async () => {
  const { u, ctx, p } = await signedIn();
  try {
    const made = await web<any>(h, u, "/memories", { body: { summary: "Synthetic: the sled is in the barn", cues: ["sled"], type: "semantic" } });
    assert.ok(made.status < 300);
    await p.goto(`${h.base}/memories?m=${made.body.id}`);
    const reader = p.getByTestId("memory-reader");
    await reader.waitFor();
    const req = await hold(p, "PATCH", /\/api\/memories\/[^/]+$/);
    await reader.locator("[aria-haspopup]").click();
    await p.getByRole("menuitem", { name: "Archive" }).click();
    await req.here;
    const edit = reader.getByRole("button", { name: "Edit", exact: true }), fresh = p.getByRole("button", { name: "New memory" }).first();
    await pressAt(p, p.locator(".reader-head .btn", { hasText: "Edit" }));
    await pressAt(p, p.locator(".page-head .btn.primary"));
    assert.equal(await p.locator(".drawer").count(), 0, "no editor opens");
    req.go(); await free(p);
    await edit.click();
    await p.locator(".drawer input").first().fill("Synthetic: the sled is in the shed");
    await p.locator('.drawer button[type="submit"]').click();
    await p.locator(".drawer").waitFor({ state: "detached" });
    await free(p);
    assert.equal(await p.evaluate(() => document.activeElement?.textContent), "Edit", "the focus goes back to what opened the editor");
    await fresh.click();
    await p.locator(".drawer").waitFor();
  } finally { await ctx.close(); }
});

test("Memories: a save whose refresh is slow doesn't unlock a newer one, and the third text typed stays", { skip, timeout: 60_000 }, async () => {
  const { u, ctx, p } = await signedIn();
  try {
    const made = await web<any>(h, u, "/memories", { body: { summary: "Synthetic: the sled is in the barn", cues: ["sled"], type: "semantic" } });
    assert.ok(made.status < 300);
    await p.goto(`${h.base}/memories?m=${made.body.id}`);
    const reader = p.getByTestId("memory-reader"), drawer = p.locator(".drawer"), fresh = p.locator(".page-head .btn.primary");
    await reader.getByRole("button", { name: "Edit", exact: true }).click();
    await drawer.locator("input").first().fill("Synthetic: the sled is in the shed");
    const refresh = await hold(p, "GET", new RegExp(`/api/memories/${made.body.id}$`));
    await drawer.locator('button[type="submit"]').click();
    await refresh.here; await drawer.waitFor({ state: "detached" }); await free(p);
    const second = await hold(p, "POST", /\/api\/memories$/);
    await fresh.click();
    await drawer.locator("input").first().fill("Synthetic: the skates need laces");
    await drawer.locator(".cues-editor input").fill("skates");
    await drawer.locator('button[type="submit"]').click();
    await second.here;
    await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
    await drawer.waitFor({ state: "detached" });
    const refreshed = p.waitForResponse(r => r.request().method() === "GET" && r.url().endsWith(`/api/memories/${made.body.id}`));
    refresh.go(); await refreshed;
    await p.waitForTimeout(200);   // time for the page to take it in
    await pressAt(p, fresh);
    assert.equal(await drawer.count(), 0, "still locked by the second save");
    const saved = p.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/memories"));
    second.go(); assert.equal((await saved).status(), 201);
    await free(p);
    await fresh.click();
    await drawer.locator("input").first().fill("Synthetic: the third one");
    await p.waitForTimeout(500);   // and whatever the second save still does
    assert.equal(await drawer.locator("input").first().inputValue(), "Synthetic: the third one");
  } finally { await ctx.close(); }
});
