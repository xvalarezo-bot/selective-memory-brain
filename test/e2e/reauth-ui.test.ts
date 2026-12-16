// The web app's password prompt for steps that need a recent sign-in (full
// export here), driven in a simulated browser (happy-dom) against the real
// server and local Supabase. The server here takes a sign-in as recent for 3
// seconds only, so the app's own sign-in goes stale and the prompt shows.
// Accounts and passwords are made up for the test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, act } from "react";
import { acceptDisclaimer, admin, startServer, type Harness } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const nodeFetch = globalThis.fetch;
const STALE_AFTER_MS = 3000;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
/** Every /api/export request the app sent: whether it carried X-Reauth, and the answer's status and code. */
let exports: { reauth: boolean; status: number; code: string | null }[] = [];
/** Files the app offered to save. */
const downloads: string[] = [];
/** The last fresh sign-in the app sent in X-Reauth. */
let lastReauth = "";
/** Set while a test waits for the password prompt's own sign-in (its password grant). */
let onFreshSignIn: (() => void) | null = null;

before(async () => {
  h = await startServer({ reauthWindowMs: STALE_AFTER_MS });
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input;
    const res = await nodeFetch(url, init);
    if (onFreshSignIn && String(url).includes("/auth/v1/token?grant_type=password")) { const f = onFreshSignIn; onFreshSignIn = null; f(); }
    if (typeof input === "string" && input.startsWith("/api/export")) {
      const headers = new Headers(init?.headers ?? {});
      const body = await res.clone().json().catch(() => ({}));
      if (headers.has("X-Reauth")) lastReauth = headers.get("X-Reauth")!;
      exports.push({ reauth: headers.has("X-Reauth"), status: res.status, code: body?.code ?? null });
    }
    return res;
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (window as any).URL.createObjectURL = () => "blob:synthetic";
  (window as any).URL.revokeObjectURL = () => {};
  // A browser saves a download link's file and stays on the page; happy-dom would navigate to it instead.
  const click = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    if (this.hasAttribute("download")) { downloads.push(this.getAttribute("download")!); return; }
    click.call(this);
  };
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
  appSupabase.auth.broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
  await h.stop();
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n---\n${document.body.textContent?.slice(0, 1500)}`);
    await act(async () => { await sleep(50); });
  }
}
const text = () => document.body.textContent ?? "";
const prompt = () => document.querySelector('[data-testid="reauth"]');
function button(label: string): HTMLButtonElement | null {
  return [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label) as HTMLButtonElement ?? null;
}
async function click(label: string) {
  const b = await until(`button ${label}`, () => { const x = button(label); return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
async function setValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function go(path: string) {
  await act(async () => { window.history.pushState({}, "", path); window.dispatchEvent(new window.PopStateEvent("popstate")); });
}

/** A made-up account with a password, the notice accepted and onboarding done. */
async function account() {
  const email = `reauth-ui-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`create user: ${error?.message}`);
  await acceptDisclaimer(data.user.id);
  const { error: sErr } = await admin().from("brain_settings").upsert({ owner_id: data.user.id, onboarded: true, review_writes: false });
  if (sErr) throw new Error(`settings: ${sErr.message}`);
  return { id: data.user.id, email, password };
}

/** Signs the app in as `a` (as the sign-in form would) and waits for the main screen. */
async function signInApp(a: { email: string; password: string }) {
  await act(async () => {
    const { error } = await appSupabase.auth.signInWithPassword({ email: a.email, password: a.password });
    if (error) throw error;
  });
  await go("/memories");
  await until(`signed in as ${a.email}`, () => text().includes(a.email) && text().includes("Memories"));
}

/** Opens Privacy with the app's own sign-in gone stale and asks for a full export. */
async function askForExportStale() {
  await act(async () => { await sleep(STALE_AFTER_MS + 1000); });
  await go("/privacy");
  exports = [];
  await click("Export JSON");
  await until("password prompt", () => prompt());
  assert.deepEqual(exports, [{ reauth: false, status: 403, code: "reauth_required" }], "the stale sign-in alone was refused");
}

