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
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-consent.js";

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
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION };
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
  // A password box sits beside its Show button, so its label points to it instead of holding it.
  const el = l?.querySelector("input, textarea, select") ?? (l?.htmlFor ? document.getElementById(l.htmlFor) : null);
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
/** Ticks the beta notice's accept box on the screen showing now. */
async function tick() {
  const box = await until("beta accept box", () => document.querySelector('input[type="checkbox"][data-testid="beta-accept"]') as HTMLInputElement | null);
  if (!box.checked) await act(async () => { box.click(); });
  assert.ok(box.checked);
}
/** The panel showing the memory opened from the list, graph or timeline. */
const reader = () => document.querySelector('[data-testid="memory-reader"]');
const readerTitle = () => reader()?.querySelector(".reader-title")?.textContent;
/** Opens a memory from the list (or search results) and waits for it to show beside it. */
async function openMemory(summary: string, list = "memory-list") {
  const row = await until(`row ${summary}`, () => [...document.querySelectorAll(`[data-testid="${list}"] .row`)].find(r => r.textContent?.includes(summary)) as HTMLButtonElement | undefined);
  await act(async () => { row.click(); });
  await until(`reader ${summary}`, () => readerTitle()?.includes(summary));
}
/** Closes the open memory. */
async function closeReader() {
  const b = await until("reader close", () => reader()?.querySelector(".reader-close") as HTMLButtonElement | null);
  await act(async () => { b.click(); });
  await until("reader closed", () => !reader());
}
/** Picks an action from the open memory's "More actions" menu. */
async function fromMenu(label: string) {
  const more = await until("more actions", () => reader()?.querySelector('[aria-label="More actions"]') as HTMLButtonElement | null);
  await act(async () => { more.click(); });
  const item = await until(`menu item ${label}`, () => [...document.querySelectorAll('[data-testid="menu-pop"] [role="menuitem"]')].find(b => b.textContent?.trim() === label) as HTMLButtonElement | undefined);
  await act(async () => { item.click(); });
  await until("menu closed", () => !document.querySelector('[data-testid="menu-pop"]'));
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
  // The beta notice and the minimum age show on the form, and the account
  // can't be made until the notice is accepted.
  assert.match(document.querySelector('[data-testid="beta-signin"]')?.textContent ?? "", /Privacy Policy/);
  assert.equal(document.querySelector('[data-testid="beta-signin"] a[href="/legal/privacy?lang=en"]')?.textContent, "Privacy Policy");
  assert.ok(document.querySelector('[data-testid="beta-signin"] a[href="/legal/terms?lang=en"]'));
  await see("I'm 18 or older, and I agree to the Terms");
  assert.equal((document.querySelector('[data-testid="beta-accept"]') as HTMLInputElement).required, true, "the form can't be sent without the accept");
  for (const id of ["accept-terms", "accept-privacy"]) {
    const box = document.querySelector(`[data-testid="${id}"]`) as HTMLInputElement;
    assert.deepEqual([box.checked, box.required], [false, true], `${id} starts empty and is needed`);
    assert.ok(box.closest("label")!.querySelector('a[href^="/legal/"]'), `${id} has its link`);
    await act(async () => { box.click(); });
  }
  await tick();
  await submit("Create account");
  await see("A 20-second tour");
  assert.equal(window.location.pathname, "/welcome");
  // Onboarding says which account the first memory and app tokens go to.
  assert.equal(document.querySelector('[data-testid="signed-in-email"]')?.textContent, email);
  assert.ok(button("Sign out"));
  for (const card of ["Your memories sleep", "A cue wakes one", "All your apps share it", "You're in charge"]) { await see(card); await click("Next"); }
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

test("the accept ticked at sign-up is recorded with its version, screen and language, and the main screen keeps the notice", async () => {
  const jwt = (await (appSupabase.auth as any).getSession()).data.session.access_token as string;
  const get = async (path: string) => (await nodeFetch(`${h.base}/api${path}`, { headers: { Authorization: `Bearer ${jwt}` } })).json();
  const me = await get("/me");
  assert.equal(me.disclaimer.version, DISCLAIMER_VERSION);
  assert.equal(me.disclaimer.accepted, true);
  const exported = await get("/export");
  // The two boxes from the sign-up form, recorded for this account; nothing of them stays in the browser.
  assert.deepEqual(exported.legal_acceptances.map((r: any) => [r.screen, r.lang, r.age_confirmed, !!r.ip, r.terms_version, r.privacy_version]), [["signup", "en", true, true, TERMS_VERSION, PRIVACY_VERSION]]);
  assert.equal(localStorage.getItem("pending-legal-accept"), null);
  assert.equal(document.querySelector('[data-testid="legal-note"]'), null, "not asked again");
  // What another address ticked in this browser is never this account's, and it goes after a day.
  const legal = await import("../../web/src/legal-accept.tsx" as string);
  legal.rememberSignupLegal("someone-else@example.com", "es");
  await legal.sendSignupLegal((await get("/me")).id, email);
  assert.ok(localStorage.getItem("pending-legal-accept"), "it waits for its own address");
  assert.equal((await get("/export")).legal_acceptances.length, 1);
  await legal.sendSignupLegal("x", "someone-else@example.com", Date.now() + 25 * 3600_000);
  assert.equal(localStorage.getItem("pending-legal-accept"), null);
  const rows = exported.disclaimer_acceptances;
  assert.equal(rows.length, 1);
  assert.deepEqual({ version: rows[0].version, screen: rows[0].screen, lang: rows[0].lang, client_id: rows[0].client_id }, { version: DISCLAIMER_VERSION, screen: "signin", lang: "en", client_id: null });
  assert.ok(rows[0].accepted_at);
  await go("/memories");
  await until("main notice", () => document.querySelector('[data-testid="beta-main"] a[href="/legal/privacy?lang=en"]'));
  assert.equal(document.querySelector('[data-testid="beta-gate"]'), null, "no second ask once accepted");
});

test("memories can be added, searched, edited, archived and restored", async () => {
  await click("New memory");
  await type("Summary", "Prefers aisle seats on long flights");
  await addCue("aisle seat");
  await submit("Save");
  await see("2 active memories");
  await click("List");
  await type("Search memories", "aisle");
  await click("Search");
  await see(/1 match(es)? for “aisle”/);
  await openMemory("Prefers aisle seats on long flights", "search-results");
  // Opening a memory reads it; nothing can change until Edit.
  assert.equal(document.querySelector('[data-testid="memory-reader"] input, [data-testid="memory-reader"] textarea'), null, "the reader has no fields");
  assert.match(reader()!.textContent ?? "", /aisle seat/, "its cues show");
  assert.match(window.location.search, /^\?m=[0-9a-f-]{36}$/, "the address names the open memory");
  await click("Edit");
  await see("Edit memory");
  await type("Summary", "Prefers window seats on long flights");
  await submit("Save");
  await click("Clear");
  await until("reader updated", () => readerTitle() === "Prefers window seats on long flights");
  await openMemory("Prefers window seats on long flights");
  await fromMenu("Archive");
  await see("1 active memory");
  await click(/^Archived\d*$/);
  await see("Prefers window seats");
  await see("Archived: it no longer wakes");
  await click("Restore");
  await click(/^Active\d*$/);
  await see("2 active memories");
  await closeReader();
});

test("memories show as a graph: cue links, a preview, open on click, and a recall lights what wakes", async () => {
  await click("New memory");
  await type("Summary", "Likes the exit row on red-eye trips");
  await addCue("aisle seat");
  await addCue("red-eye");
  await submit("Save");
  await see("3 active memories");
  await click("Sky");
  await until("graph", () => document.querySelector('[data-testid="memory-graph"]'));
  assert.equal(localStorage.getItem("memoriesView"), "graph", "the view is remembered");
  await see("3 memories · 1 cue link");
  const dot = (summary: string) => document.querySelector(`.mgraph-dot[aria-label="${summary}"]`) as HTMLButtonElement;
  assert.equal(document.querySelectorAll(".mgraph-dot").length, 3, "one dot per memory");
  // Link lines start off and the choice is kept on this device.
  const lines = () => document.querySelector('[data-testid="sky-lines"]') as HTMLButtonElement;
  assert.equal(localStorage.getItem("memorySkyLines"), null);
  assert.equal(lines().getAttribute("aria-pressed"), "false", "lines start off");
  assert.equal(lines().textContent, "Lines");
  await act(async () => { lines().click(); });
  assert.equal(lines().getAttribute("aria-pressed"), "true");
  assert.equal(localStorage.getItem("memorySkyLines"), "on");
  await act(async () => { lines().click(); });
  assert.equal(lines().getAttribute("aria-pressed"), "false");
  assert.equal(localStorage.getItem("memorySkyLines"), "off");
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
  // Clicking a dot opens the memory beside the web.
  await act(async () => { dot("Prefers window seats on long flights").click(); });
  await until("reader", () => readerTitle() === "Prefers window seats on long flights");
  assert.ok(document.querySelector('[data-testid="memory-graph"]'), "the web stays");
  await closeReader();
  await click("List");
  await until("list", () => document.querySelector('[data-testid="memory-list"]'));
  assert.equal(localStorage.getItem("memoriesView"), "list");
});

test("try recall shows what a message would wake, and nothing else", async () => {
  await go("/recall");
  await type("Message", "I need an aisle seat to Tokyo");
  await click("Test recall");
  await see("Your message has the cue “aisle seat”.");
  const results = () => document.querySelector('[data-testid="recall-results"]')?.textContent ?? "";
  assert.match(results(), /Prefers window seats/);
  assert.match(results(), /Exact cue/, "an exact cue says so");
  assert.ok(!results().includes("taffy"));
  // The web lights the same memories the list numbers.
  await until("web lit", () => document.querySelectorAll(".mgraph-dot.woken").length === document.querySelectorAll('[data-testid="recall-results"] > li').length);
  // The results stand alone without the web.
  await click("Hide the sky");
  assert.equal(document.querySelector('[data-testid="memory-graph"]'), null);
  assert.match(results(), /Prefers window seats/);
  await click("Show the sky");
  await until("web back", () => document.querySelector('[data-testid="memory-graph"]'));
  await type("Message", "what's the weather like");
  await click("Test recall");
  await see("Nothing woke");
});

let token = "";
test("connections: make a personal token and see it once", async () => {
  await go("/connect-apps");
  await see("Connected apps");
  await type("Token name", "Cursor");
  const access = document.querySelector('select[aria-label="Access"]') as HTMLSelectElement;
  assert.equal(access.value, "read", "a new token is read-only unless write is chosen");
  await setValue(access, "write", "change");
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
  assert.ok(button("Let them close")?.disabled);
  assert.match(document.querySelector(".participant")?.textContent ?? "", /Claude.*ready: no/);
  await type("Chair note", "Somewhere quiet please");
  await click("Post note");
  await see("You (chair)");
  assert.match(await tool(token, "brain_room_read", { room_id: roomId, actor: "Claude" }), /Somewhere quiet please/);
  await click("Close and save outcome");
  await type("Outcome", "Noodle place on 5th, quiet corner");
  await submit("Save and close");
  await see("The outcome was saved as a memory");
  await see("Past meetings");
  assert.equal(document.querySelector("details.past")?.hasAttribute("open"), false);
  await type("Meeting topic", "Synthetic: workshop invite");
  await submit("Open meeting");
  await see("Synthetic: workshop invite");
  assert.match(await tool(token, "brain_wake", { actor: "Claude" }), /Synthetic: workshop invite/);
  window.confirm = () => true;
  await click("Discard");
  await see("Meeting topic");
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
  for (const label of ["Recuerdos", "Probar memoria", "Sala de reuniones", "Conectar apps", "Más"]) assert.ok(button(label) || text().includes(label), label);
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
  await click("Probar");
  await see("Tu mensaje tiene la pista “aisle seat”.");
  await go("/profile");
  await see("Cerrar sesión");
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
  // The page leads with where the app really is; the name is its own claim.
  await see("Connect the app at claude.ai?");
  await see(`It calls itself "Claude", and its address is on Claude's own domain.`);
  assert.equal(document.querySelector('[data-testid="consent-name-warning"]'), null, "the real Claude gets no warning");
  // And which account the app would get.
  assert.equal(document.querySelector('[data-testid="signed-in-email"]')?.textContent, email);
  await see("Not you?");
  // The beta notice is on the consent screen, and allowing needs its accept.
  assert.ok(document.querySelector('[data-testid="beta-consent"] a[href="/legal/terms?lang=en"]'));
  await click("Allow read only");
  await see("Tick the box to accept the beta notice first.");
  await tick();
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

test("an app that also asked for an unsupported return address: the consent screen names where it really goes, and the left-out one gets no buttons", async () => {
  const left = "cursor://anysphere.cursor-mcp/oauth/callback", kept = "http://localhost:8787/callback";
  const reg = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Mixed editor", redirect_uris: [left, kept] }) })).json();
  assert.deepEqual(reg.redirect_uris, [kept]);
  const q = (redirect: string) => new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  await go("/memories"); // leave the earlier consent page, so this one starts fresh
  await go(`/connect?${q(kept)}`);
  await see("Connect the app at localhost:8787?");
  await see(`It calls itself "Mixed editor". Apps pick their own names, so the name isn't checked.`);
  assert.equal(document.querySelector('[data-testid="consent-name-warning"]'), null);
  assert.ok(!text().includes("cursor://"));
  await tick();
  await click("Allow read only");
  const admin = (await import("@supabase/supabase-js")).createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const codes = async () => (await admin.from("oauth_codes").select("redirect_uri, scope").eq("client_id", reg.client_id)).data ?? [];
  for (let i = 0; i < 50 && !(await codes()).length; i++) await act(async () => { await sleep(100); });
  assert.deepEqual(await codes(), [{ redirect_uri: kept, scope: "read" }]);

  // The address that was left out: no buttons to press, and the reason.
  await go("/memories");
  await go(`/connect?${q(left)}`);
  await see("This link can't be used");
  await see("this app asked to be sent back to a kind of address this server doesn't support");
  for (const label of ["Allow read and write", "Allow read only", "Deny"]) assert.equal(button(label), null, label);
  await go("/memories");
});

test("the consent screen hands a long Gemini state back exactly, on deny and on allow", async () => {
  const redirect = "https://gemini.google.com/oauth/test-callback"; // a made-up path on Gemini's host
  const reg = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Gemini", redirect_uris: [redirect] }) })).json();
  // Longer than the old 1,000 limit, with characters that change when encoded.
  let state = ""; while (state.length < 2400) state += "q+r/s=t&u#v%w x'y~z.é漢🙂-_";
  state = state.slice(0, 2399) + "Z";
  // Catch the decision's answer: the page sends the browser to it.
  const answers: string[] = [];
  const pageFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const r = await pageFetch(input, init);
    if (typeof input === "string" && input.startsWith("/api/oauth/decision"))
      answers.push((await r.clone().json()).redirect_to);
    return r;
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  try {
    for (const label of ["Deny", "Allow read only"]) {
      const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect,
        code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state });
      await go("/memories"); // a fresh consent page each time
      await go(`/connect?${q}`);
      await see("Connect the app at gemini.google.com?");
      if (label !== "Deny") await tick();
      const before = answers.length;
      await click(label);
      await until(`${label} answer`, () => answers.length > before);
      const back = new URL(answers.at(-1)!);
      assert.equal(back.origin + back.pathname, redirect);
      assert.equal(back.searchParams.get("state"), state, `${label}: the state comes back exactly`);
      if (label === "Deny") assert.equal(back.searchParams.get("error"), "access_denied");
      else assert.ok(back.searchParams.get("code"));
    }
  } finally {
    globalThis.fetch = pageFetch;
    (window as any).fetch = pageFetch;
  }
});

test("an app that borrows a well-known name gets a visible warning, in English and Spanish", async () => {
  const redirect = "https://claude-helper.example.com/cb";
  const reg = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  await go("/memories"); // leave the earlier consent page, so this one starts fresh
  await go(`/connect?${q}`);
  await see("Connect the app at claude-helper.example.com?");
  await see(`It calls itself "Claude". Apps pick their own names, so the name isn't checked.`);
  await see("Careful: this app uses the name Claude, but claude-helper.example.com is not Claude's address.");
  assert.ok(document.querySelector('[data-testid="consent-name-warning"]'));
  await click("ES");
  await see("¿Conectar la app de claude-helper.example.com?");
  await see("Cuidado: esta app usa el nombre Claude, pero claude-helper.example.com no es una dirección de Claude.");
  await click("EN");
});

test("a Muse on agent.meta.ai with the wrong callback path is told its address doesn't match Muse's callback, in English and Spanish", async () => {
  const redirect = "https://agent.meta.ai/api/other/callback";
  const reg = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Muse", redirect_uris: [redirect] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect,
    code_challenge: pkceChallenge(randomBytes(32).toString("base64url")), code_challenge_method: "S256", state: "abc" });
  await go("/memories"); // leave the earlier consent page, so this one starts fresh
  await go(`/connect?${q}`);
  await see("Connect the app at agent.meta.ai?");
  await see(`It calls itself "Muse". Apps pick their own names, so the name isn't checked.`);
  await see("Careful: this app uses the name Muse, but the address it registered doesn't match Muse's approved callback.");
  const warning = document.querySelector('[data-testid="consent-name-warning"]')?.textContent ?? "";
  assert.ok(!warning.includes("is not Muse's address"), "the host is Muse's; only the callback is wrong");
  await click("ES");
  await see("Cuidado: esta app usa el nombre Muse, pero la dirección que registró no coincide con la dirección de retorno aprobada de Muse.");
  assert.ok(!(document.querySelector('[data-testid="consent-name-warning"]')?.textContent ?? "").includes("no es una dirección de Muse"));
  await click("EN");
});

