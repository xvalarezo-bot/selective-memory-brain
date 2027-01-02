// Drives the built web app in real Google Chrome (headless) against the real
// server and local Supabase. The happy-dom test (ui.test.ts) covers the flows in
// detail; this one checks what only a real browser shows: the page loads under
// the strict Content-Security-Policy with no console errors, real navigation and
// reloads work, and the main pages fit a phone screen.
//
// Chrome is found at CHROME_PATH or the usual install paths. GitHub's Ubuntu
// runners ship Chrome, so in CI (CI=true) a missing Chrome fails the test. On a
// machine without Chrome it is skipped and says so.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { createClient } from "@supabase/supabase-js";
import { acceptDisclaimer, acceptTerms, admin, handle, personalToken, signUp, startServer, web, withUsername, type Harness } from "./harness.js";
import { pkceChallenge } from "../../src/oauth.js";
import { normalizeText } from "../../src/text.js";
import { TERMS_VERSION } from "../../src/legal-versions.js";

const CANDIDATES = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean) as string[];
const chromePath = CANDIDATES.find(p => existsSync(p));
const inCI = !!process.env.CI;
if (!chromePath && inCI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

let h: Harness;
let browser: Browser;
let page: Page;
const problems: string[] = [];

function watch(p: Page) {
  p.on("console", m => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
  p.on("pageerror", e => problems.push(`page error: ${e.message}`));
  // A request cut off by our own navigation (ERR_ABORTED) is not a fault.
  p.on("requestfailed", r => {
    const why = r.failure()?.errorText ?? "";
    if (!/ERR_ABORTED/.test(why)) problems.push(`request failed: ${r.method()} ${r.url()} ${why}`);
  });
}

before(async () => {
  if (skip) return;
  h = await startServer();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  page = await (await browser.newContext()).newPage();
  watch(page);
}, { timeout: 60_000 });
after(async () => {
  if (skip) return;
  await browser?.close();
  await h?.stop();
});

const email = `chrome-${randomUUID()}@example.com`;
const password = "correct horse battery staple";
const field = (label: string) => page.getByLabel(label).first();
const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
const see = (t: string | RegExp) => page.getByText(t).first().waitFor({ timeout: 10_000 });

test("the app loads under its Content-Security-Policy with no errors", { skip }, async () => {
  const res = await page.goto(`${h.base}/`);
  assert.equal(res?.status(), 200);
  assert.match(res!.headers()["content-security-policy"] ?? "", /script-src 'self'/);
  await see("A private memory for your AI apps");
  assert.deepEqual(problems, []);
});

test("the landing page's memory graph draws, and a cue wakes one memory", { skip }, async () => {
  await page.goto(`${h.base}/`);
  await page.locator(".memory-graph canvas").waitFor();
  await see(/cue/i);
  // A memory label shows within one cycle (about five seconds).
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".memory-graph-label")!).opacity) > 0.5, null, { timeout: 8_000 });
  const pixels = await page.evaluate(() => {
    const c = document.querySelector(".memory-graph canvas") as HTMLCanvasElement;
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let drawn = 0, lit = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 0) drawn++;
      if (d[i + 3] > 150 && d[i] > 230 && d[i + 1] > 170 && d[i + 2] < 170) lit++;   // the woken memory's lamplight gold
    }
    return { drawn, lit, w: c.width, h: c.height };
  });
  assert.ok(pixels.w > 200 && pixels.h > 150, `canvas is ${pixels.w}x${pixels.h}`);
  assert.ok(pixels.drawn > 2000, `the web is drawn (${pixels.drawn} pixels)`);
  assert.ok(pixels.lit > 0, "one memory is lit");
  assert.deepEqual(problems, []);
});

test("with reduced motion the graph is a still picture with one memory awake", { skip }, async () => {
  const ctx = await browser.newContext({ reducedMotion: "reduce" });
  const p = await ctx.newPage();
  watch(p);
  await p.goto(`${h.base}/`);
  await p.locator(".memory-graph canvas").waitFor();
  await p.waitForFunction(() => Number(getComputedStyle(document.querySelector(".memory-graph-label")!).opacity) === 1, null, { timeout: 5_000 });
  const snap = () => p.evaluate(() => (document.querySelector(".memory-graph canvas") as HTMLCanvasElement).toDataURL());
  const first = await snap();
  await p.waitForTimeout(700);
  assert.equal(await snap(), first, "nothing moves");
  await ctx.close();
  assert.deepEqual(problems, []);
});

test("the landing page fits a phone screen", { skip }, async () => {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${h.base}/`);
  await page.locator(".memory-graph canvas").waitFor();
  const r = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  assert.ok(r.scroll <= r.client + 1, `landing is ${r.scroll}px wide on a ${r.client}px screen`);
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.deepEqual(problems, []);
});

test("the logo heads the page once, whole and in view on a phone, navy by day and cream by night, and the icons load", { skip }, async () => {
  for (const [colorScheme, color] of [["light", "rgb(23, 10, 79)"], ["dark", "rgb(255, 246, 232)"]] as const) for (const width of [320, 390, 1280]) {
    const ctx = await browser.newContext({ colorScheme, viewport: { width, height: 760 } });
    const p = await ctx.newPage();
    watch(p);
    for (const [path, head] of [["/", ".landing-top"], ["/legal/terms?lang=es", "header"]]) {
      await p.goto(`${h.base}${path}`);
      await p.locator(`${head} .logo`).waitFor();
      const seen = await p.evaluate(at => {
        const all = [...document.querySelectorAll(".logo")], el = all[0], r = el.getBoundingClientRect(), root = document.documentElement;
        return { n: all.length, inHead: !!el.closest(at), color: getComputedStyle(el).color, left: r.left, right: r.right, top: r.top, ratio: r.width / r.height, height: r.height, fits: root.scrollWidth <= innerWidth + 1 };
      }, head);
      const at = `${colorScheme} ${width}px ${path}: ${JSON.stringify(seen)}`;
      assert.ok(seen.n === 1 && seen.inHead && seen.color === color && seen.fits, at);
      assert.ok(seen.left >= 0 && seen.right <= width / 2 + 40 && seen.top >= 0 && seen.top < 60 && seen.height >= 40 && Math.abs(seen.ratio - 1007 / 420) < 0.05, at);
      for (const icon of await p.locator('link[rel="icon"], link[rel="apple-touch-icon"]').evaluateAll(ls => ls.map(l => (l as HTMLLinkElement).href))) {
        const r = await p.request.get(icon);
        assert.match(r.headers()["content-type"] ?? "", /^image\/(png|svg\+xml)/, icon);
      }
    }
    await ctx.close();
  }
  assert.deepEqual(problems, []);
});

test("the landing page switches to Spanish and remembers it", { skip }, async () => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  watch(p);
  await p.goto(`${h.base}/`);
  await p.getByRole("button", { name: "ES", exact: true }).click();
  await p.getByText("Una memoria privada para tus apps de IA").first().waitFor();
  await p.getByRole("tab", { name: "Iniciar sesión" }).waitFor();
  assert.equal(await p.evaluate(() => document.documentElement.lang), "es");
  await p.reload();
  await p.getByText("Una memoria privada para tus apps de IA").first().waitFor();
  await p.getByRole("button", { name: "EN", exact: true }).click();
  await p.getByText("A private memory for your AI apps").first().waitFor();
  await ctx.close();
  assert.deepEqual(problems, []);
});

test("sign up, onboarding and a first recall work in Chrome", { skip }, async () => {
  await page.getByRole("tab", { name: "Create account" }).click();
  await field("Email").fill(email);
  await field("Password").fill(password);
  await page.getByTestId("beta-accept").check();
  await page.getByTestId("accept-terms").check();
  await page.getByTestId("accept-privacy").check();
  await page.locator('button[type="submit"]', { hasText: "Create account" }).click();
  await see("A 20-second tour");
  assert.equal(new URL(page.url()).pathname, "/welcome");
  // The tour by keyboard: Enter on Next moves to the next card's heading.
  await button("Next").focus(); await page.keyboard.press("Enter");
  await see("A cue wakes one");
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H2");
  await page.getByTestId("tour-skip").click();
  await field("Memory").fill("My favourite beach snack is salt water taffy");
  await page.getByLabel("New cue").fill("salt water taffy");
  await page.getByLabel("New cue").press("Enter");
  await page.locator('button[type="submit"]', { hasText: "Save it" }).click();
  await see("Saved. Now try a message");
  await field("Test message").fill("Packing salt water taffy for the beach");
  await button("See what wakes").click();
  await see("Woke: My favourite beach snack is salt water taffy");
  await button("Next").click();
  await see("Connect an AI app");
  assert.equal(await page.getByTestId("mcp-url").textContent(), `${h.base}/mcp`);
  await button("Go to my brain").click();
  await page.waitForURL(/\/memories$/);
  await see("1 active memory");
  assert.deepEqual(problems, []);
});

test("the sign-up form, the accept screen, the tour, the note and every legal page pass axe, light and dark", { skip }, async () => {
  const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  const found: string[] = [];
  const check = async (p: Page, where: string) => {
    await p.evaluate(axeSource);
    found.push(...await p.evaluate(async w => (await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] }))
      .violations.map((v: any) => `${w}: ${v.id} at ${v.nodes.map((n: any) => n.target.join(" ")).join(", ")}`), where));
  };
  for (const colorScheme of ["light", "dark"] as const) {
    const ctx = await browser.newContext({ colorScheme, viewport: { width: 390, height: 844 } });
    const p = await ctx.newPage();
    for (const d of ["privacy", "terms", "cookies", "refunds", "support", "copyright", "accessibility"]) {
      await p.goto(`${h.base}/legal/${d}?lang=es`);
      await check(p, `${colorScheme} ${d}`);
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${d} fits a phone`);
    }
    // A new account made without the form: the accept screen, by keyboard alone, then the tour.
    const u = await signUp({ disclaimer: "none", legal: "none" });
    await p.goto(`${h.base}/`);
    await p.getByRole("tab", { name: "Create account" }).click();
    await check(p, `${colorScheme} sign-up`);
    // Boxes ticked for one address are empty for the next one, and the form says why.
    await p.getByLabel("Email").first().fill("first@example.com");
    for (const id of ["beta-accept", "accept-terms", "accept-privacy"]) await p.getByTestId(id).check();
    await p.getByLabel("Email").first().fill("second@example.com");
    await p.getByTestId("boxes-cleared").waitFor();
    for (const id of ["beta-accept", "accept-terms", "accept-privacy"]) assert.equal(await p.getByTestId(id).isChecked(), false, id);
    await check(p, `${colorScheme} sign-up, another email`);
    await p.getByRole("tab", { name: "Sign in" }).click();
    await p.getByLabel("Email").first().fill(u.email);
    await p.getByLabel("Password").first().fill(u.password!);
    await p.getByTestId("beta-accept").check();
    await p.locator('button[type="submit"]', { hasText: "Sign in" }).click();
    await p.getByTestId("beta-gate").waitFor();
    await check(p, `${colorScheme} accept screen`);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "the accept screen fits a phone");
    // A copy of everything, without accepting anything.
    const [file] = await Promise.all([p.waitForEvent("download", { timeout: 15_000 }), p.getByRole("button", { name: "Export JSON", exact: true }).click()]);
    assert.match(file.suggestedFilename(), /^brain-export-.*\.json$/);
    assert.equal(await p.getByRole("button", { name: "Delete everything", exact: true }).isDisabled(), true, "deleting is there, after the phrase");
    await p.getByTestId("beta-accept").click();
    await p.getByText("Tick both boxes first.").waitFor();
    for (const id of ["accept-terms", "accept-privacy"]) { await p.getByTestId(id).focus(); await p.keyboard.press("Space"); }
    await p.getByTestId("beta-accept").focus(); await p.keyboard.press("Enter");
    await p.getByTestId("tour").waitFor();
    await check(p, `${colorScheme} tour`);
    // Skipped, then reloaded at once: it doesn't come back.
    await p.getByTestId("tour-skip").click();
    await p.getByRole("heading", { name: "Save one thing worth remembering" }).waitFor();
    await p.reload();
    await p.getByRole("heading", { name: "Save one thing worth remembering" }).waitFor();
    assert.equal(await p.getByTestId("tour").count(), 0);
    // An older account that never accepted sees the note over the app, and can put it aside.
    execFileSync("psql", [process.env.LOCAL_DB_URL!, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c",
      `delete from public.legal_acceptances where owner_id = '${u.id}'; update auth.users set created_at = '2026-12-01' where id = '${u.id}'; update public.brain_settings set onboarded = true where owner_id = '${u.id}'`]);
    await p.goto(`${h.base}/connect-apps`);
    await p.getByTestId("legal-note").getByText("I'm 18 or older").waitFor();
    await check(p, `${colorScheme} note and Connect apps`);
    await p.getByRole("button", { name: "Not now" }).click();
    await p.getByTestId("legal-note").waitFor({ state: "detached" });
    // The introduction doesn't come back.
    await p.goto(`${h.base}/welcome`);
    await p.waitForURL(/\/memories$/);
    // The note does, at each opening, until both boxes are accepted.
    await p.getByTestId("legal-note").waitFor();
    await ctx.close();
  }
  assert.deepEqual(found, []);
});

