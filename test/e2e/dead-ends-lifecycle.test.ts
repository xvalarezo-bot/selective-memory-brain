// PR 52 second fix round: the sign-in lifecycle. A refreshed token is the same
// sign-in and reloads nothing, so a /me the server keeps refusing ends in one
// error instead of a refresh loop; a refresh the auth client discards ends
// nothing; the browser is signed out only after confirming the sign-in in place
// is the one that was refused, and a sign-in that can't be read is kept; a token
// whose sign-in session can't be told is never retried; and a failed check
// leaves no unhandled rejection behind.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; the account and its email are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  fake, startApp, stopApp, mount, unmount, until, byTest, sleep, json, fakeSession, STORAGE_KEY,
} from "./fake-app.js";

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => { unhandled.push(e); };
let refreshN = 0;
/** Makes reading the stored sign-in fail after `allowed` more reads (Infinity: never). */
let readsLeft = Infinity;

before(async () => {
  process.on("unhandledRejection", onUnhandled);
  await startApp({
    url: "https://brain.example.test/memories", session: fakeSession(),
    before: () => {
      const proto = Object.getPrototypeOf(window.localStorage);
      const getItem = proto.getItem;
      proto.getItem = function (this: Storage, key: string) {
        if (key === STORAGE_KEY && readsLeft !== Infinity) {
          if (readsLeft <= 0) throw new Error("storage is unavailable");
          readsLeft--;
        }
        return getItem.call(this, key);
      };
    },
  });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => {
  readsLeft = Infinity;
  await stopApp();
  process.off("unhandledRejection", onUnhandled);
});
beforeEach(() => {
  readsLeft = Infinity;
  fake.api = () => undefined;
  fake.refresh = () => json(fakeSession({ n: ++refreshN }));
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession()));
});

const api = (path: string, init?: { method?: string; body?: unknown }) => fake.apiModule.api(path, init);
const stored = () => JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
const sentTo = (path: string) => fake.calls.filter(c => c.path === path);
async function rejection(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as { kind: string; status: number; message: string }; }
  throw new Error("expected the request to fail");
}

test("a /me the server keeps refusing ends in one error, not a refresh loop", async () => {
  await unmount();
  // Answers take a moment, as over a network, so a loop would show as a stream of requests.
  fake.api = async path => path === "/me" ? (await sleep(5), json({ error: "sign in first" }, 401)) : undefined;
  fake.refresh = async () => { await sleep(5); return json(fakeSession({ n: ++refreshN })); };
  const meBefore = sentTo("/me").length, refreshBefore = fake.refreshCalls;
  await mount();
  try {
    // Give a loop time to show itself (a plain wait: a loop would keep React's act from ever settling).
    await sleep(1500);
    assert.equal(fake.refreshCalls - refreshBefore, 1, "one refresh, no loop");
    assert.equal(sentTo("/me").length - meBefore, 2, "/me was asked once and sent again once, then stopped");
    const problem = await until("start problem", () => byTest("start-problem"));
    assert.match(problem.textContent ?? "", /You're still signed in/);
    assert.ok(stored(), "still signed in");
  } finally {
    // A loop, if there is one, ends here, so a failure fails instead of running on.
    fake.api = () => undefined;
  }
});

test("a refresh the auth client discards ends nothing: no sign-out, a retryable error", async () => {
  fake.api = path => path === "/memories/d1" ? json({ error: "sign in first" }, 401) : undefined;
  // Another tab rewrites the stored sign-in while this refresh is under way, so the result is discarded.
  fake.refresh = () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ n: 50 })));
    return json(fakeSession({ n: ++refreshN }));
  };
  const e = await rejection(api("/memories/d1", { method: "DELETE" }));
  assert.equal(e.kind, "session");
  assert.equal(stored()?.refresh_token, "refresh-50", "the sign-in in place is untouched");
  assert.equal(fake.apiModule.signInEnded(), false);
  assert.equal(sentTo("/memories/d1").length, 1, "not resent");
});

test("a refused refresh signs out only after confirming the sign-in; one that can't be read is kept", async () => {
  fake.api = path => path === "/memories/d2" ? json({ error: "sign in first" }, 401) : undefined;
  fake.refresh = () => {
    // From here, reading the stored sign-in works once more (the auth client's own look), then fails.
    readsLeft = 1;
    return json({ error: "invalid_grant", error_description: "Invalid Refresh Token" }, 400);
  };
  const e = await rejection(api("/memories/d2", { method: "DELETE" }));
  readsLeft = Infinity;
  assert.equal(e.kind, "session", "not knowing which sign-in is in place is not a reason to sign out");
  assert.ok(stored(), "the sign-in is kept");
  assert.equal(fake.apiModule.signInEnded(), false);
});

test("a token whose sign-in session can't be told is never refreshed or resent", async () => {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ sid: null })));
  fake.api = path => path === "/memories/d3" ? json({ error: "sign in first" }, 401) : undefined;
  const refreshes = fake.refreshCalls;
  const e = await rejection(api("/memories/d3", { method: "DELETE" }));
  assert.equal(e.kind, "service");
  assert.equal(fake.refreshCalls, refreshes, "no refresh");
  assert.equal(sentTo("/memories/d3").length, 1, "no retry");
  assert.ok(stored(), "still signed in");
});

test("a check that fails leaves no unhandled rejection", async () => {
  fake.api = path => {
    if (path !== "/memories/d4") return undefined;
    // The sign-in can't be read from now on, so checking it fails.
    readsLeft = 0;
    return json({ error: "sign in first" }, 401);
  };
  const e = await rejection(api("/memories/d4", { method: "DELETE" }));
  readsLeft = Infinity;
  assert.equal(e.kind, "session");
  await sleep(50);
  assert.deepEqual(unhandled, [], "nothing was left rejected with nobody waiting on it");
  assert.ok(stored(), "still signed in");
});
