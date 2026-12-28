// A signed-in person opens a link that tries to hand a session over in the
// address (#access_token=...), which the app refuses: the app says so on the
// signed-in screens, the same way as for an expired link, instead of saying
// nothing, and the tab stays signed in to its own account. Runs in its own process because the address
// the page opens with is read once, when the app starts.
// The account and its address are made up; no email is delivered (the reset
// request is answered in place of the auth server).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createClient } from "@supabase/supabase-js";
import { createElement, act } from "react";
import { acceptTerms, startServer, admin, type Harness } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const nodeFetch = globalThis.fetch;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
let email: string;
/** Reset requests the app sent, and how to answer the next one. */
const resets: { email?: string; redirect_to?: string | null }[] = [];
let resetStatus = 200;

before(async () => {
  h = await startServer();
  email = `linkrefused-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  // An account past onboarding that has accepted the beta notice, so the signed-in screens show.
  const { error: e1 } = await admin().from("brain_settings").upsert({ owner_id: data.user.id, onboarded: true }, { onConflict: "owner_id" });
  if (e1) throw e1;
  const { error: e2 } = await admin().from("disclaimer_acceptances").insert({ owner_id: data.user.id, version: DISCLAIMER_VERSION, screen: "main", lang: "en" });
  if (e2) throw e2;
  await acceptTerms(data.user.id);
  const node = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const signedIn = await node.auth.signInWithPassword({ email, password });
  if (signedIn.error || !signedIn.data.session) throw signedIn.error ?? new Error("no session");

  // The tab is signed in already, and opens a link carrying a made-up session in its address.
  GlobalRegistrator.register({
    url: `${h.base}/memories#access_token=synthetic-${randomUUID()}&refresh_token=synthetic-${randomUUID()}&expires_in=3600&token_type=bearer&type=magiclink`,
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
    return nodeFetch(typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input, init);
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
  // Let the signed-in screens finish loading before the page goes away, so nothing
  // they started is still running once the browser globals are removed.
  await act(async () => { await new Promise(r => setTimeout(r, 1000)); });
  await act(async () => root.unmount());
  await appSupabase.auth.stopAutoRefresh();
  appSupabase.auth.broadcastChannel?.close();
  await new Promise(r => setTimeout(r, 300));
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

test("signed in, a refused link is not silent: it says so like an expired link, and the tab keeps its own session", async () => {
  const n = await until("signed-in link notice", () => document.querySelector(".shell") && note());
  assert.match(n.textContent ?? "", /This link tried to sign you in a way this site doesn't accept, so nothing changed/);
  assert.match(n.textContent ?? "", /You're still signed in/);
  assert.equal(window.location.hash, "", "the handed-over session left the address");
  assert.doesNotMatch(window.location.href, /access_token|refresh_token/);
  assert.equal(window.location.pathname, "/memories");
  const session = (await appSupabase.auth.getSession()).data.session;
  assert.equal(session?.user.email, email, "still signed in to its own account");
  assert.doesNotMatch(session?.access_token ?? "", /^synthetic-/, "the session in the address was not used");

  await act(async () => { buttonIn(n, "Email me a reset link")!.click(); });
  await until("sent", () => document.querySelector('[data-testid="link-problem-sent"]'));
  assert.equal(resets.length, 1);
  assert.equal(resets[0].email, email, "the new link goes to the signed-in account only");

  await act(async () => { buttonIn(note()!, "Dismiss")!.click(); });
  assert.equal(note(), null);
});