// ------------------------------------------------- upkeep screens (synthetic data)
function within(testid: string, has: string): HTMLElement | null {
  return ([...document.querySelectorAll(`[data-testid="${testid}"]`)] as HTMLElement[]).find(e => e.textContent?.includes(has)) ?? null;
}
async function clickIn(el: HTMLElement, label: string) {
  const b = await until(`${label} in row`, () => ([...el.querySelectorAll("button")] as HTMLButtonElement[]).find(x => x.textContent?.trim() === label && !x.disabled));
  await act(async () => { b.click(); });
}
/** Picks a waiting memory in Review and returns its panel, where it is approved, edited or rejected. */
async function pickReview(has: string): Promise<HTMLElement> {
  const card = await until(`review card ${has}`, () => within("review-pick", has));
  await act(async () => { (card as HTMLButtonElement).click(); });
  return until(`review panel ${has}`, () => within("review-item", has));
}
async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string, event = "input") {
  await act(async () => {
    const proto = el instanceof window.HTMLSelectElement ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event(event, { bubbles: true }));
  });
}

test("staged review: an app's memories wait until the owner edits, approves or rejects them", async () => {
  await go("/review");
  await see("Review new memories");
  // A new account starts with review off. Turning it on asks for nothing.
  await see("Review is off, so what your AI apps save can wake right away.");
  await click("Turn review on");
  await see("Turn review off");
  await see("Nothing waiting");
  const saved = await tool(token, "brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: prefers oat milk", cues: ["oat milk"] },
    { summary: "Synthetic: runs on Tuesdays", cues: ["running day"] },
  ] });
  assert.match(saved, /staged for review/);
  await go("/memories");
  await go("/review");
  await see("2 memories waiting");
  await click("Bulk actions");
  await click("Select eligible");
  let question = "";
  window.confirm = message => { question = String(message); return false; };
  await click("Reject selected (2)");
  assert.match(question, /Reject 2 selected items/);
  await click("Exit selection");
  const filters = document.querySelectorAll<HTMLSelectElement>(".review-filters select");
  assert.equal(filters.length, 2);
  await setValue(filters[0], "app:claude", "change");
  await setValue(filters[1], "todo", "change");
  await see("No items match these filters.");
  await click("Clear filters");
  await see("2 memories waiting");
  assert.doesNotMatch(await tool(token, "brain_sweep", { message: "oat milk please" }), /oat milk/i);

  const oat = await pickReview("prefers oat milk");
  assert.match(oat.textContent ?? "", /Suggested by\s*Claude/, "which app suggested it");
  assert.match(oat.textContent ?? "", /stays out of recall until you approve it/);
  await clickIn(oat, "Edit");
  await type("Summary", "Synthetic: prefers oat milk in coffee");
  await submit("Save");
  await see("Synthetic: prefers oat milk in coffee");
  await clickIn(await pickReview("oat milk in coffee"), "Approve");
  await see("Approved: Synthetic: prefers oat milk in coffee");
  await until("badge", () => document.querySelector('[data-testid="review-badge"]')?.textContent === "1");
  assert.match(await tool(token, "brain_sweep", { message: "oat milk please" }), /oat milk in coffee/);

  window.confirm = () => true;
  await clickIn(await pickReview("runs on Tuesdays"), "Reject");
  await see("Rejected: Synthetic: runs on Tuesdays");
  await see("Nothing waiting");
  await until("no badge", () => !document.querySelector('[data-testid="review-badge"]'));
  await click("Turn review off");
  await see("Turn review on");
});

