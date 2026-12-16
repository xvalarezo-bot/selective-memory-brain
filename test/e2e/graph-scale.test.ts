// The Memories graph at real scale, against the real server and local
// Supabase: 1000 synthetic memories and 300 links, past the 200 one request
// returns. The links lookup used to put every id in the request's address
// twice, which broke at a couple of hundred memories ("read links: fetch
// failed"). Then the real React app in happy-dom: the graph at 200 and at
// all, a recall that wakes a memory outside the newest 200, full screen with
// zoom and Esc, and the list's pages. All data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, act } from "react";
import { acceptDisclaimer, admin, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { normalizeText } from "../../src/text.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const N = 1000;
const nodeFetch = globalThis.fetch;
let h: Harness;
let owner: User & { password: string };
const mems: string[] = [];            // newest first: mems[0] is the newest
const links: { from: string; to: string }[] = [];
let oldId = "";                       // the oldest memory, with the cue the recall uses
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;

before(async () => {
  h = await startServer();
  const db = admin();
  const email = `scale-${randomUUID()}@example.com`, password = `pw-${randomUUID()}`;
  const made = await db.auth.admin.createUser({ email, password, email_confirm: true });
  assert.ifError(made.error);
  const id = made.data.user!.id;
  const { error: sErr } = await db.from("brain_settings").upsert({ owner_id: id, review_writes: false, onboarded: true }, { onConflict: "owner_id" });
  assert.ifError(sErr);
  await acceptDisclaimer(id);
  const signedIn = await nodeFetch(`${h.cfg.supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: h.cfg.supabaseAnonKey, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
  }).then(r => r.json()) as { access_token: string };
  owner = { id, email, jwt: signedIn.access_token, password };

  // 1000 memories, a minute apart, newest first.
  const now = Date.now();
  const rows = Array.from({ length: N }, (_, i) => {
    const summary = `Synthetic scale memory ${String(i).padStart(4, "0")}`;
    return { id: randomUUID(), owner_id: id, actor: "web", type: "semantic", summary, summary_norm: normalizeText(summary),
      created_at: new Date(now - (i + 1) * 60_000).toISOString() };
  });
  for (let i = 0; i < N; i += 250) {
    const { error } = await db.from("memories").insert(rows.slice(i, i + 250));
    assert.ifError(error);
  }
  mems.push(...rows.map(r => r.id));
  // 300 links, spread across all 1000: some among the newest 200, most further back.
  const seen = new Set<string>();
  for (let k = 0; links.length < 300; k++) {
    const a = (k * 37) % N, b = (k * 53 + 11) % N;
    if (a === b || seen.has(`${a}-${b}`)) continue;
    seen.add(`${a}-${b}`);
    links.push({ from: mems[a], to: mems[b] });
  }
  const { error: lErr } = await db.from("memory_links").insert(links.map(l => ({ owner_id: id, from_id: l.from, to_id: l.to, type: "caused", status: "active", created_by: "web" })));
  assert.ifError(lErr);

  // One memory with a real cue, saved the normal way, then made the oldest of all.
  const saved = await web(h, owner, "/memories", { body: { summary: "Synthetic: the lighthouse keeper's ledger", cues: ["quillmarrow"] } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  oldId = saved.body.id;
  const { error: oErr } = await db.from("memories").update({ created_at: new Date(now - 400 * 864e5).toISOString() }).eq("id", oldId);
  assert.ifError(oErr);
  mems.push(oldId);
  const { error: oLink } = await db.from("memory_links").insert({ owner_id: id, from_id: oldId, to_id: mems[N - 1], type: "caused", status: "active", created_by: "web" });
  assert.ifError(oLink);
  links.push({ from: oldId, to: mems[N - 1] });
});

after(async () => {
  if (root) await act(async () => root.unmount());
  if (appSupabase) { await appSupabase.auth.stopAutoRefresh(); appSupabase.auth.broadcastChannel?.close(); }
  globalThis.fetch = nodeFetch;
  if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
  await h.stop();
});

const among = (ids: string[]) => links.filter(l => ids.includes(l.from) && ids.includes(l.to)).length;

test("the links lookup takes 500 and then every one of 1001 ids, and the answer is exact", async () => {
  const first500 = mems.slice(0, 500);
  const r500 = await web(h, owner, "/links/among", { body: { ids: first500 } });
  assert.equal(r500.status, 200, JSON.stringify(r500.body));
  assert.equal(r500.body.links.length, among(first500));
  assert.ok(r500.body.links.length > 20, "the test really has links among the first 500");
  const all = await web(h, owner, "/links/among", { body: { ids: mems } });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.links.length, links.length, "every link, each once");
  assert.equal(new Set(all.body.links.map((l: any) => l.id)).size, links.length);
  const top200 = mems.slice(0, 200);
  assert.equal((await web(h, owner, "/links/among", { body: { ids: top200 } })).body.links.length, among(top200));
});

test("the memory list pages through all 1001 with no memory twice", async () => {
  const got: string[] = [];
  for (let offset = 0; ; offset += 200) {
    const r = await web(h, owner, `/memories?status=active&limit=200&offset=${offset}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.total, N + 1);
    got.push(...r.body.memories.map((m: any) => m.id));
    if (r.body.memories.length < 200) break;
  }
  assert.equal(got.length, N + 1);
  assert.equal(new Set(got).size, N + 1);
  assert.deepEqual(got, mems, "newest first, the old memory last");
});

