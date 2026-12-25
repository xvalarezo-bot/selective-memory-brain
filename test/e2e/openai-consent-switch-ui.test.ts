// An answer about OpenAI belongs to the account and the sign-in it was given
// on. If another account signs in on this browser (another tab does that),
// nothing is sent for either one, and the person is told it wasn't saved.
// The real app in a made-up browser; the made-up server keeps an answer per
// account, for whoever the request was really sent as.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, go, json, sleep, startApp, stopApp, until, click, byTest, whoSent, EMAIL, OTHER_EMAIL, OTHER_USER_ID, STORAGE_KEY, SUPABASE, USER_ID } from "./fake-app.js";

const V = "test-openai";
const PENDING = "pending-openai-agree";
type State = "none" | "agreed" | "declined" | "withdrawn";
/** What the made-up server holds, by account. */
let held: Record<string, State> = {};
/** Every answer that reached it: whose token it came with, and what it said. */
type Sent = { sub: string; session_id?: string; n: number; body: any };
let sent: Sent[] = [];
/** Runs as an answer arrives, before it is dealt with; may answer in its place. */
let arriving: ((auth: string | null) => Response | undefined | Promise<Response | undefined>) | null = null;
let accept: (() => Promise<void>) | null = null;
let meAs: string | null = null;
const view = (state: State) => ({ state, version: V, allowed: state === "agreed", ask: state === "none", clearing: false });
const authOf = (init: RequestInit) => new Headers(init.headers).get("Authorization");
fake.api = async (path, init) => {
  if (path === "/disclaimer/accept") { await accept?.(); return json({}, 201); }
  const who = whoSent(authOf(init));
  if (path === "/me") {
    const id = meAs ?? who!.sub;
    return json(fakeMe({ id, email: id === USER_ID ? EMAIL : OTHER_EMAIL, openai: view(held[id]) }));
  }
  if (path !== "/openai-consent") return;
  const body = JSON.parse(String(init.body));
  const instead = await arriving?.(authOf(init));
  if (instead) return instead;
  sent.push({ ...who!, body });
  held[who!.sub] = body.agree ? "agreed" : held[who!.sub] === "agreed" ? "withdrawn" : "declined";
  return json(view(held[who!.sub]));
};
beforeEach(() => { held = { [USER_ID]: "none", [OTHER_USER_ID]: "none" }; sent = []; arriving = null; accept = null; meAs = null; fake.refresh = () => json(fakeSession({ n: 1 })); });

let started = false;
/** The auth client's own storage: one for the whole file, as the client is. */
const stored = (s: object | null) => {
  const storage = fake.apiModule.supabase.auth.storage;
  if (s) storage.setItem(STORAGE_KEY, JSON.stringify(s)); else storage.removeItem(STORAGE_KEY);
};
async function open(path: string, session: object | null, before?: () => void) {
  // The client stays for the whole file; its channel to other tabs was closed with the page.
  // A note left by the test before is dismissed: it must not pass for this one's.
  if (started) { if (note()) await click(byTest("openai-not-saved-ok")!); await stopApp(); fake.apiModule.supabase.auth.broadcastChannel = null; }
  const again = started;
  started = true;
  await startApp({ url: `https://brain.example.test${path}`, session, openaiConsentVersion: V, before: () => { if (again) stored(session); before?.(); } });
}
after(async () => { if (started) await stopApp(); });
/** The page hears about the sign-in now in storage, as it does from another tab. */
const heard = (s: object | null) => act(async () => { await fake.apiModule.supabase.auth._notifyAllSubscribers(s ? "SIGNED_IN" : "SIGNED_OUT", s, false); });
const other = () => fakeSession({ other: true });
/** Long enough for an answer to have gone out, were it going to. */
const settled = () => act(async () => { await sleep(120); });
const note = () => byTest("openai-not-saved");

