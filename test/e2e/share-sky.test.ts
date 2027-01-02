// "Share my sky" in real Chrome: the picture is stars, a count and the address,
// it is made without a request, and it can be saved or handed to the phone's
// own share sheet. Chrome is found as in chrome.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright-core";
import { admin, signUp, startServer, type Harness } from "./harness.js";
import { normalizeText } from "../../src/text.js";

const chromePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => p && existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

let h: Harness, browser: Browser;
before(async () => {
  if (skip) return;
  h = await startServer();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
}, { timeout: 60_000 });
after(async () => { await browser?.close(); await h?.stop(); });

test("Share my sky makes a picture of stars, a count and the address, and nothing else, on a phone and a desktop, in English and Spanish", { skip, timeout: 120_000 }, async () => {
  const owner = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: owner.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const now = Date.now(), types = ["semantic", "episodic", "procedural"];
  const { error: mErr } = await admin().from("memories").insert(Array.from({ length: 260 }, (_, i) => {
    const summary = `Made-up secret ${String(i).padStart(3, "0")}`;
    return { id: randomUUID(), owner_id: owner.id, actor: "web", type: types[i % 3], summary, summary_norm: normalizeText(summary),
      created_at: new Date(now - (i + 1) * 60_000).toISOString() };
  }));
  if (mErr) throw new Error(`memories: ${mErr.message}`);

  for (const phone of [false, true]) {
    const problems: string[] = [];
    const ctx = await browser.newContext(phone ? { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } });
    const p = await ctx.newPage();
    p.on("console", m => { if (m.type() === "error") problems.push(m.text()); });
    p.on("pageerror", e => problems.push(e.message));
    // What the page itself still has on the way, so that it isn't taken for something sharing sent.
    const open = new Set<unknown>();
    let last = Date.now();
    p.on("request", r => { open.add(r); last = Date.now(); });
    for (const end of ["requestfinished", "requestfailed"] as const) p.on(end as "requestfinished", r => { open.delete(r); last = Date.now(); });
    const quiet = async () => {
      for (const limit = Date.now() + 15_000; open.size || Date.now() - last < 500; await p.waitForTimeout(50)) assert.ok(Date.now() < limit, "the page's own requests never ended");
    };
    // As on the live site, where coming back to the tab reads the counts again.
    await p.route("**/config.js", async r => { const got = await r.fetch(); await r.fulfill({ response: got, body: `${await got.text()}\nwindow.__BRAIN_CONFIG__.openaiConsentVersion = "test";` }); });
    // Every word painted on any canvas, and what reaches the share sheet.
    await p.addInitScript(`
      window.__words = []; window.__shared = null;
      for (const name of ["fillText", "strokeText"]) {
        const real = CanvasRenderingContext2D.prototype[name];
        CanvasRenderingContext2D.prototype[name] = function (text) { window.__words.push(text); return real.apply(this, arguments); };
      }
      Object.defineProperty(navigator, "canShare", { configurable: true, value: ${phone ? "d => d.files.length === 1" : "undefined"} });
      Object.defineProperty(navigator, "share", { configurable: true, value: async d => {
        const f = d.files[0];
        window.__shared = { keys: Object.keys(d), name: f.name, type: f.type, size: f.size };
      } });`);
    try {
      await p.goto(`${h.base}/`);
      await p.getByRole("tab", { name: "Sign in" }).click();
      await p.locator('input[type="email"]').first().fill(owner.email);
      await p.locator('input[type="password"]').first().fill(owner.password!);
      await p.getByTestId("beta-accept").check();
      // The accept goes out on its own, sometimes well after the main screen is there.
      const accepted = p.waitForResponse(r => r.url().endsWith("/api/disclaimer/accept"), { timeout: 15_000 });
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      assert.ok((await accepted).ok());
      if (phone) {
        await p.evaluate(() => localStorage.setItem("lang", "es"));
        await p.reload();
      }
      await p.getByRole("button", { name: phone ? "Cielo" : "Sky", exact: true }).first().click();
      const size = p.getByTestId("graph-size").getByRole("button");
      const words = phone ? { 200: "200 de 260 recuerdos", all: "260 recuerdos" } : { 200: "200 of 260 memories", all: "260 memories" };
      for (const [button, dots, count] of [[0, 200, words[200]], [2, 260, words.all]] as const) {
        await size.nth(button).click();
        await p.waitForFunction(n => document.querySelectorAll(".mgraph-dot").length === n, dots, { timeout: 15_000 });
        await quiet();
        assert.deepEqual(await p.evaluate("window.__words"), [], "the Sky itself draws no text");
        const requests: string[] = [];
        const note = (r: { url(): string }) => { if (!r.url().startsWith("data:") && !r.url().startsWith("blob:")) requests.push(r.url()); };
        p.on("request", note);
        const share = p.getByTestId("sky-share");
        assert.ok((await share.boundingBox())!.height >= 43.5, "big enough for a finger");
        await share.click();
        const picture = p.locator(".sky-card img");
        await picture.waitFor({ timeout: 5_000 });
        assert.deepEqual(await p.evaluate("window.__words.splice(0)"), [count, "selectivememorybrain.com"]);
        assert.ok((await picture.getAttribute("alt"))!.includes(count));
        assert.ok(await p.evaluate(() => { const r = document.querySelector(".sky-card")!.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; }), "the window fits the screen");
        const [file] = await Promise.all([p.waitForEvent("download"), p.getByRole("button", { name: phone ? "Descargar PNG" : "Download PNG" }).click()]);
        assert.equal(file.suggestedFilename(), "my-memory-sky.png");
        const png = readFileSync((await file.path())!);
        assert.equal(png.subarray(1, 4).toString(), "PNG");
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1080, 1350]);
        assert.ok(!png.includes("secret") && !png.includes("tEXt"), "nothing is written inside the file");
        const send = p.getByRole("button", { name: phone ? "Compartir" : "Share", exact: true });
        assert.equal(await send.count(), phone ? 1 : 0, "Share shows only where the device can");
        if (phone) {
          await send.click();
          assert.deepEqual(await p.evaluate("window.__shared"), { keys: ["files"], name: "my-memory-sky.png", type: "image/png", size: png.length });
        }
        p.off("request", note);
        assert.deepEqual(requests, [], "nothing leaves the device");
        await p.keyboard.press("Escape");
        await p.getByTestId("sky-card").waitFor({ state: "detached" });
        assert.equal(await p.evaluate(() => (document.activeElement as HTMLElement).dataset.testid), "sky-share");
      }
      // A memory saved elsewhere while the picture is open: it still says what it shows.
      await p.getByTestId("sky-share").click();
      await p.locator(".sky-card img").waitFor();
      const late = { id: randomUUID(), owner_id: owner.id, actor: "web", type: "semantic", summary: "Made-up secret, late", summary_norm: normalizeText("Made-up secret, late") };
      const { error: lErr } = await admin().from("memories").insert(late);
      assert.equal(lErr, null);
      await p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await p.waitForFunction(() => document.querySelector(".graph-counts")!.textContent!.includes("261"), null, { timeout: 15_000 });
      assert.ok((await p.locator(".sky-card img").getAttribute("alt"))!.includes(words.all), "the description matches the picture");
      await p.keyboard.press("Escape");
      await p.getByTestId("sky-card").waitFor({ state: "detached" });
      const { error: dErr } = await admin().from("memories").delete().eq("id", late.id);
      assert.equal(dErr, null);
      // From full screen, Esc closes the picture first and leaves the full-screen Sky open.
      await p.getByTestId("graph-expand").click();
      await p.getByTestId("sky-share").click();
      await p.locator(".sky-card img").waitFor();
      await p.keyboard.press("Escape");
      await p.getByTestId("sky-card").waitFor({ state: "detached" });
      assert.equal(await p.locator(".mgraph.expanded").count(), 1);
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  }
});
