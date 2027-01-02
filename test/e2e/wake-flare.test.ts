// The flare of a wake in real Chrome: gold swells and settles, waits while the
// tab is hidden, and stays a still glow with Motion off or reduced motion.
// Chrome is found as in chrome.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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

test("woken stars flare gold and settle, pause in a hidden tab, and only glow with Motion off or reduced motion", { skip, timeout: 120_000 }, async () => {
  const owner = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: owner.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const now = Date.now();
  const rows = Array.from({ length: 30 }, (_, i) => {
    const summary = `Made-up flare note ${i}`;
    return { id: randomUUID(), owner_id: owner.id, actor: "web", type: "semantic", summary, summary_norm: normalizeText(summary), created_at: new Date(now - (i + 1) * 60_000).toISOString() };
  });
  const { error: mErr } = await admin().from("memories").insert(rows);
  if (mErr) throw new Error(`memories: ${mErr.message}`);
  const { error: cErr } = await admin().from("memory_cues").insert(rows.slice(0, 2).map(m => ({ owner_id: owner.id, memory_id: m.id, cue_text: "copper kettle", cue_norm: "copper kettle" })));
  if (cErr) throw new Error(`cues: ${cErr.message}`);

  for (const mode of ["on", "off", "reduced"] as const) {
    const problems: string[] = [];
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: mode === "reduced" ? "reduce" : "no-preference" });
    const p = await ctx.newPage();
    p.on("console", m => { if (m.type() === "error") problems.push(m.text()); });
    p.on("pageerror", e => problems.push(e.message));
    if (mode === "off") await p.addInitScript(() => localStorage.setItem("memorySkyMotion", "off"));
    // How much gold light the Sky shows, and the picture itself.
    await p.addInitScript(`
      window.__gold = () => {
        const c = document.querySelector(".mgraph-stage canvas"), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let t = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > d[i + 2] + 40) t += d[i + 3];
        return t / 255;
      };
      window.__sky = () => document.querySelector(".mgraph-stage canvas").toDataURL();
      window.__hide = v => { Object.defineProperty(document, "hidden", { configurable: true, get: () => v }); document.dispatchEvent(new Event("visibilitychange")); };`);
    const gold = () => p.evaluate("window.__gold()") as Promise<number>, sky = () => p.evaluate("window.__sky()") as Promise<string>;
    try {
      await p.goto(`${h.base}/`);
      await p.getByRole("tab", { name: "Sign in" }).click();
      await p.locator('input[type="email"]').first().fill(owner.email);
      await p.locator('input[type="password"]').first().fill(owner.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.getByRole("button", { name: "Sky", exact: true }).first().click();
      await p.waitForFunction(() => document.querySelectorAll(".mgraph-dot").length === 30, null, { timeout: 15_000 });
      await p.waitForLoadState("networkidle");
      const counts = await p.locator(".graph-counts").innerText();
      assert.equal(await gold(), 0, "no gold before anything wakes");
      await p.getByLabel("Message to test").fill("copper kettle");
      await p.locator(".recall-form button[type=submit]").click();
      await p.locator(".mgraph-dot.woken").first().waitFor();
      assert.equal(await p.locator(".mgraph-dot.woken").count(), 2);
      if (mode === "on") {
        await p.waitForTimeout(350);
        await p.evaluate("window.__hide(true)");
        const paused = await sky();
        await p.waitForTimeout(600);
        assert.equal(await sky(), paused, "nothing moves in a hidden tab");
        await p.evaluate("window.__hide(false)");
        let most = 0;
        for (let i = 0; i < 12; i++) { most = Math.max(most, await gold()); await p.waitForTimeout(80); }
        await p.waitForTimeout(4600);
        const settled = await gold();
        assert.ok(settled > 50, `the plain glow stays (${settled})`);
        assert.ok(most > settled * 1.2, `it flares past the glow it settles into (${most.toFixed()} and ${settled.toFixed()})`);
      } else {
        // The camera goes straight to the matches: from the first painted frame on, the picture is the same.
        await p.waitForTimeout(150);
        assert.ok(await gold() > 50, "the woken stars glow");
      }
      const still = await sky();
      await p.waitForTimeout(700);
      assert.equal(await sky(), still, "and then the glow is still");
      // The Sky still works as before: same counts, a number opens its match, Lines toggles.
      assert.equal(await p.locator(".graph-counts").innerText(), counts);
      await p.locator(".graph-pin").nth(1).click();
      assert.equal(await p.locator(".graph-pin").nth(1).getAttribute("aria-pressed"), "true");
      await p.getByTestId("sky-lines").click();
      await p.locator('.mgraph-stage[data-lines="all"]').waitFor({ timeout: 3_000 });
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  }
});