for (const [name, press, agree] of [["agree", "openai-agree", true], ["no", "openai-decline", false]] as const) {
  test(`the question (${name}): another account signs in before the press, so nothing is saved for either`, async () => {
    await open("/memories", fakeSession());
    await until("the question", () => byTest("openai-question"));
    stored(other());
    await click(byTest(press)!);
    await settled();
    assert.deepEqual(sent, [], `"agree: ${agree}" went out for an account that wasn't asked`);
    assert.deepEqual(held, { [USER_ID]: "none", [OTHER_USER_ID]: "none" });
    await until("told it wasn't saved", note);
    // The page moves to the other account: still told, and that account gets its own question.
    await heard(other());
    await until("the other account's question", () => byTest("openai-question"));
    assert.match(note()!.textContent!, /not saved/);
    await click(byTest("openai-agree")!);
    await until("answered", () => !byTest("openai-question"));
    assert.deepEqual(held, { [USER_ID]: "none", [OTHER_USER_ID]: "agreed" });
  });
}

test("stopping: another account signs in before the press, so neither is changed and nobody is told it stopped", async () => {
  held = { [USER_ID]: "agreed", [OTHER_USER_ID]: "agreed" };
  await open("/privacy", fakeSession());
  await until("the card", () => byTest("openai-stop"));
  stored(other());
  await click(byTest("openai-stop")!);
  await settled();
  assert.deepEqual(sent, []);
  assert.deepEqual(held, { [USER_ID]: "agreed", [OTHER_USER_ID]: "agreed" });
  await until("told it didn't stop", note);
  assert.match(note()!.textContent!, /still on for that account/);
  assert.ok(!/None of your text is sent/.test(byTest("openai-state")?.textContent ?? ""));
  // Over the other account's own card as well, which may truly say it is off.
  held[OTHER_USER_ID] = "declined";
  await heard(other());
  await until("the other account's card", () => /None of your text is sent/.test(byTest("openai-state")?.textContent ?? ""));
  assert.match(note()!.textContent!, /still on for that account/);
});

/** Fills in the sign-up form with the box ticked and sends it; `reply` answers the auth server's part. */
async function signUp(email: string, reply: () => object) {
  const inner = globalThis.fetch;
  const patched = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    return url.startsWith(`${SUPABASE}/auth/v1/signup`) ? json(reply()) : inner(input, init);
  }) as typeof fetch;
  globalThis.fetch = patched; (window as any).fetch = patched;
  await until("the form", () => byTest("beta-signin"));
  await click([...document.querySelectorAll('[role="tab"]')][1] as HTMLElement);
  const set = async (el: HTMLInputElement, v: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
  await set(document.querySelector('input[type="email"]') as HTMLInputElement, email);
  await set(document.querySelector('input[type="password"]') as HTMLInputElement, "correct horse battery staple");
  await click(byTest("beta-accept")!);
  await click(await until("the box", () => byTest("openai-box")));
  await click(document.querySelector('button[type="submit"]') as HTMLElement);
}
const newUser = () => ({ ...fakeSession().user, identities: [{ id: "x" }] });
const confirmed = async (s: object) => { stored(s); await heard(s); };

test("the box at sign-up: another account signs in while the first session starts, so nobody has agreed", async () => {
  await open("/", null);
  await signUp(EMAIL, newUser);
  await until("asked to confirm", () => byTest("confirm-note"));
  let release!: () => void;
  const held_ = new Promise<void>(r => { release = r; });
  let waiting = false;
  accept = () => { waiting = true; return held_; };
  await confirmed(fakeSession());
  await until("the notice being accepted", () => waiting);
  stored(other());
  await act(async () => { release(); await sleep(50); });
  await settled();
  assert.deepEqual(sent, []);
  assert.deepEqual(held, { [USER_ID]: "none", [OTHER_USER_ID]: "none" });
  await until("told it wasn't saved", note);
  await heard(other());
  await until("the other account's question", () => byTest("openai-question"));
  assert.equal(window.sessionStorage.getItem(PENDING), null);
});

