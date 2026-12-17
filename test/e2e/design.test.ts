// The design floor, checked in real Chrome: text contrast in light and dark,
// a visible focus ring, 44px touch targets on a phone, no sideways scrolling at
// phone width on any screen, and no motion for people who ask for less.
// Everything on screen is made up for the test.
//
// Like chrome.test.ts it needs Chrome: in CI a missing Chrome fails it, on a
// machine without Chrome it is skipped and says so.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright-core";
import { createClient } from "@supabase/supabase-js";
import { acceptDisclaimer, admin, mcp, personalToken, startServer, web, type Harness, type User } from "./harness.js";

const CANDIDATES = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean) as string[];
const chromePath = CANDIDATES.find(p => existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

let h: Harness;
let browser: Browser;
let user: User;
let projectId = "";
let memoryId = "";   // a memory opened beside the list, so the reading panel is checked too
const email = `design-${randomUUID()}@example.com`;
const password = `pw-${randomUUID()}`;

const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const PHONE: BrowserContextOptions = { viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SCREENS = ["/memories", "/todos", "/projects", "/review", "/status", "/recall", "/rooms", "/connect-apps", "/privacy", "/profile", "/more"];

before(async () => {
  if (skip) return;
  h = await startServer();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`create user: ${error?.message}`);
  await acceptDisclaimer(data.user.id);   // the server refuses the API until the beta notice is accepted
  const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const signed = await sb.auth.signInWithPassword({ email, password });
  if (signed.error || !signed.data.session) throw new Error(`sign in: ${signed.error?.message}`);
  user = { id: data.user.id, email, password, jwt: signed.data.session.access_token };
  await web(h, user, "/settings", { method: "PATCH", body: { onboarded: true, review_writes: false } });
  const c = await mcp(h, (await personalToken(h, user, "write", "ChatGPT")).token);
  for (const [summary, cues] of [["Peanut allergy: always ask about sauces", ["peanut", "sauce"]],
    ["Prefers aisle seats on long flights", ["aisle seat", "flight"]],
    ["Packs light: one carry-on", ["packing", "flight"]]] as const) {
    const r = await c.call("brain_write", { memories: [{ summary, cues: [...cues] }] });
    if (r.isError) throw new Error(`write: ${r.text}`);
  }
  projectId = (await web<{ id: string }>(h, user, "/projects", { body: { title: "Tokyo in March", goal: "Two weeks booked." } })).body.id;
  await web(h, user, `/projects/${projectId}/update`, { body: { kind: "add_step", text: "Book the flights" } });
  await web(h, user, `/projects/${projectId}/update`, { body: { kind: "add_blocker", text: "Passport renewal" } });
  await web(h, user, "/todos", { body: { text: "Renew the passport", due: "2099-04-15" } });
  await web(h, user, "/todos", { body: { text: "Pack the camera" } });
  await web(h, user, "/settings", { method: "PATCH", body: { review_writes: true } });
  await c.call("brain_write", { memories: [{ summary: "Switched to oat milk in coffee", cues: ["coffee", "oat milk"] }] });
  await c.close();
  memoryId = (await web<{ memories: { id: string }[] }>(h, user, "/memories?status=active&limit=1")).body.memories[0].id;
}, { timeout: 120_000 });
after(async () => {
  if (skip) return;
  await browser?.close();
  await h?.stop();
});

async function context(opts: BrowserContextOptions): Promise<{ ctx: BrowserContext; page: Page; problems: string[] }> {
  const ctx = await browser.newContext({ locale: "en-US", ...opts });
  // tsx keeps function names with a __name helper that the page does not have; give it one.
  await ctx.addInitScript({ content: "globalThis.__name = (f) => f;" });
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on("console", m => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
  page.on("pageerror", e => problems.push(`page error: ${e.message}`));
  return { ctx, page, problems };
}

async function signIn(page: Page) {
  await page.goto(`${h.base}/`);
  await page.getByLabel("Email").first().fill(email);
  await page.getByLabel("Password").first().fill(password);
  await page.getByTestId("beta-accept").check();
  await page.locator('form button[type="submit"]').first().click();
  await page.waitForURL(/\/memories$/, { timeout: 15_000 });
}

async function open(page: Page, path: string) {
  await page.goto(`${h.base}${path}`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(150);
}

// Text whose colour against what is behind it falls under WCAG AA: 4.5:1, or 3:1 for large text.
async function lowContrast(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const parse = (c: string): number[] | null => {
      let m = c.match(/^rgba?\(([^)]+)\)$/);
      if (m) { const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p[3] ?? 1]; }
      m = c.match(/^color\(srgb ([^)]+)\)$/);
      if (m) { const p = m[1].split(/[\s/]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]; }
      return null;
    };
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    // The colour behind an element: its own and its ancestors' backgrounds, blended down to the first solid one.
    const behind = (el: Element | null): number[] | null => {
      const layers: number[][] = [];
      for (let n = el; n; n = n.parentElement) {
        const s = getComputedStyle(n);
        const c = parse(s.backgroundColor);
        if (c && c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
        if (s.backgroundImage !== "none" && !(c && c[3] >= 1)) return null;   // a gradient: judged by eye, not here
      }
      let out = [255, 255, 255];
      const root = parse(getComputedStyle(document.documentElement).backgroundColor);
      if (root && root[3] >= 1) out = root.slice(0, 3);
      for (const l of layers.reverse()) out = out.map((v, i) => v * (1 - l[3]) + l[i] * l[3]);
      return out;
    };
    const faint = (el: Element) => { for (let n: Element | null = el; n; n = n.parentElement) if (Number(getComputedStyle(n).opacity) < 1) return true; return false; };
    const bad: string[] = [];
    for (const el of document.querySelectorAll("body *")) {
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent!.trim())) continue;
      if (el.closest(".sr-only, canvas, option, [disabled]")) continue;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (!r.width || !r.height || s.visibility !== "visible" || faint(el)) continue;
      const fg = parse(s.color), bg = behind(el);
      if (!fg || !bg) continue;
      const color = fg[3] < 1 ? fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3])) : fg.slice(0, 3);
      const size = parseFloat(s.fontSize), large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
      const got = ratio(color, bg);
      if (got < (large ? 3 : 4.5) - 0.01) bad.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")} "${el.textContent!.trim().slice(0, 30)}" ${got.toFixed(2)}:1`);
    }
    return bad;
  });
}

