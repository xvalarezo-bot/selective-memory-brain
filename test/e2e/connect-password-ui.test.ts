// The web app's screens around who may connect: approving an app asks for the
// password when the sign-in is a few minutes old, and choosing a new password
// says which apps and tokens it disconnects. Driven in a simulated browser
// (happy-dom) against the real server and local Supabase; the server takes a
// sign-in as recent for 3 seconds only. Accounts and apps are made up.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, act } from "react";
import { acceptDisclaimer, admin, startServer, type Harness } from "./harness.js";
import { hashToken, newToken } from "../../src/auth.js";
import { pkceChallenge } from "../../src/oauth.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const nodeFetch = globalThis.fetch;
const STALE_AFTER_MS = 3000;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
/** Every approval or refusal of an app the page sent: whether it carried X-Reauth, and the status. */
let decisions: { approve: boolean; reauth: boolean; status: number }[] = [];
/** Where the page sent the browser. */
let sentTo: string[] = [];
/** Set to answer the page's list of connections in place of the server. */
let tokensAnswer: (() => Response) | null = null;
/** While true, asking Supabase Auth to end the other sessions fails. */
let othersFail = false;
/** Requests of the page that have no answer yet. */
let inFlight = 0;

before(async () => {
  h = await startServer({ reauthWindowMs: STALE_AFTER_MS });
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input;
    if (othersFail && String(url).includes("/auth/v1/logout?scope=others")) return new Response("{}", { status: 500, headers: { "Content-Type": "application/json" } });
    if (tokensAnswer && input === "/api/tokens") return tokensAnswer();
    const res = await (inFlight++, nodeFetch(url, init)).finally(() => { inFlight--; });
    if (input === "/api/oauth/decision") decisions.push({ approve: JSON.parse(init.body).approve, reauth: new Headers(init.headers).has("X-Reauth"), status: res.status });
    return res;
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  // Leaving for the app's own address: noted, and the page stays.
  window.location.assign = ((to: string) => { sentTo.push(String(to)); }) as any;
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
  // What the page still reads has to land while there is a page.
  for (let quiet = 0; quiet < 4; quiet = inFlight ? 0 : quiet + 1) await act(async () => { await sleep(50); });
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

const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
async function untilGone(id: string) { await until(`${id} gone`, () => !byId(id)); }
const goStale = () => act(async () => { await sleep(STALE_AFTER_MS + 1000); });

/** Opens the page where the person decides about an app, as the app's own link does. */
async function openConsent() {
  const reg = await (await nodeFetch(`${h.base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic app", redirect_uris: ["https://app.example.com/callback"] }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://app.example.com/callback", state: "synthetic-state",
    code_challenge: pkceChallenge(verifier), code_challenge_method: "S256" });
  // From a screen of its own: the page reads the request once, when it opens.
  await go("/privacy");
  decisions = []; sentTo = [];
  await go(`/connect?${q}`);
  await until("the app's request", () => text().includes("Connect the app at app.example.com?"));
  return { client: reg.client_id as string, verifier };
}
const accept = async () => { const box = byId("beta-accept") as HTMLInputElement; if (!box.checked) await act(async () => { box.click(); }); };
/** The code the page went back to the app with, used as the app would. */
async function finish(a: { client: string; verifier: string }) {
  const to = new URL(await until("going back to the app", () => sentTo[0]));
  assert.equal(to.searchParams.get("state"), "synthetic-state");
  const r = await nodeFetch(`${h.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({
    grant_type: "authorization_code", code: to.searchParams.get("code")!, code_verifier: a.verifier, client_id: a.client, redirect_uri: "https://app.example.com/callback" }) });
  return r.status;
}

test("approving an app on an older sign-in asks for the password first, and the app's request survives it", async () => {
  const a = await account();
  await signInApp(a);
  await goStale();
  const req = await openConsent();
  await accept();
  await click("Allow read and write");
  await until("password prompt", () => prompt());
  assert.deepEqual(decisions, [{ approve: true, reauth: false, status: 403 }]);
  assert.deepEqual(sentTo, [], "nothing went to the app");
  // Cancelling leaves the request open, buttons and all.
  await click("Cancel");
  await untilGone("reauth");
  assert.equal(button("Allow read only")!.disabled, false);
  await click("Allow read and write");
  await until("password prompt again", () => prompt());
  await setValue(byId("reauth-password") as HTMLInputElement, "not the password");
  await click("Confirm");
  await until("told it is wrong", () => prompt()?.textContent?.includes("That password isn't right."));
  assert.deepEqual(sentTo, []);
  await setValue(byId("reauth-password") as HTMLInputElement, a.password);
  await click("Confirm");
  assert.equal(await finish(req), 200, "the app gets its connection");
  assert.deepEqual(decisions.at(-1), { approve: true, reauth: true, status: 200 });
});

test("saying no to an app never asks for a password, however old the sign-in is", async () => {
  await signInApp(await account());
  await goStale();
  await openConsent();
  await click("Deny");
  const to = new URL(await until("going back to the app", () => sentTo[0]));
  assert.equal(to.searchParams.get("error"), "access_denied");
  assert.deepEqual(decisions, [{ approve: false, reauth: false, status: 200 }]);
  assert.equal(prompt(), null);
});

test("someone with no password signs out and in again by email link on the same page, and approves without a prompt", async () => {
  const a = await account();
  await signInApp(a);
  await goStale();
  const req = await openConsent();
  await accept();
  await click("Allow read only");
  await until("password prompt", () => prompt()?.textContent?.includes("No password on this account? Sign out, sign in again"));
  const address = window.location.href;
  await click("Cancel");
  await click("Sign out");
  await until("sign-in form on the same page", () => text().includes("Sign in to connect an app to your brain."));
  assert.equal(window.location.href, address, "the app's request is still in the address the email link comes back to");
  const { data: link, error } = await admin().auth.admin.generateLink({ type: "magiclink", email: a.email });
  assert.equal(error, null);
  await act(async () => { assert.equal((await appSupabase.auth.verifyOtp({ token_hash: link.properties!.hashed_token, type: "email" })).error, null); });
  await until("the app's request", () => text().includes("Connect the app at app.example.com?"));
  decisions = [];
  await accept();
  await click("Allow read only");
  assert.equal(await finish(req), 200);
  assert.deepEqual(decisions, [{ approve: true, reauth: false, status: 200 }]);
});

/** Two made-up tokens and one app connection for the account. */
async function connections(owner: string) {
  const row = (kind: "personal" | "refresh", name: string) => ({ owner_id: owner, kind, name, scope: "read", token_hash: hashToken(newToken(kind)),
    expires_at: new Date(Date.now() + 86_400_000).toISOString(), ...(kind === "refresh" ? { client_id: "synthetic", grant_id: randomUUID() } : {}) });
  for (const r of [row("personal", "Synthetic laptop"), row("personal", "Synthetic phone"), row("refresh", "Synthetic app")])
    assert.equal((await admin().from("access_tokens").insert(r)).error, null);
}
const live = async (owner: string) => (await admin().from("access_tokens").select("id").eq("owner_id", owner).is("revoked_at", null)).data!.length;
const field = (label: string) => [...document.querySelectorAll("label")].find(l => l.textContent?.trim().startsWith(label))!;
async function fill(label: string, value: string) {
  const l = await until(`field ${label}`, () => field(label));
  await setValue((l.querySelector("input") ?? document.getElementById((l as HTMLLabelElement).htmlFor)) as HTMLInputElement, value);
}

test("Profile says what a new password disconnects before it is saved, and what it did after", async () => {
  const a = await account();
  await connections(a.id);
  await signInApp(a);
  await go("/profile");
  await until("the count", () => byId("password-disconnects")?.textContent?.includes("You have 1 connected app and 2 personal tokens right now."));
  assert.match(byId("password-disconnects")!.textContent!, /also disconnects your AI apps and ends your personal tokens/);
  assert.equal(await live(a.id), 3, "looking changes nothing");
  await fill("Current password", a.password);
  const next = `pw-${randomUUID()}`;
  await fill("New password", next); await fill("Repeat new password", next);
  await click("Change password");
  await until("done", () => byId("password-ended"));
  assert.match(byId("password-note")!.textContent!, /Password changed/);
  assert.match(byId("password-ended")!.textContent!, /No AI app or personal token is connected any more/);
  assert.equal(await live(a.id), 0);
});

test("apps and tokens that have expired aren't counted; an app that can still renew its access is", async () => {
  const a = await account();
  const ago = new Date(Date.now() - 60_000).toISOString(), ahead = new Date(Date.now() + 86_400_000).toISOString();
  const add = async (kind: "personal" | "oauth" | "refresh", grant_id: string | null, expires_at: string | null) =>
    assert.equal((await admin().from("access_tokens").insert({ owner_id: a.id, kind, name: `Synthetic ${randomUUID().slice(0, 6)}`, scope: "read",
      token_hash: hashToken(newToken(kind)), expires_at, ...(grant_id ? { client_id: "synthetic", grant_id } : {}) })).error, null);
  await add("personal", null, ago);
  const dead = randomUUID();
  await add("oauth", dead, ago); await add("refresh", dead, ago);
  await signInApp(a);
  await go("/profile");
  await until("nothing counted", () => byId("password-disconnects")?.textContent?.includes("You have none right now."));
  const renewable = randomUUID();
  await add("oauth", renewable, ago); await add("refresh", renewable, ahead); await add("personal", null, null); await add("personal", null, ahead);
  await go("/memories"); await go("/profile");
  await until("the live ones", () => byId("password-disconnects")?.textContent?.includes("You have 1 connected app and 2 personal tokens right now."));
});

test("if something is still connected after the change, or it can't be checked, the page says so", async () => {
  const a = await account();
  await signInApp(a);
  for (const [answer, says] of [
    [() => Response.json({ personal: [{ id: "x", name: "Synthetic" }], apps: [], live: { personal: 1, apps: 0 } }), /some AI apps or personal tokens are still connected/],
    [() => new Response("{}", { status: 500 }), /couldn't be checked just now/],
  ] as const) {
    await go("/memories"); await go("/profile");
    await until("password card", () => byId("profile-password"));
    tokensAnswer = answer;
    try {
      await fill("Current password", a.password);
      const next = `pw-${randomUUID()}`;
      await fill("New password", next); await fill("Repeat new password", next);
      await click("Change password");
      await until("the warning", () => says.test(byId("password-ended")?.textContent ?? ""));
      assert.equal(byId("password-ended")!.getAttribute("role"), "alert");
      a.password = next;
    } finally { tokensAnswer = null; }
  }
});

test("if the other browsers can't be signed out the page says so, and trying again settles it", async () => {
  const a = await account();
  await signInApp(a);
  await go("/profile");
  await until("password card", () => byId("profile-password"));
  othersFail = true;
  try {
    await fill("Current password", a.password);
    const next = `pw-${randomUUID()}`;
    await fill("New password", next); await fill("Repeat new password", next);
    await click("Change password");
    await until("the warning", () => byId("password-others"));
    assert.match(byId("password-others")!.textContent!, /couldn't confirm that other browsers and devices were signed out/);
    assert.match(byId("password-note")!.textContent!, /Your new password is saved/);
    assert.ok(!byId("password-note")!.textContent!.includes("signed out"), "not claimed");
  } finally { othersFail = false; }
  await click("Try again");
  await untilGone("password-others");
  assert.match(byId("password-note")!.textContent!, /Other browsers and devices were signed out/);
});

test("turning Review off on an older sign-in asks for the password, and cancelling leaves it on", async () => {
  const a = await account();
  assert.equal((await admin().from("brain_settings").update({ review_writes: true }).eq("owner_id", a.id)).error, null);
  await signInApp(a);
  await goStale();
  await go("/review");
  const pressed = () => byId("review-toggle")?.getAttribute("aria-pressed");
  const press = () => act(async () => { (byId("review-toggle") as HTMLButtonElement).click(); });
  const stored = async () => (await admin().from("brain_settings").select("review_writes").eq("owner_id", a.id).single()).data!.review_writes;
  await until("Review on", () => pressed() === "true");
  await press();
  await until("password prompt", () => prompt());
  await click("Cancel");
  await untilGone("reauth");
  assert.deepEqual([pressed(), await stored()], ["true", true]);
  await press();
  await until("password prompt again", () => prompt());
  await setValue(byId("reauth-password") as HTMLInputElement, a.password);
  await click("Confirm");
  await until("Review off", () => pressed() === "false");
  assert.equal(await stored(), false);
  await press();
  await until("Review on again, with no prompt", () => pressed() === "true");
  assert.equal(prompt(), null);
});

test("the page after a reset link says the same, in Spanish too", async () => {
  const a = await account();
  await connections(a.id);
  await act(async () => { await appSupabase.auth.signOut({ scope: "local" }); });
  await go("/");
  const { data: link, error } = await admin().auth.admin.generateLink({ type: "recovery", email: a.email });
  assert.equal(error, null);
  await act(async () => { assert.equal((await appSupabase.auth.verifyOtp({ token_hash: link.properties!.hashed_token, type: "recovery" })).error, null); });
  await until("the count", () => byId("recover-page") && text().includes("You have 1 connected app and 2 personal tokens right now."));
  await click("ES");
  await until("in Spanish", () => text().includes("Ahora mismo tienes 1 app conectada y 2 tokens personales."));
  const next = `pw-${randomUUID()}`;
  await fill("Nueva contraseña", next); await fill("Repite la nueva contraseña", next);
  await click("Guardar la nueva contraseña");
  await until("done", () => byId("password-ended")?.textContent?.includes("Ya no queda conectada ninguna app de IA ni ningún token personal."));
  assert.equal(await live(a.id), 0);
  // The app reads what it needs only now that the password is saved.
  await click("Continuar"); await until("the app", () => document.querySelector(".shell") || byId("beta-gate") || window.location.pathname === "/welcome" && !text().includes("contraseña"));
});
