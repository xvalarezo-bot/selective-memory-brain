// PR 63, review round 2: deleting the account finishes on this device in every case.
// Based on XV's scenarios (navigate, stay, direct, signedOut, unreadable), plus a
// sign-in that stays unreadable. All requests and sessions are synthetic.
// A deletion signs this page out for good, so each scenario runs in a process of
// its own: pr63-completion.test.ts starts this file once per scenario (SCENARIO).
import { test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession, STORAGE_KEY, whoSent } from "./fake-app.js";

async function fill(el: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

type Mode = "navigate" | "stay" | "direct" | "signedOut" | "unreadable" | "stuck" | "stuckOther";

/** Starts a deletion on Privacy and holds the server's answer until release(). */
async function startDeletion(mode: Mode) {
  fake.calls = []; fake.logoutCalls = [];
  fake.logout = () => new Response(null, { status: 204 });
  const temporary = fakeSession({ sid: "temporary", n: 2 });
  fake.refresh = () => json(temporary);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const state = { sent: 0, completed: false, release };
  const reauth = mode === "navigate" || mode === "stay";
  fake.api = (path, init) => {
    if (path !== "/account" || init.method !== "DELETE") return;
    if (reauth && !new Headers(init.headers).get("X-Reauth"))
      return json({ code: "reauth_required", error: "Please confirm" }, 403);
    state.sent++;
    return gate.then(() => { state.completed = true; return new Response(null, { status: 204 }); });
  };
  await startApp({ url: "https://brain.example.test/privacy", session: fakeSession() });
  fake.apiModule.apiSettings.timeoutMs = 5000;
  const box = await until("delete form", () => document.querySelector<HTMLInputElement>('[aria-label="Confirm delete"]'));
  await fill(box, "delete my brain");
  await click(button("Delete everything"));
  if (reauth) {
    await fill(await until("password", () => byTest("reauth-password")), "synthetic");
    await click(byTest("reauth-confirm"));
  }
  await until("delete sent", () => state.sent > 0, 1200);
  return state;
}

const result = () => ({
  stored: !!window.localStorage.getItem(STORAGE_KEY),
  shell: !!document.querySelector(".shell"),
  confirmed: !!byTest("auth-waiting")?.textContent?.includes("Your account is deleted"),
  signOuts: fake.logoutCalls.map(c => [whoSent(c.auth)?.session_id, c.scope]),
});

const scenario = process.env.SCENARIO ?? "navigate";
for (const mode of ["navigate", "stay", "direct", "signedOut", "unreadable"] as const) {
  if (mode === scenario) test(`account deletion finishes after: ${mode}`, async () => {
    const state = await startDeletion(mode);
    try {
      if (mode === "navigate" || mode === "direct") {
        await go("/todos");
        await until("Privacy form unmounted", () => !document.querySelector('[aria-label="Confirm delete"]'));
      }
      if (mode === "signedOut") await act(async () => { await fake.apiModule.signOut("local"); });
      if (mode === "unreadable") {
        // One failed read of the sign-in: the retry reads it.
        const client = fake.apiModule.supabase.auth;
        const orig = client.getSession.bind(client);
        client.getSession = async () => { client.getSession = orig; throw new Error("Temporary session read failure"); };
      }
      await act(async () => { await sleep(60); state.release(); await sleep(120); });
      assert.equal(state.completed, true);
      const r = result();
      assert.equal(r.stored, false, "Deleted session still in local storage");
      assert.equal(r.shell, false, "Deleted session still shows signed-in UI");
      assert.equal(r.confirmed, true, "Deletion not confirmed");
      assert.equal(state.sent, 1, "The deletion went out once");
      assert.equal(byTest("deletion-unchecked"), null);
    } finally {
      state.release();
      await stopApp();
    }
  });
}

/** The sign-in can't be read at all until the returned function is called. */
function breakSessionReads() {
  const client = fake.apiModule.supabase.auth;
  const orig = client.getSession;
  client.getSession = async () => { throw new Error("Session read keeps failing"); };
  return () => { client.getSession = orig; };
}

if (scenario === "stuck") test("a sign-in that stays unreadable is never signed out, and Check again finishes without deleting again", async () => {
  const state = await startDeletion("stuck");
  let restore = () => {};
  try {
    await go("/todos");
    restore = breakSessionReads();
    await act(async () => { await sleep(60); state.release(); await sleep(120); });
    assert.equal(state.completed, true);
    // Nothing was signed out on a sign-in that couldn't be checked, and the page says so.
    const note = await until("check-again note", () => byTest("deletion-unchecked"));
    assert.match(note.textContent ?? "", /couldn't be checked/);
    assert.equal(fake.logoutCalls.length, 0, "Nothing signed out unchecked");
    assert.equal(window.localStorage.getItem(STORAGE_KEY) !== null, true);
    // Checking again while reads still fail keeps everything as it is.
    await click(byTest("deletion-check-again"));
    await until("still failing", () => byTest("deletion-unchecked")?.textContent?.includes("still couldn't be read"));
    assert.equal(fake.logoutCalls.length, 0);
    // Once the sign-in can be read, Check again signs out the deleted account only.
    restore();
    await click(byTest("deletion-check-again"));
    await until("signed out", () => !window.localStorage.getItem(STORAGE_KEY));
    await until("confirmed", () => byTest("auth-waiting")?.textContent?.includes("Your account is deleted"));
    assert.equal(byTest("deletion-unchecked"), null);
    assert.equal(document.querySelector(".shell"), null);
    assert.equal(state.sent, 1, "Check again never sends the deletion again");
    assert.equal(fake.calls.filter(c => c.path === "/account" && c.method === "DELETE").length, 1);
  } finally {
    restore();
    state.release();
    await stopApp();
  }
});

if (scenario === "stuckOther") test("Check again leaves another account signed in when it took over meanwhile", async () => {
  const state = await startDeletion("stuckOther");
  let restore = () => {};
  try {
    restore = breakSessionReads();
    await act(async () => { await sleep(60); state.release(); await sleep(120); });
    await until("check-again note", () => byTest("deletion-unchecked"));
    // Another account is the one signed in by the time the sign-in can be read.
    restore();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ other: true })));
    await click(byTest("deletion-check-again"));
    await until("note gone", () => !byTest("deletion-unchecked"));
    await act(async () => { await sleep(80); });
    assert.equal(fake.logoutCalls.length, 0, "The other account stays signed in");
    assert.ok(window.localStorage.getItem(STORAGE_KEY), "Its sign-in is kept");
    assert.equal(byTest("auth-waiting"), null, "No deletion note for the other account");
    assert.equal(state.sent, 1);
  } finally {
    restore();
    state.release();
    await stopApp();
  }
});
