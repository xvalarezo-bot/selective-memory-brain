// The no-account demo in real Chrome, from the built files and under the real
// Content-Security-Policy: it works on a phone, and asks no other server for anything.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { chromium, type Browser, type Page } from "playwright-core";
import { findChrome } from "../../.claude/skills/golive-check/scanner/browser-checks.js";
import { startServer, type Harness } from "./harness.js";

const chromePath = findChrome();
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const webDir = path.resolve("dist/web");
const built = existsSync(path.join(webDir, "demo.html"));
if (!built && process.env.CI) throw new Error("dist/web/demo.html is missing: the app was not built");
const skip = !chromePath ? "Chrome is not installed here" : !built && "run npm run build first";
const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
let h: Harness, browser: Browser;
before(async () => { if (skip) return; h = await startServer({ webDir }); browser = await chromium.launch({ executablePath: chromePath, headless: true }); });
after(async () => { await browser?.close(); await h?.stop(); });

const last = (p: Page, sel: string) => p.locator(sel).last().textContent();

test("tell one app, ask another, and turn the same brain off, in both languages, on a phone, by day and night", { skip, timeout: 120_000 }, async () => {
  for (const lang of ["en", "es"] as const) for (const colorScheme of ["light", "dark"] as const) {
    const ctx = await browser.newContext({ locale: lang, colorScheme, viewport: { width: 360, height: 760 }, reducedMotion: "reduce" });
    const p = await ctx.newPage(), problems: string[] = [], asked: string[] = [];
    p.on("console", m => { if (m.type() === "error") problems.push(m.text()); });
    p.on("pageerror", e => problems.push(e.message));
    p.on("request", r => { asked.push(r.url()); });
    await p.goto(`${h.base}/demo`);
    assert.equal(await p.locator("html").getAttribute("lang"), lang);
    assert.equal(await p.locator("#apps button").count(), 7);
    await p.evaluate(() => document.fonts.ready);
    const loaded = asked.length;

    await p.locator(".go").click();
    await p.locator("#chips button").first().click();
    assert.match((await last(p, "#log .sys"))!, /1.*9/);
    assert.match((await last(p, "#log .ai"))!, /[Rr]isotto/);
    assert.equal(await p.locator("#mems li.on").count(), 1);

    assert.match((await p.locator("#same").textContent())!, lang === "en" ? /^Same brain: on$/ : /^Mismo cerebro: sí$/);
    await p.locator("#same").click();
    await p.locator("#chips button").first().click();
    assert.match((await last(p, "#log .ai"))!, lang === "en" ? /salmon/ : /Salmón/);
    assert.equal(await p.locator("#mems li.on").count(), 0);
    await p.locator("#same").click();

    // What is typed is written as text, never as markup.
    await p.locator("#msg").fill("<img src=x onerror=alert(1)> zebra"); await p.locator("#msg").press("Enter");
    assert.equal(await p.locator("#log img, #mems img").count(), 0);
    await p.locator("#apps button").last().click();
    await p.locator("#msg").fill("zebra?"); await p.locator("#msg").press("Enter");
    assert.match((await last(p, "#log .ai"))!, /<img src=x/);

    assert.equal(await p.locator(".cta a").getAttribute("href"), "/");
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
    assert.deepEqual(asked.filter(u => !u.startsWith(h.base)), [], "only this server is asked");
    assert.deepEqual(asked.slice(loaded), [], "using the page asks for nothing");
    assert.ok(!asked.some(u => /config\.js|\/api\/|\/assets\/index-/.test(u)), "none of the app is loaded");
    assert.deepEqual(problems, []);
    await p.evaluate(axeSource);
    assert.deepEqual(await p.evaluate(async () => (await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] }))
      .violations.map((v: any) => `${v.id}: ${v.nodes.map((n: any) => n.target).join(", ")}`)), [], `axe, ${lang} ${colorScheme}`);
    await ctx.close();
  }
});
