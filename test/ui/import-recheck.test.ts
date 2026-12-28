// The web page's side of an import that needs a recent sign-in: the password is
// asked for when the server wants it, also partway through a long restore, and
// the restore goes on from the piece it was at. Here every answer the server
// can give comes from the test, so each step's exact requests are known.
// Synthetic files, accounts and passwords.
import { test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { STORAGE_KEY, USER_ID, button, byTest, click, fake, fakeSession, go, json, sleep, startApp, stopApp, until, whoSent } from "../e2e/fake-app.js";

const PASSWORD = "synthetic-pass-1";
const text = () => document.body.textContent ?? "";
/** What the page sent of the restore: which step, and the second sign-in with it ("-" for none). */
let sent: string[] = [];
let asked = 0;
/** Which second sign-ins the server takes as recent now. */
let good = (_token: string | null) => false;
/** The pieces the server has saved. */
let saved = new Set<number>();
const totals = () => ({ memories: 450, imported: 450, merged: 0, skipped: 0, links: 0, links_skipped: 0, dream_rejections: 0 });
const nOf = (jwt: string | null) => jwt ? String(whoSent(`Bearer ${jwt}`)!.n) : "-";

/** The page signed in, on Privacy & data, with a server that keeps a restore of three pieces. */
async function open() {
  sent = []; asked = 0; saved = new Set();
  let n = 10;
  fake.logoutCalls = [];
  // The password prompt's own sign-in: a session apart from the page's, numbered in order.
  fake.refresh = () => { asked++; return json(fakeSession({ n: n++, sid: `sid-fresh-${n}` })); };
  const run = () => ({ id: "run-1", status: saved.size === 3 ? "done" : "running", pieces: 3, memory_pieces: 3, memories: 450, done: [...saved], totals: totals() });
  fake.api = (path, init) => {
    if (!path.startsWith("/import/runs")) return undefined;
    const headers = new Headers(init.headers);
    const who = whoSent(headers.get("Authorization"))?.sub === USER_ID ? "" : "other account: ";
    const fresh = headers.get("X-Reauth");
    if (init.method === "GET") return json(run());
    const step = path === "/import/runs" ? "start" : `piece ${path.split("/").pop()}`;
    sent.push(`${who}${step} ${nOf(fresh)}`);
    if (!good(fresh)) return json({ error: "sign in again", code: "reauth_required" }, 403);
    if (step === "start") return json(run());
    saved.add(Number(path.split("/").pop()));
    return json({ state: "done", result: {} });
  };
  await startApp({ url: "https://brain.example.test/privacy", session: fakeSession() });
}
async function choose() {
  const input = await until("file input", () => document.querySelector<HTMLInputElement>("input[type=file]"));
  const file = new window.File([JSON.stringify({ memories: Array.from({ length: 450 }, (_, i) => ({ summary: `Garden schedule ${i}`, cues: ["garden planning"] })) })], "garden.json", { type: "application/json" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new window.Event("change", { bubbles: true })); });
}
const prompt = () => byTest("reauth");
async function confirm() {
  const box = await until("password prompt", () => prompt() && byTest("reauth-password")) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(box, PASSWORD);
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(button("Confirm"));
}
const quiet = () => act(async () => { await sleep(300); });

test("a recent sign-in of the page's own: no password asked, each step sent once", async () => {
  await open(); good = () => true;
  try {
    await choose();
    await until("imported", () => /Imported 450/.test(text()));
    assert.deepEqual(sent, ["start -", "piece 0 -", "piece 1 -", "piece 2 -"]);
    assert.equal(asked, 0);
  } finally { await stopApp(); }
});

test("an older sign-in: the password is asked for once, at the start, kept for the pieces, and ended with the restore", async () => {
  await open(); good = t => t !== null;
  try {
    await choose();
    await until("password prompt", prompt);
    assert.deepEqual(sent, ["start -"]);
    await confirm();
    await until("imported", () => /Imported 450/.test(text()));
    assert.deepEqual(sent, ["start -", "start 10", "piece 0 10", "piece 1 10", "piece 2 10"]);
    assert.equal(asked, 1);
    await until("the second sign-in ended", () => fake.logoutCalls.length === 1);
    assert.equal(nOf(fake.logoutCalls[0].auth!.replace("Bearer ", "")), "10", "that one, not the page's own");
  } finally { await stopApp(); }
});

test("it runs out partway: asked again, and the restore goes on from that same piece", async () => {
  await open();
  good = t => nOf(t) === "10" ? saved.size < 1 : t !== null;   // the first one lasts for the start and one piece
  try {
    await choose();
    await confirm();
    await until("asked again", () => sent.at(-1) === "piece 1 10" && prompt());
    assert.match(text(), /1 of 3 parts saved/, "the page shows where it is meanwhile");
    await confirm();
    await until("imported", () => /Imported 450/.test(text()));
    assert.deepEqual(sent, ["start -", "start 10", "piece 0 10", "piece 1 10", "piece 1 11", "piece 2 11"]);
    assert.equal(asked, 2);
  } finally { await stopApp(); }
});

test("cancelled partway: it says where it stopped, sends nothing more, and the same file goes on from there", async () => {
  await open();
  good = t => nOf(t) === "10" ? saved.size < 1 : t !== null;
  try {
    await choose();
    await confirm();
    await until("asked again", () => sent.at(-1) === "piece 1 10" && prompt());
    await click(button("Cancel", prompt()!));
    await until("stopped", () => /The restore stopped at 1 of 3 parts/.test(text()));
    const so = sent.length;
    await quiet();
    assert.equal(sent.length, so);
    assert.equal(prompt(), null);
    await choose();
    await confirm();
    await until("imported", () => /Imported 450/.test(text()));
    assert.deepEqual(sent.slice(so), ["start -", "start 11", "piece 1 11", "piece 2 11"], "piece 0 is not sent again");
  } finally { await stopApp(); }
});

test("cancelled at the start: nothing was sent, nothing is said", async () => {
  await open(); good = t => t !== null;
  try {
    await choose();
    await until("password prompt", prompt);
    await click(button("Cancel", prompt()!));
    await quiet();
    assert.deepEqual(sent, ["start -"]);
    assert.doesNotMatch(text(), /The restore stopped|Imported|sign in again/);
  } finally { await stopApp(); }
});

test("another account signs in while the password is asked for: the prompt goes and nothing is sent as either", async () => {
  await open();
  good = t => nOf(t) === "10" ? saved.size < 1 : t !== null;
  try {
    await choose();
    await confirm();
    await until("asked again", () => sent.at(-1) === "piece 1 10" && prompt());
    const so = sent.length;
    const other = fakeSession({ other: true });
    await act(async () => {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(other));
      await fake.apiModule.supabase.auth._notifyAllSubscribers("SIGNED_IN", other, false);
    });
    await until("prompt gone", () => !prompt());
    await quiet();
    assert.equal(sent.length, so);
    assert.ok(sent.every(s => !s.startsWith("other")));
  } finally { await stopApp(); }
});

test("leaving the page while the password is asked for calls the restore off", async () => {
  await open(); good = t => t !== null;
  try {
    await choose();
    await until("password prompt", prompt);
    await go("/memories");
    await until("prompt gone", () => !prompt());
    await quiet();
    assert.deepEqual(sent, ["start -"]);
  } finally { await stopApp(); }
});
