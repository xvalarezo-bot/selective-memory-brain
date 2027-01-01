// Screenshots of the main screens, desktop and phone, filled with synthetic
// data, for design reviews. It is not a check: it only takes the pictures.
//
// It runs when Chrome is installed and either SHOTS_DIR is set (the pictures go
// there as PNG files) or CI is testing a pull request from a design/ branch.
// In that CI run the pictures are also printed into the job log in numbered
// base64 pieces ("SHOT <name> <i>/<n> <piece>"), because the workflow keeps no
// files; put the pieces of one name back together in order to get the PNG.
// Everything shown is made up for the pictures: no real people or data.
import { test, before, after } from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createClient } from "@supabase/supabase-js";
import { acceptDisclaimer, admin, mcp, personalToken, startServer, web, type Harness, type User } from "./harness.js";

const CANDIDATES = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean) as string[];
const chromePath = CANDIDATES.find(p => existsSync(p));
const inDesignPr = !!process.env.CI && (process.env.GITHUB_HEAD_REF ?? "").startsWith("design/");
const dir = process.env.SHOTS_DIR ?? (inDesignPr ? join(process.cwd(), ".shots") : "");
const skip = !chromePath ? "Chrome is not installed here"
  : !dir ? "screenshots are taken only with SHOTS_DIR set, or in CI for a design/ branch" : false;

let h: Harness;
let browser: Browser;
let user: User;
const email = `shots-${randomUUID()}@example.com`;
const password = `pw-${randomUUID()}`;
let projectId = "";

const DESKTOP = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 };
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

before(async () => {
  if (skip) return;
  mkdirSync(dir, { recursive: true });
  h = await startServer();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  await seed();
}, { timeout: 120_000 });
after(async () => {
  if (skip) return;
  await browser?.close();
  await h?.stop();
});