test("a page from before the age was 18 is told to reload, in English and Spanish, and the reloaded page is accepted", { skip }, async () => {
  for (const [lang, says] of [["en", /Reload the page and tick the boxes again/], ["es", /Recarga la página y léelos de nuevo/]] as const) {
    const u = await signUp({ disclaimer: "none", legal: "none" });
    const ctx = await browser.newContext({ locale: lang === "es" ? "es-MX" : "en-US" }), p = await ctx.newPage(); watch(p);
    p.setDefaultTimeout(10_000);
    const had = async () => (await admin().from("legal_acceptances").select("terms_version, lang").eq("owner_id", u.id)).data;
    // What such a page sends: a yes with no age, and the versions the server gave it.
    await p.route("**/api/legal/accept", r => { const { min_age: _, ...b } = r.request().postDataJSON(); return r.continue({ postData: JSON.stringify({ ...b, age_ok: true }) }); });
    await p.goto(h.base);
    await p.getByLabel(lang === "es" ? "Correo" : "Email").first().fill(u.email);
    await p.locator('input[type="password"]').first().fill(u.password!);
    await p.getByTestId("beta-accept").check();
    await p.locator('form button[type="submit"]').first().click();
    const accept = async () => { for (const id of ["accept-terms", "accept-privacy"]) await p.getByTestId(id).check(); await p.getByTestId("beta-accept").click(); };
    await p.getByTestId("accept-terms").waitFor(); await accept();
    await p.getByRole("alert").filter({ hasText: says }).waitFor();
    assert.deepEqual(await had(), [], `${lang}: nothing recorded`);
    // Nobody is stuck: the page that is live now goes on.
    await p.unroute("**/api/legal/accept"); await p.reload();
    await p.getByTestId("accept-terms").waitFor(); assert.equal(await p.getByTestId("accept-terms").isChecked(), false);
    await accept(); await p.getByTestId("tour").waitFor();
    assert.deepEqual(await had(), [{ terms_version: TERMS_VERSION, lang }]);
    await ctx.close();
  }
  // The browser itself logs a refused request; that one is what this test is about.
  for (let i = problems.length; i--;) if (/status of 400/.test(problems[i])) problems.splice(i, 1);
});

test("deep links survive a reload and the session survives a new tab", { skip }, async () => {
  await page.goto(`${h.base}/recall`);
  await field("Message").fill("bringing salt water taffy to the beach");
  await button("Test recall").click();
  await see("Your message has the cue “salt water taffy”.");
  // The web beside the results lights the same memory.
  await page.locator(".mgraph-dot.woken").first().waitFor({ timeout: 10_000 });
  await page.reload();
  assert.equal(new URL(page.url()).pathname, "/recall");
  await see("Test recall");
  const tab = await page.context().newPage();
  watch(tab);
  await tab.goto(`${h.base}/memories`);
  await tab.getByText("1 active memory").first().waitFor({ timeout: 10_000 });
  await tab.close();
  assert.deepEqual(problems, []);
});

test("pause and resume from the privacy page", { skip }, async () => {
  await page.goto(`${h.base}/privacy`);
  await button("Pause memory").click();
  await see("Memory paused");
  await button("Resume memory").click();
  await page.getByText("Memory paused").first().waitFor({ state: "hidden", timeout: 10_000 });
  assert.deepEqual(problems, []);
});

test("an app asking to connect gets the consent screen", { skip }, async () => {
  const reg = await (await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  await page.goto(`${h.base}/connect?${q}`);
  await see("Connect the app at claude.ai?");
  await see("It calls itself");
  assert.ok(await button("Allow read only").isVisible());
  assert.ok(await page.getByTestId("beta-consent").isVisible(), "the beta notice is on the consent screen");
  assert.equal(await page.getByTestId("beta-consent").getByRole("checkbox").isChecked(), false, "nothing is accepted for the person");
  assert.deepEqual(problems, []);
});

// H1: a session handed over in a link's address must not sign anyone in.
async function account(label: string) {
  const email = `${label}-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  await acceptTerms(data.user.id);
  const node = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const s = await node.auth.signInWithPassword({ email, password });
  if (s.error || !s.data.session) throw s.error ?? new Error("no session");
  return { id: data.user!.id, email, password, session: s.data.session };
}
const tokenFragment = (s: { access_token: string; refresh_token: string }) => "#" + new URLSearchParams({
  access_token: s.access_token, refresh_token: s.refresh_token, expires_in: "3600",
  expires_at: String(Math.floor(Date.now() / 1000) + 3600), token_type: "bearer", type: "magiclink" });
const storedSessions = (p: Page) => p.evaluate(() =>
  Object.keys(localStorage).filter(k => k.endsWith("-auth-token")).map(k => localStorage.getItem(k) ?? "").join("\n"));

test("a link carrying someone else's session can't replace yours, and consent shows who is signed in", { skip }, async () => {
  const victim = await account("victim");
  const attacker = await account("attacker");
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  watch(p);
  await p.goto(`${h.base}/`);
  await p.getByRole("tab", { name: "Sign in" }).click();
  await p.getByLabel("Email").first().fill(victim.email);
  await p.getByLabel("Password").first().fill(victim.password);
  await p.getByTestId("beta-accept").check();
  await p.locator('button[type="submit"]', { hasText: "Sign in" }).click();
  await p.getByTestId("signed-in-email").filter({ hasText: victim.email }).waitFor({ timeout: 10_000 });

  const reg = await (await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  await p.goto(`${h.base}/connect?${q}${tokenFragment(attacker.session)}`);
  await p.getByText("Connect the app at claude.ai?").first().waitFor({ timeout: 10_000 });
  assert.equal(await p.getByTestId("signed-in-email").textContent(), victim.email);
  assert.equal(new URL(p.url()).hash, "", "the tokens stay in the address");
  const stored = await storedSessions(p);
  assert.ok(stored.includes(victim.id), "the signed-in session is gone");
  assert.ok(!stored.includes(attacker.id), "the link's session was saved");

  // Not you? Sign out leaves the consent request in place for the right account.
  await p.getByTestId("signed-in-as").getByRole("button", { name: "Sign out", exact: true }).click();
  await p.getByText("Sign in to connect an app to your brain.").first().waitFor({ timeout: 10_000 });
  assert.equal(await storedSessions(p), "");
  assert.equal(new URL(p.url()).searchParams.get("client_id"), reg.client_id);
  await ctx.close();
  assert.deepEqual(problems, []);
});

test("signed out, a link carrying a session signs nobody in and says so", { skip }, async () => {
  const attacker = await account("attacker");
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  watch(p);
  await p.goto(`${h.base}/${tokenFragment(attacker.session)}`);
  await p.getByTestId("link-problem").filter({ hasText: "This link tried to sign you in a way this site doesn't accept" }).waitFor({ timeout: 10_000 });
  await p.getByRole("tab", { name: "Sign in" }).waitFor();
  await p.waitForTimeout(500);
  assert.equal(await storedSessions(p), "");
  assert.equal(new URL(p.url()).hash, "");
  await ctx.close();
  assert.deepEqual(problems, []);
});

test("a sign-in link opened in another browser says what to do, in English and Spanish", { skip }, async () => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  watch(p);
  await p.goto(`${h.base}/?code=${randomUUID()}`);
  await p.getByTestId("link-problem").filter({ hasText: "Request a new link from this device" }).waitFor({ timeout: 10_000 });
  assert.equal(new URL(p.url()).search, "");
  await p.getByRole("button", { name: "ES", exact: true }).click();
  await p.getByTestId("link-problem").filter({ hasText: "Pide un enlace nuevo desde este dispositivo" }).waitFor();
  assert.equal(await storedSessions(p), "");
  await ctx.close();
  assert.deepEqual(problems, []);
});

test("the main pages fit a phone screen without sideways scrolling", { skip }, async () => {
  await page.setViewportSize({ width: 375, height: 740 });
  const tooWide: string[] = [];
  for (const path of ["/memories", "/todos", "/projects", "/friends", "/shared", "/review", "/status", "/recall", "/rooms", "/connect-apps", "/privacy", "/profile", "/more"]) {
    await page.goto(`${h.base}${path}`);
    await page.waitForLoadState("networkidle");
    const r = await page.evaluate(() => {
      const client = document.documentElement.clientWidth;
      // Name the outermost elements that stick out, so a failure says what to fix.
      const out = [...document.querySelectorAll("body *")].filter(el => {
        const b = el.getBoundingClientRect();
        return b.width > 0 && b.right > client + 1 && !(el.parentElement && el.parentElement.getBoundingClientRect().right > client + 1);
      }).slice(0, 5).map(el => `${el.tagName.toLowerCase()}${el.className ? "." + String(el.className).split(" ").join(".") : ""} (right edge ${Math.round(el.getBoundingClientRect().right)}px)`);
      return { scroll: document.documentElement.scrollWidth, client, out };
    });
    if (r.scroll > r.client + 1) tooWide.push(`${path} is ${r.scroll}px wide on a ${r.client}px screen: ${r.out.join(", ")}`);
  }
  assert.deepEqual(tooWide, []);
  assert.deepEqual(problems, []);
});

test("Profile, Friends and Privacy fit phones 320 to 390px wide in English and Spanish, long button labels included", { skip }, async () => {
  const tooWide: string[] = [];
  for (const lang of ["EN", "ES"]) {
    // The language buttons sit in the top bar, which a phone hides: pick it on a wide screen.
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(`${h.base}/profile`);
    await page.waitForLoadState("networkidle");
    await button(lang).click();
    await page.waitForFunction(l => document.documentElement.lang === l, lang.toLowerCase());
    for (const width of [320, 375, 390]) {
      await page.setViewportSize({ width, height: 740 });
      for (const path of ["/profile", "/friends", "/privacy"]) {
        await page.goto(`${h.base}${path}`);
        await page.waitForLoadState("networkidle");
        const r = await page.evaluate(() => {
          const client = document.documentElement.clientWidth;
          const out = [...document.querySelectorAll("body *")].filter(el => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.right > client + 1 && !(el.parentElement && el.parentElement.getBoundingClientRect().right > client + 1);
          }).slice(0, 5).map(el => `${el.tagName.toLowerCase()}${el.className ? "." + String(el.className).split(" ").join(".") : ""} "${(el.textContent ?? "").trim().slice(0, 40)}" (right edge ${Math.round(el.getBoundingClientRect().right)}px)`);
          return { scroll: document.documentElement.scrollWidth, client, out };
        });
        if (r.scroll > r.client + 1) tooWide.push(`${lang} ${path} is ${r.scroll}px wide at ${width}px: ${r.out.join(", ")}`);
      }
    }
  }
  // Back to English for the tests after this one.
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${h.base}/profile`);
  await button("EN").click();
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.setViewportSize({ width: 375, height: 740 });
  assert.deepEqual(tooWide, []);
  assert.deepEqual(problems, []);
});

