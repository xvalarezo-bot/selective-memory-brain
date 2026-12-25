// The box about OpenAI on the sign-up form: unticked, not required, and kept
// only for the account the sign-up makes. The real app in a made-up browser,
// signed out, against made-up answers.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { json, startApp, stopApp, until, click, byTest, EMAIL, SUPABASE } from "./fake-app.js";

const V = "test-openai";
const PENDING = "pending-openai-agree";
let started = false;
async function open(url: string) {
  if (started) await stopApp();
  started = true;
  await startApp({ url, session: null, openaiConsentVersion: V });
}
after(async () => { if (started) await stopApp(); });

test("the sign-up form asks with an unticked box that isn't required; the sign-in form doesn't ask", async () => {
  await open("https://brain.example.test/");
  await until("the form", () => byTest("beta-signin"));
  assert.ok(!byTest("openai-signup"), "not on the sign-in form");
  await click([...document.querySelectorAll('[role="tab"]')][1] as HTMLElement);
  const box = await until("the box", () => byTest("openai-box") as HTMLInputElement | null);
  assert.equal(box.checked, false);
  assert.equal(box.required, false);
  assert.match(byTest("openai-signup")!.textContent!, /each memory's summary/);
});

/** Fills in the sign-up form and sends it, with the box ticked or not. */
async function signUpWith(email: string, tick: boolean, reply: object) {
  const inner = globalThis.fetch;
  const patched = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    return url.startsWith(`${SUPABASE}/auth/v1/signup`) ? json(reply) : inner(input, init);
  }) as typeof fetch;
  globalThis.fetch = patched; (window as any).fetch = patched;
  await click([...document.querySelectorAll('[role="tab"]')][1] as HTMLElement);
  const set = async (el: HTMLInputElement, v: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
  await set(document.querySelector('input[type="email"]') as HTMLInputElement, email);
  await set(document.querySelector('input[type="password"]') as HTMLInputElement, "correct horse battery staple");
  await click(byTest("beta-accept")!);
  if (tick) await click(await until("the box", () => byTest("openai-box")));
  await click(document.querySelector('button[type="submit"]') as HTMLElement);
  await until("an outcome", () => document.querySelector('[data-testid="confirm-note"], [data-testid="signup-exists"]'));
}
const user = (identities: object[]) => ({ id: "00000000-0000-4000-8000-00000000000a", email: EMAIL, aud: "authenticated", app_metadata: {}, user_metadata: {}, identities, created_at: "2026-12-26T00:00:00Z" });

test("a ticked box waits for that account's session; unticked, or for an address that already had an account, nothing waits", async () => {
  await open("https://brain.example.test/");
  await until("the form", () => byTest("beta-signin"));
  await signUpWith(EMAIL, true, user([{ id: "x" }]));
  assert.deepEqual(JSON.parse(sessionStorage.getItem(PENDING)!), { account: "00000000-0000-4000-8000-00000000000a", version: V, lang: "en" });

  await open("https://brain.example.test/");
  await until("the form", () => byTest("beta-signin"));
  await signUpWith(EMAIL, false, user([{ id: "x" }]));
  assert.equal(sessionStorage.getItem(PENDING), null);

  await open("https://brain.example.test/");
  await until("the form", () => byTest("beta-signin"));
  await signUpWith(EMAIL, true, user([]));
  assert.equal(sessionStorage.getItem(PENDING), null, "a tick on the sign-up form never speaks for the account that was already there");
});