test("an app's rule shows as not approved until the owner approves it, in English and Spanish", async () => {
  await tool(token, "brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: answer in bullet points", type: "procedural", cues: ["bullet answers"], salience: 0.9 },
  ] });
  await go("/memories");
  await until("unapproved pill", () => within("rule-unapproved", "Rule not approved"));
  const row = await until("rule row", () => [...document.querySelectorAll('[data-testid="memory-list"] .row')].find(r => r.textContent?.includes("answer in bullet points")) as HTMLButtonElement | undefined);
  await act(async () => { row.click(); });
  await until("reader", () => readerTitle()?.includes("answer in bullet points"));
  await click("Edit");
  await see("Not approved as a standing rule");
  assert.doesNotMatch(await tool(token, "brain_wake", { actor: "Claude" }), /answer in bullet points/);
  await click("Approve as a standing rule");
  await see("Approved by you as a standing rule");
  assert.match(await tool(token, "brain_wake", { actor: "Claude" }), /answer in bullet points/);
  await click("ES");
  await see("Aprobada por ti como regla permanente");
  await click("Dejar de usarla como regla permanente");
  await see("No aprobada como regla permanente");
  await click("EN");
  await click("Cancel");
});

test("brain status: run sleep, read the last sleep and add cues where they're missing", async () => {
  await tool(token, "brain_write", { actor: "Claude", memories: [{ summary: "Synthetic: the kettle is descaled monthly", cues: ["kettle"] }] });
  await go("/status");
  await see("Brain status");
  await see("Hand-picked cues per memory");
  assert.ok(document.querySelector('[data-testid="decay-level"]'));
  await click("Run sleep");
  await see(/Done: \d+ weakened, none archived\./);
  await until("last sleep", () => document.querySelector('[data-testid="last-sleep"]')?.textContent?.includes("by web"));
  await see("Run from here, without merging");

  const row = await until("kettle audit row", () => within("audit-row", "kettle is descaled"));
  const input = row.querySelector('input[aria-label="New cue"]') as HTMLInputElement;
  await setValue(input, "descaling");
  await act(async () => { input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await clickIn(row, "Save cues");
  await see("Added 1 cue.");
  await until("row gone", () => !within("audit-row", "kettle is descaled"));
  assert.match(await tool(token, "brain_sweep", { message: "time for descaling" }), /kettle is descaled/);

  await click("ES");
  await see("Estado del cerebro");
  await see("Dormir ahora");
  await go("/review");
  await see("Revisar recuerdos nuevos");
  await click("EN");
  await see("Review new memories");
});

test("memories: timeline view, strength on the detail, why a memory was archived and restore from the row", async () => {
  await go("/memories");
  await click("Timeline");
  const tl = await until("timeline", () => document.querySelector('[data-testid="memory-timeline"]') as HTMLElement | null);
  await see("Active memories by the day they were made.");
  const select = tl.querySelector("select") as HTMLSelectElement;
  await setValue(select, "1", "change");
  const entry = await until("timeline entry", () => ([...tl.querySelectorAll("button.row")] as HTMLButtonElement[]).find(b => b.textContent?.includes("oat milk in coffee")));
  await act(async () => { entry.click(); });
  await see("About this memory");
  assert.match((await until("strength", () => document.querySelector('[data-testid="memory-strength"]')))!.textContent!, /^Strength \d+%$/);
  await fromMenu("Archive");
  await closeReader();
  await click("List");
  await click(/^Archived\d*$/);
  const reason = await until("archive reason", () => within("archive-reason", "Archived by hand"));
  assert.ok(reason);
  const restore = await until("restore", () => document.querySelector('[aria-label="Restore Synthetic: prefers oat milk in coffee"]') as HTMLButtonElement | null);
  await act(async () => { restore.click(); });
  await see("Nothing archived");
  await click(/^Active\d*$/);
  await see("Synthetic: prefers oat milk in coffee");
});

test("memories: an empty search says why, no match says so, Show it in Memory Sky opens its card, the timeline says what it counts", async () => {
  await go("/memories");
  await click("List");
  await until("list", () => document.querySelector('[data-testid="memory-list"]'));
  // The list is newest first, and each row shows when it was made, not when it last woke.
  const rows = [...document.querySelectorAll('[data-testid="memory-list"] .row .when')] as HTMLElement[];
  assert.ok(rows.length > 1);
  for (const w of rows) assert.match(w.title, /^Made /, "the time on a row is when the memory was made");
  // Search with nothing typed: a note, and the box keeps focus.
  await type("Search memories", "   ");
  await click("Search");
  const note = await until("empty search note", () => document.querySelector('[data-testid="search-empty"]'));
  assert.equal(note.textContent, "Type a word or phrase to search your memories.");
  assert.equal(note.getAttribute("role"), "status");
  assert.equal(document.activeElement, field("Search memories"));
  await type("Search memories", "zzqx synthetic nothing");
  assert.equal(document.querySelector('[data-testid="search-empty"]'), null, "typing clears the note");
  await click("Search");
  await see("No memory matches");
  await click("Clear");
  // Show it in Memory Sky: the Sky opens with that memory's card.
  await openMemory("Prefers window seats on long flights");
  const show = await until("show in sky", () => reader()?.querySelector('[aria-label="Show it in Memory Sky"]') as HTMLButtonElement | null);
  await act(async () => { show.click(); });
  await until("graph", () => document.querySelector('[data-testid="memory-graph"]'));
  const card = await until("pinned card", () => document.querySelector("#mgraph-preview.pinned"));
  assert.match(card.textContent ?? "", /Prefers window seats on long flights/);
  assert.equal(reader(), null, "the detail steps aside for the Sky");
  // The timeline counts what is in its window, and says how many there are in all.
  await click("Timeline");
  const count = await until("timeline count", () => document.querySelector('[data-testid="timeline-count"]'));
  assert.match(count.textContent ?? "", /^\d+ memor(y was|ies were) made in these days\. You have \d+ active memor(y|ies) in all\.$/);
  // A day that isn't a date clears the window: no rows, no count, nothing loading.
  const tl = document.querySelector('[data-testid="memory-timeline"]') as HTMLElement;
  assert.ok(tl.querySelectorAll("button.row").length > 0);
  await setValue(tl.querySelector('input[type="date"]') as HTMLInputElement, "");
  await until("timeline cleared", () => !document.querySelector('[data-testid="timeline-count"]') && tl.querySelectorAll("button.row").length === 0);
  assert.equal(tl.querySelector(".loading"), null, "nothing is left loading");
  await click("List");

  // The detail's menu closes when the window changes size, and when the page scrolls,
  // whatever the scroll comes from; scrolling inside the menu keeps it open.
  await openMemory("Prefers window seats on long flights");
  const more = reader()!.querySelector('[aria-label="More actions"]') as HTMLButtonElement;
  const menu = () => document.querySelector('[data-testid="menu-pop"]');
  await act(async () => { more.click(); });
  await until("menu", menu);
  await act(async () => { window.dispatchEvent(new window.Event("resize")); });
  await until("closed on resize", () => !menu());
  await act(async () => { more.click(); });
  await until("menu", menu);
  await act(async () => { menu()!.dispatchEvent(new window.Event("scroll")); });
  assert.ok(menu(), "a scroll inside the menu keeps it open");
  await act(async () => { window.dispatchEvent(new window.Event("scroll")); });
  await until("closed on a window scroll", () => !menu());
  await closeReader();

  // Show it in Memory Sky on an archived memory opens the Archived sky, with its card.
  await click("New memory");
  await type("Summary", "Synthetic: archived note for the Sky");
  await addCue("synthetic sky");
  await submit("Save");
  await openMemory("Synthetic: archived note for the Sky");
  await fromMenu("Archive");
  await click(/^Archived\d*$/);
  await openMemory("Synthetic: archived note for the Sky");
  await click(/^Active\d*$/);   // the tab no longer matches the open memory
  const showArchived = await until("show in sky", () => reader()?.querySelector('[aria-label="Show it in Memory Sky"]') as HTMLButtonElement | null);
  await act(async () => { showArchived.click(); });
  const pinned = await until("archived card", () => document.querySelector("#mgraph-preview.pinned"));
  assert.match(pinned.textContent ?? "", /Synthetic: archived note for the Sky/);
  assert.equal(button(/^Archived\d*$/)?.getAttribute("aria-pressed"), "true", "the Sky shows the memory's own tab");
  await click("List");
  await click(/^Active\d*$/);
});

test("to-dos: add with a due day, see an app's to-do, mark done, review what apps add, in English and Spanish", async () => {
  await go("/todos");
  await see("One small list for every app you connect.");
  await see("Nothing to do");
  await type("New to-do", "Synthetic: buy fish oil");
  await type("Due date (optional)", "2099-01-31");
  await submit("Add");
  const mine = await until("my to-do", () => within("todo-item", "buy fish oil"));
  assert.match(mine.textContent!, /Due Jan 31, 2099/);
  assert.match(mine.textContent!, /added by web/);
  await until("badge 1", () => document.querySelector('[data-testid="todos-badge"]')?.textContent === "1");

  assert.match(await tool(token, "brain_todo_add", { actor: "Claude", text: "Synthetic: water the fern" }), /^added /);
  await go("/memories");
  await go("/todos");
  const theirs = await until("app's to-do", () => within("todo-item", "water the fern"));
  assert.match(theirs.textContent!, /added by Claude/);
  // Open to-dos list soonest due first; one with no due day comes after.
  const order = [...document.querySelectorAll('[data-testid="todo-item"] .row-title')].map(e => e.textContent);
  assert.deepEqual(order, ["Synthetic: buy fish oil", "Synthetic: water the fern"]);

  await clickIn(within("todo-item", "buy fish oil")!, "Done");
  await until("moved to completed", () => document.querySelector('[data-testid="todo-done"]')?.textContent?.includes("buy fish oil"));
  await see("done by web");
  assert.ok(!within("todo-item", "buy fish oil"), "a done to-do leaves the open list");
  // To-dos never wake as memories.
  assert.match(await tool(token, "brain_sweep", { message: "did I water the fern?" }), /nothing woke/);

  // With review on, what an app adds waits in Review.
  await go("/review");
  await click("Turn review on");
  await see("Turn review off"); // the setting is saved before the app adds anything
  assert.match(await tool(token, "brain_todo_add", { actor: "ChatGPT", text: "Synthetic: book the vet", due: "2099-02-01" }), /staged for review/);
  await go("/todos");
  await go("/review");
  const staged = await until("staged to-do", () => within("review-todo", "book the vet"));
  assert.match(staged.textContent!, /from ChatGPT/);
  await see("To-dos from your apps");
  await until("review badge", () => document.querySelector('[data-testid="review-badge"]')?.textContent === "1");
  await clickIn(staged, "Approve");
  await see("Added to your to-dos: Synthetic: book the vet");
  await until("no review badge", () => !document.querySelector('[data-testid="review-badge"]'));
  await click("Turn review off");
  await see("Turn review on");
  await go("/todos");
  await until("approved is open", () => within("todo-item", "book the vet"));
  await until("badge 2", () => document.querySelector('[data-testid="todos-badge"]')?.textContent === "2");

  await click("ES");
  await see("Una lista pequeña para todas las apps que conectes.");
  await see("Completados hace poco");
  await see("Vence el");
  await clickIn(within("todo-item", "water the fern")!, "Hecho");
  await clickIn(within("todo-item", "book the vet")!, "Hecho");
  await see("Nada pendiente");
  await see("Agrega uno aquí, o pídele a una app conectada que te recuerde algo.");
  await until("no badge", () => !document.querySelector('[data-testid="todos-badge"]'));
  await click("EN");
  await see("Nothing to do");
});

test("projects: open a board, work it, see another app carry on, review what apps send, close it into one memory, in English and Spanish", async () => {
  window.confirm = () => true;
  const check = async (label: string) => {
    const box = await until(`checkbox ${label}`, () => document.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | null);
    await act(async () => { box.click(); });
  };
  await go("/projects");
  await see("A whiteboard for work that spans chats and apps.");
  await see("No active projects");
  await type("Title", "Synthetic: build the bird box");
  await type("Goal", "Synthetic: a bird box on the oak");
  await submit("Open project");
  await until("board", () => document.querySelector('[data-testid="project-board"]'));
  await see("Synthetic: a bird box on the oak");
  await see("opened by web");

  await type("New step", "Synthetic: cut the panels");
  await submit("Add step");
  await until("step 1", () => document.querySelector('[data-testid="project-steps"]')?.textContent?.includes("cut the panels"));
  await type("New step", "Synthetic: nail the panels");
  await submit("Add step");
  await until("step 2", () => document.querySelector('[data-testid="project-steps"]')?.textContent?.includes("nail the panels"));
  await type("New next step", "Synthetic: buy the nails");
  await submit("Set");
  await until("next step", () => document.querySelector('[data-testid="project-next"]')?.textContent === "Synthetic: buy the nails");
  await check("Synthetic: cut the panels: to do. Press to mark it in progress.");
  await check("Synthetic: cut the panels: in progress. Press to mark it done.");
  await until("step done", () => document.querySelector('[data-testid="project-steps"] li.done')?.textContent?.includes("cut the panels"));
  await type("New blocker", "Synthetic: no saw at home");
  await submit("Add blocker");
  await until("blocker", () => document.querySelector('[data-testid="project-blockers"]')?.textContent?.includes("no saw at home"));
  await check("Clear blocker: Synthetic: no saw at home");
  await see("Nothing is blocking this project.");
  await type("New decision", "Synthetic: use cedar");
  await submit("Record");
  await until("decision", () => document.querySelector('[data-testid="project-decisions"]')?.textContent?.includes("use cedar"));
  await type("Note for the log", "Synthetic: the oak is by the gate");
  await submit("Add note");
  await until("note in log", () => document.querySelector('[data-testid="project-log"]')?.textContent?.includes("note: Synthetic: the oak is by the gate"));
  await until("projects badge", () => document.querySelector('[data-testid="projects-badge"]')?.textContent === "1");

  // Another app reads the same board and carries on.
  const id = window.location.pathname.split("/")[2];
  assert.match(await tool(token, "brain_project_read", { id, actor: "ChatGPT" }), /next step: Synthetic: buy the nails/);
  assert.match(await tool(token, "brain_project_update", { id, actor: "ChatGPT", change: "step_done", step: 2 }), /^updated /);
  await go("/projects");
  await until("list row", () => within("project-active", "Next: Synthetic: buy the nails"));
  await see("2 of 2 steps done");
  await go(`/projects/${id}`);
  await until("app's change in log", () => document.querySelector('[data-testid="project-log"]')?.textContent?.includes("ChatGPT"));

  // With review on, what an app opens or changes waits in Review.
  await go("/review");
  await click("Turn review on");
  await see("Turn review off");
  assert.match(await tool(token, "brain_project_open", { actor: "Claude", title: "Synthetic: plant the herbs", goal: "Synthetic: a herb box" }), /staged for review/);
  assert.match(await tool(token, "brain_project_update", { id, actor: "Claude", change: "note", text: "Synthetic: hang it facing east" }), /staged for review/);
  assert.match(await tool(token, "brain_project_close", { id, actor: "Claude", outcome: "Synthetic: x", cues: ["x"] }), /apps can't close projects/);
  await go("/projects");
  await go("/review");
  await see("Projects from your apps");
  await see("Board changes from your apps");
  await until("review badge", () => document.querySelector('[data-testid="review-badge"]')?.textContent === "2");
  await clickIn((await until("staged project", () => within("review-project", "plant the herbs")))!, "Approve");
  await see("Added to your projects: Synthetic: plant the herbs");
  const change = await until("staged change", () => within("review-change", "hang it facing east"));
  assert.match(change.textContent!, /on Synthetic: build the bird box/);
  await clickIn(change, "Approve");
  await see("Applied: note: Synthetic: hang it facing east");
  await until("no review badge", () => !document.querySelector('[data-testid="review-badge"]'));
  await click("Turn review off");
  await see("Turn review on");
  await until("projects badge 2", () => document.querySelector('[data-testid="projects-badge"]')?.textContent === "2");

  // The owner closes the board: one summary memory, the board cleared.
  await go(`/projects/${id}`);
  await until("approved note", () => document.querySelector('[data-testid="project-log"]')?.textContent?.includes("hang it facing east"));
  await type("Outcome", "Synthetic: the bird box is up on the oak");
  await addCue("bird box build");
  await submit("Close project");
  await until("closed board", () => document.querySelector('[data-testid="project-closed-board"]'));
  await see("Outcome saved as a memory");
  assert.ok(!document.querySelector('[data-testid="project-steps"]'), "the board is cleared");
  assert.match(await tool(token, "brain_sweep", { message: "how did the bird box build go?" }), /the bird box is up on the oak/);
  await until("projects badge 1", () => document.querySelector('[data-testid="projects-badge"]')?.textContent === "1");

  await go("/projects");
  await see("Recently closed");
  await click("ES");
  await see("Un pizarrón para el trabajo que pasa por varios chats y apps.");
  await see("Cerrados hace poco");
  await see("Resultado guardado como recuerdo");
  await see("Sin siguiente paso");
  await click("EN");
  await see("No next step set");
});

test("projects: approving an app's change to a step that is there already says that nothing changed, in Review and in the log, in English and Spanish", async () => {
  window.confirm = () => true;
  const id = (await tool(token, "brain_project_open", { actor: "Claude", title: "Synthetic: fix the fence", goal: "Synthetic: a straight fence" })).match(/\[([0-9a-f-]{36})\]/)![1];
  const send = (change: string, step?: number, text?: string) => tool(token, "brain_project_update", { id, actor: "Claude", change, ...(step ? { step } : {}), ...(text ? { text } : {}) });
  for (const [i, kind] of [null, "step_in_progress", "step_done"].entries()) {
    assert.match(await send("add_step", undefined, `Synthetic: post ${i + 1}`), /^updated /);
    if (kind) assert.match(await send(kind, i + 1), /^updated /);
  }
  await go("/review");
  await click("Turn review on");
  await see("Turn review off");
  const entries = () => [...document.querySelectorAll('[data-testid="project-log"] li')].map(l => l.textContent ?? "");
  // Each step is asked to move and then to stay, and only the second is approved.
  for (const [n, away, stay, asks, en, es] of [
    [1, "step_done", "reopen_step", "put step 1 back to to do", "asked to put step 1 back to to do; it was already to do", "pidió volver a dejar el paso 1 por hacer; ya estaba por hacer"],
    [2, "step_done", "step_in_progress", "marked step 2 in progress", "asked to mark step 2 in progress; it was already in progress", "pidió marcar el paso 2 en curso; ya estaba en curso"],
    [3, "step_in_progress", "step_done", "marked step 3 done", "asked to mark step 3 done; it was already done", "pidió marcar el paso 3 como hecho; ya estaba hecho"],
  ] as const) {
    for (const kind of [away, stay]) assert.match(await send(kind, n), /^staged for review/);
    await go("/projects");
    await go("/review");
    await clickIn((await until(asks, () => within("review-change", asks)))!, "Approve");
    await see(`Nothing on the board changed: ${en}`);
    await go(`/projects/${id}`);
    await until(en, () => entries()[0]?.endsWith(en) && !entries()[0].includes("note:"));
    await click("ES");
    await until(es, () => entries()[0]?.endsWith(es) && !entries()[0].includes("nota:"));
    await click("EN");
  }
  // The ones they took back are refused, and turned down.
  await go("/review");
  for (const asks of ["marked step 1 done", "marked step 2 done", "marked step 3 in progress"]) {
    const item = (await until(asks, () => within("review-change", asks)))!;
    await clickIn(item, "Approve");
    await see("was changed again after this was sent");
    await clickIn(item, "Reject");
    await until("turned down", () => !within("review-change", asks));
  }
  await click("Turn review off");
  await see("Turn review on");
  assert.match(await tool(token, "brain_project_close", { id, actor: "Claude", outcome: "Synthetic: the fence stands", cues: ["synthetic fence"] }), /^closed /);
});

test("links: link two memories from the detail, open the other, see the link on the graph, review an app's link, remove one, in English and Spanish", async () => {
  window.confirm = () => true;
  const wrote = await tool(token, "brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: the gutter overflowed", cues: ["gutter overflow"] },
    { summary: "Synthetic: the porch ceiling stained", cues: ["porch stain"] },
  ] });
  const [gutter, porch] = [...wrote.matchAll(/\[([0-9a-f-]{36})\]/g)].map(m => m[1]);
  assert.ok(gutter && porch, wrote);
  const links = () => document.querySelector('[data-testid="memory-links"]')?.textContent ?? "";
  const openRow = async (summary: string) => {
    const row = await until(`row ${summary}`, () => [...document.querySelectorAll('[data-testid="memory-list"] .row')].find(r => r.textContent?.includes(summary)) as HTMLButtonElement | undefined);
    await act(async () => { row.click(); });
    await until("links section", () => document.querySelector('[data-testid="memory-links"]'));
  };

  // The owner links them from the gutter memory's detail.
  await go("/memories");
  await click("List");
  await openRow("the gutter overflowed");
  await until("no links", () => links().includes("No links yet."));
  await click("Add a link");
  await type("Other memory", "porch");
  await click("Find");
  const pick = await until("search result", () => [...document.querySelectorAll('[data-testid="link-add"] .row')].find(r => r.textContent?.includes("the porch ceiling stained")) as HTMLButtonElement | undefined);
  await act(async () => { pick.click(); });
  await see("Linking to: Synthetic: the porch ceiling stained");
  const kind = field("Kind of link") as unknown as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(kind, "caused");
    kind.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await type("Note (optional)", "Synthetic: water ran under the eaves");
  await click("Add link");
  await see("Link added.");
  await until("link listed", () => links().includes("This caused") && links().includes("Synthetic: water ran under the eaves · added by web"));

  // Clicking the link opens the other memory, where it reads the other way.
  const other = await until("link button", () => document.querySelector('[aria-label="Open the linked memory: Synthetic: the porch ceiling stained"]') as HTMLButtonElement | null);
  await act(async () => { other.click(); });
  await until("other memory", () => readerTitle() === "Synthetic: the porch ceiling stained");
  await until("reads the other way", () => links().includes("Caused this") && links().includes("Synthetic: the gutter overflowed"));
  // The small web beside it shows the link too.
  assert.match(document.querySelector('[data-testid="mini-web"]')?.textContent ?? "", /linked/);
  await closeReader();

  // The graph draws it with no shared cue, and the preview names it.
  await click("Sky");
  await until("graph", () => document.querySelector('[data-testid="memory-graph"]'));
  await see(/cue links? · 1 link/);
  await see("contradicts");
  const dot = await until("dot", () => document.querySelector('.mgraph-dot[aria-label="Synthetic: the gutter overflowed"]') as HTMLButtonElement | null);
  await act(async () => { dot.focus(); });
  const preview = await until("preview", () => document.querySelector('[data-testid="graph-links"]'));
  assert.match(preview.textContent ?? "", /Links:This caused Synthetic: the porch ceiling stained/);
  await click("List");

  // With review on, a link an app adds waits in Review.
  await go("/review");
  await click("Turn review on");
  await see("Turn review off");
  assert.match(await tool(token, "brain_link_add", { actor: "Claude", from: porch, to: gutter, type: "contradicts", note: "Synthetic: maybe it was the roof" }), /^staged for review/);
  await go("/memories");
  await go("/review");
  await see("Links from your apps");
  await until("review badge", () => document.querySelector('[data-testid="review-badge"]')?.textContent === "1");
  const staged = await until("staged link", () => within("review-link", "maybe it was the roof"));
  assert.match(staged!.textContent!, /Contradicts/);
  assert.match(staged!.textContent!, /from Claude/);
  await clickIn(staged!, "Approve");
  await see("Link approved.");
  await until("no review badge", () => !document.querySelector('[data-testid="review-badge"]'));
  await click("Turn review off");
  await see("Turn review on");

  // Both links show on the detail; removing one leaves the other.
  await go("/memories");
  await openRow("the gutter overflowed");
  await until("two links", () => document.querySelectorAll('[data-testid="memory-link"]').length === 2);
  assert.match(links(), /Contradicts/);
  const contra = [...document.querySelectorAll('[data-testid="memory-link"]')].find(l => l.textContent?.includes("Contradicts")) as HTMLElement;
  await clickIn(contra, "Remove");
  await until("one link", () => document.querySelectorAll('[data-testid="memory-link"]').length === 1);
  assert.match(await tool(token, "brain_link_list", { id: gutter }), /this caused \[.*\] "Synthetic: the porch ceiling stained"/);

  // The same screens in Spanish.
  await click("ES");
  await until("Spanish links", () => links().includes("Recuerdos enlazados") && links().includes("Esto causó") && links().includes("añadido por web"));
  await closeReader();
  await go("/review");
  await see("Revisar");
  await click("EN");
  await see("Turn review on");
  // Let the page's last requests land before the browser is torn down.
  await act(async () => { await sleep(500); });
});

