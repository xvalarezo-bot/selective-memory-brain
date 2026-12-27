// PR 52 final fix: the double sign-out race. A local sign-out removes this
// device's sign-in before it tells the server, so when that call fails it is
// never tried again: by then another account may have signed in, and a second
// try would sign that account out. Only a failed global sign-out falls back to
// a local one, and only once the sign-in in place is confirmed to still be the
// one being signed out.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; both accounts and their emails are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import {
  fake, startApp, stopApp, until, json, fakeSession, whoSent, STORAGE_KEY, USER_ID, OTHER_USER_ID,
} from "./fake-app.js";

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => {
  fake.logout = () => new Response(null, { status: 204 });
  fake.logoutCalls.length = 0;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession()));
});

const stored = () => JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
const signOut = (scope?: "global" | "local") => act(async () => { await fake.apiModule.signOut(scope); });
const signInB = () => window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ other: true })));
const logoutsAs = (userId: string) => fake.logoutCalls.filter(c => whoSent(c.auth)?.sub === userId);

test("a local sign-out whose server call fails is not tried again, so account B who signed in meanwhile stays signed in", async () => {
  fake.logout = () => {
    // While account A's sign-out is telling the server, account B signs in on this device; then the call fails.
    signInB();
    throw new TypeError("fetch failed");
  };
  await signOut("local");
  assert.equal(stored()?.user?.id, OTHER_USER_ID, "account B is still signed in");
  assert.equal(logoutsAs(OTHER_USER_ID).length, 0, "account B's sign-in was never sent to be revoked");
  assert.equal(logoutsAs(USER_ID).length, 1, "account A's sign-out was sent once");
});

test("a failed global sign-out does not fall back to local when account B signed in meanwhile", async () => {
  fake.logout = (_auth, scope) => {
    if (scope === "global") signInB();
    return json({ error: "server error" }, 500);
  };
  await signOut();
  assert.equal(stored()?.user?.id, OTHER_USER_ID, "account B is still signed in");
  assert.equal(logoutsAs(OTHER_USER_ID).length, 0, "account B's sign-in was never sent to be revoked");
  assert.deepEqual(fake.logoutCalls.map(c => c.scope), ["global"], "no local fallback");
});

test("a failed global sign-out still signs this device out when the original sign-in is still in place", async () => {
  fake.logout = () => json({ error: "server error" }, 500);
  await signOut();
  assert.equal(stored(), null, "this device is signed out");
  assert.deepEqual(fake.logoutCalls.map(c => c.scope), ["global", "local"], "fell back to a local sign-out once");
  assert.ok(fake.logoutCalls.every(c => whoSent(c.auth)?.sub === USER_ID), "only account A's sign-in was sent");
});

test("a global sign-out that worked signs this device out without asking the server to end the same sign-in again", async () => {
  // As the auth server answers: once everything is ended, the same token is refused, and a browser logs that as an error.
  let over = false;
  fake.logout = () => { if (over) return json({ code: 403, error_code: "session_not_found" }, 403); over = true; return new Response(null, { status: 204 }); };
  await signOut();
  assert.equal(stored(), null, "this device is signed out");
  assert.deepEqual(fake.logoutCalls.map(c => c.scope), ["global"]);
  // The next sign-in is ended by a request of its own.
  signInB(); fake.logout = () => new Response(null, { status: 204 }); await signOut("local");
  assert.equal(stored(), null); assert.deepEqual(logoutsAs(OTHER_USER_ID).map(c => c.scope), ["local"]);
});
