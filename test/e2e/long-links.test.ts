// A link has nowhere to break, so one long link in a memory, a project or a
// meeting used to widen the whole page on a phone and push the tabs at the
// bottom out of reach. Every place a person's or an app's own words stand is
// filled with one here, and every screen is measured in real Chrome at phone
// and desktop widths, in English and Spanish. All data is made up.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright-core";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";
import { pkceChallenge } from "../../src/oauth.js";

const chromePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => p && existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

let h: Harness;
let browser: Browser;
let u: User;
let project = "", closedProject = "", memory = "", connect = "", ids = { live: "", past: "" };

/** Made-up words with a link of about `n` characters that has no place to break. */
const link = (what: string, n = 150) => `${what} https://example.com/${"saltwatertaffy".repeat(20).slice(0, n)}`;
const ok = <T,>(r: { status: number; body: T }): T => { if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const settings = async (o: string, review_writes: boolean) => { const { error } = await admin().from("brain_settings").upsert({ owner_id: o, onboarded: true, review_writes }); if (error) throw new Error(error.message); };

before(async () => {
  if (skip) return;
  h = await startServer({ sharing: true, dreams: { threshold: 0.2, duplicateThreshold: 0.95, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 2 } });
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const friend = await signUp();
  u = await signUp();
  await settings(u.id, false); await settings(friend.id, false);
  const me = await withUsername(h, u), them = await withUsername(h, friend);
  ok(await web(h, u, "/friends/requests", { body: { username: them } }));
  const asked = ok(await web<any>(h, friend, "/friends")).incoming[0];
  ok(await web(h, friend, `/friends/requests/${asked.id}/accept`, { body: {} }));

  const add = async (who: User, what: string, cues: string[], body?: string) => ok(await web<any>(h, who, "/memories", { body: { summary: link(what), cues, type: "semantic", ...(body ? { body } : {}) } })).id as string;
  memory = await add(u, "Taffy recipe", ["taffy recipe", link("cue", 130)], `${link("Details", 400)}\nand a second line`);
  const other = await add(u, "Taffy recipe shop", ["taffy shop"]);
  const old = await add(u, "Old taffy recipe", ["old taffy"]);
  ok(await web(h, u, `/memories/${old}`, { method: "PATCH", body: { status: "archived", seen: (await seen(old)) } }));
  ok(await web(h, u, "/links", { body: { from: memory, to: other, type: "contradicts", note: link("because", 120) } }));
  // Shared both ways: one waits, one is accepted, one went out.
  const s1 = await add(friend, "Shared taffy", ["taffy one"], link("Shared details", 300)), s2 = await add(friend, "Accepted taffy", ["taffy two"]);
  ok(await web(h, friend, "/shares", { body: { friend: me, memory_id: s2 } }));
  const first = ok(await web<any>(h, u, "/shares")).incoming[0];
  ok(await web(h, u, `/shares/${first.id}/accept`, { body: {} }));
  ok(await web(h, friend, "/shares", { body: { friend: me, memory_id: s1 } }));
  ok(await web(h, u, "/shares", { body: { friend: them, memory_id: other } }));
  // To-dos, open and done.
  ok(await web(h, u, "/todos", { body: { text: link("Order taffy"), due: "2027-03-01" } }));
  const done = ok(await web<any>(h, u, "/todos", { body: { text: link("Eat taffy") } }));
  ok(await web(h, u, `/todos/${done.id ?? done.todo?.id}/complete`, { body: {} }));
  // A project with every part filled in, and a closed one.
  project = ok(await web<any>(h, u, "/projects", { body: { title: link("Taffy", 60), goal: link("Taffy goal") } })).id;
  for (const [change, words] of [["next_step", link("Next")], ["add_step", link("Step")], ["add_step", link("Done step")], ["add_blocker", link("Blocker")], ["decision", link("Decision", 600)], ["note", link("Note", 600)]] as const)
    ok(await web(h, u, `/projects/${project}/update`, { body: { kind: change, text: words } }));
  ok(await web(h, u, `/projects/${project}/update`, { body: { kind: "step_done", n: 2 } }));
  closedProject = ok(await web<any>(h, u, "/projects", { body: { title: link("Closed taffy", 60), goal: link("Goal") } })).id;
  ok(await web(h, u, `/projects/${closedProject}/close`, { body: { outcome: link("Outcome"), cues: ["closed taffy"] } }));

  // The same from an app with a long name of its own: what it does straight away, then, with Review on, what waits.
  const name = "saltwatertaffyapp".repeat(3).slice(0, 48);
  const app = await mcp(h, (await personalToken(h, u, "write", name)).token);
  const say = async (tool: string, args: Record<string, unknown>) => { const r = await app.call(tool, args); if (r.isError) throw new Error(`${tool}: ${r.text}`); return r.text; };
  ids.past = ok(await web<any>(h, u, "/rooms", { body: { topic: link("Past taffy", 120) } })).room.id;
  ok(await web(h, u, `/rooms/${ids.past}/close`, { body: { summary: link("Taffy settled", 120), cues: ["settled taffy"] } }));
  ids.live = idsIn(await say("brain_room_open", { topic: link("Taffy meeting", 120) }))[0] ?? ok(await web<any>(h, u, "/rooms")).rooms[0].id;
  await say("brain_room_post", { room_id: ids.live, content: `My turn\nInput\n${link("words", 500)}\nReady: yes\nHandoff: none` });
  ok(await web(h, u, `/rooms/${ids.live}/note`, { body: { content: link("Chair") } }));
  // An unapproved memory of the app's, and one of the same summary that waits beside it.
  await say("brain_write", { memories: [{ summary: link("App taffy"), cues: ["app taffy"], type: "semantic" }] });
  ok(await web(h, u, "/dreams/run", { body: {} }));
  await settings(u.id, true);
  await say("brain_write", { memories: [{ summary: link("App taffy"), body: link("New details", 300), cues: ["app taffy", link("cue", 120)], type: "semantic" }] });
  await say("brain_write", { memories: [{ summary: link("Waiting taffy"), body: link("Details", 300), cues: ["waiting taffy", link("cue", 120)], type: "semantic", supersedes: [other] }] });
  await say("brain_todo_add", { text: link("App to-do") });
  await say("brain_project_open", { title: link("App project", 60), goal: link("App goal") });
  await say("brain_project_update", { id: project, change: "add_step", text: link("App step") });
  await say("brain_link_add", { from: memory, to: old, type: "related", note: link("app note", 120) }).catch(() => say("brain_link_add", { from: other, to: s2, type: "related", note: link("app note", 120) })).catch(() => "");
  await say("brain_share_send", { friend: them, memory_id: memory, user_confirmed: true });
  await app.close();

  const back = `https://${"saltwatertaffy".repeat(4)}.example.com/cb`;
  const reg = await (await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "saltwatertaffyapp".repeat(3), redirect_uris: [back] }) })).json();
  connect = `/connect?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: back, code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" })}`;
}, { timeout: 120_000 });
after(async () => { await browser?.close(); await h?.stop(); });
const seen = async (id: string) => { const { data } = await admin().from("memories").select("id, version, status").eq("id", id).single(); return data; };