// Whether the page scrolls sideways, and what reaches past its edges. A box that scrolls by itself (the address) may hold more.
const pastTheEdge = (p: Page) => p.evaluate(() => {
  const client = document.documentElement.clientWidth, scroll = document.documentElement.scrollWidth;
  const out = [...document.querySelectorAll("body *")].filter(el => {
    const b = el.getBoundingClientRect();
    return b.width > 0 && !el.closest(".sr-only") && (b.right > client + 1 || b.left < -1);
  }).slice(0, 4).map(el => `${el.tagName.toLowerCase()} "${(el.textContent ?? "").trim().slice(0, 24)}" ${Math.round(el.getBoundingClientRect().left)}-${Math.round(el.getBoundingClientRect().right)}`);
  return scroll > client || out.length ? `${scroll}px on ${client}px: ${out.join(", ")}` : null;
});

test("on a phone: every step of the welcome fits 320 to 390px in English and Spanish, with the live site's address, a long link and the OpenAI question", { skip, timeout: 120_000 }, async () => {
  // With a recall provider set, the welcome asks about OpenAI under every step, as the live site does. Nothing is sent: the vectors are made here.
  const live = await startServer({ recall: { provider: "hash-large", floor: 0.4, top: 2, startsAt: 0 } });
  const address = "https://selectivememorybrain.com/mcp";
  const misses: string[] = [];
  try {
    for (const lang of ["en", "es"]) {
      const u = await signUp();
      const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
      await ctx.addInitScript({ content: `localStorage.setItem("lang", "${lang}")` });
      const p = await ctx.newPage();
      watch(p);
      await p.route("**/api/me", async r => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...await res.json(), mcp_url: address } }); });
      // Pressed from the page: on a step that is too wide a finger's tap misses, and the test should go on and name every one.
      const press = (l: Locator) => l.dispatchEvent("click");
      const check = async (step: string) => {
        assert.equal(await p.evaluate(() => document.documentElement.lang), lang);
        assert.ok(await p.getByTestId("openai-question").isVisible(), `${step}: the question is there`);
        for (const width of [320, 360, 390]) {
          await p.setViewportSize({ width, height: 760 });
          const wide = await pastTheEdge(p);
          if (wide) misses.push(`${lang} ${width}px ${step}: ${wide}`);
        }
        await p.setViewportSize({ width: 320, height: 760 });
      };
      try {
        await p.goto(`${live.base}/`);
        await p.locator('input[type="email"]').first().fill(u.email);
        await p.locator('input[type="password"]').first().fill(u.password!);
        await p.getByTestId("beta-accept").check();
        await p.locator('form button[type="submit"]').first().click();
        await p.getByTestId("openai-question").waitFor();
        for (let card = 1; card <= 4; card++) { await check(`tour card ${card}`); await press(p.getByTestId("tour").locator(".btn.primary")); }
        const form = p.locator("main form").first();
        await form.locator("input").first().waitFor();
        await check("first memory");
        // A made-up link with nowhere to break, which the answer repeats.
        await form.locator("input").first().fill(`Made-up taffy recipe https://example.com/${"saltwatertaffy".repeat(8)}`);
        await p.locator(".cues-editor input").fill("taffy recipe"); await p.locator(".cues-editor input").press("Enter");
        await press(form.locator('button[type="submit"]'));
        await p.locator("p.ok").waitFor();
        await check("memory saved");
        await press(form.locator('button[type="submit"]'));
        await p.getByTestId("onboarding-hit").waitFor();
        await check("memory woke");
        await press(form.locator(".btn.primary"));
        await p.getByTestId("mcp-url").waitFor();
        await check("connect an app");
        // The address is all there, scrolls in its own box, and Copy stays in view beside it.
        const line = await p.getByTestId("mcp-url").evaluate(el => {
          el.scrollLeft = 9999;
          const box = el.parentElement!.getBoundingClientRect(), copy = el.parentElement!.querySelector("button")!.getBoundingClientRect();
          return { text: el.textContent, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1, scrolls: el.scrollLeft > 0, inBox: copy.left > box.left && copy.right <= box.right };
        });
        assert.equal(line.text, address);
        if (!line.end || !line.scrolls || !line.inBox) misses.push(`${lang} the address: ${JSON.stringify(line)}`);
        await press(p.getByTestId("onboarding-finish"));
        await p.waitForURL(/\/memories$/);
        await p.unrouteAll({ behavior: "ignoreErrors" });
      } finally { await ctx.close(); }
    }
  } finally { await live.stop(); }
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("on a phone: Review's on/off button stays inside its card, at 320 to 390px in English and Spanish", { skip, timeout: 60_000 }, async () => {
  const u = await signUp({ review: "on" });
  const { error } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: true });
  if (error) throw new Error(`settings: ${error.message}`);
  const misses: string[] = [];
  for (const lang of ["en", "es"]) {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    await ctx.addInitScript({ content: `localStorage.setItem("lang", "${lang}")` });
    const p = await ctx.newPage();
    watch(p);
    try {
      await p.goto(`${h.base}/`);
      await p.locator('input[type="email"]').first().fill(u.email);
      await p.locator('input[type="password"]').first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/review`);
      await p.getByTestId("review-toggle").waitFor();
      for (const width of [320, 360, 390]) {
        await p.setViewportSize({ width, height: 760 });
        const wide = await pastTheEdge(p);
        if (wide) misses.push(`${lang} ${width}px: ${wide}`);
        const over = await p.getByTestId("review-toggle").evaluate(b => Math.round(b.getBoundingClientRect().right - b.closest(".card")!.getBoundingClientRect().right));
        if (over > 0) misses.push(`${lang} ${width}px: the button is ${over}px past its card`);
      }
    } finally { await ctx.close(); }
  }
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("signing out returns to the landing page, and signing back in works", { skip }, async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${h.base}/profile`);
  await button("Sign out").click();
  await see("A private memory for your AI apps");
  await page.getByRole("tab", { name: "Sign in" }).click();
  await field("Email").fill(email);
  await field("Password").fill(password);
  await page.getByTestId("beta-accept").check();
  await page.locator('button[type="submit"]', { hasText: "Sign in" }).click();
  await see("1 active memory");
  assert.deepEqual(problems, []);
});

// These two run last: they add memories, which the tests above count.
test("the Memories graph draws real memories, previews on hover, lights a recall and opens on click", { skip }, async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${h.base}/memories`);
  await see("1 active memory");
  for (const [summary, cues] of [["Lake days need SPF 50", ["lake trip", "sunscreen"]], ["Lake house keys are with Ana", ["lake trip", "keys"]]] as const) {
    await button("New memory").click();
    await field("Summary").fill(summary);
    for (const c of cues) { await page.getByLabel("New cue").fill(c); await page.getByLabel("New cue").press("Enter"); }
    await page.locator('button[type="submit"]', { hasText: "Save" }).click();
    await page.getByRole("form", { name: "Memory editor" }).waitFor({ state: "hidden" });
  }
  await see("3 active memories");
  await button("Sky").click();
  const stage = page.locator(".mgraph-stage");
  await stage.locator("canvas").waitFor();
  await see("3 memories · 1 cue link");
  assert.equal(await page.locator(".mgraph-dot").count(), 3);
  // The canvas draws on the next animation frame, so give it a moment before counting.
  const painted = () => page.evaluate(() => {
    const c = document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement;
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return n;
  });
  let drawn = await painted();
  for (let i = 0; i < 50 && drawn <= 100; i++) { await page.waitForTimeout(100); drawn = await painted(); }
  assert.ok(drawn > 100, `the graph is drawn (${drawn} pixels)`);

  // The camera stops on input. Reduced motion freezes it at its current
  // position, including when the OS preference changes during a flight.
  await page.mouse.move(5, 5);
  await page.waitForTimeout(650);
  const centres = () => stage.locator(".mgraph-dot").evaluateAll(els => els.map(el => el.getBoundingClientRect().x));
  const resting = await centres();
  const area = (await stage.boundingBox())!;
  await page.mouse.move(area.x + area.width * .85, area.y + area.height * .5);
  await page.waitForFunction(xs => [...document.querySelectorAll(".mgraph-dot")].some((el, i) =>
    el.getBoundingClientRect().x > xs[i] + .25), resting);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".sky-motion")?.disabled);
  await page.waitForTimeout(150);
  const frozen = await centres();
  await page.mouse.move(area.x + area.width * .15, area.y + area.height * .5);
  await page.waitForTimeout(150);
  assert.deepEqual(await centres(), frozen);
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // Pointing at a memory previews it, inside the picture.
  const keys = page.locator('.mgraph-dot[aria-label="Lake house keys are with Ana"]');
  await page.waitForTimeout(1500);   // let the layout settle
  await keys.hover();
  const preview = page.locator("#mgraph-preview");
  await preview.getByText("Lake house keys are with Ana").waitFor();
  await preview.getByText("shares cues with 1").waitFor();
  const [pb, sb] = await Promise.all([preview.boundingBox(), stage.boundingBox()]);
  assert.ok(pb && sb && pb.x >= sb.x - 1 && pb.x + pb.width <= sb.x + sb.width + 1 && pb.y >= sb.y - 1 && pb.y + pb.height <= sb.y + sb.height + 1, "the preview stays inside the graph");

  // A recall lights the woken memories and their link.
  await page.mouse.move(5, 5);
  await field("Message to test").fill("Planning a lake trip this weekend");
  await button("Wake").click();
  await see(/2 memories woke/);
  assert.equal(await page.locator(".mgraph-dot.woken").count(), 2);
  await page.waitForTimeout(1200);
  const lit = await page.evaluate(() => {
    const c = document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement;
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 150 && d[i] > 230 && d[i + 1] > 170 && d[i + 2] < 170) n++;   // lamplight gold
    return n;
  });
  assert.ok(lit > 0, "woken memories glow");

  // Selecting either side keeps the same ranked results. Focus is a
  // temporary camera, even if the user was already zoomed in.
  const pins = stage.locator(".graph-pin");
  assert.equal(await pins.count(), 2);
  await pins.nth(1).click();
  assert.equal(await page.locator(".hit.hot .hit-rank").innerText(), "2");
  await page.locator(".hit-select").first().click();
  assert.equal(await pins.first().getAttribute("aria-pressed"), "true");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await button("Zoom in").click();
  const camera = () => stage.locator(".mgraph-dot").evaluateAll(els => els.map(e => [e.getBoundingClientRect().x, e.getBoundingClientRect().y]));
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const positions = await camera();
  await button("Focus").click();
  assert.equal(await stage.locator(".mgraph-dot").count(), 2);
  await stage.getByTestId("graph-focus").click();
  await page.waitForFunction(expected => JSON.stringify([...document.querySelectorAll(".mgraph-dot")].map(e =>
    [e.getBoundingClientRect().x, e.getBoundingClientRect().y])) === JSON.stringify(expected), positions);
  await button("Fit").click();
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // With nothing woken and the layout settled, it stops drawing.
  await button("Clear").click();
  await page.waitForTimeout(2500);
  const snap = () => page.evaluate(() => (document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement).toDataURL());
  const still = await snap();
  await page.waitForTimeout(600);
  assert.equal(await snap(), still, "no frames while nothing moves");

  // Clicking a memory opens it beside the web, to read before any change.
  await page.locator('.mgraph-dot[aria-label="Lake days need SPF 50"]').click();
  await page.locator('[data-testid="memory-reader"] .reader-title', { hasText: "Lake days need SPF 50" }).waitFor();
  assert.equal(await page.locator('[data-testid="memory-reader"] input, [data-testid="memory-reader"] textarea').count(), 0, "nothing to change until Edit");
  await page.locator('[data-testid="memory-reader"] .reader-close').click();
  await page.getByTestId("memory-reader").waitFor({ state: "detached" });

  // The graph view is remembered and fits a phone.
  await page.reload();
  await stage.locator("canvas").waitFor();
  await page.setViewportSize({ width: 375, height: 740 });
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  assert.ok(r.scroll <= r.client + 1, `the graph page is ${r.scroll}px wide on a ${r.client}px screen`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await button("List").click();
  assert.deepEqual(problems, []);
});

test("Fit puts the whole sky back and Recall opens fitted, the detail's menu fits a phone, Show it in Memory Sky opens a readable card", { skip }, async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${h.base}/memories`);
  await see("3 active memories");
  await button("Sky").click();
  const stage = page.locator(".mgraph-stage");
  await stage.locator("canvas").waitFor();
  const zoom = () => page.evaluate(() => (document.querySelector(".mgraph-stage") as HTMLElement | null)?.dataset.zoom ?? null);
  await page.waitForFunction(() => (document.querySelector(".mgraph-stage") as HTMLElement | null)?.dataset.zoom === "1.00");
  await button("Zoom in").click();
  await button("Zoom in").click();
  await page.waitForFunction(() => Number((document.querySelector(".mgraph-stage") as HTMLElement).dataset.zoom) > 1.2);
  await page.getByTestId("graph-fit").click();
  await page.waitForFunction(() => (document.querySelector(".mgraph-stage") as HTMLElement).dataset.zoom === "1.00");
  // A zoom left on Memories doesn't follow into Recall.
  await button("Zoom in").click();
  await page.waitForFunction(() => Number((document.querySelector(".mgraph-stage") as HTMLElement).dataset.zoom) > 1);
  await page.locator('a[href="/recall"]:visible').first().click();
  await page.waitForURL(/\/recall$/);
  await stage.locator("canvas").waitFor();
  await page.waitForTimeout(300);
  assert.equal(await zoom(), "1.00", "Recall opens with the whole sky in view");

  // On a phone the detail's menu opens fully on screen, with every action reachable.
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${h.base}/memories`);
  await see("3 active memories");
  await button("List").click();
  await page.locator('[data-testid="memory-list"] .row', { hasText: "Lake days need SPF 50" }).click();
  const reader = page.getByTestId("memory-reader");
  await reader.locator(".reader-title", { hasText: "Lake days need SPF 50" }).waitFor();
  await reader.getByRole("button", { name: "More actions" }).click();
  const menu = page.getByTestId("menu-pop");
  await menu.waitFor();
  for (const name of ["Archive", "Delete"]) {
    const b = (await menu.getByRole("menuitem", { name, exact: true }).boundingBox())!;
    assert.ok(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= 375 && b.y + b.height <= 740, `${name} is on screen: ${JSON.stringify(b)}`);
  }
  assert.equal(await page.evaluate(() => {
    const b = [...document.querySelectorAll('[data-testid="menu-pop"] [role="menuitem"]')].at(-1)!.getBoundingClientRect();
    return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('[role="menuitem"]')?.textContent?.trim();
  }), "Delete", "nothing covers the menu");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });

  // Show it in Memory Sky: the Sky opens with that memory's card, and the card's words show.
  await reader.getByRole("button", { name: "Show it in Memory Sky" }).click();
  const card = page.locator("#mgraph-preview.pinned");
  await card.waitFor();
  await card.getByText("Lake days need SPF 50").waitFor();
  await card.scrollIntoViewIfNeeded();
  // The card stays open while the sky waits and then moves on behind it.
  await page.waitForTimeout(1500);
  assert.equal(await page.locator("#mgraph-preview.pinned").count(), 1, "the card stays until it's closed");
  // Plain expressions only in here: the test runner's helpers don't exist in the page.
  const look = await page.evaluate(() => {
    const c = document.querySelector("#mgraph-preview.pinned") as HTMLElement;
    const title = c.querySelector("strong") as HTMLElement;
    const details = c.querySelector(".sky-preview-details") as HTMLElement;
    const r = title.getBoundingClientRect(), cr = c.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + Math.min(r.width / 2, 20), r.y + r.height / 2);
    return {
      inside: r.top >= cr.top - 1 && r.bottom <= cr.bottom + 1 && r.height > 0,
      detailsHeight: details.clientHeight, mask: getComputedStyle(details).maskImage,
      seen: !!hit && c.contains(hit), textColor: getComputedStyle(title).color, cardColor: getComputedStyle(c).backgroundColor,
      opacity: Number(getComputedStyle(c).opacity),
    };
  });
  const lum = (css: string) => { const [rr, g, b] = css.match(/\d+(\.\d+)?/g)!.map(Number); return (0.2126 * rr + 0.7152 * g + 0.0722 * b) / 255; };
  const [textLum, cardLum] = [lum(look.textColor), lum(look.cardColor)];
  assert.ok(look.inside, "the title sits inside the card");
  assert.ok(look.detailsHeight > 20, `the card's words have room (${look.detailsHeight}px)`);
  assert.ok(!look.mask || look.mask === "none", "no mask over the card's words");
  assert.ok(look.seen, "nothing covers the card's title");
  assert.ok(look.opacity > 0.9 && textLum - cardLum > 0.5, `light words on the night card (${look.textColor} on ${look.cardColor})`);
  assert.equal(await page.getByTestId("memory-reader").count(), 0, "the detail steps aside for the Sky");
  await page.setViewportSize({ width: 1280, height: 800 });
  await button("List").click();   // the tests after this one start from the list
  assert.deepEqual(problems, []);
});

