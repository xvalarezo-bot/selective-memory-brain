// The night sky behind the landing page's pitch, in real Chrome: made-up stars,
// painted after the page, with every word above them easy to read. Chrome is
// found as in chrome.test.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { startServer, type Harness } from "./harness.js";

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

/** The lowest contrast any word of the pitch has against the brightest point of
 * the sky behind it: the words are hidden, and what is left is measured. */
async function contrast(p: Page): Promise<number> {
  const lines = await p.evaluate(`[...document.querySelectorAll(".landing-copy > *, .memory-graph figcaption")].flatMap(el => {
    const r = document.createRange(); r.selectNodeContents(el);
    const color = getComputedStyle(el).color;
    return [...r.getClientRects()].filter(b => b.width > 2).map(b => ({ x: b.x, y: b.y + scrollY, w: b.width, h: b.height, color }));
  })`) as { x: number; y: number; w: number; h: number; color: string }[];
  await p.addStyleTag({ content: ".landing-copy > * { visibility: hidden; } .memory-graph figcaption { color: transparent !important; }" });
  const shot = `data:image/png;base64,${(await p.screenshot({ fullPage: true })).toString("base64")}`;
  return p.evaluate(`(async () => {
    const lines = ${JSON.stringify(lines)}, img = new Image(); img.src = ${JSON.stringify(shot)}; await img.decode();
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
    const g = c.getContext("2d"); g.drawImage(img, 0, 0);
    const k = img.width / innerWidth, lin = v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    const light = (r, g, b) => .2126 * lin(r) + .7152 * lin(g) + .0722 * lin(b);
    let worst = 99;
    for (const l of lines) {
      const d = g.getImageData(l.x * k, l.y * k, Math.max(1, l.w * k), Math.max(1, l.h * k)).data;
      let top = 0; for (let i = 0; i < d.length; i += 4) top = Math.max(top, light(d[i], d[i + 1], d[i + 2]));
      worst = Math.min(worst, (light(...l.color.match(/\\d+/g).map(Number)) + .05) / (top + .05));
    }
    return worst;
  })()`) as Promise<number>;
}

test("the landing page's sky is made up, comes after the words, keeps them readable and stands still when asked", { skip, timeout: 120_000 }, async () => {
  const shapes = [
    { width: 1440, height: 900, lang: "en-US" }, { width: 1024, height: 700, lang: "es-ES" },
    { width: 390, height: 844, lang: "en-US" }, { width: 320, height: 640, lang: "es-ES" },
  ];
  for (const { width, height, lang } of shapes) for (const reduced of [false, true]) {
    const at = `${width}px ${lang}${reduced ? " reduced motion" : ""}`, problems: string[] = [], asked: string[] = [];
    const ctx = await browser.newContext({ viewport: { width, height }, locale: lang, reducedMotion: reduced ? "reduce" : "no-preference" });
    const p = await ctx.newPage();
    p.on("console", m => { if (m.type() === "error") problems.push(m.text()); });
    p.on("pageerror", e => problems.push(e.message));
    p.on("request", r => { if (!r.url().startsWith("data:")) asked.push(new URL(r.url()).href.replace(h.base, "")); });
    // Whether any star layer was there before the page had loaded.
    await p.addInitScript(`addEventListener("load", () => { window.__early = document.querySelectorAll(".hero-stars").length; });`);
    try {
      await p.goto(`${h.base}/`);
      await p.waitForFunction(() => document.querySelectorAll(".hero-stars.lit").length === 3, null, { timeout: 10_000 });
      await p.waitForTimeout(reduced ? 300 : 1900);    // the stars have faded in
      assert.equal(await p.evaluate("window.__early"), 0, `${at}: no star layer before the page has loaded`);
      const stars = await p.evaluate(() => [...document.querySelectorAll<HTMLCanvasElement>(".hero-stars")].map(c => {
        const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
        let n = 0, gold = 0;
        for (let i = 0; i < d.length; i += 4) { if (d[i + 3] > 20) n++; if (d[i + 3] > 20 && d[i] > d[i + 2] + 30) gold++; }
        return { n, gold, pixels: c.width * c.height };
      }));
      assert.ok(stars.every(s => s.n > 100 && s.gold === 0), `${at}: every plane has stars, none gold: ${JSON.stringify(stars)}`);
      assert.ok(stars.reduce((t, s) => t + s.pixels, 0) < 3_700_000, `${at}: the pictures stay small`);
      // Only this page's own files: no account, no data, nothing from elsewhere.
      assert.ok(asked.every(u => /^\/($|config\.js$|assets\/|favicon\.svg$|icon-192\.png$|apple-touch-icon\.png$)/.test(u)), `${at}: ${asked.join(" ")}`);
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${at}: nothing spills sideways`);
      assert.equal(await p.getByTestId("hero-sky").getAttribute("aria-hidden"), "true");

      const place = () => p.evaluate(() => [...document.querySelectorAll(".hero-stars")].map(el => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width].map(v => v.toFixed(3)).join(); }));
      await p.mouse.move(width * .8, height * .5);
      await p.waitForTimeout(100);
      const before = await place();
      await p.mouse.move(width * .2, height * .6);
      await p.waitForTimeout(600);
      if (reduced) assert.deepEqual(await place(), before, `${at}: the sky stands still`);
      else (await place()).forEach((now, k) => assert.notEqual(now, before[k], `${at}: plane ${k} moves`));
      const worst = await contrast(p);
      assert.ok(worst >= 4.5, `${at}: the pitch reads at ${worst.toFixed(1)} to 1 at worst`);
      assert.deepEqual(problems, [], at);
    } finally { await ctx.close(); }
  }
});