test("memories that share a timestamp page with none twice and none missed", async () => {
  // Imported memories keep their created_at, so many can share one. Paging
  // must still be a fixed order: newest first, then by id.
  const tied = await signUp();
  const at = new Date(Date.now() - 5 * 864e5).toISOString();
  const rows = Array.from({ length: 230 }, (_, i) => {
    const summary = `Synthetic tied memory ${String(i).padStart(3, "0")}`;
    return { id: randomUUID(), owner_id: tied.id, actor: "web", type: "semantic", summary, summary_norm: normalizeText(summary), created_at: at };
  });
  const { error } = await admin().from("memories").insert(rows);
  assert.ifError(error);
  const got: string[] = [];
  for (let offset = 0; offset < 230; offset += 37) {
    const r = await web(h, tied, `/memories?status=active&limit=37&offset=${offset}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 230);
    got.push(...r.body.memories.map((m: any) => m.id));
  }
  assert.equal(new Set(got).size, 230, "no memory twice");
  assert.deepEqual(got, rows.map(r => r.id).sort().reverse(), "ties ordered by id, so every page is fixed");
});

// ------------------------------------------------------------- the web app
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n---\n${document.body.textContent?.slice(0, 1500)}`);
    await act(async () => { await sleep(50); });
  }
}
const text = () => document.body.textContent ?? "";
const see = (s: string | RegExp) => until(`text ${s}`, () => (typeof s === "string" ? text().includes(s) : s.test(text())));
const q = (sel: string) => document.querySelector(sel);
function button(label: string, within: ParentNode = document): HTMLButtonElement | null {
  return [...within.querySelectorAll("button")].find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label) as HTMLButtonElement ?? null;
}
async function click(label: string, within?: () => ParentNode | null) {
  const b = await until(`button ${label}`, () => { const x = button(label, within?.() ?? document); return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
async function type(label: string, value: string) {
  const el = await until(`field ${label}`, () => q(`[aria-label="${label}"]`) as HTMLInputElement | null);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const dots = () => document.querySelectorAll(".mgraph-dot").length;
const sizeButton = (label: string) => () => q('[data-testid="graph-size"]');
const linkCount = () => Number(/· (\d+) links?\b/.exec(q('[data-testid="memory-graph"] [role="status"]')?.textContent ?? "")?.[1] ?? -1);

test("the web app draws the graph past 200 with its links, wakes a memory outside the newest 200, goes full screen, and pages the list", async () => {
  GlobalRegistrator.register({ url: `${h.base}/memories`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = ((input: any, init?: any) =>
    nodeFetch(typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input, init)) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION };
  localStorage.setItem("memoriesView", "graph");
  const appPath = "../../web/src/App.tsx";
  const { App } = await import(appPath);
  appSupabase = (await import("../../web/src/api.ts" as string)).supabase;
  const { error } = await appSupabase.auth.signInWithPassword({ email: owner.email, password: owner.password });
  assert.ifError(error);
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
  // The beta notice, once.
  const gate = await until("app or beta gate", () => q('[data-testid="beta-accept"]') ?? q('[data-testid="memory-graph"]'));
  if ((gate as HTMLElement).dataset.testid === "beta-accept") await act(async () => { (gate as HTMLButtonElement).click(); });

  // 200: the newest 200, their links, and no error.
  await until("graph", () => q('[data-testid="memory-graph"]'));
  await until("200 dots", () => dots() === 200);
  await see(`Showing the newest 200 of ${N + 1}.`);
  await until("links among the newest 200", () => linkCount() === among(mems.slice(0, 200)));
  assert.equal(q('[data-testid="links-error"]'), null, "the links loaded");
  assert.equal(q('[data-testid="wake-error"]'), null);

  // The oldest match is added to the web even at size 200.
  await type("Message to test", "Where is the quillmarrow?");
  await click("Wake");
  await see("1 memory woke");
  const outside = await until("woke outside note", () => q('[data-testid="woke-outside"]'));
  assert.match(outside.textContent ?? "", /1 more woke outside the selected set/);
  await until("older match", () => q(`.mgraph-dot.woken[aria-label="Synthetic: the lighthouse keeper's ledger"]`));
  assert.equal(dots(), 201);
  await click("Focus");
  assert.equal(dots(), 1);
  await click("Back", () => q('[data-testid="graph-tools"]'));
  assert.equal(dots(), 201);

  // Show all: every memory and every link, and the woken one lights.
  await click("Show all");
  await until("all dots", () => dots() === N + 1, 30000);
  assert.equal(localStorage.getItem("memoriesGraphSize"), "all", "the size is remembered");
  assert.equal(button("All", q('[data-testid="graph-size"]')!)?.getAttribute("aria-pressed"), "true");
  await until("every link", () => linkCount() === links.length, 30000);
  assert.equal(q('[data-testid="links-error"]'), null, "no links error at 1001 memories");
  await until("woken dot", () => q(`.mgraph-dot.woken[aria-label="Synthetic: the lighthouse keeper's ledger"]`));
  assert.equal(q('[data-testid="woke-outside"]'), null, "nothing woke outside now");
  assert.doesNotMatch(text(), /Showing the newest/);

  // 500 in between.
  await click("500", sizeButton("500"));
  await until("500 plus the match", () => dots() === 501, 30000);
  await until("links among 500", () => linkCount() === among([...mems.slice(0, 500), oldId]), 30000);

  // Full screen, zoom, and Esc to close.
  await click("Expand graph");
  const dialog = await until("full screen", () => q('.mgraph.expanded[role="dialog"]'));
  assert.equal(document.activeElement?.getAttribute("data-testid"), "graph-close", "focus moves to Close");
  assert.equal(document.body.style.overflow, "hidden");
  await click("Zoom in", () => dialog);
  await until("fit button", () => button("Fit", dialog));
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await until("closed", () => !q(".mgraph.expanded"));
  assert.equal(document.body.style.overflow, "");
  assert.equal(document.activeElement?.getAttribute("data-testid"), "graph-expand", "focus goes back to Expand");

  // The list pages through all of them.
  await click("List");
  const pager = await until("pager", () => q('[data-testid="memory-pager"]'));
  await until("first page", () => pager.textContent?.includes(`1–100 of ${N + 1}`) && document.querySelectorAll('[data-testid="memory-list"] .row').length === 100);
  assert.equal(button("Previous", pager)?.disabled, true);
  await click("Next", () => q('[data-testid="memory-pager"]'));
  await until("second page", () => q('[data-testid="memory-pager"]')?.textContent?.includes(`101–200 of ${N + 1}`));
  await see("Synthetic scale memory 0100");
  assert.doesNotMatch(q('[data-testid="memory-list"]')?.textContent ?? "", /Synthetic scale memory 0099\b/);
  await act(async () => { await sleep(500); });
});