test("dreams: run a pass from Review, open a dreamt memory, approve one and reject one, in English and Spanish", async () => {
  window.confirm = () => true;
  const wrote = await tool(token, "brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: canoe paddles hang on garage wall hooks", cues: ["zelvorin"] },
    { summary: "Synthetic: canoe paddles hang on garage wall hooks now", cues: ["quathrel"] },
    { summary: "Synthetic: sourdough starter fed with rye flour nightly", cues: ["morbrix"] },
    { summary: "Synthetic: sourdough starter fed with rye flour nightly too", cues: ["plindorf"] },
  ] });
  assert.equal([...wrote.matchAll(/\[([0-9a-f-]{36})\]/g)].length, 4, wrote);
  const dreamCard = (s: string) => within("review-dream", s);

  await go("/review");
  await see("Dreams");
  await click("Dream now");
  await until("notice", () => /Dreamt \d+ new suggestions?\. They wait below\./.test(document.querySelector('[data-testid="dream-notice"]')?.textContent ?? ""));
  const canoe = await until("canoe dream", () => dreamCard("canoe paddles hang on garage wall hooks now"));
  assert.match(canoe!.textContent!, /guess/);
  assert.match(canoe!.textContent!, /\d+% similar/);
  assert.match(canoe!.textContent!, /Approve to link them as related\./);
  assert.match(canoe!.textContent!, /dreamt by web/);
  await until("review badge", () => Number(document.querySelector('[data-testid="review-badge"]')?.textContent ?? 0) >= 2);

  // Select eligible must include duplicate guesses, even though duplicate
  // memory writes still need individual review.
  await click("Bulk actions");
  const guesses = document.querySelectorAll('[data-testid="review-dream"]');
  assert.ok(guesses.length >= 2);
  assert.ok([...guesses].some(card => card.textContent?.includes("Possibly the same thing?")));
  assert.ok([...guesses].every(card => !card.textContent?.includes("Review individually")));
  await click("Select eligible");
  assert.equal(document.querySelectorAll('[data-testid="review-dream"] input:checked').length, guesses.length);
  await see("Dream guesses only link memories.");
  await click("ES");
  await see("Los sueños solo enlazan recuerdos.");
  await click("EN");
  await click("Exit selection");

  // A dreamt memory opens in Memories.
  const open = await until("open button", () => canoe!.querySelector('[aria-label="Open memory: Synthetic: canoe paddles hang on garage wall hooks now"]') as HTMLButtonElement | null);
  await act(async () => { open.click(); });
  await until("memory opened", () => readerTitle() === "Synthetic: canoe paddles hang on garage wall hooks now");
  await closeReader();

  await go("/review");
  const canoe2 = await until("canoe dream again", () => dreamCard("canoe paddles hang on garage wall hooks now"));
  await clickIn(canoe2!, "Approve");
  await see("Linked as related. You'll see the link on both memories.");
  const [first] = [...wrote.matchAll(/\[([0-9a-f-]{36})\]/g)].map(m => m[1]);
  assert.match(await tool(token, "brain_link_list", { id: first }), /related: this is related to \[.*\] "Synthetic: canoe paddles hang on garage wall hooks now"; note: suggested by a dream/);

  // The same section in Spanish, then a rejection.
  await click("ES");
  await see("Sueños");
  await see("Soñar ahora");
  const bread = await until("bread dream", () => dreamCard("sourdough starter fed with rye flour nightly too"));
  assert.match(bread!.textContent!, /suposición/);
  assert.match(bread!.textContent!, /Aprueba para enlazarlos como relacionados\./);
  await clickIn(bread!, "Rechazar");
  await see("Sueño rechazado. Este par no se volverá a sugerir.");
  await until("bread gone", () => !dreamCard("sourdough starter fed with rye flour nightly too"));
  await click("EN");
  await see("Dream now");
  await see("Turn review on");
  // Let the page's last requests land before the browser is torn down.
  await act(async () => { await sleep(1500); });
});

