// An app's request opened by someone who has just signed up. What they ticked
// on the form reaches the server a few seconds after the sign-in, and until
// then the server refuses to connect an app. So nothing can be allowed before
// the page knows, and a refusal that passes never calls the app's link unusable.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, unmount, sleep, startApp, stopApp, until, click, button, byTest, STORAGE_KEY } from "../e2e/fake-app.js";

const Q = "client_id=c1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&state=s&code_challenge=x&code_challenge_method=S256";
const CLIENT = { client_name: "An app", redirect_host: "app.example.com", reserved_name: null, provider_domains: [], name_verified: false };
const UNUSABLE = /This link can't be used|Este enlace no se puede usar/;
let answers: Record<string, () => Response | Promise<Response>> = {}, decided: any[] = [], wentTo: string[] = [], started = false;
fake.api = (path, init) => {
  const p = path.split("?")[0];
  if (p === "/oauth/decision") decided.push(JSON.parse(String(init.body)));
  if (answers[p]) return answers[p]();
  if (p === "/oauth/client") return json(CLIENT);
  if (p === "/oauth/decision") return json({ redirect_to: "https://app.example.com/cb?code=1" });
  return undefined;
};
async function open(over: typeof answers) {
  answers = over; decided = []; wentTo = [];
  const ready = () => { localStorage.clear(); localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession())); window.location.assign = ((u: string) => { wentTo.push(u); }) as any; };
  if (!started) { started = true; await startApp({ url: `https://brain.example.test/connect?${Q}`, before: ready }); }
  else { await unmount(); ready(); window.history.replaceState(null, "", `/connect?${Q}`); await mount(); }
  await act(async () => { await sleep(60); });
}
after(async () => { if (started) await stopApp(); });
const page = () => document.body.textContent ?? "";
const allow = () => button("Allow read and write") ?? button(/^Allow/);
async function allowIt() { await click(await until("the box", () => byTest("beta-accept"))); await click(allow()); }

test("nothing can be allowed until the page knows whether the Terms are accepted", async () => {
  let go!: (r: Response) => void;
  await open({ "/me": () => new Promise<Response>(r => { go = r; }) });
  assert.equal(!!allow(), false, "no Allow yet");
  assert.ok(document.querySelector('[role="status"]')?.textContent, "the page says it is loading");
  await act(async () => { go(json(fakeMe({ legal: { blocked: false, ask: false, terms: "t", privacy: "p" } }))); await sleep(30); });
  await allowIt();
  await until("back to the app", () => wentTo.length);
  assert.equal(decided.length, 1);
});

test("with the Terms still to accept, that screen comes first", async () => {
  await open({ "/me": () => json(fakeMe({ legal: { blocked: true, ask: true, terms: "t", privacy: "p" } })) });
  await until("the accept screen", () => byTest("accept-terms"));
  assert.equal(!!allow(), false);
});

test("/me fails: the page says so with a way on, and the request is still there afterwards", async () => {
  await open({ "/me": () => json({ error: "internal error" }, 500) });
  await until("the problem", () => button("Try again"));
  assert.doesNotMatch(page(), UNUSABLE);
  answers = {};
  await click(button("Try again"));
  await allowIt();
  await until("back to the app", () => wentTo.length);
});

const PASSING: Record<string, () => Response> = {
  "no connection": () => { throw new TypeError("Failed to fetch"); },
  "the server's own trouble": () => json({ error: "internal error" }, 500),
  "too many requests": () => json({ error: "too_many_requests" }, 429),
};
for (const [how, fails] of Object.entries(PASSING)) test(`${how} while the app is looked up: Try again, never "can't be used"`, async () => {
  await open({ "/oauth/client": fails });
  await until("the error", () => byTest("error-retry"));
  assert.doesNotMatch(page(), UNUSABLE);
  answers = {};
  await click(byTest("error-retry"));
  await allowIt();
  await until("back to the app", () => wentTo.length);
});

test("Allow refused because the Terms aren't accepted yet: the buttons stay, and pressing again works", async () => {
  await open({ "/oauth/decision": () => json({ error: "accept the Terms and the Privacy Policy in the web app first", code: "legal_required" }, 403) });
  await allowIt();
  await until("the error", () => document.querySelector(".error"));
  assert.doesNotMatch(page(), UNUSABLE);
  answers = {};
  await click(allow());
  await until("back to the app", () => wentTo.length);
});

test("a link that really is no good still says so", async () => {
  await open({ "/oauth/client": () => json({ error: "redirect_uri does not match what this app registered" }, 400) });
  await until("the error", () => UNUSABLE.test(page()));
  assert.equal(!!allow(), false);
});
