// The question about OpenAI in the web app: for whoever hasn't answered, and
// the card under Privacy & data. The sign-up form's box is in
// openai-signup-ui.test.ts, because the app's auth client is one for a whole
// file and keeps the sign-in it started with.
// The real app in a made-up browser, against made-up answers.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, startApp, stopApp, until, click, byTest, OTHER_USER_ID, USER_ID } from "./fake-app.js";

const V = "test-openai";
type State = "none" | "agreed" | "declined" | "withdrawn" | "unknown";
const openai = (state: State, over = {}) => ({ state, version: V, allowed: state === "agreed", ask: state === "none", clearing: false, ...over });
let now: ReturnType<typeof openai> | undefined;
const answers: any[] = [];
let refuse = false;
fake.api = (path, init) => {
  if (path === "/me") return json(fakeMe(now ? { openai: now } : {}));
  if (path === "/disclaimer/accept") return json({}, 201);
  if (path !== "/openai-consent") return;
  const b = JSON.parse(String(init.body));
  answers.push(b);
  if (refuse) return json({ error: "try later" }, 503);
  now = openai(b.agree ? "agreed" : now?.state === "agreed" ? "withdrawn" : "declined");
  return json(now);
};
const PENDING = "pending-openai-agree";
let started = false;
/** Opens the app fresh at `url`, signed in, with `pending` left by the sign-up form. */
async function open(url: string, o: { state?: State; pending?: object } = {}) {
  now = o.state ? openai(o.state) : undefined; answers.length = 0; refuse = false;
  const session = fakeSession();
  if (started) await stopApp();
  started = true;
  await startApp({ url, session, openaiConsentVersion: V, before: () => {
    if (o.pending) window.sessionStorage.setItem(PENDING, JSON.stringify(o.pending));
  } });
}
after(async () => { if (started) await stopApp(); });

test("someone who hasn't answered is asked, in full, while the app works; agreeing sends the wording they saw", async () => {
  await open("https://brain.example.test/memories", { state: "none" });
  const q = await until("the question", () => byTest("openai-question"));
  for (const re of [/OpenAI/, /every message your AI apps check/, /up to 8,000 characters/, /every search/, /each memory's summary/, /everything else works the same/, /change your answer any time/])
    assert.match(q.textContent!, re);
  assert.ok(q.querySelector('a[href^="/legal/privacy"]'));
  assert.ok(document.querySelector(".shell"), "the app is open behind no gate");
  await click(byTest("openai-agree")!);
  await until("the question gone", () => !byTest("openai-question"));
  assert.deepEqual(answers, [{ account: USER_ID, agree: true, version: V, source: "notice", lang: "en" }]);
});

test("no is as easy as yes, and an answer that wasn't saved says so and stays asked", async () => {
  await open("https://brain.example.test/memories", { state: "none" });
  await until("the question", () => byTest("openai-question"));
  assert.equal(byTest("openai-agree")!.className, byTest("openai-decline")!.className, "neither answer is dressed up");
  refuse = true;
  await click(byTest("openai-decline")!);
  await until("the error", () => byTest("openai-question")?.querySelector('[role="alert"]'));
  refuse = false;
  await click(byTest("openai-decline")!);
  await until("the question gone", () => !byTest("openai-question"));
  assert.deepEqual(answers.map(a => a.agree), [false, false]);
});

test("Privacy & data shows the answer and changes it; a server without OpenAI shows nothing", async () => {
  await open("https://brain.example.test/privacy", { state: "agreed" });
  await until("the card", () => byTest("openai-card"));
  assert.match(byTest("openai-state")!.textContent!, /You agreed/);
  await click(byTest("openai-stop")!);
  await until("off", () => /None of your text is sent/.test(byTest("openai-state")?.textContent ?? ""));
  assert.deepEqual(answers, [{ account: USER_ID, agree: false, version: V, source: "settings", lang: "en" }]);
  await click(byTest("openai-agree")!);
  await until("on again", () => /You agreed/.test(byTest("openai-state")?.textContent ?? ""));

  await open("https://brain.example.test/privacy", { state: "unknown" });
  await until("the card", () => byTest("openai-card"));
  assert.match(byTest("openai-state")!.textContent!, /nothing is sent to OpenAI/);
  assert.ok(!byTest("openai-agree") && !byTest("openai-stop"));

  await open("https://brain.example.test/privacy");
  await until("the page", () => byTest("pause-toggle"));
  assert.ok(!byTest("openai-card") && !byTest("openai-question"));
});

test("the tick is sent once, for the account the sign-up made, and for no one else", async () => {
  await open("https://brain.example.test/memories", { state: "none", pending: { account: USER_ID, version: V, lang: "es" } });
  await until("the app", () => document.querySelector(".shell"));
  await until("no question", () => !byTest("openai-question"));
  assert.deepEqual(answers, [{ account: USER_ID, agree: true, version: V, source: "signup", lang: "es" }]);
  assert.equal(sessionStorage.getItem(PENDING), null);

  for (const pending of [{ account: OTHER_USER_ID, version: V, lang: "en" }, { account: USER_ID, version: "older", lang: "en" }, { version: V }]) {
    await open("https://brain.example.test/memories", { state: "none", pending });
    await until("the question", () => byTest("openai-question"));
    assert.deepEqual(answers, []);
    assert.equal(sessionStorage.getItem(PENDING), null, "and it doesn't wait for anyone else");
  }
});