test("a new screen opens at its top, its heading clear of the sticky header, on a phone", { skip }, async () => {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${h.base}/memories`);
  await see("3 active memories");
  const clear = async (path: string) => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.locator(`a[href="${path}"]:visible`).first().click();
    await page.waitForURL(new RegExp(`${path}$`));
    const h1 = page.locator("main h1").first();
    await h1.waitFor();
    await page.waitForTimeout(150);
    const r = await h1.evaluate(el => {
      const b = el.getBoundingClientRect(), top = document.querySelector(".topbar")!.getBoundingClientRect().bottom;
      const hit = document.elementFromPoint(b.x + Math.min(b.width / 2, 30), b.y + b.height / 2);
      return { top: b.top, header: top, seen: !!hit && el.contains(hit), y: window.scrollY };
    });
    assert.ok(r.top >= r.header - 1 && r.seen, `${path}: heading at ${r.top}px, header ends at ${r.header}px, scrolled ${r.y}px`);
  };
  await clear("/more");
  await clear("/todos");
  await clear("/more");
  await clear("/friends");
  await clear("/more");
  await clear("/profile");
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.deepEqual(problems, []);
});

test("a legal page follows the Dark look picked in the app", { skip }, async () => {
  const p = await (await browser.newContext({ colorScheme: "light" })).newPage();
  watch(p);
  await p.goto(`${h.base}/legal/privacy?lang=en&theme=dark`);
  assert.equal(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(17, 27, 43)");
  await p.locator('footer a[href^="/legal/terms"]').click();
  await p.waitForURL(/\/legal\/terms\?lang=en&theme=dark$/);
  assert.equal(await p.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(17, 27, 43)", "the look stays on the next legal page");
  await p.context().close();
  assert.deepEqual(problems, []);
});

test("the signed-in app switches to Spanish and stays Spanish after a reload", { skip }, async () => {
  await page.goto(`${h.base}/memories`);
  await see("3 active memories");
  await button("ES").click();
  await see("3 recuerdos activos");
  assert.equal(await page.evaluate(() => document.documentElement.lang), "es");
  await page.reload();
  await see("3 recuerdos activos");
  await page.getByRole("link", { name: "Privacidad y datos", exact: true }).click();
  await see("Pausar la memoria");
  await button("EN").click();
  await see("Pause memory");
  assert.deepEqual(problems, []);
});

test("a link made on a memory's detail shows on the graph, red and dashed for contradicts, and the detail fits a phone", { skip }, async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${h.base}/memories`);
  await see("3 active memories");
  await page.locator('[data-testid="memory-list"] .row', { hasText: "Lake days need SPF 50" }).click();
  await button("Add a link").click();
  await field("Other memory").fill("keys");
  await button("Find").click();
  await page.locator('[data-testid="link-add"] .row', { hasText: "Lake house keys are with Ana" }).click();
  await see("Linking to: Lake house keys are with Ana");
  await page.getByLabel("Kind of link").selectOption("contradicts");
  await button("Add link").click();
  await see("Link added.");
  await page.locator('[data-testid="memory-link"]', { hasText: "Contradicts" }).waitFor();

  await page.setViewportSize({ width: 375, height: 740 });
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  assert.ok(r.scroll <= r.client + 1, `the memory detail is ${r.scroll}px wide on a ${r.client}px screen`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('[data-testid="memory-reader"] .reader-close').click();

  await button("Sky").click();
  await page.locator(".mgraph-stage canvas").waitFor();
  await see(/· 1 link$/);
  await page.mouse.move(5, 5);
  const redPixels = () => page.evaluate(() => {
    const c = document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement;
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 80 && d[i] > 200 && d[i + 1] < 160 && d[i + 2] < 160) n++;
    return n;
  });
  await page.waitForTimeout(300);
  assert.equal(await redPixels(), 0, "real links stay hidden until selection");
  // Enter the sky first. Pointer movement pauses flight, so Playwright
  // can wait for a stable star before aiming at it.
  await page.locator(".mgraph-stage").hover({ position: { x: 32, y: 95 } });
  await page.locator('.mgraph-dot[aria-label="Lake house keys are with Ana"]').hover();
  await page.getByTestId("graph-links").waitFor();
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const red = await redPixels();
  assert.ok(red > 20, `the contradicts link is drawn in red (${red} pixels)`);
  await button("List").click();
  assert.deepEqual(problems, []);
});

test("a dream pass from Review fits a phone, and approving it links the two memories", { skip }, async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${h.base}/memories`);
  await see("3 active memories");
  for (const [summary, cue] of [
    ["Synthetic: canoe paddles hang on garage wall hooks", "zelvorin"],
    ["Synthetic: canoe paddles hang on garage wall hooks now", "quathrel"],
    ["Synthetic: violin strings were replaced in March", "morbrix"],
  ] as const) {
    await button("New memory").click();
    await field("Summary").fill(summary);
    await page.getByLabel("New cue").fill(cue);
    await page.getByLabel("New cue").press("Enter");
    await page.locator('button[type="submit"]', { hasText: "Save" }).click();
    await page.getByRole("form", { name: "Memory editor" }).waitFor({ state: "hidden" });
  }
  await see("6 active memories");

  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${h.base}/review`);
  await button("Dream now").click();
  await page.locator('[data-testid="dream-notice"]', { hasText: /Dreamt \d+ new suggestions?\./ }).waitFor({ timeout: 10_000 });
  const card = page.locator('[data-testid="review-dream"]', { hasText: "canoe paddles hang on garage wall hooks now" });
  await card.waitFor();
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  assert.ok(r.scroll <= r.client + 1, `Review with a dream is ${r.scroll}px wide on a ${r.client}px screen`);
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await see("Linked as related. You'll see the link on both memories.");
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.deepEqual(problems, []);
});

