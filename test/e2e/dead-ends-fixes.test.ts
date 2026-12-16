// PR 52 fix round. A request is only ever refreshed and sent again as the
// account and sign-in session it was first made with; a refreshed sign-in the
// server still refuses is a service error that keeps the person signed in;
// a beta notice accepted while the app then fails to load says so and gives its
// buttons back; and a successful answer whose JSON can't be read is a failure,
// never an empty success.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; both accounts and their emails are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  fake, startApp, stopApp, mount, unmount, until, byTest, click, go, sleep, json, fakeSession, fakeMe, whoSent,
  STORAGE_KEY, USER_ID, OTHER_USER_ID,
} from "./fake-app.js";

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => {
  fake.api = () => undefined;
  fake.refresh = () => json(fakeSession({ n: 1 }));
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession()));
});

const api = (path: string, init?: { method?: string; body?: unknown }) => fake.apiModule.api(path, init);
const stored = () => JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
const sentTo = (path: string) => fake.calls.filter(c => c.path === path);
const alertText = () => [...document.querySelectorAll('[role="alert"]')].map(e => e.textContent).join(" | ");
async function rejection(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as { kind: string; status: number; message: string }; }
  throw new Error("expected the request to fail");
}

test("another account signing in while a request is refused stops it: nothing is refreshed, resent or signed out", async () => {
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  fake.api = async path => {
    if (path !== "/memories/m1") return undefined;
    await held;
    return json({ error: "sign in first" }, 401);
  };
  const refreshes = fake.refreshCalls;
  const request = api("/memories/m1", { method: "DELETE" });
  await until("sent as the first account", () => sentTo("/memories/m1").length === 1);
  assert.equal(whoSent(sentTo("/memories/m1")[0].auth)?.sub, USER_ID);

  // Meanwhile this browser signs in as a second account.
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ other: true })));
  release();
  const e = await rejection(request);
  assert.equal(e.kind, "changed");
  assert.match(e.message, /another account/);
  assert.equal(fake.refreshCalls, refreshes, "the second account's sign-in was not refreshed");
  assert.equal(sentTo("/memories/m1").length, 1, "the delete was never sent again");
  assert.equal(stored()?.user.id, OTHER_USER_ID, "the second account is still signed in");
  assert.equal(fake.apiModule.signInEnded(), false);
});

test("a sign-in session replaced by a new one of the same account also stops the retry", async () => {
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  fake.api = async path => path === "/todos/t1/complete" ? (await held, json({ error: "sign in first" }, 401)) : undefined;
  const request = api("/todos/t1/complete", { method: "POST" });
  await until("sent", () => sentTo("/todos/t1/complete").length === 1);
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ sid: "sid-2", n: 5 })));
  release();
  assert.equal((await rejection(request)).kind, "changed");
  assert.equal(sentTo("/todos/t1/complete").length, 1);
});

test("a refresh that comes back as another account is not used: the request is not resent", async () => {
  fake.api = path => path === "/memories/m2" ? json({ error: "sign in first" }, 401) : undefined;
  fake.refresh = () => json(fakeSession({ other: true, n: 9 }));
  const e = await rejection(api("/memories/m2", { method: "PATCH", body: { status: "archived" } }));
  assert.equal(e.kind, "changed");
  const sent = sentTo("/memories/m2");
  assert.equal(sent.length, 1, "never resent");
  assert.equal(whoSent(sent[0].auth)?.sub, USER_ID);
});

test("the retry after a refresh goes as the same account and sign-in session, with the new token", async () => {
  let n = 0;
  fake.api = path => path === "/memories/m3" ? (n++ === 0 ? json({ error: "sign in first" }, 401) : json({ ok: true })) : undefined;
  fake.refresh = () => json(fakeSession({ n: 7 }));
  assert.deepEqual(await api("/memories/m3"), { ok: true });
  const [first, again] = sentTo("/memories/m3").map(c => whoSent(c.auth)!);
  assert.equal(first.sub, USER_ID); assert.equal(again.sub, USER_ID);
  assert.equal(again.session_id, first.session_id);
  assert.equal(again.n, 7, "sent again with the refreshed token");
});

test("refreshed and still refused: a retryable service error, still signed in", async () => {
  fake.api = path => path === "/todos" ? json({ error: "sign in first" }, 401) : undefined;
  const e = await rejection(api("/todos"));
  assert.equal(e.kind, "service");
  assert.match(e.message, /You're still signed in/);
  assert.ok(stored(), "the session is kept");
  assert.equal(fake.apiModule.signInEnded(), false);

  // On a screen: the error and Try again, and the app stays.
  await go("/todos");
  await until("error", () => alertText().includes("You're still signed in"));
  assert.ok(document.querySelector(".shell"), "not sent back to the sign-in form");
  assert.ok(byTest("error-retry"));
  fake.api = () => undefined;
  await click(byTest("error-retry"));
  await until("to-dos", () => document.body.textContent?.includes("Nothing to do"));
});

test("a successful answer whose JSON is cut off or empty is a failure, never an empty success", async () => {
  fake.api = path => path === "/todos" ? new Response('{"open": [', { status: 200, headers: { "Content-Type": "application/json" } }) : undefined;
  const cut = await rejection(api("/todos"));
  assert.match(cut.message, /couldn't be read/);
  fake.api = path => path === "/todos" ? new Response("", { status: 200 }) : undefined;
  assert.match((await rejection(api("/todos"))).message, /couldn't be read/);
  fake.api = path => path === "/todos" ? new Response("<html>proxy page</html>", { status: 200, headers: { "Content-Type": "text/html" } }) : undefined;
  assert.match((await rejection(api("/todos"))).message, /couldn't be read/);
  // An answer with no body (204) is still fine.
  fake.api = path => path === "/friends/x" ? new Response(null, { status: 204 }) : undefined;
  assert.equal(await api("/friends/x", { method: "DELETE" }), undefined);

  // On a screen: the error with Try again, not an empty list.
  fake.api = path => path.startsWith("/memories?") ? new Response('{"memories": [', { status: 200 }) : undefined;
  await go("/review");
  await go("/memories");
  await until("error", () => alertText().includes("couldn't be read"));
  assert.ok(!document.body.textContent?.includes("No memories yet"));
});

test("beta notice accepted but the app then fails to load: says so, Accept and Sign out work again", async () => {
  let accepted = false;
  let meFails = false;
  let accepts = 0;
  fake.api = (path, init) => {
    if (path === "/me") return meFails ? json({ error: "brain is resting" }, 500)
      : json(fakeMe({ disclaimer: { version: "test", accepted, accepted_at: accepted ? "2026-12-16T00:00:00Z" : null } }));
    if (path === "/disclaimer/accept" && init.method === "POST") { accepts++; accepted = true; meFails = true; return json({ ok: true }, 201); }
    return undefined;
  };
  await unmount();
  await mount();
  const gate = await until("beta gate", () => byTest("beta-gate"));
  await click(byTest("beta-accept"));
  await until("error", () => byTest("beta-gate")?.querySelector('[role="alert"]')?.textContent?.includes("brain is resting"));
  assert.equal((byTest("beta-accept") as HTMLButtonElement).disabled, false, "Accept works again");
  const signOut = [...gate.querySelectorAll("button")].find(b => b.textContent === "Sign out") as HTMLButtonElement;
  assert.equal(signOut.disabled, false, "Sign out works again");

  // The accept was saved: pressing again only loads the app.
  meFails = false;
  await click(byTest("beta-accept"));
  await until("the app", () => document.querySelector(".shell"));
  assert.equal(accepts, 1, "the accept was sent once");
  await sleep(10);
});