test("the box at sign-up speaks only for the account that sign-up made", async () => {
  // Another account signs in from the same tab before the new one is confirmed.
  await open("/", null);
  await signUp(EMAIL, newUser);
  await until("asked to confirm", () => byTest("confirm-note"));
  await confirmed(other());
  await until("the other account's question", () => byTest("openai-question"));
  assert.deepEqual(sent, []);
  // The same address, but an account the sign-up didn't make.
  await open("/", null);
  await signUp(OTHER_EMAIL, newUser);
  await until("asked to confirm", () => byTest("confirm-note"));
  await confirmed(other());
  await until("the question", () => byTest("openai-question"));
  assert.deepEqual(sent, []);
  // The account it did make.
  await open("/", null);
  await signUp(EMAIL, newUser);
  await until("asked to confirm", () => byTest("confirm-note"));
  await confirmed(fakeSession());
  await until("the app", () => document.querySelector(".shell"));
  assert.deepEqual((sent as Sent[]).map(x => [x.sub, x.body.account, x.body.agree, x.body.source]), [[USER_ID, USER_ID, true, "signup"]]);
  assert.ok(!byTest("openai-question") && !note());
});

test("the box at sign-up counts when the sign-up signs in at once", async () => {
  await open("/", null);
  // The session is announced before the sign-up says which account it made, and
  // here that takes a while longer: the tick waits for it.
  const { data } = fake.apiModule.supabase.auth.onAuthStateChange(async () => { await sleep(150); });
  await signUp(EMAIL, () => ({ ...fakeSession(), user: newUser() }));
  await until("the app", () => document.querySelector(".shell"));
  data.subscription.unsubscribe();
  assert.deepEqual((sent as Sent[]).map(x => [x.sub, x.body.agree]), [[USER_ID, true]]);
  assert.ok(!byTest("openai-question"));
});

test("a new sign-in of the same account, or none at all, stops the answer too", async () => {
  await open("/memories", fakeSession());
  await until("the question", () => byTest("openai-question"));
  stored(fakeSession({ sid: "sid-2", n: 2 }));
  await click(byTest("openai-agree")!);
  await until("told it wasn't saved", note);
  assert.deepEqual(sent, []);
  // Given again on the sign-in that is there now, it is saved, and the note goes.
  await heard(fakeSession({ sid: "sid-2", n: 2 }));
  await click(await until("the question", () => byTest("openai-question") && byTest("openai-agree")));
  await until("answered", () => !byTest("openai-question"));
  assert.deepEqual((sent as Sent[]).map(x => x.session_id), ["sid-2"]);
  assert.ok(!note());

  held[USER_ID] = "agreed"; sent = [];
  await open("/privacy", fakeSession());
  await until("the card", () => byTest("openai-stop"));
  stored(null);
  await click(byTest("openai-stop")!);
  await until("told it didn't stop", note);
  await heard(null);
  await until("the sign-in form", () => byTest("beta-signin"));
  assert.match(note()!.textContent!, /was not stopped/);
  assert.equal(held[USER_ID], "agreed");
  await click(byTest("openai-not-saved-ok")!);
  assert.ok(!note());
});