test("a friend's QR code opened signed out waits through sign-up, then makes friends on one press", { skip }, async () => {
  const ana = await signUp();
  const anaName = await withUsername(h, ana);
  const code = (await web(h, ana, "/invites", { body: { kind: "in_person" } })).body;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  watch(p);
  const seen: string[] = [];
  p.on("request", r => seen.push(r.url()));
  await p.goto(code.url);
  // The code leaves the address before anything else; the server never sees it in a URL.
  await p.getByTestId("auth-waiting").waitFor({ timeout: 10_000 });
  assert.equal(new URL(p.url()).hash, "");
  assert.ok(seen.every(u => !u.includes(code.token)), "the code never travels in a URL");

  await p.getByRole("tab", { name: "Create account" }).click();
  await p.getByLabel("Email").first().fill(`chrome-friend-${randomUUID()}@example.com`);
  await p.getByLabel("Password").first().fill(password);
  await p.getByTestId("beta-accept").check();
  await p.getByTestId("accept-terms").check();
  await p.getByTestId("accept-privacy").check();
  await p.locator('button[type="submit"]', { hasText: "Create account" }).click();
  await p.getByTestId("tour-skip").click();
  await p.getByRole("button", { name: "Skip", exact: true }).first().click();
  await p.getByRole("button", { name: "Go to my brain", exact: true }).first().click();
  await p.waitForURL(/\/add$/);

  // A username comes first; then the code's owner, the stranger warning and one button.
  await p.getByTestId("username-input").fill(`zq${randomBytes(4).toString("hex").replace(/[0-9]/g, "k")}`);
  await p.getByRole("button", { name: "Save username", exact: true }).click();
  await p.getByTestId("add-owner").waitFor({ timeout: 10_000 });
  assert.equal(await p.getByTestId("add-owner").textContent(), `@${anaName}`);
  await p.getByText("Only add people you know.").first().waitFor();
  assert.equal((await web(h, ana, "/friends")).body.friends.length, 0, "looking makes nobody friends");
  await p.getByTestId("add-confirm").click();
  await p.getByText(`You and @${anaName} are now friends.`).first().waitFor({ timeout: 10_000 });
  assert.equal((await web(h, ana, "/friends")).body.friends.length, 1);
  const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(wide, false, "fits a phone");

  // The Friends screen lists the new friend and draws an in-person code under the CSP.
  await p.goto(`${h.base}/friends`);
  await p.getByTestId("friend-name").first().waitFor({ timeout: 10_000 });
  assert.equal(await p.getByTestId("friend-name").first().textContent(), `@${anaName}`);
  await p.getByTestId("show-code").click();
  await p.locator('[data-testid="qr"] path').first().waitFor({ timeout: 10_000 });
  const qr = await p.getByTestId("qr").boundingBox();
  assert.ok(qr && qr.width >= 160 && qr.width <= 390, "the code is big enough to scan and fits the screen");
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "Friends fits a phone");
  await ctx.close();
  assert.deepEqual(problems, []);
});

// The password prompt for a step that needs a recent sign-in, in real Chrome:
// the fresh sign-in it makes must still be alive when the step is sent. A
// server that counts a sign-in as recent for 3 seconds makes the app's own
// sign-in stale, so the prompt shows. Its own page and context; the shared
// problem list is left alone, since the expected 403 logs a console line.
test("on a phone: the meeting picker fits 320 to 390px in English and Spanish with 44px tick boxes, and a summary's link opens its meeting", { skip, timeout: 120_000 }, async () => {
  const u = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  await personalToken(h, u, "write", "Claude");
  await personalToken(h, u, "write", `Synthetic ${"long-app-name".repeat(3)}`.slice(0, 48));
  const opened = await web(h, u, "/rooms", { body: { topic: "Synthetic: plan a picnic" } });
  const closed = await web(h, u, `/rooms/${opened.body.room.id}/close`, { body: { summary: "Synthetic: picnic on Saturday", cues: ["picnic"] } });
  if (closed.status !== 200) throw new Error(`close: ${JSON.stringify(closed.body)}`);
  const mem = (await web(h, u, `/rooms/${opened.body.room.id}`)).body.room.summary_memory_id;
  const misses: string[] = [];
  for (const lang of ["EN", "ES"]) {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: lang, exact: true }).first().click();
      await p.waitForFunction(l => document.documentElement.lang === l, lang.toLowerCase());
      await p.goto(`${h.base}/rooms`);
      await p.getByTestId("room-invite").locator(".invite-app", { hasText: "Claude" }).waitFor({ timeout: 10_000 });
      for (const width of [320, 375, 390]) {
        await p.setViewportSize({ width, height: 760 });
        await p.waitForTimeout(80);
        const r = await p.evaluate(() => {
          const client = document.documentElement.clientWidth;
          const small = [...document.querySelectorAll('[data-testid="room-invite"] .invite-app, [data-testid="room-invite"] button, [data-testid="room-invite"] input:not([type=checkbox])')]
            .map(b => ({ b, r: b.getBoundingClientRect() })).filter(x => x.r.width > 0)
            .filter(x => x.r.height < 43.5 || x.r.left < 0 || x.r.right > client + 0.5)
            .map(x => `${(x.b.textContent ?? "").trim() || x.b.getAttribute("aria-label")} ${Math.round(x.r.width)}x${Math.round(x.r.height)} at ${Math.round(x.r.left)}`);
          return { scroll: document.documentElement.scrollWidth, client, small };
        });
        if (r.scroll > r.client + 1) misses.push(`${lang} ${width}px: page is ${r.scroll}px wide`);
        for (const s of r.small) misses.push(`${lang} ${width}px: ${s}`);
      }
      await p.goto(`${h.base}/memories?m=${mem}`);
      await p.getByTestId("from-meeting").getByRole("link").tap();
      await p.getByTestId("room-wanted").waitFor({ timeout: 10_000 });
      if (!p.url().includes("/rooms")) misses.push(`${lang}: the link went to ${p.url()}`);
    } finally { await ctx.close(); }
  }
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("a full export behind the password prompt goes through with the fresh sign-in, in real Chrome", { skip }, async () => {
  const short = await startServer({ reauthWindowMs: 3000 });
  const ctx = await browser.newContext({ acceptDownloads: true });
  try {
    const mail = `chrome-reauth-${randomUUID()}@example.com`;
    const pw = `pw-${randomUUID()}`;
    const { data, error } = await admin().auth.admin.createUser({ email: mail, password: pw, email_confirm: true });
    if (error || !data.user) throw new Error(`create user: ${error?.message}`);
    await acceptDisclaimer(data.user.id);
    const { error: sErr } = await admin().from("brain_settings").upsert({ owner_id: data.user.id, onboarded: true, review_writes: false });
    if (sErr) throw new Error(`settings: ${sErr.message}`);

    const p = await ctx.newPage();
    const exports: { reauth: boolean; status: number }[] = [];
    p.on("response", r => {
      if (new URL(r.url()).pathname === "/api/export") exports.push({ reauth: "x-reauth" in r.request().headers(), status: r.status() });
    });
    await p.goto(`${short.base}/`);
    const tab = p.getByRole("tab", { name: "Sign in" });
    if (await tab.count()) await tab.click();
    await p.getByLabel("Email").first().fill(mail);
    await p.getByLabel("Password").first().fill(pw);
    await p.getByTestId("beta-accept").check();
    await p.locator('form button[type="submit"]').first().click();
    await p.waitForURL(/\/memories$/, { timeout: 15_000 });

    await p.waitForTimeout(4000);   // the app's own sign-in is no longer recent
    await p.goto(`${short.base}/privacy`);
    await p.getByRole("button", { name: "Export JSON", exact: true }).click();
    await p.getByTestId("reauth").waitFor({ timeout: 10_000 });
    await p.getByTestId("reauth-password").fill(pw);
    const download = p.waitForEvent("download", { timeout: 15_000 });
    await p.getByTestId("reauth-confirm").click();
    assert.match((await download).suggestedFilename(), /^brain-export-.*\.json$/);
    await p.getByTestId("reauth").waitFor({ state: "detached", timeout: 10_000 });
    assert.deepEqual(exports, [{ reauth: false, status: 403 }, { reauth: true, status: 200 }]);
    assert.equal(await p.getByText("That password isn't right.").count(), 0);
  } finally {
    await ctx.close();
    await short.stop();
  }
});

// The test-account gaps (to-do b634c384) on a phone, in real Chrome against the
// real server: a block redraws the screen with its note in view, Unblock is in
// reach, QR/link-only is explained in English and Spanish, and deleting the
// account ends on a page that says so. Made-up accounts only.
test("on a phone: Privacy's import list and delete text, and a past meeting's Delete, fit 320 to 390px in English and Spanish", { skip, timeout: 120_000 }, async () => {
  const u = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const now = new Date().toISOString();
  const { error: rErr } = await admin().from("rooms").insert({ owner_id: u.id, topic: `Synthetic: ${"pick-a-paint-colour-for-the-hallway".repeat(2)}`,
    opened_by: "chair", state: "closed", closed_at: now, closed_by: "Claude" });
  if (rErr) throw new Error(`room: ${rErr.message}`);
  const misses: string[] = [];
  for (const lang of ["EN", "ES"]) {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    const dialogs: string[] = [];
    p.on("dialog", d => { dialogs.push(d.message()); void d.dismiss(); });
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: lang, exact: true }).first().click();
      await p.waitForFunction(l => document.documentElement.lang === l, lang.toLowerCase());
      const check = async (what: string, selector: string) => {
        for (const width of [320, 375, 390]) {
          await p.setViewportSize({ width, height: 760 });
          await p.waitForTimeout(80);
          const r = await p.evaluate(sel => {
            const client = document.documentElement.clientWidth;
            const small = [...document.querySelectorAll(sel)].map(b => ({ b, r: b.getBoundingClientRect() })).filter(x => x.r.width > 0)
              .filter(x => x.r.height < 43.5 || x.r.left < 0 || x.r.right > client + 0.5)
              .map(x => `${(x.b.textContent ?? "").trim()} ${Math.round(x.r.width)}x${Math.round(x.r.height)} at ${Math.round(x.r.left)}`);
            return { scroll: document.documentElement.scrollWidth, client, small };
          }, selector);
          if (r.scroll > r.client + 1) misses.push(`${lang} ${what} ${width}px: page is ${r.scroll}px wide`);
          for (const s of r.small) misses.push(`${lang} ${what} ${width}px: ${s}`);
        }
      };
      await p.goto(`${h.base}/privacy`);
      await p.getByTestId("import-skips").waitFor({ timeout: 10_000 });
      if ((await p.getByTestId("import-skips").locator("li").count()) < 5) misses.push(`${lang}: the import list is short`);
      await check("privacy", "main .card button");
      await p.goto(`${h.base}/rooms`);
      await p.locator(".past summary").tap();
      const del = p.locator(".past-row").first().getByRole("button", { name: lang === "EN" ? "Delete meeting" : "Eliminar reunión", exact: true });
      await del.waitFor({ timeout: 10_000 });
      await check("rooms", ".past-row button, .past-row a");
      await del.tap();
      await p.waitForTimeout(200);
      if (dialogs.length !== 1 || !dialogs[0].includes(lang === "EN" ? "no saved summary" : "No tiene resumen guardado"))
        misses.push(`${lang}: delete asked ${JSON.stringify(dialogs)}`);
      dialogs.length = 0;
    } finally { await ctx.close(); }
  }
  const { count } = await admin().from("rooms").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.equal(count, 1, "No kept the meeting");
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("on a phone: block redraws Friends with Unblock in view, QR/link-only is explained, delete says the account is gone", { skip, timeout: 90_000 }, async () => {
  const ana = await signUp();
  await withUsername(h, ana);
  const bea = await signUp();
  const beaName = await withUsername(h, bea);
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: ana.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const code = (await web(h, bea, "/invites", { body: { kind: "in_person" } })).body;
  assert.equal((await web(h, ana, "/invites/redeem", { body: { token: code.token } })).body.result, "friends");

  for (const width of [320, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 760 } });
    const p = await ctx.newPage();
    watch(p);
    p.on("dialog", d => void d.accept());
    const inView = async (testid: string) => {
      const b = await p.getByTestId(testid).boundingBox();
      return !!b && b.y >= 0 && b.y + Math.min(b.height, 80) <= 760;
    };
    const tooSmall = () => p.evaluate(() => [...document.querySelectorAll('[data-testid="friends-page"] button')]
      .map(b => b.getBoundingClientRect()).filter(r => r.width && r.height && (r.height < 43.5 || r.width < 43.5)).length);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(ana.email);
      await p.getByLabel("Password").first().fill(ana.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });

      await p.goto(`${h.base}/friends`);
      await p.getByTestId("friend-name").first().waitFor({ timeout: 10_000 });
      await p.getByTestId("friends-blocked-none").waitFor();
      // Block from far down the list: the screen redraws and scrolls the note into view.
      await p.getByTestId("friend-block").first().scrollIntoViewIfNeeded();
      await p.getByTestId("friend-block").first().click();
      await p.getByTestId("social-blocked").waitFor({ timeout: 10_000 });
      await p.waitForTimeout(700);   // the smooth scroll
      assert.ok(await inView("social-blocked"), `the block note is on screen at ${width}px`);
      assert.match(await p.getByTestId("social-blocked").textContent() ?? "", new RegExp(`@${beaName} is blocked`));
      assert.equal(await p.getByTestId("friend-name").count(), 0, "the friend left the list with no reload");
      assert.equal(await p.locator('[data-testid="blocked-person"] .row-title').first().textContent(), `@${beaName}`);
      assert.equal((await web(h, ana, "/blocks")).body.blocked[0].username, beaName);
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `Friends fits ${width}px`);
      assert.equal(await tooSmall(), 0, "every button on Friends is at least 44px to touch");

      // Unblock from the note.
      await p.getByTestId("social-undo-block").click();
      await p.getByTestId("social-unblocked").waitFor({ timeout: 10_000 });
      await p.getByTestId("friends-blocked-none").waitFor();
      assert.deepEqual((await web(h, ana, "/blocks")).body.blocked, []);
      // Unblocking doesn't make them friends again: a new code does, so the next width starts the same way.
      const again = (await web(h, bea, "/invites", { body: { kind: "in_person" } })).body;
      assert.equal((await web(h, ana, "/invites/redeem", { body: { token: again.token } })).body.result, "friends");

      // QR/link-only, in Spanish: switched on, it says plainly what happens to a request by username.
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: "ES", exact: true }).first().click();
      await p.goto(`${h.base}/friends`);
      // The box turns on once the server has saved the setting, so click and wait for the notice.
      await p.getByTestId("qr-only").click();
      await p.getByTestId("qr-only-on").waitFor({ timeout: 10_000 });
      assert.equal(await p.getByTestId("qr-only").isChecked(), true);
      assert.equal((await web(h, ana, "/profile")).body.requests_qr_only, true);
      assert.match(await p.getByTestId("qr-only-on").textContent() ?? "", /no te llegan, y no se le avisa a quien las envía/);
      assert.match(await p.getByTestId("add-qr-only-hint").textContent() ?? "", /no verás ningún error/);
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `Amigos fits ${width}px`);
      await p.getByTestId("qr-only").click();
      await p.getByTestId("qr-only-on").waitFor({ state: "detached", timeout: 10_000 });
      assert.equal(await p.getByTestId("qr-only").isChecked(), false);
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: "EN", exact: true }).first().click();
      await p.getByTestId("profile-blocked").waitFor();
    } finally { await ctx.close(); }
  }
  assert.equal((await web(h, ana, "/profile")).body.requests_qr_only, false);

  // Deleting the account on a phone ends on the sign-in screen saying so.
  const gone = await signUp();
  const { error: gErr } = await admin().from("brain_settings").upsert({ owner_id: gone.id, onboarded: true, review_writes: false });
  if (gErr) throw new Error(`settings: ${gErr.message}`);
  const ctx = await browser.newContext({ viewport: { width: 375, height: 740 } });
  try {
    // Not watched for console lines: signing out a deleted account can log a refused request, which is expected.
    const p = await ctx.newPage();
    await p.goto(`${h.base}/`);
    const tab = p.getByRole("tab", { name: "Sign in" });
    if (await tab.count()) await tab.click();
    await p.getByLabel("Email").first().fill(gone.email);
    await p.getByLabel("Password").first().fill(gone.password!);
    await p.getByTestId("beta-accept").check();
    await p.locator('form button[type="submit"]').first().click();
    await p.waitForURL(/\/memories$/, { timeout: 15_000 });
    await p.goto(`${h.base}/privacy`);
    await p.getByLabel("Confirm delete").fill("delete my brain");
    await p.getByRole("button", { name: "Delete everything", exact: true }).click();
    await p.getByTestId("auth-waiting").waitFor({ timeout: 15_000 });
    assert.match(await p.getByTestId("auth-waiting").textContent() ?? "", /Your account is deleted\./);
    const { data } = await admin().auth.admin.getUserById(gone.id);
    assert.equal(data.user, null, "the account is really gone");
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "fits the phone");
  } finally { await ctx.close(); }
  assert.deepEqual(problems, []);
});