test("the password prompt's fresh sign-in is still alive when the export is sent, and ended afterwards", async () => {
  const a = await account();
  await signInApp(a);
  await askForExportStale();
  const box = prompt()!.querySelector('[data-testid="reauth-password"]') as HTMLInputElement;
  await setValue(box, a.password);
  await click("Confirm");
  await until("prompt closed", () => !prompt());
  assert.deepEqual(exports.slice(1), [{ reauth: true, status: 200, code: null }], "the export with the fresh sign-in went through");
  assert.ok(!text().includes("That password isn't right."));
  assert.match(downloads.at(-1) ?? "", /^brain-export-.*\.json$/, "the export was offered as a file");
  // The fresh sign-in was ended once the export had its answer: sent again now, the server refuses it.
  const { data } = await appSupabase.auth.getSession();
  const again = async () => (await nodeFetch(`${h.base}/api/export`, { headers: {
    Authorization: `Bearer ${data.session.access_token}`, "X-Reauth": lastReauth } })).status;
  let status = 0;
  for (let i = 0; i < 40 && (status = await again()) === 200; i++) await act(async () => { await sleep(100); });
  assert.equal(status, 403, "the extra sign-in made for the export was ended afterwards");
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});

test("a waiting export is dropped, never sent, when another account signs in on this page", async () => {
  const a = await account();
  const b = await account();
  await signInApp(a);
  await askForExportStale();
  await setValue(prompt()!.querySelector('[data-testid="reauth-password"]') as HTMLInputElement, a.password);
  // Another account signs in on this page before the password is confirmed.
  await signInApp(b);
  await until("prompt dropped", () => !prompt());
  await act(async () => { await sleep(500); });
  assert.deepEqual(exports.slice(1), [], "nothing more was sent, for either account");
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});

test("a waiting export is dropped when the same account starts a new sign-in session on this page", async () => {
  const a = await account();
  await signInApp(a);
  await askForExportStale();
  await setValue(prompt()!.querySelector('[data-testid="reauth-password"]') as HTMLInputElement, a.password);
  // Same account, new sign-in session, with no signed-out moment in between: the screen stays.
  await act(async () => {
    const { error } = await appSupabase.auth.signInWithPassword({ email: a.email, password: a.password });
    if (error) throw error;
  });
  await until("prompt dropped", () => !prompt());
  const confirm = button("Confirm");
  if (confirm) await act(async () => { confirm.click(); });
  await act(async () => { await sleep(500); });
  assert.deepEqual(exports.slice(1), [], "the export started on the old sign-in session was never sent on the new one");
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});

test("a waiting export is dropped when this account signs out, or when the screen that asked goes away", async () => {
  const a = await account();
  await signInApp(a);
  await askForExportStale();
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
  await until("prompt dropped on sign-out", () => !prompt());

  await signInApp(a);
  await askForExportStale();
  await setValue(prompt()!.querySelector('[data-testid="reauth-password"]') as HTMLInputElement, a.password);
  await go("/memories");   // Privacy unmounts with the prompt still open
  await until("left privacy", () => !prompt());
  await go("/privacy");
  await act(async () => { await sleep(500); });
  assert.equal(prompt(), null, "the prompt doesn't come back on its own");
  assert.deepEqual(exports.slice(1), [], "the dropped export was never sent");
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});

/** The stored sign-in of `a`, as the app's auth client would keep it, made apart from the app. */
async function storedSession(a: { email: string; password: string }): Promise<string> {
  const { createClient } = await import("@supabase/supabase-js");
  const items = new Map<string, string>();
  const c = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: {
    persistSession: true, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "synthetic-other",
    storage: { getItem: k => items.get(k) ?? null, setItem: (k, v) => { items.set(k, v); }, removeItem: k => { items.delete(k); } },
  } });
  const { error } = await c.auth.signInWithPassword(a);
  (c.auth as any).broadcastChannel?.close();
  if (error) throw error;
  return items.get("synthetic-other")!;
}

/** After the password prompt's own sign-in, the app's reads of its stored sign-in go
 *  through `plan`, one entry per read: "pass" reads it as it is, "pause" holds that
 *  read until release(), and any other string, or null, is read in its place.
 *  With `now`, the plan starts at once instead. */
