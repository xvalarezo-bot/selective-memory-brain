// A new person opens an app's connect link, signs up on it and presses Allow as
// soon as it shows: in real Chrome, against the real server and auth server.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright-core";
import { startServer, type Harness } from "./harness.js";
import { pkceChallenge } from "../../src/oauth.js";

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

for (const lang of ["en", "es"]) test(`sign up on an app's link and press Allow at once: the app is connected on the first press (${lang})`, { skip, timeout: 60_000 }, async () => {
  const back = "https://app.example.com/cb";
  const reg = await (await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic app", redirect_uris: [back] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: back,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
  await ctx.addInitScript({ content: `localStorage.setItem("lang", "${lang}")` });
  const p = await ctx.newPage();
  const decisions: number[] = [];
  p.on("response", r => { if (r.url().endsWith("/api/oauth/decision")) decisions.push(r.status()); });
  await p.route(`${back}**`, r => r.fulfill({ status: 200, contentType: "text/html", body: "the app" }));
  try {
    await p.goto(`${h.base}/connect?${q}`);
    await p.getByRole("tab").nth(1).click();
    await p.locator('input[type="email"]').fill(`e2e-${randomUUID()}@example.com`);
    await p.locator('input[type="password"]').fill(`pw-${randomUUID()}`);
    await p.getByTestId("beta-accept").check();
    await p.getByTestId("accept-terms").check();
    await p.getByTestId("accept-privacy").check();
    await p.locator('form button[type="submit"]').first().click();
    // The very first moment it can be pressed.
    const consent = p.getByTestId("consent");
    await consent.getByTestId("beta-accept").check({ timeout: 15_000 });
    await consent.locator(".actions button").first().click();
    await p.waitForURL(u => u.href.startsWith(back) || false, { timeout: 8_000 }).catch(() => {});
    assert.ok(p.url().startsWith(`${back}?`), `still on ${new URL(p.url()).pathname}: ${(await p.locator(".error").allTextContents()).join(" ")}`);
    assert.deepEqual(decisions, [200], "one press, one answer");
  } finally { await ctx.close(); }
});