test("on a phone: a 24-character nickname and 20-character username keep Unblock on screen on Friends and Profile, in English and Spanish", { skip, timeout: 120_000 }, async () => {
  const ana = await signUp();
  await withUsername(h, ana);
  const bea = await signUp();
  const beaName = await withUsername(h, bea, (handle("l") + "bcdfhjkmnp").slice(0, 20));
  assert.equal(beaName.length, 20);
  const nickname = "My friend from Barcelona";
  assert.equal(nickname.length, 24);
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: ana.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  // Friends again, with the long nickname, before each block.
  const befriend = async () => {
    await web(h, ana, `/blocks/${beaName}`, { method: "DELETE" });
    const code = (await web(h, bea, "/invites", { body: { kind: "in_person" } })).body;
    assert.equal((await web(h, ana, "/invites/redeem", { body: { token: code.token } })).body.result, "friends");
    assert.equal((await web(h, ana, `/friends/${beaName}`, { method: "PATCH", body: { nickname } })).status, 200);
  };
  const misses: string[] = [];
  for (const lang of ["EN", "ES"]) {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    p.on("dialog", d => void d.accept());
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(ana.email);
      await p.getByLabel("Password").first().fill(ana.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: lang, exact: true }).first().click();
      for (const screen of ["friends", "profile"]) {
        await befriend();
        await p.setViewportSize({ width: 320, height: 760 });
        await p.goto(`${h.base}/${screen}`);
        const b = p.getByTestId("friend-block").first();
        await b.waitFor({ timeout: 10_000 });
        await p.evaluate(() => document.fonts.ready);
        const before = await p.evaluate(() => document.documentElement.scrollWidth);
        await b.tap();
        const undo = p.getByTestId("social-undo-block");
        await undo.waitFor({ timeout: 10_000 });
        await p.waitForTimeout(500);
        for (const width of [320, 375, 390]) {
          await p.setViewportSize({ width, height: 760 });
          await p.waitForTimeout(80);
          const box = await undo.boundingBox();
          const row = await p.locator('[data-testid="blocked-person"] [data-testid="unblock"]').first().boundingBox();
          const wide = await p.evaluate(() => document.documentElement.scrollWidth);
          if (!box || box.x < 0 || box.x + box.width > width + 0.5) misses.push(`${lang} ${screen} ${width}px: the note's Unblock is off screen`);
          if (!row || row.x < 0 || row.x + row.width > width + 0.5) misses.push(`${lang} ${screen} ${width}px: the list's Unblock is off screen`);
          if (wide > Math.max(width, before) + 1) misses.push(`${lang} ${screen} ${width}px: page grew to ${wide}px after the block (was ${before}px)`);
        }
      }
    } finally { await ctx.close(); }
  }
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("on a phone: To-dos with Edit, Delete, Reopen and Undo fit 320 to 390px in English and Spanish, with 44px buttons, and Esc asks before dropping an edit", { skip, timeout: 120_000 }, async () => {
  const u = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const long = `Synthetic: ${"renew-the-parking-permit-at-city-hall".repeat(2)} before the end of the month`;
  const first = (await web(h, u, "/todos", { body: { text: long, due: "2099-03-01" } })).body.id;
  await web(h, u, "/todos", { body: { text: "Synthetic: call the plumber" } });
  const done = (await web(h, u, "/todos", { body: { text: "Synthetic: return the library book", due: "2026-11-30" } })).body.id;
  await web(h, u, `/todos/${done}/complete`, { method: "POST" });
  const misses: string[] = [];
  for (const lang of ["EN", "ES"]) {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    const dialogs: string[] = [];
    // Esc's question is answered "keep editing"; the rest are not asked here.
    p.on("dialog", d => { dialogs.push(d.message()); void d.dismiss(); });
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: lang, exact: true }).first().click();
      await p.waitForFunction(l => document.documentElement.lang === l, lang.toLowerCase());
      await p.goto(`${h.base}/todos`);
      await p.getByTestId("todo-done-item").first().waitFor({ timeout: 10_000 });
      // The add form's labels are on screen, not only read out.
      for (const id of ["todo-new-text", "todo-new-due"]) {
        const label = await p.getByTestId(id).evaluate(el => el.closest("label")?.getBoundingClientRect().height ?? 0);
        if (label < 30) misses.push(`${lang}: ${id} has no visible label`);
      }
      const check = async (width: number, what: string) => {
        await p.setViewportSize({ width, height: 760 });
        await p.waitForTimeout(80);
        const r = await p.evaluate(() => {
          const client = document.documentElement.clientWidth;
          const small = [...document.querySelectorAll('[data-testid="todo-item"] button, [data-testid="todo-done-item"] button, [data-testid="todo-edit"] button, .todo-form button, [data-testid="todo-note"] button')]
            .map(b => ({ b, r: b.getBoundingClientRect() })).filter(x => x.r.width > 0)
            .filter(x => x.r.height < 43.5 || x.r.left < 0 || x.r.right > client + 0.5)
            .map(x => `${(x.b.textContent ?? "").trim() || x.b.getAttribute("aria-label")} ${Math.round(x.r.width)}x${Math.round(x.r.height)} at ${Math.round(x.r.left)}`);
          return { scroll: document.documentElement.scrollWidth, client, small };
        });
        if (r.scroll > r.client + 1) misses.push(`${lang} ${what} ${width}px: page is ${r.scroll}px wide`);
        for (const s of r.small) misses.push(`${lang} ${what} ${width}px: ${s}`);
      };
      for (const width of [320, 375, 390]) await check(width, "list");
      // Edit the long one, change it, then Esc: asked, and the change is kept.
      await p.getByTestId("todo-item").first().getByRole("button", { name: lang === "EN" ? /^Edit: / : /^Editar: / }).tap();
      const form = p.getByTestId("todo-edit");
      await form.waitFor();
      for (const width of [320, 375, 390]) await check(width, "edit");
      const text = form.locator("input:not([type=date])");
      await text.fill(`${long} (changed)`);
      await text.press("Escape");
      await p.waitForTimeout(200);
      if (dialogs.length !== 1) misses.push(`${lang}: Esc asked ${dialogs.length} times`);
      if (!(await form.count()) || (await text.inputValue()) !== `${long} (changed)`) misses.push(`${lang}: Esc dropped the edit`);
      // Put the text back, so Cancel has nothing to ask about.
      await text.fill(long);
      await form.getByRole("button", { name: lang === "EN" ? "Cancel" : "Cancelar", exact: true }).tap();
      await form.waitFor({ state: "detached", timeout: 5_000 });
      await p.waitForTimeout(200);
      dialogs.length = 0;
      // Done shows Undo on screen, and Undo puts it back.
      await p.getByTestId("todo-item").filter({ hasText: "call the plumber" }).getByRole("button", { name: lang === "EN" ? /^Mark done: / : /^Marcar como hecho: / }).tap();
      await p.getByTestId("todo-undo").waitFor({ timeout: 10_000 });
      for (const width of [320, 375, 390]) await check(width, "undo");
      await p.getByTestId("todo-undo").tap();
      await p.getByTestId("todo-item").filter({ hasText: "call the plumber" }).waitFor({ timeout: 10_000 });
    } finally { await ctx.close(); }
  }
  const row = (await admin().from("todos").select("text").eq("id", first).single()).data as any;
  assert.equal(row.text, long, "nothing was saved by Esc or Cancel");
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("Memory Sky moves a few depth pictures per frame, not every star, on phones 320 to 390px in English and Spanish", { skip, timeout: 120_000 }, async () => {
  // 300 synthetic memories: well under the old 2000-star cutoff, where every
  // sleeping star used to be redrawn on every frame of the drift.
  const owner = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: owner.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const now = Date.now();
  const types = ["semantic", "episodic", "procedural"];
  const rows = Array.from({ length: 300 }, (_, i) => {
    const summary = `Synthetic sky star ${String(i).padStart(3, "0")}`;
    return { id: randomUUID(), owner_id: owner.id, actor: "web", type: types[i % 3], summary, summary_norm: normalizeText(summary),
      created_at: new Date(now - (i + 1) * 60_000).toISOString() };
  });
  const { error: mErr } = await admin().from("memories").insert(rows);
  if (mErr) throw new Error(`memories: ${mErr.message}`);

  const misses: string[] = [];
  for (const lang of ["en", "es"]) for (const width of [320, 375, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    // Count drawImage calls on the Sky's own canvas, frame by frame. Plain
    // script text, so the test runner's compiler adds no helpers to it.
    await p.addInitScript(`
      try { localStorage.setItem("lang", ${JSON.stringify(lang)}); } catch (e) {}
      window.__skyDraws = 0;
      var draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function () {
        if (this.canvas.isConnected && this.canvas.closest(".mgraph-stage")) window.__skyDraws++;
        return draw.apply(this, arguments);
      };`);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: lang === "es" ? "Iniciar sesión" : "Sign in" });
      if (await tab.count()) await tab.click();
      await p.locator('input[type="email"]').first().fill(owner.email);
      await p.locator('input[type="password"]').first().fill(owner.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.getByRole("button", { name: lang === "es" ? "Cielo" : "Sky", exact: true }).first().click();
      const stage = p.locator(".mgraph-stage");
      await stage.locator("canvas").waitFor();
      await p.waitForFunction(() => document.querySelectorAll(".mgraph-dot").length >= 200, null, { timeout: 15_000 });
      await p.waitForTimeout(800);
      // Point across the sky so it drifts, and record how many images each frame drew.
      const area = (await stage.boundingBox())!;
      await p.evaluate(`(() => {
        window.__perFrame = [];
        var last = window.__skyDraws;
        function tick() {
          window.__perFrame.push(window.__skyDraws - last); last = window.__skyDraws;
          if (window.__perFrame.length < 90) requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      })()`);
      for (const f of [.15, .85, .3, .7]) { await p.mouse.move(area.x + area.width * f, area.y + area.height * .5); await p.waitForTimeout(250); }
      await p.waitForFunction(() => (window as unknown as { __perFrame: number[] }).__perFrame.length >= 90, null, { timeout: 10_000 });
      const frames = await p.evaluate(() => (window as unknown as { __perFrame: number[] }).__perFrame.filter(n => n > 0));
      const painted = await p.evaluate(() => {
        const c = document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement;
        const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
        let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return n;
      });
      if (!frames.length) misses.push(`${lang} ${width}px: the sky never moved, so nothing was measured`);
      else if (Math.max(...frames) > 20) misses.push(`${lang} ${width}px: a frame drew ${Math.max(...frames)} images for 300 stars`);
      if (painted < 200) misses.push(`${lang} ${width}px: the sky shows only ${painted} pixels`);
      if (await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) misses.push(`${lang} ${width}px: the page scrolls sideways`);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});

test("the natural sky: near stars outrun far ones on a drag, a flick coasts to rest, Motion off freezes it all, a tap finds the closest star, and nothing is written on it", { skip, timeout: 120_000 }, async () => {
  const owner = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: owner.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const now = Date.now(), types = ["semantic", "episodic", "procedural"];
  const { error: mErr } = await admin().from("memories").insert(Array.from({ length: 400 }, (_, i) => {
    const summary = `Made-up natural sky star ${String(i).padStart(3, "0")}`;
    return { id: randomUUID(), owner_id: owner.id, actor: "web", type: types[i % 3], summary, summary_norm: normalizeText(summary),
      created_at: new Date(now - (i + 1) * 60_000).toISOString() };
  }));
  if (mErr) throw new Error(`memories: ${mErr.message}`);
  for (const phone of [false, true]) {
    const ctx = await browser.newContext(phone ? { viewport: { width: 375, height: 760 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } });
    const p = await ctx.newPage();
    watch(p);
    await p.addInitScript(`
      window.__skyText = 0;
      for (const name of ["fillText", "strokeText"]) {
        const real = CanvasRenderingContext2D.prototype[name];
        CanvasRenderingContext2D.prototype[name] = function () { if (this.canvas.closest(".mgraph-stage") || !this.canvas.isConnected) window.__skyText++; return real.apply(this, arguments); };
      }`);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.locator('input[type="email"]').first().fill(owner.email);
      await p.locator('input[type="password"]').first().fill(owner.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.getByRole("button", { name: "Sky", exact: true }).first().click();
      await p.getByTestId("graph-size").getByRole("button", { name: "All", exact: true }).click();
      await p.waitForFunction(() => document.querySelectorAll(".mgraph-dot").length === 400, null, { timeout: 15_000 });
      const stage = p.locator(".mgraph-stage");
      await stage.scrollIntoViewIfNeeded();
      const area = (await stage.boundingBox())!;
      // Where each depth plane is, far to near.
      const planes = () => p.locator(".sky-plane").evaluateAll(els => els.slice(0, 5).map(el => new DOMMatrix(getComputedStyle(el).transform).e));
      const text = () => p.evaluate(() => (window as unknown as { __skyText: number }).__skyText);
      const moved = (a: number[], b: number[]) => a.map((x, k) => b[k] - x);

      if (phone) {
        // A finger on the page turns the sky sideways and leaves up and down to the page.
        assert.equal(await stage.evaluate(el => getComputedStyle(el).touchAction), "pan-y pinch-zoom");
        const cdp = await ctx.newCDPSession(p);
        const touch = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
          cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: area.x + x, y: area.y + area.height / 2 + y }] });
        const before = await planes(), scroll = await p.evaluate(() => scrollY);
        await touch("touchStart", 90);
        for (let x = 95; x <= 190; x += 5) await touch("touchMove", x);
        await p.waitForTimeout(150);
        const by = moved(before, await planes());
        await touch("touchEnd");
        assert.ok(by[4] > 60 && by[4] > by[0] * 3.5, `a sideways swipe moved the planes by ${by.map(Math.round)}`);
        assert.equal(await p.evaluate(() => scrollY), scroll, "the page itself stays put");
        // An up swipe, a little crooked, scrolls the page and never nudges the sky, not even as it starts.
        await p.getByTestId("graph-fit").click();
        await p.waitForTimeout(300);
        await p.evaluate(`{
          const at = () => [...document.querySelectorAll(".sky-plane")].slice(0, 5).map(el => new DOMMatrix(getComputedStyle(el).transform));
          const from = at();
          window.__nudge = 0; window.__watch = true;
          const look = () => {
            at().forEach((m, k) => { window.__nudge = Math.max(window.__nudge, Math.abs(m.e - from[k].e), Math.abs(m.f - from[k].f)); });
            if (window.__watch) requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        }`);
        await touch("touchStart", 180);
        for (let y = 5; y <= 100; y += 5) { await touch("touchMove", 180 + y * .3, -y); await p.waitForTimeout(16); }
        await touch("touchEnd");
        await p.waitForTimeout(150);
        const nudge = await p.evaluate("window.__watch = false; window.__nudge") as number;
        assert.ok(await p.evaluate(() => scrollY) > scroll + 40, "an up swipe scrolls the page");
        assert.ok(nudge < 1, `and the sky stays still (${nudge.toFixed(1)}px)`);
        await p.evaluate(y => scrollTo(0, y), scroll);
        await p.waitForTimeout(150);
        // Full screen has no page to scroll: every touch is the sky's.
        await p.getByTestId("graph-expand").click();
        assert.equal(await stage.evaluate(el => getComputedStyle(el).touchAction), "none");
        await p.getByTestId("graph-close").click();
        await p.waitForTimeout(300);
        await p.getByTestId("graph-fit").click();
        await p.getByTestId("sky-motion").click();
        await p.waitForTimeout(200);
        // Stars crowd in the band. A tap shows the star it landed on, or one closer still.
        for (let i = 7; i < 400; i += 49) {
          const at = await p.locator(`.mgraph-dot[data-index="${i}"]`).evaluate(el => {
            const r = el.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
            const s = el.closest(".mgraph-stage")!.getBoundingClientRect();    // opening a card may scroll the page
            return { x, y, inX: x - s.x, inY: y - s.y, star: !!document.elementFromPoint(x, y)?.closest(".mgraph-dot") };
          });
          if (!at.star) continue;
          await p.touchscreen.tap(at.x, at.y);
          const card = p.locator("#mgraph-preview.pinned");
          await card.waitFor();
          const off = await p.evaluate(() => {
            const name = document.querySelector("#sky-preview-title")!.textContent, el = document.querySelector('.mgraph-dot[aria-describedby="mgraph-preview"]') as HTMLElement;
            return { same: el.getAttribute("aria-label") === name, index: Number(el.dataset.index) };
          });
          assert.ok(off.same, "the card is about the star that is marked");
          await card.getByRole("button", { name: "Close preview" }).click();
          await card.waitFor({ state: "detached" });
          // An open card moves its star clear of itself; the sky is back two frames after it closes.
          await p.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
          const gap = await p.locator(`.mgraph-dot[data-index="${off.index}"]`).evaluate((el, t) => {
            const r = el.getBoundingClientRect(), s = el.closest(".mgraph-stage")!.getBoundingClientRect();
            return Math.hypot(r.x + r.width / 2 - s.x - t.inX, r.y + r.height / 2 - s.y - t.inY);
          }, at);
          // At most 4px of extra reach for the brightest, and a touch lands on a whole pixel.
          assert.ok(gap <= 4.8, `a tap on star ${i} showed a star ${gap.toFixed(1)}px away`);
        }
      } else {
        const drag = async (dx: number, rest: boolean) => {
          const x = area.x + area.width * .4, y = area.y + area.height * .2;
          await p.mouse.move(x, y);
          await p.waitForTimeout(900);    // the hover tilt comes to rest first
          const before = await planes();
          await p.mouse.down();
          await p.mouse.move(x + dx, y, { steps: 8 });
          if (rest) await p.waitForTimeout(200);
          const by = moved(before, await planes());
          await p.mouse.up();
          return by;
        };
        const by = await drag(120, true);
        assert.ok(by.every((d, k) => !k || d > by[k - 1]), `each nearer plane moves farther: ${by.map(Math.round)}`);
        assert.ok(by[4] > by[0] * 4, `near ${Math.round(by[4])}px, far ${Math.round(by[0])}px`);
        // Let go in mid-flick: it coasts on, then stops by itself.
        await drag(-160, false);
        const thrown = await planes();
        await p.waitForTimeout(250);
        const later = await planes();
        assert.ok(later[4] < thrown[4] - 2, `the sky coasts on (${Math.round(thrown[4])} to ${Math.round(later[4])})`);
        await p.mouse.move(5, 5);
        await p.waitForTimeout(2500);
        const still = await planes();
        await p.waitForTimeout(300);
        assert.deepEqual(await planes(), still, "and comes to rest");

        // Motion off: nothing moves on its own, and a drag moves one flat sheet.
        await p.getByTestId("sky-motion").click();
        await p.mouse.move(5, 5);
        await p.waitForTimeout(300);
        const picture = () => p.evaluate(() => [(document.querySelector(".mgraph-stage canvas") as HTMLCanvasElement).toDataURL(), (document.querySelector(".sky-haze") as HTMLElement).style.transform]);
        const frozen = await picture();
        await p.mouse.move(area.x + area.width * .9, area.y + area.height * .1);
        await p.mouse.move(5, 5);
        await p.waitForTimeout(900);
        assert.deepEqual(await picture(), frozen, "no drift, no tilt, no breathing");
        const flat = await drag(60, false);
        assert.ok(flat.every(d => Math.abs(d - flat[0]) < .5) && Math.abs(flat[0] - 60) < 6, `one sheet: ${flat.map(Math.round)}`);
        const let_go = await planes();
        await p.waitForTimeout(300);
        assert.deepEqual(await planes(), let_go, "and it does not coast");
      }
      assert.equal(await text(), 0, "the Sky draws no text");
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(problems, []);
});