function trapReads(plan: (string | null)[], opts: { now?: boolean } = {}) {
  const auth = appSupabase.auth;
  const real = auth.storage;
  let release!: () => void;
  const released = new Promise<void>(r => { release = r; });
  let paused!: () => void;
  const pausedNow = new Promise<void>(r => { paused = r; });
  let armed = false;
  let n = 0;
  auth.storage = {
    getItem: (k: string) => {
      if (!armed || k !== auth.storageKey || n >= plan.length) return real.getItem(k);
      const step = plan[n++];
      if (step === "pass") return real.getItem(k);
      if (step === "pause") { paused(); return released.then(() => real.getItem(k)); }
      return step;   // a stored sign-in read in its place, or null for none
    },
    setItem: (k: string, v: string) => real.setItem(k, v),
    removeItem: (k: string) => real.removeItem(k),
  };
  if (opts.now) armed = true; else onFreshSignIn = () => { armed = true; };
  return { pausedNow, release, done: () => { auth.storage = real; onFreshSignIn = null; } };
}

test("a waiting export is never sent when the screen goes away while the sign-in is checked, before or inside the request", async () => {
  // Read 1 is the prompt's own check after the password; read 2 is the one the request makes as it goes out.
  for (const plan of [["pause"], ["pass", "pause"]]) {
    const a = await account();
    await signInApp(a);
    await askForExportStale();
    await setValue(prompt()!.querySelector('[data-testid="reauth-password"]') as HTMLInputElement, a.password);
    const trap = trapReads(plan);
    try {
      await click("Confirm");
      await trap.pausedNow;
      await go("/memories");   // Privacy unmounts while the sign-in is being read
      await until("left privacy", () => !prompt());
      trap.release();
      await act(async () => { await sleep(500); });
      assert.deepEqual(exports.slice(1), [], `nothing was sent once the screen had gone (paused read ${plan.length})`);
    } finally { trap.release(); trap.done(); }
    await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
  }
});

test("a waiting export is never sent on another account that this page switched to as the request went out", async () => {
  const a = await account();
  const b = await account();
  const other = await storedSession(b);
  await signInApp(a);
  await askForExportStale();
  await setValue(prompt()!.querySelector('[data-testid="reauth-password"]') as HTMLInputElement, a.password);
  // The prompt's own check still reads account a; the request, as it goes out, finds account b.
  const trap = trapReads(["pass", other]);
  try {
    await click("Confirm");
    await until("prompt dropped", () => !prompt());
    await act(async () => { await sleep(500); });
    assert.deepEqual(exports.slice(1), [], "the export bound to account a was not sent with account b's sign-in");
  } finally { trap.done(); }
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});

/** `stored`, a stored sign-in, with its access token's session_id claim taken out (as a token that names no sign-in session). */
function withoutSessionId(stored: string): string {
  const session = JSON.parse(stored);
  const [head, payload] = session.access_token.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  delete claims.session_id;
  session.access_token = `${head}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.synthetic`;
  return JSON.stringify(session);
}

/** Opens Privacy with a fresh page state and no request yet. */
async function openPrivacy() {
  await go("/privacy");
  await until("privacy", () => button("Export JSON"));
  exports = [];
}

test("a protected step sends nothing at all when no sign-in can be read", async () => {
  const a = await account();
  await signInApp(a);
  await openPrivacy();
  // The page reads no sign-in when the export starts; a later read would find account a again.
  const trap = trapReads([null], { now: true });
  try {
    await click("Export JSON");
    await act(async () => { await sleep(1500); });
    assert.deepEqual(exports, [], "nothing was sent, not even a first try");
    await until("the export says the sign-in ended", () => text().includes("Your sign-in ended."));
    assert.equal(prompt(), null, "no password prompt either");
  } finally { trap.done(); }
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});

test("a protected step sends nothing when the sign-in names no session, even if another account signs in right after", async () => {
  const a = await account();
  const b = await account();
  const bStored = await storedSession(b);
  await signInApp(a);
  await openPrivacy();
  const aNoSession = withoutSessionId(appSupabase.auth.storage.getItem(appSupabase.auth.storageKey));
  // The export starts on account a with no session id; as the request would go out, account b is signed in.
  const trap = trapReads([aNoSession, bStored], { now: true });
  try {
    await click("Export JSON");
    await act(async () => { await sleep(1500); });
    assert.deepEqual(exports, [], "nothing was sent, for either account");
    await until("the export was refused on the page", () => text().includes("The server didn't accept your sign-in just now."));
    assert.equal(prompt(), null);
  } finally { trap.done(); }
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
});
