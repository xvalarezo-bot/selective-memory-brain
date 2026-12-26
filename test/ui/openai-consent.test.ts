// The question about OpenAI in the web app: for whoever hasn't answered, and
// the card under Privacy & data.
// The real app in a made-up browser, against made-up answers.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, startApp, stopApp, until, click, byTest, USER_ID } from "../e2e/fake-app.js";

const V = "test-openai";
type State = "none" | "agreed" | "declined" | "withdrawn" | "unknown";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let rev = 0, open_ = false;
const openai = (state: State, over = {}) => ({ state, version: V, allowed: state === "agreed", ask: state === "none", clearing: false, rev, open: open_, ...over });
let now: State | undefined;
const answers: any[] = [], finished: any[] = [];
let refuse = false;
/** Holds the next check, until it is let go. */
let holdCheck: Promise<void> | null = null;
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); return { p, open: () => act(async () => { open(); await Promise.resolve(); }) }; };
/** A no the page has sent before is that one being finished: it is the very same request. */
const triedNos = new Set<string>();
const again = (b: any) => b.agree === false && triedNos.size === triedNos.add(b.id).size;
fake.api = async (path, init) => {
  if (path === "/me") return json(fakeMe(now ? { openai: openai(now) } : {}));
  if (path === "/disclaimer/accept") return json({}, 201);
  if (path === "/openai-consent/check") { assert.deepEqual(JSON.parse(String(init.body)), { account: USER_ID }); const h = holdCheck; holdCheck = null; await h; rev++; open_ = now !== "agreed"; return json({ ...openai(now!), ticket: open_ ? `ticket-${rev}` : null }); }
  if (path !== "/openai-consent") return;
  if (init.body === undefined) return json(openai(now!));
  const b = JSON.parse(String(init.body));
  if (again(b)) finished.push(b);
  else { answers.push(b); if (refuse) return json({ error: "try later" }, 503); }
  now = b.agree ? "agreed" : now === "agreed" ? "withdrawn" : "declined"; open_ = false;
  return json(openai(now));
};
const ready = (id: string) => { const b = byTest(id) as HTMLButtonElement | null; return b && !b.disabled && b; };
let started = false;
/** Opens the app fresh at `url`, signed in. */
async function open(url: string, o: { state?: State; check?: Promise<void> } = {}) {
  holdCheck = o.check ?? null;
  answers.length = finished.length = rev = 0; open_ = false; now = o.state; refuse = false;
  const session = fakeSession();
  if (started) await stopApp();
  started = true;
  await startApp({ url, session, openaiConsentVersion: V });
}
after(async () => { if (started) await stopApp(); });

test("someone who hasn't answered is asked, in full, while the app works; agreeing sends the wording they saw", async () => {
  const check = gate();
  await open("https://brain.example.test/memories", { state: "none", check: check.p });
  const q = await until("the question", () => byTest("openai-question"));
  // A no can be given at once; a yes once the page has a ticket for it.
  assert.ok(ready("openai-decline") && !ready("openai-agree"));
  await check.open();
  for (const re of [/OpenAI/, /every message your AI apps check/, /up to 8,000 characters/, /every search/, /each memory's summary/, /everything else works the same/, /change your answer any time/])
    assert.match(q.textContent!, re);
  assert.ok(q.querySelector('a[href^="/legal/privacy"]'));
  assert.ok(document.querySelector(".shell"), "the app is open behind no gate");
  await click(await until("a ticket", () => ready("openai-agree")));
  await until("the question gone", () => !byTest("openai-question"));
  assert.deepEqual(answers, [{ account: USER_ID, agree: true, version: V, source: "notice", lang: "en", ticket: "ticket-1" }]);
});

test("no is as easy as yes, and an answer that wasn't saved says so and stays asked", async () => {
  await open("https://brain.example.test/memories", { state: "none" });
  await until("the question", () => byTest("openai-question"));
  assert.equal(byTest("openai-agree")!.className, byTest("openai-decline")!.className, "neither answer is dressed up");
  refuse = true;
  await click(byTest("openai-decline")!);
  await until("the note", () => /couldn't tell whether your answer about OpenAI was saved.*try later/.test(byTest("openai-not-saved")?.textContent ?? ""));
  // The page finishes that very no by itself: the very same request.
  await until("the question gone", () => !byTest("openai-question"));
  assert.equal(answers.length, 1);
  assert.match(answers[0].id, UUID);
  assert.deepEqual(answers[0], { account: USER_ID, agree: false, version: V, source: "notice", lang: "en", id: answers[0].id });
  assert.deepEqual(finished, [answers[0]], "once");
  assert.equal(now, "declined");
  // A yes that wasn't saved stays asked: it is only looked for, never sent again.
  await open("https://brain.example.test/memories", { state: "none" });
  await until("the question", () => ready("openai-agree"));
  refuse = true; await click(byTest("openai-agree")!);
  await until("the note", () => /couldn't tell whether/.test(byTest("openai-not-saved")?.textContent ?? ""));
  await until("asked again, once the truth is known", () => ready("openai-agree"));
  assert.deepEqual([answers.length, finished.length, now], [1, 0, "none"]);
  refuse = false; await click(byTest("openai-agree")!);
  await until("the question gone", () => !byTest("openai-question"));
  assert.deepEqual(answers.map(a => a.ticket), ["ticket-1", "ticket-2"], "with a new ticket");
});

test("Privacy & data shows the answer and changes it; a server without OpenAI shows nothing", async () => {
  await open("https://brain.example.test/privacy", { state: "agreed" });
  await until("the card", () => byTest("openai-card"));
  assert.match(byTest("openai-state")!.textContent!, /You agreed/);
  const check = gate(); holdCheck = check.p;
  await click(byTest("openai-stop")!);
  await until("off", () => /None of your text is sent/.test(byTest("openai-state")?.textContent ?? ""));
  assert.deepEqual(answers, [{ account: USER_ID, agree: false, version: V, source: "settings", lang: "en", id: answers[0].id }]);
  assert.ok(byTest("openai-agree") && !ready("openai-agree"), "it is off at once, and a yes waits for a ticket");
  await check.open();
  await click(await until("a ticket", () => ready("openai-agree")));
  await until("on again", () => /You agreed/.test(byTest("openai-state")?.textContent ?? ""));

  await open("https://brain.example.test/privacy", { state: "unknown" });
  await until("the card", () => byTest("openai-card"));
  assert.match(byTest("openai-state")!.textContent!, /can't tell right now whether your text goes to OpenAI/, "neither on nor off");
  assert.ok(byTest("openai-check") && byTest("openai-stop") && !byTest("openai-agree"), "a no can always be given");

  await open("https://brain.example.test/privacy");
  await until("the page", () => byTest("pause-toggle"));
  assert.ok(!byTest("openai-card") && !byTest("openai-question"));
});