test("text passes WCAG AA contrast on every main screen, light and dark", { skip, timeout: 180_000 }, async () => {
  const failures: string[] = [];
  for (const scheme of ["light", "dark"] as const) {
    const { ctx, page, problems } = await context({ ...DESKTOP, colorScheme: scheme, reducedMotion: "reduce" });
    await page.goto(`${h.base}/`);
    await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".memory-graph-label")!).opacity) === 1);
    for (const bad of await lowContrast(page)) failures.push(`${scheme} / ${bad}`);
    await signIn(page);
    for (const path of [...SCREENS, `/projects/${projectId}`, `/memories?m=${memoryId}`]) {
      await open(page, path);
      for (const bad of await lowContrast(page)) failures.push(`${scheme} ${path} ${bad}`);
    }
    assert.deepEqual(problems, []);
    await ctx.close();
  }
  assert.deepEqual(failures, []);
});

test("keyboard focus is always visible", { skip, timeout: 60_000 }, async () => {
  const { ctx, page, problems } = await context(DESKTOP);
  const ring = () => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return null;
    const s = getComputedStyle(el);
    return { what: `${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)}"`, style: s.outlineStyle, width: parseFloat(s.outlineWidth) };
  });
  const check = async (presses: number) => {
    const seen: string[] = [];
    for (let i = 0; i < presses; i++) {
      await page.keyboard.press("Tab");
      const r = await ring();
      if (!r) continue;
      seen.push(r.what);
      assert.ok(r.style !== "none" && r.width >= 2, `${r.what} shows no focus ring (${r.style} ${r.width}px)`);
    }
    assert.ok(seen.length >= Math.min(presses, 5), `focus moved through ${seen.length} controls`);
  };
  await page.goto(`${h.base}/`);
  await page.locator("a, button").first().waitFor();
  await check(8);
  await signIn(page);
  await open(page, "/memories");
  await check(16);
  await open(page, `/projects/${projectId}`);
  await check(12);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("every screen fits a phone and its controls are at least 44px to touch", { skip, timeout: 120_000 }, async () => {
  const { ctx, page, problems } = await context(PHONE);
  const measure = () => page.evaluate(() => {
    const client = document.documentElement.clientWidth;
    const small: string[] = [];
    // The graph's dots are exempt: they sit on the picture, and each memory is also in the list view.
    const controls = document.querySelectorAll("button, nav a, a.btn, [role=tab], select, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden]), .project-steps label");
    for (const el of controls) {
      if (el.closest(".mgraph-dot, .chip, .sr-only") || el.classList.contains("linklike")) continue;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (!r.width || !r.height || s.visibility !== "visible") continue;
      if (r.height < 43.5 || r.width < 43.5) small.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return { scroll: document.documentElement.scrollWidth, client, small };
  });
  const wide: string[] = [], small: string[] = [];
  await page.goto(`${h.base}/`);
  await page.locator(".memory-graph canvas").waitFor();
  let r = await measure();
  if (r.scroll > r.client + 1) wide.push(`/ is ${r.scroll}px on ${r.client}px`);
  small.push(...r.small.map(s => `/ ${s}`));
  await signIn(page);
  for (const path of [...SCREENS, `/projects/${projectId}`, `/memories?m=${memoryId}`]) {
    await open(page, path);
    r = await measure();
    if (r.scroll > r.client + 1) wide.push(`${path} is ${r.scroll}px on ${r.client}px`);
    small.push(...r.small.map(s => `${path} ${s}`));
  }
  assert.deepEqual(wide, []);
  assert.deepEqual(small, []);

  // Five fixed tabs along the bottom; a screen that is not one of them lights More.
  await open(page, "/privacy");
  const nav = await page.evaluate(() => {
    const n = document.querySelector(".tabbar")!.getBoundingClientRect();
    return { bottom: Math.round(n.bottom), height: innerHeight, tabs: document.querySelectorAll(".tabbar a").length,
      active: document.querySelector(".tabbar a.active")?.textContent?.trim(), sidebar: getComputedStyle(document.querySelector(".sidebar")!).display };
  });
  assert.equal(nav.bottom, nav.height, "the tabs are at the bottom of the screen");
  assert.equal(nav.tabs, 5);
  assert.equal(nav.active, "More");
  assert.equal(nav.sidebar, "none", "no sidebar on a phone");

  // A memory opened from the list comes back to the same place in the list.
  await open(page, "/memories");
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.locator('[data-testid="memory-list"] .row').last().click();
  await page.getByTestId("memory-reader").waitFor();
  assert.equal(await page.getByTestId("memory-list").isVisible(), false, "on a phone the memory takes the screen");
  await page.getByRole("button", { name: "Back to the list of memories", exact: true }).click();
  await page.getByTestId("memory-reader").waitFor({ state: "detached" });
  assert.ok(await page.evaluate(() => document.activeElement?.classList.contains("mem-card")), "focus returns to the memory in the list");
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("with reduced motion the landing web and the memories graph hold still", { skip, timeout: 60_000 }, async () => {
  const { ctx, page, problems } = await context({ ...DESKTOP, reducedMotion: "reduce" });
  await page.goto(`${h.base}/`);
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".memory-graph-label")!).opacity) === 1, null, { timeout: 5_000 });
  // Both halves of the handoff are on screen at once.
  const shown = await page.evaluate(() => [...document.querySelectorAll(".handoff")].map(el => Number(getComputedStyle(el).opacity)));
  assert.deepEqual(shown, [1, 1]);
  const landing = () => page.evaluate(() => (document.querySelector(".memory-graph canvas") as HTMLCanvasElement).toDataURL());
  const first = await landing();
  await page.waitForTimeout(700);
  assert.equal(await landing(), first, "the landing web does not move");

  await signIn(page);
  assert.equal(await page.getByRole("button", { name: "Sky", exact: true }).getAttribute("aria-pressed"), "true");
  assert.ok(await page.getByTestId("sky-motion").isDisabled());
  await page.locator(".mgraph-stage canvas").waitFor();
  await page.getByLabel("Message to test").fill("Book my flight");
  await page.locator(".recall-form button[type=submit]").click();
  await page.locator(".mgraph-dot.woken").first().waitFor();
  await page.waitForTimeout(300);
  const graph = () => page.evaluate(() => (document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement).toDataURL());
  const woke = await graph();
  await page.waitForTimeout(700);
  assert.equal(await graph(), woke, "woken memories glow without pulsing");
  await page.getByRole("button", { name: "List", exact: true }).click();
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("to-do cards drag, persist after reload and keep a separate due view", { skip, timeout: 60_000 }, async () => {
  const { ctx, page, problems } = await context(DESKTOP);
  await signIn(page);
  await open(page, "/todos");
  const grips = page.locator(".todo-grip");
  const first = page.locator(".todo-item .row-title").first();
  const top = await grips.first().boundingBox();
  const bottom = await grips.last().boundingBox();
  assert.ok(top && bottom);
  const save = () => page.waitForResponse(r => r.url().endsWith("/api/todos/order") && r.request().method() === "PUT");
  const saved = save();
  await page.mouse.move(bottom.x + 15, bottom.y + 20);
  await page.mouse.down();
  await page.mouse.move(top.x + 15, top.y + 5, { steps: 6 });
  await page.mouse.up();
  assert.equal((await saved).status(), 204);
  await page.reload();
  assert.equal(await first.innerText(), "Pack the camera");
  assert.match(await page.locator(".todo-deadline").innerText(), /Renew the passport/);
  await page.getByRole("button", { name: "Due date", exact: true }).click();
  assert.equal(await first.innerText(), "Renew the passport");
  assert.equal(await grips.count(), 0);
  await page.getByRole("button", { name: "Priority", exact: true }).click();
  assert.equal(await first.innerText(), "Pack the camera");
  const keyboard = save();
  await grips.first().press("ArrowDown");
  assert.equal((await keyboard).status(), 204);
  assert.equal(await first.innerText(), "Renew the passport");
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("Sky defaults to slow flight, waits 30 seconds after the last input and sleeps when hidden or switched off", { skip, timeout: 60_000 }, async () => {
  const { ctx, page, problems } = await context({ ...DESKTOP, reducedMotion: "no-preference" });
  await signIn(page);
  await page.clock.install();
  await open(page, "/memories");
  const motion = page.getByTestId("sky-motion");
  await motion.waitFor();
  const planes = () => page.locator(".sky-plane").evaluateAll(els => els.map(el => (el as HTMLElement).style.transform));
  const start = await planes();
  await page.clock.runFor(350);
  assert.notDeepEqual(await planes(), start, "the stars drift on entry");
  await page.locator(".mgraph-stage").dispatchEvent("pointerdown", { pointerId: 22 });
  await page.locator(".mgraph-stage").dispatchEvent("pointerup", { pointerId: 22 });
  await page.clock.runFor(100);
  const frozen = await planes();
  await page.clock.fastForward(22_000);
  await page.keyboard.press("Shift");
  await page.clock.fastForward(29_000);
  assert.deepEqual(await planes(), frozen, "a second interaction resets the timer");
  await page.clock.fastForward(1500);
  await page.clock.runFor(500);
  assert.notDeepEqual(await planes(), frozen, "idle resumes flight");
  const visibility = (hidden: boolean) => page.evaluate(v => {
    Object.defineProperty(document, "hidden", { configurable: true, value: v });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await visibility(true);
  const paused = await planes();
  await page.clock.fastForward(60_000);
  await page.clock.runFor(200);
  assert.deepEqual(await planes(), paused);
  await visibility(false);
  await page.clock.runFor(500);
  assert.notDeepEqual(await planes(), paused);
  await motion.click();
  await page.reload();
  await motion.waitFor();
  assert.equal(await motion.getAttribute("aria-pressed"), "false");
  await page.clock.runFor(300);
  const off = await planes();
  await page.clock.fastForward(35_000);
  await page.clock.runFor(400);
  assert.deepEqual(await planes(), off);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("Sky link lines start off, Lines draws the whole web and back, the choice survives a reload, and no line carries a name", { skip, timeout: 60_000 }, async () => {
  // Reduced motion keeps the picture still, so a change in pixels is the lines.
  const { ctx, page, problems } = await context({ ...DESKTOP, reducedMotion: "reduce" });
  // Count any text drawn on a canvas: link lines must never carry a name or label.
  await ctx.addInitScript({ content: `
    globalThis.skyText = 0;
    for (const name of ["fillText", "strokeText"]) {
      const real = CanvasRenderingContext2D.prototype[name];
      CanvasRenderingContext2D.prototype[name] = function (...args) { globalThis.skyText++; return real.apply(this, args); };
    }` });
  await signIn(page);
  await open(page, "/memories");
  const lines = page.getByTestId("sky-lines");
  await lines.waitFor();
  const stage = page.locator(".mgraph-stage");
  await page.locator(".mgraph-stage canvas").waitFor();
  await page.mouse.move(5, 5);
  const graph = () => page.evaluate(() => (document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement).toDataURL());
  const settle = () => page.evaluate(() => new Promise<void>(done => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done())), 300)));
  await settle();
  assert.equal(await lines.getAttribute("aria-pressed"), "false", "lines start off");
  assert.equal(await stage.getAttribute("data-lines"), "picked", "only a picked star's lines draw");
  const off = await graph();

  await lines.click();
  await page.mouse.move(5, 5);
  await settle();
  assert.equal(await lines.getAttribute("aria-pressed"), "true");
  assert.equal(await stage.getAttribute("data-lines"), "all");
  const on = await graph();
  assert.notEqual(on, off, "turning Lines on draws the web");

  await lines.click();
  await page.mouse.move(5, 5);
  await settle();
  assert.equal(await stage.getAttribute("data-lines"), "picked");
  assert.equal(await graph(), off, "turning Lines off takes the web away again");

  await lines.click();
  await open(page, "/memories");
  await lines.waitFor();
  await page.locator(".mgraph-stage canvas").waitFor();
  await settle();
  assert.equal(await lines.getAttribute("aria-pressed"), "true", "the choice survives a reload");
  assert.equal(await stage.getAttribute("data-lines"), "all");
  assert.equal(await page.evaluate(() => (globalThis as unknown as { skyText: number }).skyText), 0, "no text is drawn on the lines");
  await lines.click();
  assert.equal(await page.evaluate(() => localStorage.getItem("memorySkyLines")), "off");
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("on phones 320 to 390px wide, in English and Spanish, Motion and Lines stay clear of the zoom buttons and a tap on Lines turns Lines on", { skip, timeout: 120_000 }, async () => {
  const { ctx, page, problems } = await context({ ...PHONE, reducedMotion: "reduce" });
  await signIn(page);
  const failed: string[] = [];
  for (const lang of ["en", "es"] as const) {
    await page.evaluate(l => localStorage.setItem("lang", l), lang);   // the language is kept only on this device
    const name = lang === "en" ? "Lines" : "Líneas";
    for (const width of [320, 360, 375, 390]) {
      await page.setViewportSize({ width, height: 740 });
      await page.evaluate(() => localStorage.setItem("memorySkyLines", "off"));
      await open(page, "/memories");
      const lines = page.getByRole("button", { name, exact: true });
      await lines.waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.lang), lang);
      await page.waitForTimeout(150);
      const where = `${width}px ${lang}`;
      const r = await page.evaluate(() => {
        // elementFromPoint only sees the viewport: bring the row into view first.
        document.querySelector("[data-testid=sky-lines]")!.scrollIntoView({ block: "center" });
        const box = (el: Element) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
        const stage = box(document.querySelector(".mgraph-stage")!);
        const left = [...document.querySelectorAll(".sky-toggles .btn")].map(box);
        const right = [...document.querySelectorAll(".mgraph-zoom .btn")].map(box);
        const meet = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
          a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        const lines = document.querySelector<HTMLElement>("[data-testid=sky-lines]")!;
        const lb = lines.getBoundingClientRect();
        const top = document.elementFromPoint(lb.x + lb.width / 2, lb.y + lb.height / 2);
        return {
          overlaps: left.flatMap((a, i) => right.flatMap((b, j) => meet(a, b) ? [`toggle ${i} meets zoom ${j}`] : [])),
          small: [...left, ...right].filter(b => b.w < 43.5 || b.h < 43.5).length,
          outside: [...left, ...right].filter(b => b.x < stage.x || b.x + b.w > stage.x + stage.w + .5).length,
          onTop: !!top && lines.contains(top),
        };
      });
      for (const o of r.overlaps) failed.push(`${where}: ${o}`);
      if (r.small) failed.push(`${where}: ${r.small} button(s) under 44px`);
      if (r.outside) failed.push(`${where}: ${r.outside} button(s) outside the Sky`);
      if (!r.onTop) failed.push(`${where}: Lines is covered`);
      const zoom = await page.locator(".mgraph-stage").getAttribute("data-zoom");
      await lines.tap();
      if (await lines.getAttribute("aria-pressed") !== "true") failed.push(`${where}: a tap on Lines did not turn it on`);
      await page.waitForTimeout(150);
      if (await page.locator(".mgraph-stage").getAttribute("data-zoom") !== zoom) failed.push(`${where}: a tap on Lines zoomed`);
      if (await page.getByRole("button", { name: lang === "en" ? "Motion" : "Movimiento", exact: true }).count() !== 1)
        failed.push(`${where}: Motion lost its name`);
    }
  }
  assert.deepEqual(failed, []);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("a phone can open a star from its sheet while history is pending, or tap the visible star again", { skip, timeout: 60_000 }, async () => {
  const { ctx, page, problems } = await context({ ...PHONE, reducedMotion: "reduce" });
  let releaseBody!: () => void, releaseHistory!: () => void;
  const body = new Promise<void>(done => { releaseBody = done; });
  const history = new Promise<void>(done => { releaseHistory = done; });
  try {
    await signIn(page);
    await open(page, "/memories");
    const stage = page.locator(".mgraph-stage");
    const sheet = stage.locator("#mgraph-preview.pinned");
    const dot = stage.locator(".mgraph-dot").first();
    const title = await dot.getAttribute("aria-label");
    let requests = 0;
    await page.route(/\/api\/memories\/[0-9a-f-]+$/, async route => {
      requests++;
      await body;
      await route.continue();
    });
    await page.route("**/api/memories/*/deep", async route => {
      await history;
      await route.continue();
    });

    await dot.tap();
    await sheet.getByText(title!, { exact: true }).waitFor();
    const show = sheet.getByRole("button", { name: "Open memory" });
    const close = sheet.getByRole("button", { name: "Close preview" });
    for (const button of [show, close]) {
      const box = await button.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44);
    }
    await close.tap();
    await sheet.waitFor({ state: "detached" });
    assert.equal(requests, 0);

    await dot.tap();
    await show.waitFor();
    // Some touch browsers blur the star without a relatedTarget before click.
    await dot.evaluate(el => { el.focus(); el.blur(); });
    await show.tap();
    await page.getByTestId("memory-opening").waitFor();
    releaseBody();
    const reader = page.getByTestId("memory-reader");
    await reader.waitFor();
    assert.equal(await reader.locator(".reader-title").innerText(), title);
    assert.equal(requests, 1);
    assert.equal(await page.getByTestId("memory-about").count(), 0);
    releaseHistory();
    await page.getByTestId("memory-about").waitFor();
    await reader.locator(".reader-back").tap();
    await stage.waitFor();
    assert.equal(await sheet.count(), 0);

    await page.getByTestId("graph-expand").tap();
    await dot.tap();
    await sheet.waitFor();
    await page.waitForFunction(() => {
      const star = document.querySelector('.mgraph-dot[aria-describedby="mgraph-preview"]')!.getBoundingClientRect();
      return star.bottom < document.querySelector("#mgraph-preview")!.getBoundingClientRect().top;
    });
    await dot.tap();
    await reader.waitFor();
    assert.equal(await reader.locator(".reader-title").innerText(), title);
    assert.equal(requests, 2);
    assert.deepEqual(problems, []);
  } finally {
    releaseBody(); releaseHistory();
    await ctx.close();
  }
});