test("a token refresh carries the answer over only on the same sign-in", async () => {
  // The token is refused once, then refreshed for the same sign-in: saved, once.
  await open("/memories", fakeSession());
  await until("the question", () => byTest("openai-question"));
  arriving = auth => (whoSent(auth)!.n === 0 ? json({ error: "unauthorized" }, 401) : undefined);
  await click(byTest("openai-agree")!);
  await until("answered", () => !byTest("openai-question"));
  assert.deepEqual((sent as Sent[]).map(x => [x.sub, x.session_id, x.n]), [[USER_ID, "sid-1", 1]]);
  // Another account signs in while the first try is out, or during the refresh: not sent again.
  for (const when of ["the first try", "the refresh"]) {
    held = { [USER_ID]: "none", [OTHER_USER_ID]: "none" }; sent = [];
    await open("/memories", fakeSession());
    await until("the question", () => byTest("openai-question"));
    arriving = () => { if (when === "the first try") stored(other()); return json({ error: "unauthorized" }, 401); };
    fake.refresh = () => { stored(other()); return json(fakeSession({ other: true, n: 1 })); };
    await click(byTest("openai-agree")!);
    if (when === "the first try") assert.match((await until("told it wasn't saved", note)).textContent!, /not saved for any account/);
    else {
      // The refresh came to nothing: said under the question, and over the next screen once the page moves on.
      await until("the error", () => byTest("openai-question")?.querySelector('[role="alert"]'));
      assert.ok(!note());
      await heard(other());
      assert.match((await until("still told", note)).textContent!, /couldn't tell whether/);
    }
    assert.deepEqual(sent, [], when);
  }
});

test("a page that has moved on sends nothing, even while the old sign-in can still be read", async () => {
  await open("/memories", fakeSession());
  await until("the question", () => byTest("openai-question"));
  const storage = fake.apiModule.supabase.auth.storage, inner = storage.getItem;
  // Between the press and the send, the page hears of another account; storage still has the first.
  Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: async () => {
    Object.defineProperty(storage, "getItem", { configurable: true, writable: true, value: inner });
    await fake.apiModule.supabase.auth._notifyAllSubscribers("SIGNED_IN", other(), false);
    await sleep(20);
    return JSON.stringify(fakeSession());
  } });
  await click(byTest("openai-agree")!);
  await until("told it wasn't saved", note);
  assert.deepEqual(sent, []);
});

test("the server refusing it for another account is not saved either", async () => {
  await open("/memories", fakeSession());
  await until("the question", () => byTest("openai-question"));
  arriving = () => json({ error: "this answer was given for another account, so it was not saved", code: "account_changed" }, 409);
  await click(byTest("openai-agree")!);
  await until("told it wasn't saved", note);
});

test("an answer already on its way when the page moves on: it counts for its own account, and a lost one says it can't tell", async () => {
  await open("/memories", fakeSession());
  await until("the question", () => byTest("openai-question"));
  let release!: (r?: Response) => void;
  arriving = () => new Promise(r => { release = r; });
  await click(byTest("openai-agree")!);
  stored(other()); await heard(other());
  arriving = null;
  await act(async () => { release(); await sleep(50); });
  assert.deepEqual(held, { [USER_ID]: "agreed", [OTHER_USER_ID]: "none" });
  assert.ok(!note());

  held = { [USER_ID]: "agreed", [OTHER_USER_ID]: "none" };
  await open("/privacy", fakeSession());
  await until("the card", () => byTest("openai-stop"));
  arriving = () => new Promise(r => { release = r; });
  await click(byTest("openai-stop")!);
  stored(other()); await heard(other());
  await act(async () => { release(json({ error: "try later" }, 503)); await sleep(50); });
  await until("told it can't tell", note);
  assert.match(note()!.textContent!, /couldn't tell whether/);
});

test("moving to another screen doesn't stop an answer, and nothing is asked about an account the page isn't showing", async () => {
  held[USER_ID] = "agreed";
  await open("/privacy", fakeSession());
  await until("the card", () => byTest("openai-stop"));
  await act(async () => { byTest("openai-stop")!.click(); });
  await go("/todos");
  await settled();
  assert.equal(held[USER_ID], "withdrawn");
  assert.ok(!note());

  held = { [USER_ID]: "none", [OTHER_USER_ID]: "none" };
  meAs = OTHER_USER_ID;   // read just after a switch the page hasn't heard of
  await open("/memories", fakeSession());
  await until("the app", () => document.querySelector(".shell"));
  assert.ok(!byTest("openai-question"));
});