/** What stands past the edge of the page, or is cut off by the box it is in. A box that scrolls sideways on purpose is fine. */
const tooWide = (p: Page) => p.evaluate(() => {
  const client = document.documentElement.clientWidth, scroll = document.documentElement.scrollWidth;
  const out = [...document.querySelectorAll("body *")].filter(el => {
    const b = el.getBoundingClientRect();
    if (!b.width || el.closest(".sr-only, svg") || (b.right <= client + 1 && b.left >= -1)) return false;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== "visible") return false;
    return true;
  });
  const deepest = out.filter(el => !out.some(o => o !== el && el.contains(o)));
  const tabs = document.querySelector(".tabbar")?.getBoundingClientRect();
  const lost = tabs && tabs.width > 0 && (tabs.right > client + 1 || tabs.bottom > innerHeight + 1) ? " (tabs out of reach)" : "";
  return scroll > client || out.length ? `${scroll}px on ${client}px${lost}: ${deepest.slice(0, 5).map(el => `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} "${(el.textContent ?? "").trim().slice(0, 18)}"`).join(", ")}` : null;
});

interface Look { name: string; path: () => string; ready: string; then?: (p: Page) => Promise<unknown>; shows?: RegExp }
const press = (p: Page, sel: string) => p.locator(sel).first().dispatchEvent("click");
/** Memories opens as the sky or as the list, by the size of the screen and what was picked last. */
const list = async (p: Page) => { await p.getByRole("button", { name: /^(List|Lista)$/ }).first().dispatchEvent("click"); await p.locator('[data-testid="memory-list"] .row').first().waitFor(); };
const LOOKS: Look[] = [
  { name: "Memories", path: () => "/memories", ready: ".mem-split", then: p => list(p) },
  { name: "Memories, archived", path: () => "/memories", ready: ".mem-split", then: async p => { await list(p); await p.getByRole("button", { name: /^(Archived|Archivados)/ }).or(p.getByRole("tab", { name: /^(Archived|Archivados)/ })).first().dispatchEvent("click"); await p.getByText("Old taffy recipe").first().waitFor(); } },
  { name: "Memories, timeline", path: () => "/memories", ready: ".mem-split", then: async p => { await p.getByRole("button", { name: /^(Timeline|Línea de tiempo)$/ }).first().dispatchEvent("click"); await p.locator('[data-testid="memory-timeline"]').waitFor(); } },
  { name: "Memories, a search", path: () => "/memories", ready: ".mem-split", then: async p => { await p.locator('input[type="search"]').first().fill("taffy recipe"); await p.locator('input[type="search"]').first().press("Enter"); await p.locator('[data-testid="search-results"]').waitFor(); } },
  { name: "a memory open", path: () => `/memories?m=${memory}`, ready: '[data-testid="memory-reader"] .reader-title', then: async p => { await p.locator('[data-testid="memory-link"]').first().waitFor(); await p.waitForTimeout(300); } },
  { name: "a memory being edited", path: () => `/memories?m=${memory}`, ready: '[data-testid="memory-reader"] .reader-title', then: async p => { await p.locator('[data-testid="memory-reader"]').getByRole("button", { name: /^(Edit|Editar)/ }).first().dispatchEvent("click"); await p.locator("form.drawer").waitFor(); } },
  { name: "Memory Sky", path: () => "/memories", ready: ".mem-split", then: async p => { await p.getByRole("button", { name: /^(Sky|Cielo)$/ }).first().dispatchEvent("click"); await p.locator("canvas").first().waitFor(); await p.waitForTimeout(300); } },
  { name: "Try recall", path: () => "/recall", ready: "textarea, form input", then: async p => { await p.locator("form textarea, form input").first().fill("taffy recipe"); await press(p, 'form button[type="submit"]'); await p.locator('[data-testid="recall-results"] .hit').first().waitFor(); await press(p, '[data-testid="recall-results"] .hit button'); await p.waitForTimeout(200); } },
  { name: "Brain status", path: () => "/status", ready: '[data-testid="audit-row"]' },
  { name: "To-dos", path: () => "/todos", ready: '[data-testid="todo-item"]', then: p => p.locator('[data-testid="todo-done-item"]').first().waitFor({ state: "attached" }) },
  { name: "Projects", path: () => "/projects", ready: '[data-testid="project-closed"]' },
  { name: "a project", path: () => `/projects/${project}`, ready: '[data-testid="project-decisions"]' },
  { name: "a closed project", path: () => `/projects/${closedProject}`, ready: "h1" },
  { name: "Meeting room", path: () => "/rooms", ready: '[data-testid="room-detail"] .turn', then: p => p.locator(".past-row").first().waitFor({ state: "attached" }) },
  { name: "a past meeting", path: () => `/rooms?room=${ids.past}`, ready: '[data-testid="room-wanted"]' },
  { name: "Friends", path: () => "/friends", ready: '[data-testid="friend"]' },
  { name: "Shared with you", path: () => "/shared", ready: '[data-testid="share-waiting"]', then: async p => { await p.locator('[data-testid="share-sent"]').first().waitFor(); await press(p, '[data-testid="share-waiting"] button'); await p.locator(".shared-body").first().waitFor(); } },
  { name: "Connect apps", path: () => "/connect-apps", ready: "form.row-form" },
  { name: "Privacy & data", path: () => "/privacy", ready: '[data-testid="pause-toggle"]' },
  { name: "Profile", path: () => "/profile", ready: '[data-testid="profile-password"]' },
  { name: "an app's request", path: () => connect, ready: '[data-testid="consent-name"]' },
];
/** Review shows one memory at a time, and the rest below it. */
const REVIEW: Look = { name: "Review", path: () => "/review", ready: '[data-testid="review-item"]' };

