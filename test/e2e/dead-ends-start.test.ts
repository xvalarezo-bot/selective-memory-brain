// No dead ends while the app starts or loses its sign-in: a sign-in that can't
// be read, or a brain that doesn't load, says so with Try again and Sign out,
// never a loading line that waits forever; a sign-in the auth server ends sends
// the person back to the sign-in form, saying why, with a friend's code that
// was waiting on the device gone too.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; the account and its email are invented.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  fake, startApp, stopApp, mount, unmount, until, byTest, click, go, sleep, json, fakeSession,
  leaveInvite, inviteLeft, STORAGE_KEY, EMAIL,
} from "./fake-app.js";

before(async () => {
  // The stored sign-in has run out, and refreshing it is slow, then fails (offline).
  fake.refresh = async () => { await sleep(700); throw new TypeError("fetch failed"); };
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession({ expired: true }) });
});
after(async () => { await stopApp(); });

const loadingLine = () => [...document.querySelectorAll('[role="status"]')].some(el => /Loading/.test(el.textContent ?? ""));

test("a sign-in that can't be checked says so, with Try again and Sign out, instead of loading forever", async () => {
  const problem = await until("start problem", () => byTest("start-problem"));
  assert.match(problem.textContent ?? "", /Couldn't check your sign-in/);
  assert.ok(byTest("start-retry"), "Try again is offered");
  assert.ok(byTest("start-sign-out"), "Sign out is offered");
  assert.equal(loadingLine(), false, "no loading line left waiting");
  assert.ok(window.localStorage.getItem(STORAGE_KEY), "an unreadable sign-in is not taken as signed out");

  // Back online: Try again opens the app.
  await sleep(800);
  fake.refresh = () => json(fakeSession({ n: 1 }));
  await click(byTest("start-retry"));
  await until("the app", () => document.querySelector(".shell"));
  assert.equal(byTest("start-problem"), null);
});

test("a brain that doesn't load says so with Try again and Sign out; Try again opens it", async () => {
  await unmount();
  let meFails = true;
  fake.api = path => path === "/me" && meFails ? json({ error: "brain is resting" }, 500) : undefined;
  await mount();
  const problem = await until("brain problem", () => byTest("start-problem"));
  assert.match(problem.textContent ?? "", /Your brain didn't load/);
  assert.match(problem.textContent ?? "", /brain is resting/, "the reason is shown");
  assert.ok(problem.textContent?.includes(EMAIL), "it says which account");
  assert.ok(byTest("start-sign-out"));
  assert.equal(loadingLine(), false);

  meFails = false;
  await click(byTest("start-retry"));
  await until("the app", () => document.querySelector(".shell"));
});

test("a later /me failure keeps the app open instead of blanking it", async () => {
  fake.api = path => path === "/me" ? json({ error: "brain is resting" }, 500) : undefined;
  const before = fake.calls.filter(c => c.path === "/me").length;
  await go("/todos");
  await until("/me asked again", () => fake.calls.filter(c => c.path === "/me").length > before);
  await sleep(100);
  assert.ok(document.querySelector(".shell"), "the app is still there");
  assert.equal(byTest("start-problem"), null);
  fake.api = () => undefined;
});

test("a request the server refuses once is sent again after refreshing the sign-in, still signed in", async () => {
  let refused = 0;
  fake.refresh = () => json(fakeSession({ n: 2 }));
  fake.api = (path, init) => {
    if (path.startsWith("/memories?status=active") && refused === 0) { refused++; return json({ error: "sign in first" }, 401); }
    return undefined;
  };
  const refreshes = fake.refreshCalls;
  await go("/memories");
  await until("memories asked again", () => fake.calls.filter(c => c.path.startsWith("/memories?status=active")).length >= 2 && refused === 1);
  await until("empty list", () => document.body.textContent?.includes("No memories yet") || document.querySelector(".empty"));
  assert.ok(fake.refreshCalls > refreshes, "the sign-in was refreshed");
  const last = fake.calls.filter(c => c.path.startsWith("/memories?status=active")).at(-1)!;
  assert.match(last.auth ?? "", /^Bearer /);
  assert.ok(document.querySelector(".shell"), "still signed in");
  fake.api = () => undefined;
});

test("a sign-in the auth server ended returns to the sign-in form, says why, and drops a waiting friend's code", async () => {
  fake.api = () => json({ error: "sign in first" }, 401);
  fake.refresh = () => json({ error: "invalid_grant", error_description: "Invalid Refresh Token: Refresh Token Not Found" }, 400);
  leaveInvite();
  await go("/todos");
  await until("sign-in form", () => document.querySelector('input[type="password"]'));
  const note = await until("why", () => byTest("auth-waiting"));
  assert.match(note.textContent ?? "", /Your sign-in ended, so you were signed out/);
  assert.equal(inviteLeft(), null, "the friend's code did not outlive the sign-in");
  assert.equal(window.localStorage.getItem(STORAGE_KEY), null, "this device is signed out");
  assert.equal(document.querySelector(".shell"), null);
});

test("signed out, a waiting friend's code can be set aside with Not now", async () => {
  fake.api = () => undefined;
  await unmount();
  leaveInvite();
  await mount();
  const note = await until("code note", () => byTest("auth-waiting"));
  assert.match(note.textContent ?? "", /A friend's code is waiting/);
  await click(byTest("auth-waiting-dismiss"));
  assert.equal(inviteLeft(), null, "Not now forgets the code");
  await until("note changed", () => !byTest("auth-waiting")?.textContent?.includes("A friend's code is waiting"));
  assert.equal(byTest("auth-waiting-dismiss"), null);
});

test("Sign out on the start problem signs this device out", async () => {
  await unmount();
  // Signed in again, and the brain doesn't load.
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ n: 3 })));
  fake.api = path => path === "/me" ? json({ error: "down" }, 503) : undefined;
  await mount();
  await until("brain problem", () => byTest("start-problem"));
  leaveInvite();
  await click(byTest("start-sign-out"));
  await until("sign-in form", () => document.querySelector('input[type="password"]'));
  assert.equal(window.localStorage.getItem(STORAGE_KEY), null);
  assert.equal(inviteLeft(), null, "signing out drops a waiting friend's code");
});
