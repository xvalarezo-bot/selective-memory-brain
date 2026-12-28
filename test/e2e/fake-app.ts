// A browser page running the web app against a made-up backend: every /api
// request and every auth request is answered here, in the test, so the app's
// error paths can be driven without a server, a database or an auth server.
// The account, its email and everything it holds are made up.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, act } from "react";

export const SUPABASE = "http://fakeauth.test";
export const STORAGE_KEY = `sb-${new URL(SUPABASE).hostname.split(".")[0]}-auth-token`;
export const USER_ID = "00000000-0000-4000-8000-00000000000a";
export const EMAIL = "pat.example@example.com";
export const MCP_URL = "https://brain.example.test/mcp";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const OTHER_USER_ID = "00000000-0000-4000-8000-00000000000b";
export const OTHER_EMAIL = "sam.example@example.com";
/** A stored sign-in. `n` tells tokens apart; `sid` is the sign-in session (kept across refreshes);
 *  `other` makes it a second, made-up account. */
export function fakeSession(opts: { expired?: boolean; n?: number; sid?: string | null; other?: boolean } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const exp = opts.expired ? now - 3600 : now + 3600;
  const id = opts.other ? OTHER_USER_ID : USER_ID;
  const user = { id, aud: "authenticated", role: "authenticated", email: opts.other ? OTHER_EMAIL : EMAIL, app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
  const sid = opts.sid === null ? undefined : opts.sid ?? (opts.other ? "sid-other" : "sid-1");
  return {
    access_token: `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: id, exp, role: "authenticated", session_id: sid, n: opts.n ?? 0 })}.c2ln`,
    refresh_token: `refresh-${opts.other ? "other-" : ""}${opts.n ?? 0}`, token_type: "bearer", expires_in: 3600, expires_at: exp, user,
  };
}
/** The account a request was sent as, read from its Authorization header. */
export function whoSent(auth: string | null): { sub: string; session_id?: string; n: number } | null {
  const token = auth?.replace(/^Bearer /, "");
  if (!token) return null;
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
}

export function fakeMe(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: USER_ID, email: EMAIL, mcp_url: MCP_URL, embeddings: "ready",
    settings: { paused: false, onboarded: true, review_writes: false },
    memory_count: 3, memory_limit: null, staged_count: 0, todo_open_count: 0, todo_staged_count: 0,
    project_active_count: 0, project_staged_count: 0, link_staged_count: 0, dream_pending_count: 0,
    sharing: false, disclaimer: { version: "test", accepted: true, accepted_at: "2026-01-01T00:00:00Z" },
    ...over,
  };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A request that never answers until it is called off. */
export function hang(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

export type Handler = (path: string, init: RequestInit & { method: string }) => Response | undefined | Promise<Response | undefined>;

export interface FakeApp {
  /** Answers /api requests (path without /api); undefined falls back to the defaults. */
  api: Handler;
  /** Answers POST /auth/v1/token (refresh). */
  refresh: () => Response | Promise<Response>;
  /** Answers POST /auth/v1/logout; every request is also kept in logoutCalls. */
  logout: (auth: string | null, scope: string | null) => Response | Promise<Response>;
  logoutCalls: { auth: string | null; scope: string | null }[];
  calls: { path: string; method: string; auth: string | null }[];
  refreshCalls: number;
  root: { render(n: unknown): void; unmount(): void };
  appModule: any;
  apiModule: any;
}

const nodeFetch = globalThis.fetch;
export const fake: FakeApp = {
  api: () => undefined, refresh: () => json(fakeSession({ n: 1 })), calls: [], refreshCalls: 0,
  logout: () => new Response(null, { status: 204 }), logoutCalls: [],
  root: null as any, appModule: null, apiModule: null,
};

/** Default answers: a signed-in, onboarded account with nothing in it. */
function defaults(path: string): Response {
  const p = path.split("?")[0];
  if (p === "/me") return json(fakeMe());
  if (p === "/profile") return json({ username: "pat_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: false });
  if (p === "/memories") return json({ memories: [], total: 0 });
  if (p === "/tokens") return json({ personal: [], apps: [] });
  if (p === "/todos") return json({ open: [], display_order: [], open_total: 0, open_more: false, done: [], done_more: false, staged: 0 });
  return json({ error: "not in this test" }, 404);
}

export async function startApp(opts: { url: string; session?: object | null; before?: () => void; openaiConsentVersion?: string }) {
  GlobalRegistrator.register({ url: opts.url, settings: { navigation: { disableMainFrameNavigation: true } } });
  if (opts.session) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(opts.session));
  opts.before?.();
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (url.startsWith("/api/")) {
      const path = url.slice(4);
      fake.calls.push({ path, method, auth: headers.get("Authorization") });
      return (await fake.api(path, { ...init, method })) ?? defaults(path);
    }
    if (url.startsWith(`${SUPABASE}/auth/v1/token`)) { fake.refreshCalls++; return fake.refresh(); }
    if (url.startsWith(`${SUPABASE}/auth/v1/logout`)) {
      const call = { auth: headers.get("Authorization"), scope: new URL(url).searchParams.get("scope") };
      fake.logoutCalls.push(call);
      return fake.logout(call.auth, call.scope);
    }
    if (url.startsWith(`${SUPABASE}/auth/v1/user`)) return json(fakeSession().user);
    throw new TypeError(`fetch failed: nothing answers ${url} in this test`);
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: SUPABASE, supabaseAnonKey: "anon-key-for-tests", publicUrl: "https://brain.example.test", disclaimerVersion: "test", openaiConsentVersion: opts.openaiConsentVersion };
  fake.apiModule = await import("../../web/src/api.ts" as string);
  fake.apiModule.apiSettings.timeoutMs = 400;
  fake.appModule = await import("../../web/src/App.tsx" as string);
  await mount();
}

export async function mount() {
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  fake.root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { fake.root.render(createElement(fake.appModule.App)); });
}
export async function unmount() { await act(async () => fake.root.unmount()); }

export async function stopApp() {
  await unmount();
  await fake.apiModule.supabase.auth.stopAutoRefresh();
  fake.apiModule.supabase.auth.broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 6000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n---\n${document.body.textContent?.slice(0, 1500)}`);
    await act(async () => { await sleep(25); });
  }
}
export const byTest = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
export async function click(el: Element | null | undefined) {
  if (!el) throw new Error(`nothing to click\n---\n${document.body.textContent?.slice(0, 1500)}`);
  await act(async () => { (el as HTMLElement).click(); });
}
export function button(label: string | RegExp, within: ParentNode = document) {
  return [...within.querySelectorAll("button")].find(b => typeof label === "string" ? b.textContent?.trim() === label : label.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
}
/** Opens a screen the way a link in the app does. */
export async function go(path: string) {
  const { navigate } = await import("../../web/src/ui.tsx" as string);
  await act(async () => { navigate(path); });
}
export const INVITE_CODE = "A".repeat(43);
export function leaveInvite() {
  window.localStorage.setItem("pending-invite", JSON.stringify({ code: INVITE_CODE, until: Date.now() + 3_600_000 }));
}
export const inviteLeft = () => window.localStorage.getItem("pending-invite");

/** What is written to the browser's storage from now on under these keys, in order, and whether the sign-in was stored by then. */
export function writesTo(...keys: string[]): string[] {
  const log: string[] = [], real = localStorage;
  const watched = new Proxy(real, { get(t, k) {
    if (k === "setItem") return (key: string, value: string) => { if (keys.includes(key)) log.push(key === STORAGE_KEY ? key : `${key}, with ${STORAGE_KEY} ${real.getItem(STORAGE_KEY) === null ? "absent" : "stored"}`); real.setItem(key, value); };
    const v = Reflect.get(t, k); return typeof v === "function" ? v.bind(t) : v;
  } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: watched });
  return log;
}