test("on a phone: every button, field and link a finger presses is at least 44px tall, at 320, 375 and 390px in English and Spanish", { skip, timeout: 180_000 }, async () => {
  const u = await signUp();
  const { error } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (error) throw new Error(`settings: ${error.message}`);
  // A few made-up things so the screens have rows and buttons to measure.
  await web(h, u, "/memories", { body: { summary: "Made-up memory about kite string for a tap test", cues: ["kite string"], type: "semantic" } });
  await web(h, u, "/todos", { body: { text: "Made-up errand for a tap test", due: null } });
  await web(h, u, "/projects", { body: { title: "Made-up project for a tap test", goal: "Check tap sizes" } });
  const small: string[] = [];
  for (const lang of ["EN", "ES"]) {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByTestId("profile-settings").getByRole("button", { name: lang, exact: true }).click();
      for (const width of [320, 375, 390]) {
        await p.setViewportSize({ width, height: 760 });
        for (const path of ["/memories", "/todos", "/projects", "/rooms", "/friends", "/review", "/recall", "/privacy", "/profile", "/more", "/connect-apps"]) {
          await p.goto(`${h.base}${path}`);
          await p.waitForLoadState("networkidle");
          const found = await p.evaluate(() => {
            const out: string[] = [];
            const all = document.querySelectorAll<HTMLElement>('main button, main a, main input, main select, main textarea, main summary, main label.check, .tabbar a, .topbar a, .topbar button');
            for (const el of all) {
              const r = el.getBoundingClientRect();
              if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
              // A checkbox's target is its label; a link inside a sentence is part of the text.
              if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio" || el.type === "hidden") && el.closest("label")) continue;
              if (el.tagName === "A" && el.closest("p, .beta-banner, .hint, small, li > span")) continue;
              if (el.closest(".mgraph-stage, canvas")) continue;
              if (r.height < 43.5) out.push(`${el.tagName.toLowerCase()}${el.className ? "." + String(el.className).trim().split(/\s+/).join(".") : ""} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30)}" ${Math.round(r.height)}px`);
            }
            return [...new Set(out)];
          });
          for (const f of found) small.push(`${lang} ${width}px ${path}: ${f}`);
        }
      }
    } finally { await ctx.close(); }
  }
  assert.deepEqual(small, []);
});