async function seed() {
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`create user: ${error?.message}`);
  await acceptDisclaimer(data.user.id);   // the server refuses the API until the beta notice is accepted
  const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const signed = await sb.auth.signInWithPassword({ email, password });
  if (signed.error || !signed.data.session) throw new Error(`sign in: ${signed.error?.message}`);
  user = { id: data.user.id, email, password, jwt: signed.data.session.access_token };
  const set = (body: object) => web(h, user, "/settings", { method: "PATCH", body });
  await set({ onboarded: true, review_writes: false });

  // What each app saved straight to memory (review off).
  const saved: Record<string, [string, string[], string?][]> = {
    ChatGPT: [
      ["Peanut allergy: always ask about sauces", ["peanut", "allergy", "sauce", "restaurant"]],
      ["Prefers aisle seats on long flights", ["aisle seat", "flight", "booking"]],
      ["Test word \"purple umbrella\" means the handoff worked", ["purple umbrella", "handoff", "rainy day"]],
      ["Sister's birthday is June 4; she likes film cameras", ["birthday", "sister", "gift", "june"]],
    ],
    Claude: [
      ["Tokyo trip in March, two weeks with a few days in Kyoto", ["tokyo", "kyoto", "march trip", "flight", "packing"]],
      ["Packs light: one carry-on, no checked bags", ["packing", "carry-on", "luggage", "flight"]],
      ["Writes in plain English, short sentences, no jargon", ["writing style", "tone", "email"], "procedural"],
      ["Runs by the river before work, about 5 km", ["running", "river", "morning", "exercise"]],
    ],
    Gemini: [
      ["Ordering for the team: one vegetarian, one gluten free", ["team lunch", "restaurant", "order food"]],
      ["Keeps receipts in the shared expenses folder", ["receipts", "expenses", "reimbursement"]],
      ["Waters the plants on Sundays", ["plants", "sunday", "watering"]],
    ],
    Grok: [
      ["Likes window tables away from the kitchen", ["restaurant", "reservation", "table"]],
      ["Rail pass is cheaper bought before arriving in Japan", ["rail pass", "tokyo", "kyoto", "train"]],
    ],
    Muse: [
      ["Saving for a film camera, the second-hand one at the corner shop", ["film camera", "gift", "photography"]],
      ["Weekend mornings are for the farmers' market", ["sunday", "market", "weekend", "morning"]],
    ],
  };
  const tokens: Record<string, string> = {};
  for (const app of Object.keys(saved)) tokens[app] = (await personalToken(h, user, "write", app)).token;
  for (const [app, list] of Object.entries(saved)) {
    const c = await mcp(h, tokens[app]);
    for (const [summary, cues, type] of list) {
      const r = await c.call("brain_write", { memories: [{ summary, cues, type: type ?? "semantic", salience: 0.4 + Math.random() * 0.5 }] });
      if (r.isError) throw new Error(`write: ${r.text}`);
    }
    await c.close();
  }

  // A whiteboard the owner keeps, with steps from more than one app.
  const opened = await web<{ id: string }>(h, user, "/projects", { body: { title: "Tokyo and Kyoto in March", goal: "Two weeks booked, a rail pass bought and one carry-on packed." } });
  projectId = opened.body.id;
  const step = (kind: string, text?: string, n?: number) => web(h, user, `/projects/${projectId}/update`, { body: { kind, text, n } });
  await step("add_step", "Book the flights (aisle seats)");
  await step("add_step", "Reserve a ryokan in Kyoto");
  await step("add_step", "Buy the rail pass before leaving");
  await step("add_step", "Pack the carry-on");
  await step("step_done", undefined, 1);
  await step("step_in_progress", undefined, 2);
  await step("next_step", "Compare two ryokan near Gion");
  await step("add_blocker", "Passport renewal is still in the post");
  await step("decision", "Fly into Haneda, not Narita");
  const c = await mcp(h, tokens.Claude);
  await c.call("brain_project_update", { id: projectId, change: "note", text: "Rail pass prices checked; buying it at home saves about a fifth." });
  await c.close();
  await web(h, user, "/projects", { body: { title: "Sister's birthday", goal: "A film camera wrapped by June 3." } });
  await web(h, user, "/todos", { body: { text: "Renew the passport", due: "2027-01-15" } });

  // Links between memories, so an open memory has linked memories to show.
  const all = (await web<{ memories: { id: string; summary: string }[] }>(h, user, "/memories?status=active&limit=50")).body.memories;
  const id = (start: string) => all.find(m => m.summary.startsWith(start))!.id;
  const link = (from: string, to: string, type: string) => web(h, user, "/links", { body: { from: id(from), to: id(to), type } });
  await link("Tokyo trip in March", "Rail pass is cheaper", "related");
  await link("Tokyo trip in March", "Packs light", "related");
  await link("Tokyo trip in March", "Prefers aisle seats", "supports");
  await link("Sister's birthday", "Saving for a film camera", "related");
  await web(h, user, "/profile/username", { method: "PUT", body: { username: `alex_${randomUUID().slice(0, 6)}` } });

  // With review on, what apps save next waits in the Review inbox.
  await set({ review_writes: true });
  const g = await mcp(h, tokens.ChatGPT);
  await g.call("brain_write", { memories: [{ summary: "Switched to oat milk in coffee", cues: ["coffee", "oat milk", "cafe order"] }] });
  await g.call("brain_todo_add", { text: "Book the dentist for January" });
  await g.close();
  const m = await mcp(h, tokens.Gemini);
  await m.call("brain_write", { memories: [{ summary: "Prefers trains to short flights in Japan", body: "Said while planning the Kyoto leg: the train is easier than flying.", cues: ["train", "kyoto", "japan travel"] }] });
  await m.close();
}

async function shoot(name: string, ctx: BrowserContext, go: (p: Page) => Promise<void>) {
  const p = await ctx.newPage();
  await go(p);
  await p.waitForTimeout(300);
  const png = await p.screenshot({ fullPage: false });
  writeFileSync(join(dir, `${name}.png`), png);
  if (inDesignPr) {
    const b64 = png.toString("base64"), size = 3000, n = Math.ceil(b64.length / size);
    for (let i = 0; i < n; i++) process.stdout.write(`SHOT ${name} ${i + 1}/${n} ${b64.slice(i * size, (i + 1) * size)}\n`);
  }
  await p.close();
}