for (const lang of ["en", "es"]) test(`a long link fits every screen, at 320 and 390px and on a desktop (${lang})`, { skip, timeout: 180_000 }, async () => {
  const misses: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
  await ctx.addInitScript({ content: `localStorage.setItem("lang", "${lang}")` });
  const p = await ctx.newPage();
  try {
    await p.goto(`${h.base}/`);
    await p.locator('input[type="email"]').first().fill(u.email);
    await p.locator('input[type="password"]').first().fill(u.password!);
    await p.getByTestId("beta-accept").check();
    await p.locator('form button[type="submit"]').first().click();
    await p.waitForURL(/\/memories$/, { timeout: 15_000 });
    const measure = async (name: string) => {
      for (const width of [320, 390, 1280]) {
        await p.setViewportSize({ width, height: 780 });
        const wide = await tooWide(p);
        if (wide) misses.push(`${name}, ${width}px: ${wide}`);
      }
      await p.setViewportSize({ width: 390, height: 780 });
    };
    for (const s of LOOKS) {
      await p.goto(`${h.base}${s.path()}`);
      try { await p.locator(s.ready).first().waitFor({ timeout: 8_000 }); await s.then?.(p); }
      catch (e: any) { misses.push(`${s.name}: never showed (${String(e.message).split("\n")[0]})`); continue; }
      await measure(s.name);
    }
    await p.goto(`${h.base}${REVIEW.path()}`);
    await p.locator(REVIEW.ready).first().waitFor({ timeout: 8_000 });
    for (const kind of ["review-todo", "review-project", "review-change", "review-link", "review-dream"]) if (!await p.locator(`[data-testid="${kind}"]`).count()) misses.push(`Review: no ${kind} to measure`);
    const picks = p.locator('[data-testid="review-pick"]');
    for (let i = 0; i < await picks.count(); i++) {
      await picks.nth(i).dispatchEvent("click");
      await measure(`Review, memory ${i + 1}`);
    }
    await p.locator('[data-testid="review-item"]').first().getByRole("button", { name: /^(Edit|Editar)/ }).first().dispatchEvent("click");
    await p.locator(".proposed form").waitFor();
    await measure("Review, editing");
  } finally { await ctx.close(); }
  assert.deepEqual(misses, []);
});
