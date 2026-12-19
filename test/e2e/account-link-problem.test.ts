// A signed-in person opens an email link that no longer works (here an expired
// reset link): the app says so on the signed-in screens and offers a new reset
// link, instead of saying nothing. Runs in its own process because the address
// the page opens with is read once, when the app starts.
// The account and its address are made up; no email is delivered (the reset
// request is answered in place of the auth server).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createClient } from "@supabase/supabase-js";
import { createElement, act } from "react";
import { startServer, admin, type Harness } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const nodeFetch = globalThis.fetch;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
let email: string;
/** Reset requests the app sent, and how to answer the next one. */
const resets: { email?: string; redirect_to?: string | null }[] = [];
let resetStatus = 200;
/** Requests the app has sent that haven't answered yet. The page's own reads
 *  (the memory list, for one) can still be on their way when the test ends,
 *  and one that answers after the page is gone would set state with no window. */
const inFlight = new Set<Promise<unknown>>();

before(async () => {
  h = await startServer();
  email = `linkproblem-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  // An account past onboarding that has accepted the beta notice, so the signed-in screens show.
  const { error: e1 } = await admin().from("brain_settings").upsert({ owner_id: data.user.id, onboarded: true }, { onConflict: "owner_id" });
  if (e1) throw e1;
  const { error: e2 } = await admin().from("disclaimer_acceptances").insert({ owner_id: data.user.id, version: DISCLAIMER_VERSION, screen: "main", lang: "en" });
  if (e2) throw e2;
  const node = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const signedIn = await node.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data.session) throw signedIn.error ?? new Error("no session");

  // The tab is signed in already, and opens an expired email link.
  GlobalRegistrator.register({
    url: `${h.base}/memories#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`,
    settings: { navigation: { disableMainFrameNavigation: true } },
  });
  window.localStorage.setItem(`sb-${new URL(h.cfg.supabaseUrl).hostname.split(".")[0]}-auth-token`, JSON.stringify(signedIn.data.session));
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.includes("/auth/v1/recover")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      resets.push({ email: body.email, redirect_to: new URL(url).searchParams.get("redirect_to") });
      return resetStatus === 200
        ? new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response(JSON.stringify({ code: 429, error_code: "over_email_send_rate_limit", msg: "For security purposes, you can only request this after 30 seconds." }), { status: 429, headers: { "Content-Type": "application/json" } });
    }
    const sent = nodeFetch(typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input, init);
    inFlight.add(sent);
    sent.then(() => inFlight.delete(sent), () => inFlight.delete(sent));
    return sent;
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION };
  const { App } = await import("../../web/src/App.tsx" as string);
  appSupabase = (await import("../../web/src/api.ts" as string)).supabase;
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
});
after(async () => {
  await act(async () => root.unmount());
  // Let every read the page started answer, and its code after the answer run,
  // while the window is still there.
  for (let quiet = 0; quiet < 2;) {
    if (inFlight.size) { quiet = 0; await Promise.allSettled([...inFlight]); }
    else quiet++;
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  }
  await appSupabase.auth.stopAutoRefresh();
  appSupabase.auth.broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
  await h.stop();
});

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
const note = () => document.querySelector('[data-testid="link-problem-signed-in"]');
function buttonIn(el: Element, label: string) {
  return [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
}

test("signed in, an expired email link is not silent: it says so and offers a new reset link", async () => {
  const n = await until("signed-in link notice", () => document.querySelector(".shell") && note());
  assert.match(n.textContent ?? "", /This email link has expired or was already used/);
  assert.match(n.textContent ?? "", /send yourself a new one/);
  assert.equal(window.location.hash, "", "the error left the address");
  assert.equal(window.location.pathname, "/memories");
  assert.equal((await appSupabase.auth.getSession()).data.session?.user.email, email, "still signed in as before");

  // Signed in, a rate limit is said as one.
  resetStatus = 429;
  await act(async () => { buttonIn(n, "Email me a reset link")!.click(); });
  await until("rate message", () => note()?.textContent?.includes("Too many tries for now. Wait a minute, then try again."));

  resetStatus = 200;
  await act(async () => { buttonIn(note()!, "Email me a reset link")!.click(); });
  const sent = await until("sent", () => document.querySelector('[data-testid="link-problem-sent"]'));
  assert.match(sent.textContent ?? "", new RegExp(`on its way to ${email.replace(/[.+]/g, "\\$&")}`));
  assert.equal(resets.length, 2);
  assert.equal(resets[1].email, email, "the new link goes to the signed-in account only");
  assert.equal(new URL(resets[1].redirect_to!).pathname, "/profile");

  await act(async () => { buttonIn(note()!, "Dismiss")!.click(); });
  assert.equal(note(), null);
});