async function signIn(ctx: BrowserContext) {
  const p = await ctx.newPage();
  await p.goto(`${h.base}/`);
  await p.getByLabel("Email").first().fill(email);
  await p.getByLabel("Password").first().fill(password);
  await p.getByTestId("beta-accept").check();
  await p.locator('form button[type="submit"]').first().click();
  await p.waitForURL(/\/memories$/, { timeout: 15_000 });
  await p.close();
}

async function graph(p: Page) {
  await p.goto(`${h.base}/memories`);
  await p.getByRole("button", { name: "Sky", exact: true }).click();
  await p.locator(".mgraph-stage canvas").waitFor();
  await p.waitForTimeout(2500);   // the layout settles
  await p.getByLabel("Message to test").fill("Book my flight to Tokyo");
  await p.locator(".recall-form button[type=submit]").click();
  await p.waitForTimeout(1500);
}

/** Opens the Tokyo trip memory beside the list (on a phone, in place of it). */
async function openMemory(p: Page) {
  await p.goto(`${h.base}/memories`);
  await p.getByTestId("memory-list").waitFor();
  await p.locator('[data-testid="memory-list"] .row', { hasText: "Tokyo trip in March" }).first().click();
  await p.getByTestId("memory-links").getByText("Rail pass is cheaper").waitFor();
  await p.waitForTimeout(400);
}

async function recall(p: Page) {
  await p.goto(`${h.base}/recall`);
  await p.getByLabel("Message").first().fill("Book my flight to Tokyo");
  await p.getByRole("button", { name: "Test recall", exact: true }).click();
  await p.getByTestId("recall-results").waitFor();
  await p.waitForTimeout(2500);   // the web beside the results settles
}

for (const [kind, device] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test(`screenshots: ${kind}`, { skip, timeout: 180_000 }, async () => {
    const out = await browser.newContext({ ...device, locale: "en-US" });
    await shoot(`landing-${kind}`, out, async p => {
      await p.goto(`${h.base}/`);
      await p.locator(".memory-graph canvas").waitFor();
      await p.waitForTimeout(5800);   // both messages showing and the memory awake
    });
    await out.close();

    for (const scheme of ["light", "dark"] as const) {
      const ctx = await browser.newContext({ ...device, locale: "en-US", colorScheme: scheme });
      const tag = scheme === "light" ? kind : `${kind}-dark`;
      await signIn(ctx);
      await shoot(`memories-list-${tag}`, ctx, async p => {
        await p.goto(`${h.base}/memories`);
        await p.getByRole("button", { name: "List", exact: true }).click();
        await p.getByTestId("memory-list").waitFor();
      });
      await shoot(`memory-open-${tag}`, ctx, openMemory);
      await shoot(`recall-${tag}`, ctx, recall);
      await shoot(`review-${tag}`, ctx, async p => {
        await p.goto(`${h.base}/review`);
        await p.getByTestId("review-item").first().waitFor();
      });
      if (scheme === "light") {
        await shoot(`memories-graph-${kind}`, ctx, graph);
        await shoot(`friends-${kind}`, ctx, async p => {
          await p.goto(`${h.base}/friends`);
          await p.getByTestId("my-handle").waitFor();
        });
        await shoot(`privacy-${kind}`, ctx, async p => {
          await p.goto(`${h.base}/privacy`);
          await p.getByTestId("pause-toggle").waitFor();
        });
        await shoot(`profile-${kind}`, ctx, async p => {
          await p.goto(`${h.base}/profile`);
          await p.getByTestId("profile-page").waitFor();
          await p.getByTestId("profile-friends").waitFor();
        });
        if (kind === "phone") await shoot(`more-${kind}`, ctx, async p => {
          await p.goto(`${h.base}/more`);
          await p.getByTestId("more-page").waitFor();
        });
        await shoot(`project-${kind}`, ctx, async p => {
          await p.goto(`${h.base}/projects/${projectId}`);
          await p.getByTestId("project-steps").waitFor();
        });
      }
      await ctx.close();
    }
  });
}
