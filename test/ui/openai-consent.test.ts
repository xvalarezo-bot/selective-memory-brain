// The question about OpenAI in the web app: for whoever hasn't answered, and
// the card under Privacy & data.
// The real app in a made-up browser, against made-up answers.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, startApp, stopApp, until, click, byTest, USER_ID } from "../e2e/fake-app.js";

const V = "test-openai";
type State = "none" | "agreed" | "declined" | "withdrawn" | "unknown";
let marks = 0;
const openai = (state: State, over = {}) => ({ state, version: V, allowed: state === "agreed", ask: state === "none", clearing: false, mark: state === "unknown" ? null : `mark-${marks}`, ...over });
let now: ReturnType<typeof openai> | undefined;
const answers: any[] = [], settled: any[] = [];
let refuse = false;
fake.api = (path, init) => {
  if (path === "/me") return json(fakeMe(now ? { openai: now } : {}));
  if (path === "/disclaimer/accept") return json({}, 201);
  if (path === "/openai-consent/settle") { settled.push(JSON.parse(String(init.body))); marks++; now = openai(now!.state); return json(now); }
  if (path !== "/openai-consent") return;
  const b = JSON.parse(String(init.body));
  answers.push(b);
  if (refuse) return json({ error: "try later" }, 503);
  marks++;
  now = openai(b.agree ? "agreed" : now?.state === "agreed" ? "withdrawn" : "declined");
  return json(now);
};
let started = false;
/** Opens the app fresh at `url`, signed in. */
async function open(url: string, o: { state?: State } = {}) {
  answers.length = settled.length = marks = 0; now = o.state ? openai(o.state) : undefined; refuse = false;
  const session = fakeSession();
  if (started) await stopApp();
  started = true;
  await startApp({ url, session, openaiConsentVersion: V });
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
  assert.deepEqual(answers, [{ account: USER_ID, agree: true, version: V, source: "notice", lang: "en", mark: "mark-0" }]);
});

test("no is as easy as yes, and an answer that wasn't saved says so and stays asked", async () => {
  await open("https://brain.example.test/memories", { state: "none" });
  await until("the question", () => byTest("openai-question"));
  assert.equal(byTest("openai-agree")!.className, byTest("openai-decline")!.className, "neither answer is dressed up");
  refuse = true;
  await click(byTest("openai-decline")!);
  await until("the note", () => /couldn't tell whether your answer about OpenAI was saved.*try later/.test(byTest("openai-not-saved")?.textContent ?? ""));
  await until("asked again, once the truth is read", () => byTest("openai-decline") && !(byTest("openai-decline") as HTMLButtonElement).disabled);
  refuse = false;
  await click(byTest("openai-decline")!);
  await until("the question gone", () => !byTest("openai-question"));
  assert.deepEqual(answers.map(a => a.agree), [false, false]);
  assert.deepEqual(settled, [{ account: USER_ID, stop: { source: "notice", lang: "en", mark: "mark-0" } }], "the lost no was settled as it was given, once");
});

test("Privacy & data shows the answer and changes it; a server without OpenAI shows nothing", async () => {
  await open("https://brain.example.test/privacy", { state: "agreed" });
  await until("the card", () => byTest("openai-card"));
  assert.match(byTest("openai-state")!.textContent!, /You agreed/);
  await click(byTest("openai-stop")!);
  await until("off", () => /None of your text is sent/.test(byTest("openai-state")?.textContent ?? ""));
  assert.deepEqual(answers, [{ account: USER_ID, agree: false, version: V, source: "settings", lang: "en", mark: "mark-0" }]);
  await click(byTest("openai-agree")!);
  await until("on again", () => /You agreed/.test(byTest("openai-state")?.textContent ?? ""));

  await open("https://brain.example.test/privacy", { state: "unknown" });
  await until("the card", () => byTest("openai-card"));
  assert.match(byTest("openai-state")!.textContent!, /can't tell right now whether your text goes to OpenAI/, "neither on nor off");
  assert.ok(byTest("openai-check") && byTest("openai-stop") && !byTest("openai-agree"), "a no can always be given");

  await open("https://brain.example.test/privacy");
  await until("the page", () => byTest("pause-toggle"));
  assert.ok(!byTest("openai-card") && !byTest("openai-question"));
});