test("on a phone: Back skips an address the app sent you away from, and a server reason shows in Spanish, at 320, 375 and 390px", { skip, timeout: 120_000 }, async () => {
  const u = await signUp();
  const { error } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (error) throw new Error(`settings: ${error.message}`);
  const misses: string[] = [];
  for (const lang of ["EN", "ES"]) {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: lang, exact: true }).first().click();
      // A made-up refusal in the server's own words, so the test controls what the server says.
      await p.route("**/api/todos", r => r.request().method() === "POST"
        ? r.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "this brain holds at most 200 open to-dos; complete some first" }) })
        : r.fallback());
      for (const width of [320, 375, 390]) {
        await p.setViewportSize({ width, height: 760 });
        await p.goto(`${h.base}/todos`);
        await p.locator(".todo-form").waitFor();
        // In-app navigation to an address no screen has: the app replaces it with Memories.
        await p.evaluate(() => { history.pushState({}, "", "/todosfoo"); dispatchEvent(new PopStateEvent("popstate")); });
        await p.waitForURL(/\/memories$/, { timeout: 10_000 });
        await p.goBack();
        await p.waitForTimeout(300);
        if (new URL(p.url()).pathname !== "/todos") misses.push(`${lang} ${width}px: Back went to ${new URL(p.url()).pathname}, not /todos`);

        await p.locator(".todo-form").waitFor();
        await p.locator(".todo-form input").first().fill("Made-up errand for a test");
        await p.locator('.todo-form button[type="submit"]').first().tap();
        const note = p.locator('[role="alert"]').first();
        await note.waitFor({ timeout: 10_000 });
        const said = (await note.textContent()) ?? "";
        const want = lang === "ES" ? /como máximo 200 pendientes abiertos/ : /at most 200 open to-dos/;
        if (!want.test(said)) misses.push(`${lang} ${width}px: the error read "${said}"`);
        const box = await note.boundingBox();
        if (!box || box.x < 0 || box.x + box.width > width + 0.5) misses.push(`${lang} ${width}px: the error is off screen`);
        const wide = await p.evaluate(() => document.documentElement.scrollWidth);
        if (wide > width + 1) misses.push(`${lang} ${width}px: page scrolls sideways (${wide}px)`);
      }
    } finally { await ctx.close(); }
  }
  assert.deepEqual(misses, []);
  // This test is made to get refusals, so its 403s are expected: take them
  // out of the shared list, so they aren't counted against the next test.
  const unexpected = problems.filter(x => !/status of 403/.test(x));
  problems.length = 0;
  assert.deepEqual(unexpected, []);
});

test("a board's three step states: told apart by shape, readable in light and dark and on a tablet, and moved on with the keyboard alone", { skip, timeout: 120_000 }, async () => {
  const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  const u = await signUp();
  await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  const id = (await web(h, u, "/projects", { body: { title: "Synthetic: garden shed", goal: "Synthetic: a dry shed" } })).body.id;
  for (const text of ["Synthetic: pour the base", "Synthetic: build the frame", "Synthetic: fit the roof"]) await web(h, u, `/projects/${id}/update`, { body: { kind: "add_step", text } });
  await web(h, u, `/projects/${id}/update`, { body: { kind: "step_done", n: 1 } });
  await web(h, u, `/projects/${id}/update`, { body: { kind: "step_in_progress", n: 2 } });
  for (const colorScheme of ["light", "dark"] as const) {
    const ctx = await browser.newContext({ viewport: { width: 768, height: 1024 }, colorScheme });
    const p = await ctx.newPage();
    watch(p);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/projects/${id}`);
      await p.getByTestId("project-steps").waitFor({ timeout: 10_000 });
      const look = await p.evaluate(() => ({
        wide: document.documentElement.scrollWidth, covered: [...document.querySelectorAll(".project-steps li > .muted")].filter(m =>
          m.getBoundingClientRect().top < m.parentElement!.querySelector(".step-actions")!.getBoundingClientRect().bottom).map(m => m.textContent), card: getComputedStyle(document.querySelector(".project-board .card")!).backgroundColor,
        marks: [...document.querySelectorAll(".project-steps .step-mark")].map(m => ({
          shape: m.innerHTML, color: getComputedStyle(m).color, tick: m.querySelector(".tick") ? getComputedStyle(m.querySelector(".tick")!).stroke : null })),
      }));
      const rgb = (c: string) => c.match(/[\d.]+/g)!.slice(0, 3).map(Number);
      const light = (c: string) => rgb(c).map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
      const contrast = (c: string, d: string) => (Math.max(light(c), light(d)) + .05) / (Math.min(light(c), light(d)) + .05);
      assert.ok(look.wide <= 769, `${colorScheme}: the board scrolls sideways (${look.wide}px)`);
      assert.deepEqual(look.covered, [], "who set a step stands clear of its buttons");
      assert.equal(new Set(look.marks.map(m => m.shape)).size, 3, "three shapes");
      for (const m of look.marks) assert.ok(contrast(m.color, look.card) >= 3 && (!m.tick || contrast(m.tick, m.color) >= 3), `${colorScheme}: ${JSON.stringify(m)} on ${look.card}`);
      const [green, orange, gray] = look.marks.map(m => rgb(m.color));
      assert.ok(green[1] > green[0] && green[1] > green[2], `${colorScheme}: done is green, ${green}`);
      assert.ok(orange[0] > orange[1] && orange[1] > orange[2], `${colorScheme}: in progress is orange, ${orange}`);
      assert.ok(Math.max(...gray) - Math.min(...gray) < 40, `${colorScheme}: to do is gray, ${gray}`);
      await p.evaluate(axeSource);
      assert.deepEqual(await p.evaluate(async () => (await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] }))
        .violations.map((v: any) => `${v.id}: ${v.nodes.map((n: any) => n.target).join(", ")}`)), [], colorScheme);
      // Three presses of Enter on the same step, never losing the place: all the way round.
      await p.locator(".step-tap").nth(2).focus();
      for (const next of ["in_progress", "done", "todo"]) {
        await p.keyboard.press("Enter");
        await p.locator(`.project-steps li:nth-child(3).${next}`).waitFor({ timeout: 10_000 });
        await p.waitForFunction(() => document.activeElement?.getAttribute("aria-busy") === "false");
        assert.equal(await p.evaluate(() => [...document.querySelectorAll(".step-tap")].indexOf(document.activeElement as HTMLElement)), 2, `${colorScheme}: the keyboard stays on the step`);
      }
    } finally { await ctx.close(); }
  }
  assert.deepEqual(problems, []);
});

test("on a phone: a whiteboard's step Edit and Delete, Rename and the log search fit 320 to 390px and reach 44px, and a tap reopens a done step, in English and Spanish", { skip, timeout: 120_000 }, async () => {
  const u = await signUp();
  const { error: oErr } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded: true, review_writes: false });
  if (oErr) throw new Error(`settings: ${oErr.message}`);
  const id = (await web(h, u, "/projects", { body: { title: "Synthetic: a rather long project title for the garden shed", goal: "Synthetic: a dry shed" } })).body.id;
  for (const text of ["Synthetic: pour the concrete base and let it set for a whole week", "Synthetic: build the frame", "Synthetic: fit the roof"])
    await web(h, u, `/projects/${id}/update`, { body: { kind: "add_step", text } });
  for (let i = 1; i <= 10; i++) await web(h, u, `/projects/${id}/update`, { body: { kind: "note", text: `Synthetic: note ${i}` } });
  const misses: string[] = [];
  for (const lang of ["EN", "ES"]) {
    await web(h, u, `/projects/${id}/update`, { body: { kind: "step_done", n: 1 } });
    const ctx = await browser.newContext({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    watch(p);
    try {
      await p.goto(`${h.base}/`);
      const tab = p.getByRole("tab", { name: "Sign in" });
      if (await tab.count()) await tab.click();
      await p.getByLabel("Email").first().fill(u.email);
      await p.getByLabel("Password").first().fill(u.password!);
      await p.getByTestId("beta-accept").check();
      await p.locator('form button[type="submit"]').first().click();
      await p.waitForURL(/\/memories$/, { timeout: 15_000 });
      await p.goto(`${h.base}/profile`);
      await p.getByRole("button", { name: lang, exact: true }).first().click();
      await p.goto(`${h.base}/projects/${id}`);
      await p.getByTestId("project-steps").waitFor({ timeout: 10_000 });
      await p.evaluate(() => document.fonts.ready);
      const edit = p.getByRole("button", { name: lang === "EN" ? /^Edit step: Synthetic: pour/ : /^Editar paso: Synthetic: pour/ });
      const del = p.getByRole("button", { name: lang === "EN" ? /^Delete step: Synthetic: pour/ : /^Eliminar paso: Synthetic: pour/ });
      for (const width of [320, 375, 390]) {
        await p.setViewportSize({ width, height: 760 });
        await p.waitForTimeout(80);
        for (const [what, loc] of [["the step", p.locator(".step-tap").first()], ["the legend", p.getByTestId("step-legend")], ["Edit", edit], ["Delete", del], ["Rename", p.getByTestId("project-rename-open")],
          ["log search", p.getByTestId("project-log-search")], ["Show all", p.getByTestId("project-log-toggle")]] as const) {
          const box = await loc.boundingBox();
          if (!box || box.x < 0 || box.x + box.width > width + 0.5) misses.push(`${lang} ${width}px: ${what} is off screen`);
          else if (box.height < 43.5 && what !== "the legend") misses.push(`${lang} ${width}px: ${what} is ${box.height}px tall`);
        }
        const wide = await p.evaluate(() => document.documentElement.scrollWidth);
        if (wide > width + 1) misses.push(`${lang} ${width}px: the board scrolls sideways (${wide}px)`);
      }
      const pour = (now: RegExp) => p.getByRole("button", { name: new RegExp(`^Synthetic: pour .*: ${now.source}`) });
      await pour(lang === "EN" ? /done\. Press/ : /hecho\. Pulsa/).tap();
      await pour(lang === "EN" ? /to do\. Press/ : /por hacer\. Pulsa/).waitFor({ timeout: 10_000 });
      const board = (await web(h, u, `/projects/${id}`)).body;
      assert.equal(board.project.steps[0].done, false, `${lang}: the step was reopened`);
    } finally { await ctx.close(); }
  }
  assert.deepEqual(misses, []);
  assert.deepEqual(problems, []);
});