test("the owner writing what an app already saved waits in Review beside it, and replaces it only when they say so", async () => {
  // Review is off here, so the app's memory goes straight in, unapproved.
  assert.match(await tool(token, "brain_write", { actor: "ChatGPT", memories: [
    { summary: "Synthetic: likes the window seat", body: "Synthetic: unseen app detail", type: "procedural", salience: 0.9, cues: ["window seat"] },
  ] }), /^saved/);
  await go("/memories");
  await click("New memory");
  await type("Summary", "Synthetic: likes the window seat");
  await addCue("seat choice");
  await submit("Save");
  await see("Yours waits in Review beside it");
  await go("/review");
  const item = await pickReview("likes the window seat");
  const dup = await until("duplicate shown", () => item.querySelector('[data-testid="review-duplicate"]'));
  assert.match(dup.textContent ?? "", /Synthetic: unseen app detail/);
  assert.match(dup.textContent ?? "", /saved by ChatGPT .*importance 90%/);
  assert.equal(([...item.querySelectorAll("button")] as HTMLButtonElement[]).some(b => b.textContent?.trim() === "Approve"), false, "no plain approve that would fold it in");
  await clickIn(item, "Replace it with this one");
  await see("Replaced the app's memory with yours: Synthetic: likes the window seat");
  await see("Nothing waiting");
  assert.doesNotMatch(await tool(token, "brain_wake", { actor: "Claude" }), /unseen app detail|likes the window seat/);
  await act(async () => { await sleep(1500); });
});
