// Drives the real React app in a simulated browser (happy-dom) against the
// real server and local Supabase: sign up, onboarding, memories, recall,
// connections, the meeting room, privacy controls and the OAuth consent screen.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, act } from "react";
import { startServer, type Harness } from "./harness.js";
import { pkceChallenge } from "../../src/oauth.js";

const nodeFetch = globalThis.fetch;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: { auth: { stopAutoRefresh(): Promise<void>; signOut(o?: unknown): Promise<unknown> } };

before(async () => {
  h = await startServer();
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  // The app calls its own API with relative paths; send them to the test server.
  globalThis.fetch = ((input: any, init?: any) =>
    nodeFetch(typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input, init)) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base };
  const appPath = "../../web/src/App.tsx";
  const { App } = await import(appPath);
  appSupabase = (await import("../../web/src/api.ts" as string)).supabase;
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
});
after(async () => {
  await act(async () => root.unmount());
  await appSupabase.auth.stopAutoRefresh();
  // The auth client keeps a BroadcastChannel open for multi-tab sync; close it so the test process can exit.
  (appSupabase.auth as any).broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
  await h.stop();
});

// ------------------------------------------------------------------ helpers
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 8000): Promise<T> {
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
function button(label: string | RegExp, selector = "button"): HTMLButtonElement | null {
  return [...document.querySelectorAll(selector)].find(b => typeof label === "string" ? b.textContent?.trim() === label : label.test(b.textContent ?? "")) as HTMLButtonElement ?? null;
}
async function click(label: string | RegExp) {
  const b = await until(`button ${label}`, () => { const x = button(label); return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
function field(label: string): HTMLInputElement | HTMLTextAreaElement {
  const byAria = document.querySelector(`[aria-label="${label}"]`);
  if (byAria) return byAria as any;
  const l = [...document.querySelectorAll("label")].find(x => x.textContent?.trim().startsWith(label));
  const el = l?.querySelector("input, textarea, select");
  if (!el) throw new Error(`no field ${label}`);
  return el as any;
}
async function type(label: string, value: string) {
  const el = await until(`field ${label}`, () => { try { return field(label); } catch { return null; } });
  await act(async () => {
    const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function addCue(value: string, label = "New cue") {
  await type(label, value);
  await act(async () => { field(label).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
}
async function submit(buttonLabel: string) {
  const b = await until(`submit ${buttonLabel}`, () => { const x = button(buttonLabel, 'button[type="submit"]'); return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
async function go(path: string) {
  await act(async () => { window.history.pushState({}, "", path); window.dispatchEvent(new window.PopStateEvent("popstate")); });
}

async function tool(token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const r = await nodeFetch(`${h.base}/mcp`, { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const j: any = await r.json();
  return j.result.content.map((c: any) => c.text).join("\n");
}

// -------------------------------------------------------------------- tests
const email = `ui-${randomUUID()}@example.com`;

test("a new person signs up and is walked through onboarding", async () => {
  await see("A private memory for your AI apps");
  await click("Create account");
  await type("Email", email);
  await type("Password", "correct horse battery staple");
  await submit("Create account");
  await see("A memory that wakes up when it's relevant");
  assert.equal(window.location.pathname, "/welcome");
  await click("Next");
  await type("Memory", "My favourite beach snack is salt water taffy");
  await addCue("salt water taffy");
  await submit("Save it");
  await see("Saved. Now try a message");
  await type("Test message", "Packing salt water taffy for the beach");
  await click("See what wakes");
  await see("Woke: My favourite beach snack is salt water taffy");
  await click("Next");
  await see("Connect an AI app");
  assert.equal(document.querySelector('[data-testid="mcp-url"]')?.textContent, `${h.base}/mcp`);
  await click("Go to my brain");
  await until("memories page", () => window.location.pathname === "/memories");
  await see("1 active memory");
});

test("memories can be added, searched, edited, archived and restored", async () => {
  await click("New memory");
  await type("Summary", "Prefers aisle seats on long flights");
  await addCue("aisle seat");
  await submit("Save");
  await see("2 active memories");
  await type("Search memories", "aisle");
  await click("Search");
  await see(/1 match(es)? for “aisle”/);
  await act(async () => { (document.querySelector('[data-testid="search-results"] .row') as HTMLButtonElement).click(); });
  await see("Edit memory");
  await type("Summary", "Prefers window seats on long flights");
  await submit("Save");
  await click("Clear");
  await see("Prefers window seats on long flights");
  const row = [...document.querySelectorAll('[data-testid="memory-list"] .row')].find(r => r.textContent?.includes("window seats")) as HTMLButtonElement;
  await act(async () => { row.click(); });
  await click("Archive");
  await see("1 active memory");
  await click("Archived");
  await see("Prefers window seats");
  await act(async () => { (document.querySelector('[data-testid="memory-list"] .row') as HTMLButtonElement).click(); });
  await click("Restore");
  await click("Active");
  await see("2 active memories");
});

test("memories show as a graph: cue links, a preview, open on click, and a recall lights what wakes", async () => {
  await click("New memory");
  await type("Summary", "Likes the exit row on red-eye trips");
  await addCue("aisle seat");
  await addCue("red-eye");
  await submit("Save");
  await see("3 active memories");
  await click("Graph");
  await until("graph", () => document.querySelector('[data-testid="memory-graph"]'));
  assert.equal(localStorage.getItem("memoriesView"), "graph", "the view is remembered");
  await see("3 memories · 1 cue link");
  const dot = (summary: string) => document.querySelector(`.mgraph-dot[aria-label="${summary}"]`) as HTMLButtonElement;
  assert.equal(document.querySelectorAll(".mgraph-dot").length, 3, "one dot per memory");
  // Focus (or pointing at) a dot previews its memory.
  await act(async () => { dot("Likes the exit row on red-eye trips").focus(); });
  const preview = await until("preview", () => document.querySelector("#mgraph-preview"));
  assert.match(preview.textContent ?? "", /Likes the exit row on red-eye trips/);
  assert.match(preview.textContent ?? "", /shares cues with 1/);
  assert.match(preview.textContent ?? "", /red-eye/);
  // A recall lights the memories it wakes.
  await type("Message to test", "Can I get an aisle seat?");
  await click("Wake");
  await see(/2 memories woke/);
  assert.equal(document.querySelectorAll(".mgraph-dot.woken").length, 2);
  assert.ok(!dot("My favourite beach snack is salt water taffy").classList.contains("woken"));
  // Clicking a dot opens the memory.
  await act(async () => { dot("Prefers window seats on long flights").click(); });
  await see("Edit memory");
  await click("Cancel");
  await click("List");
  await until("list", () => document.querySelector('[data-testid="memory-list"]'));
  assert.equal(localStorage.getItem("memoriesView"), "list");
});

test("try recall shows what a message would wake, and nothing else", async () => {
  await go("/recall");
  await type("Message", "I need an aisle seat to Tokyo");
  await click("See what wakes");
  await see("woken by the cue");
  assert.ok(text().includes("Prefers window seats"));
  assert.ok(!document.querySelector('[data-testid="recall-results"]')?.textContent?.includes("taffy"));
  await type("Message", "what's the weather like");
  await click("See what wakes");
  await see("Nothing woke");
});

let token = "";
test("connections: make a personal token and see it once", async () => {
  await go("/connect-apps");
  await see("Connected apps");
  await type("Token name", "Cursor");
  await click("Make token");
  const shown = await until("new token", () => document.querySelector('[data-testid="new-token"] code')?.textContent);
  token = shown!;
  assert.match(token, /^smb_pat_/);
  await see("Cursor");
  await click("Done");
});

test("the chair follows a meeting live, adds a note and closes it", async () => {
  const opened = await tool(token, "brain_room_open", { topic: "Choose a dinner spot", actor: "Claude" });
  const roomId = /room ([0-9a-f-]{36})/.exec(opened)![1];
  await tool(token, "brain_room_post", { room_id: roomId, actor: "Claude",
    content: "My turn\nThe noodle place on 5th.\nInput\nnone\nReady: no\nHandoff: none" });
  await go("/rooms");
  await see("Choose a dinner spot");
  await see("The noodle place on 5th.");
  await see("Waiting on Claude");
  await type("Chair note", "Somewhere quiet please");
  await click("Post note");
  await see("You (chair)");
  assert.match(await tool(token, "brain_room_read", { room_id: roomId, actor: "Claude" }), /Somewhere quiet please/);
  await click("Close and save outcome");
  await type("Outcome", "Noodle place on 5th, quiet corner");
  await submit("Save and close");
  await see("The outcome was saved as a memory");
});

test("privacy: pause and resume, export is offered, delete needs the phrase", async () => {
  await go("/privacy");
  await click("Pause memory");
  await see("Memory paused");
  await click("Resume memory");
  await until("resumed", () => !text().includes("Memory paused"));
  assert.ok(button("Export JSON"));
  assert.equal(button("Delete everything")!.disabled, true);
  await type("Confirm delete", "delete my brain");
  assert.equal(button("Delete everything")!.disabled, false);
});

test("the signed-in app switches to Spanish everywhere and remembers it", async () => {
  await go("/privacy");
  await click("ES");
  await see("Privacidad y datos");
  await see("Pausar la memoria");
  assert.equal(document.documentElement.lang, "es");
  assert.equal(localStorage.getItem("lang"), "es");
  for (const label of ["Recuerdos", "Probar memoria", "Sala de reuniones", "Conectar apps", "Cerrar sesión"]) assert.ok(button(label) || text().includes(label), label);
  // The delete phrase follows the language; the server still gets its own.
  assert.equal(button("Eliminar todo")!.disabled, true);
  await type("Confirmar eliminación", "borrar mi cerebro");
  assert.equal(button("Eliminar todo")!.disabled, false);
  await go("/memories");
  await see("4 recuerdos activos");   // the closed meeting added one
  await see("Nuevo recuerdo");
  await go("/rooms");
  await see("Sala de reuniones");
  await see("cerrada");
  await go("/connect-apps");
  await see("Apps conectadas");
  await see("Tienes una herramienta de memoria llamada brain");
  await go("/recall");
  await type("Mensaje", "I need an aisle seat");
  await click("Ver qué despierta");
  await see("despertado por la pista");
  await click("EN");
  await see("Try recall");
  assert.equal(localStorage.getItem("lang"), "en");
});

test("an app asking to connect gets a clear consent screen", async () => {
  const reg = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  await go(`/connect?${q}`);
  await see("Connect Claude?");
  assert.ok(text().includes("claude.ai"));
  await click("Allow read only");
  // The browser would now go back to claude.ai; check a code was issued for a read-only grant.
  const admin = (await import("@supabase/supabase-js")).createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  let codes: unknown[] = [];
  for (let i = 0; i < 50 && !codes.length; i++) {
    codes = (await admin.from("oauth_codes").select("scope").eq("client_id", reg.client_id)).data ?? [];
    if (!codes.length) await act(async () => { await sleep(100); });
  }
  assert.deepEqual(codes, [{ scope: "read" }]);
});
