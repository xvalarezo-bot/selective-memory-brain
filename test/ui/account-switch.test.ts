// Nothing one account did, typed, ticked or started in the web app counts for,
// or shows to, the next account in the same browser. The whole app in a made-up
// browser; the made-up server records whose token every request came with.
//
// What outlives a change of account, and what must become of it:
//   on a screen   everything typed, ticked, half done or shown once    gone
//   in the shell  the /me, the username, a note about an email's link  only its own account's
//   on its way    an app's approval, the export, a slow /me or accept  never acted on for the next account
//   in storage    ticks, the tour, a friend's code                     only its own account's, or gone
//   in between    a press before the page hears of the change          sent for nobody
// Kept on purpose, being the device's: language, theme, graph size and view.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, leaveInvite, inviteLeft, mount, unmount, sleep, startApp, stopApp, until, click, button, byTest, whoSent, EMAIL, OTHER_EMAIL, OTHER_USER_ID as B, STORAGE_KEY, USER_ID as A } from "../e2e/fake-app.js";

const MARK = "belongs to the first account";
const Q = "client_id=c1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&state=s&code_challenge=x&code_challenge_method=S256";
/** Every write and export that reached the server, and whose token it came with. */
const sent: { who: string; path: string; body: any }[] = [];
let mes: Record<string, object> = {}, answer: (path: string, who: string, body: any) => Response | Promise<Response> | undefined = () => undefined;
let wentTo: string[] = [], files = 0;
fake.api = async (path, init) => {
  const who = whoSent(new Headers(init.headers).get("Authorization"))?.sub ?? "nobody";
  const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
  if (init.method !== "GET" || path === "/export") sent.push({ who, path, body });
  const own = await answer(path, who, body) as Response | undefined; if (own) return own;
  if (path === "/me") return json(fakeMe({ id: who, email: who === A ? EMAIL : OTHER_EMAIL, tour_done: false, ...mes[who] }));
  if (path === "/profile") return who === A ? json({ username: "first_account", requests_qr_only: false }) : json({ error: "not now" }, 500);
  if (path.startsWith("/oauth/client")) return json({ client_name: "An app", redirect_host: "app.example.com", reserved_name: null, provider_domains: [], name_verified: false });
  if (path === "/oauth/decision") return json({ redirect_to: `https://app.example.com/cb?for=${who}` });
  if (path === "/tokens" && init.method === "POST") return json({ token: MARK, id: "t1", name: "x", scope: "read", expires_at: "2027-01-01T00:00:00Z" }, 201);
  if (path === "/projects") return json({ active: [], closed: [], staged: [], staged_count: 0 });
  if (path === "/rooms") return json({ rooms: [], apps: [] });
  if (path === "/friends") return json({ friends: [], incoming: [], outgoing: [], held: [] });
  if (path === "/export") return json({ format: "x" });
  if (init.method !== "GET") return json({}, 201);
};

const auth = () => fake.apiModule.supabase.auth;
const store = (s: object | null) => { if (s) auth().storage.setItem(STORAGE_KEY, JSON.stringify(s)); else auth().storage.removeItem(STORAGE_KEY); };
const first = () => fakeSession(), second = () => fakeSession({ other: true });
let started = false;
async function open(path: string, me: object = {}) {
  sent.length = 0; mes = { [A]: me, [B]: {} }; answer = () => undefined; wentTo = []; files = 0;
  if (!started) {
    started = true;
    // Opened from an email's link that no longer works: the first account is told so, on every opening in this file.
    await startApp({ url: `https://brain.example.test${path}#error=access_denied&error_code=otp_expired&error_description=x`, session: first(), before: () => {
        window.location.assign = ((u: string) => { wentTo.push(u); }) as any;
      window.HTMLAnchorElement.prototype.click = function (this: any) { if (this.download) files++; };
      URL.createObjectURL = (() => "blob:x") as any;
    } });
  } else { await unmount(); store(first()); for (const k of Object.keys(localStorage)) if (k.startsWith("pending-")) localStorage.removeItem(k); sessionStorage.clear(); window.history.replaceState(null, "", path); await mount(); }
  await settle();
}
after(async () => { if (started) await stopApp(); });
const settle = (ms = 40) => act(async () => { await sleep(ms); });
/** Tells the page as another window does: the sign-in is stored, and its message comes over the auth client's own channel. */
async function fromAnotherWindow(s: object | null) {
  store(s);
  const other = new BroadcastChannel(STORAGE_KEY);
  await act(async () => { other.postMessage({ event: s ? "SIGNED_IN" : "SIGNED_OUT", session: s }); await sleep(40); });
  other.close();
}
const here = (s: object | null) => { store(s); return act(async () => { await auth()._notifyAllSubscribers(s ? "SIGNED_IN" : "SIGNED_OUT", s, false); }); };
const WAYS: Record<string, () => Promise<void>> = {
  "another account on the same page": () => here(second()),
  "signed out, then another account": async () => { await here(null); await here(second()); },
  "another window signs in as someone else": () => fromAnotherWindow(second()),
};
const fields = () => [...document.querySelectorAll("input, textarea, select")] as HTMLInputElement[];
async function type(el: Element, value: string) {
  await act(async () => {
    const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
}
/** Puts the mark in every box that takes words and ticks every box that takes a tick. */
async function fillIn() {
  let n = 0;
  for (const el of fields()) {
    if (el.type === "checkbox") { if (!el.checked) { await click(el); n++; } }
    else if (["text", "password", "email", "search", ""].includes(el.type ?? "") || el instanceof window.HTMLTextAreaElement) { await type(el, MARK); n++; }
  }
  return n;
}
const left = () => [
  ...fields().filter(el => el.value === MARK).map(el => `typed in ${el.getAttribute("aria-label") ?? el.closest("label")?.textContent ?? el.type}`),
  ...fields().filter(el => el.type === "checkbox" && el.checked).map(el => `ticked: ${el.closest("label")?.textContent}`),
  ...(byTest("link-problem-signed-in") ? ["the note about the first account's link"] : []),
  ...(document.body.textContent!.includes(MARK) ? ["the words on the page"] : []),
  ...(document.body.textContent!.includes("first_account") ? ["the first account's username"] : []),
];

const LEGAL = { blocked: true, ask: true, terms: "t", privacy: "p" };
/** Each screen: how the first account leaves it, and how many boxes at least there were to fill. */
const SCREENS: Record<string, { at: string; me?: object; before?: () => Promise<unknown>; atLeast: number; other?: object }> = {
  "an app's request": { at: `/connect?${Q}`, atLeast: 1 },
  "an app's request, asking for the password": { at: `/connect?${Q}`, atLeast: 1, before: async () => {
    answer = p => (p === "/oauth/decision" ? json({ error: "sign in again", code: "reauth_required" }, 403) : undefined);
    await click(byTest("beta-accept")); await click(button("Allow read and write")); await until("the password", () => byTest("reauth")); } },
  "the accept screen": { at: "/memories", me: { legal: LEGAL }, atLeast: 3, other: { legal: LEGAL } },
  "the note about the Terms": { at: "/memories", me: { legal: { ...LEGAL, blocked: false } }, atLeast: 2, other: { legal: { ...LEGAL, blocked: false } } },
  "the first memory": { at: "/welcome", me: { settings: { paused: false, onboarded: false, review_writes: true }, tour_done: true }, atLeast: 2, other: { settings: { paused: false, onboarded: false, review_writes: true }, tour_done: true } },
  "a new memory": { at: "/memories", atLeast: 2, before: () => click(button("New memory")) },
  "to-dos": { at: "/todos", atLeast: 1 }, "recall": { at: "/recall", atLeast: 1 },
  "projects": { at: "/projects", atLeast: 1 }, "rooms": { at: "/rooms", atLeast: 1 },
  "connected apps": { at: "/connect-apps", atLeast: 1 },
  "a token shown once": { at: "/connect-apps", atLeast: 1, before: async () => { await type(fields().find(f => f.type !== "checkbox" && f.type !== "radio")!, "x"); await click(document.querySelector('form button[type="submit"]')); await until("the token", () => document.body.textContent!.includes(MARK)); } },
  "deleting the account": { at: "/privacy", atLeast: 1 }, "the password": { at: "/profile", atLeast: 3 },
};
for (const [way, change] of Object.entries(WAYS)) test(`${way}: no screen keeps what the first account typed, ticked or was shown`, async () => {
  const bad: string[] = [];
  for (const [screen, s] of Object.entries(SCREENS)) {
    await open(s.at, s.me); mes[B] = s.other ?? {};
    await s.before?.();
    const n = await fillIn();
    if (n < s.atLeast) bad.push(`${screen}: only ${n} boxes to fill`);
    if (s.at === "/todos" && !byTest("link-problem-signed-in")) bad.push("the first account isn't told about its link");
    const before = sent.length;
    answer = () => undefined;
    await change(); await settle();
    const now = left(); if (now.length) bad.push(`${screen}: ${now.join("; ")}`);
    if (byTest("reauth")) bad.push(`${screen}: still asks for the first account's password`);
    // The change by itself sends nothing in anyone's name.
    if (sent.length !== before) bad.push(`${screen}: sent ${JSON.stringify(sent.slice(before))}`);
  }
  assert.deepEqual(bad, []);
});

test("a box that agrees to something starts empty with each new sign-in, the same account's too", async () => {
  for (const [at, me] of [[`/connect?${Q}`, {}], ["/memories", { legal: LEGAL }], ["/memories", { legal: { ...LEGAL, blocked: false } }]] as const) {
    await open(at, me); await fillIn();
    assert.ok(fields().some(f => f.checked));
    // A new token of the same sign-in is not a new sign-in.
    await here(fakeSession({ n: 3 })); await settle(); assert.ok(fields().some(f => f.checked), `${at}: a refreshed token changes nothing`);
    await here(fakeSession({ sid: "sid-2" })); await settle(); assert.deepEqual(left().filter(l => l.startsWith("ticked")), [], `${at} ${JSON.stringify(me)} ${!!byTest("beta-gate")} ${!!byTest("legal-note")}`);
  }
});

test("after a change, the next account's own box is what counts, once", async () => {
  await open(`/connect?${Q}`);
  await click(byTest("beta-accept")); await here(second()); await until("the request", () => byTest("beta-accept"));
  await click(button("Allow read and write")); await settle();
  assert.deepEqual([sent, wentTo], [[], []], "nothing is approved, or recorded as read, on the first account's tick");
  assert.ok(document.getElementById("beta-accept-first"), "it asks for theirs");
  await click(byTest("beta-accept")); await click(button("Allow read and write")); await settle();
  assert.deepEqual(sent.map(s => [s.who, s.path, s.body.approve, s.body.accept]), [[B, "/oauth/decision", true, "test"]]);
  assert.deepEqual(wentTo, [`https://app.example.com/cb?for=${B}`]);
});

test("a press before the page has heard of the change is sent for nobody", async () => {
  const bad: string[] = [];
  const PRESSES: Record<string, { at: string; me?: object; press: () => Promise<unknown> }> = {
    "Allow": { at: `/connect?${Q}`, press: async () => { await click(byTest("beta-accept")); store(second()); await click(button("Allow read and write")); } },
    "Don't allow": { at: `/connect?${Q}`, press: async () => { store(second()); await click(button("Deny")); } },
    "Accept, beta notice": { at: "/memories", me: { disclaimer: { version: "test", accepted: false, accepted_at: null } }, press: async () => { store(second()); await click(byTest("beta-accept")); } },
    "Accept, Terms": { at: "/memories", me: { legal: LEGAL }, press: async () => { await fillIn(); store(second()); await click(byTest("beta-accept")); } },
    "Skip the tour": { at: "/welcome", me: { settings: { paused: false, onboarded: false, review_writes: true } }, press: async () => { store(second()); await click(byTest("tour-skip")); } },
    "Pause": { at: "/privacy", press: async () => { store(second()); await click(byTest("pause-toggle")); } },
    "Export": { at: "/privacy", press: async () => { store(second()); await click(button("Export JSON")); } },
    "Sign out": { at: `/connect?${Q}`, press: async () => { store(second()); await click(button("Sign out")); } },
  };
  for (const [what, p] of Object.entries(PRESSES)) {
    await open(p.at, p.me); const outs = fake.logoutCalls.length;
    await p.press(); await settle(80);
    if (sent.length) bad.push(`${what}: sent ${JSON.stringify(sent)}`);
    if (fake.logoutCalls.length !== outs || !JSON.parse(auth().storage.getItem(STORAGE_KEY) ?? "null")) bad.push(`${what}: signed the second account out`);
    if (wentTo.length || files) bad.push(`${what}: went on`);
    // Then the page hears of it, and the second account finds nothing of the press.
    mes[B] = p.me ?? {}; if (what !== "Sign out") await fromAnotherWindow(second());
    await until(`${what}: the second account`, () => fake.calls.some(c => c.path === "/me" && whoSent(c.auth)?.sub === B) || byTest("signed-in-email")?.textContent === OTHER_EMAIL);
    await settle(); if (sent.length || left().length || (byTest("tour") === null) === (what === "Skip the tour")) bad.push(`${what}: then ${JSON.stringify([sent, left()])}`);
    fake.calls.length = 0; localStorage.removeItem(`pending-tour-done-${A}`);
  }
  assert.deepEqual(bad, []);
});

test("a press belongs to the account on the page at that moment, however long reading the sign-in takes", async () => {
  const getSession = auth().getSession;
  try {
    for (const [reads, wanted] of [["the second account's sign-in", []], ["the first account's sign-in", [A]]] as const) {
      await open("/privacy");
      let go!: () => void, asked = 0; const held = new Promise<void>(r => { go = r; });
      auth().getSession = async () => { if (++asked === 1) { await held; return { data: { session: wanted.length ? first() : second() }, error: null }; } return { data: { session: second() }, error: null }; };
      await click(byTest("pause-toggle")); await until("the read", () => asked);
      // The page is the second account's by the time the read comes back.
      await here(second()); go(); await settle(80);
      assert.deepEqual(sent.map(s => s.who), wanted, reads);
      auth().getSession = getSession;
    }
  } finally { auth().getSession = getSession; }
});

test("an answer that comes back after the change is never handed to the next account", async () => {
  for (const change of Object.values(WAYS)) {
    const held = () => { let go!: () => void; const p = new Promise<void>(r => { go = r; }); return { p, go }; };
    let h = held();
    await open(`/connect?${Q}`); answer = async (p, who) => { if (p === "/oauth/decision" && who === A) await h.p; return undefined as any; };
    await click(byTest("beta-accept")); await click(button("Allow read and write")); await settle();
    await change(); h.go(); await settle();
    assert.deepEqual([sent.map(s => s.who), wentTo], [[A], []], "approved for the first, and the second isn't sent on with it");
    assert.equal((byTest("beta-accept") as HTMLInputElement).checked, false);

    h = held(); await open("/privacy"); answer = async (p, who) => { if (p === "/export" && who === A) await h.p; return undefined as any; };
    await click(button("Export JSON")); await settle(); await change(); h.go(); await settle();
    assert.equal(files, 0, "the first account's file isn't given to the second");

    // The first account's /me, slower than the second's.
    h = held(); await open("/memories", { memory_count: 777 }); answer = async (p, who) => { if (p === "/me" && who === A) await h.p; return undefined as any; };
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange") as any); });
    await change(); await until("the second account", () => document.querySelector(".shell")); h.go(); await settle();
    assert.ok(!/777|first_account/.test(document.body.textContent!) && document.body.textContent!.includes(OTHER_EMAIL));
  }
  await open("/privacy"); await click(button("Export JSON")); await settle(); assert.equal(files, 1, "its own file it does get");
});

test("half of an accept saved for the first account doesn't pass for the second's", async () => {
  await open("/memories", { legal: LEGAL }); mes[B] = { legal: LEGAL };
  await fillIn(); let n = 0; answer = p => (p === "/me" && n++ < 9 ? json({ error: "not now" }, 500) : undefined);
  await click(byTest("beta-accept")); await settle();
  assert.deepEqual([...sent].map(s => [s.who, s.path]), [[A, "/legal/accept"]]);
  answer = () => undefined; sent.length = 0;
  await here(second()); await until("their screen", () => byTest("beta-gate"));
  await click(byTest("beta-accept")); await settle(); assert.equal(sent.length, 0, "not without their ticks");
  await fillIn(); mes[B] = {}; await click(byTest("beta-accept")); await settle();
  assert.deepEqual(sent.map(s => [s.who, s.path, s.body.account]), [[B, "/legal/accept", B]]);
});

test("what waits in the browser for the first account isn't sent or shown for the second", async () => {
  const NEW = { settings: { paused: false, onboarded: false, review_writes: true } };
  for (const [way, change] of Object.entries(WAYS)) {
    await open("/welcome", NEW); mes[B] = NEW;
    sessionStorage.setItem("pending-disclaimer-accept", JSON.stringify({ version: "test", lang: "en", email: EMAIL }));
    localStorage.setItem("pending-legal-accept", JSON.stringify({ email: EMAIL, lang: "en", at: Date.now() }));
    localStorage.setItem(`pending-tour-done-${A}`, "1"); leaveInvite();
    await change(); await until("their introduction", () => byTest("tour")); await settle();
    assert.deepEqual(sent, [], way);
    assert.equal(inviteLeft(), null, `${way}: a friend's code opened by the first`);
    assert.equal(localStorage.getItem(`pending-tour-done-${A}`), "1", "kept for the first account");
    localStorage.clear();
  }
});

test("skipping the tour with no connection: it doesn't come back, it is saved when there is one, and only for that account", async () => {
  const NEW = { settings: { paused: false, onboarded: false, review_writes: true } };
  for (const [how, back] of [["no connection", "online"], ["the server fails", "visibilitychange"], ["no connection", "opened again"]] as const) {
    await open("/welcome", NEW); mes[B] = NEW;
    const down = (p: string) => { if (p !== "/onboarding/tour") return undefined; if (how === "no connection") throw new TypeError("fetch failed"); return json({ error: "not now" }, 500); };
    answer = down;
    await click(byTest("tour-skip")); await until("the first memory", () => !byTest("tour"));
    for (let i = 0; i < 2; i++) { await unmount(); await mount(); await until("the introduction", () => document.querySelector(".progress")); assert.ok(!byTest("tour"), `${how}: reload ${i + 1}`); }
    await here(second()); await until("the second account's tour", () => byTest("tour"));
    await here(first()); await until("the first account", () => document.querySelector(".progress") && !byTest("tour"));
    // Connected again: saved once, whether the app is opened again, looked at again or only told that it is online.
    sent.length = 0; answer = p => { if (p !== "/onboarding/tour") return undefined; mes[A] = { ...NEW, tour_done: true }; return json({ tour_done: true }); };
    if (back === "opened again") { await unmount(); await mount(); }
    else await act(async () => { (back === "online" ? window : document).dispatchEvent(new window.Event(back) as any); });
    await settle(80);
    assert.deepEqual(sent.map(s => [s.who, s.path, s.body]), [[A, "/onboarding/tour", { account: A }]], how);
    assert.equal(localStorage.length === 0 || localStorage.getItem(`pending-tour-done-${A}`) === null, true, "nothing waits any more");
  }
});

// ------------------------------------------------ a day is a day in every window
test("ticks that wait are erased after a day by whichever window is still open", async () => {
  const DAY = 24 * 3600_000, KEY = "pending-legal-accept";
  const put = (age: number) => localStorage.setItem(KEY, JSON.stringify({ email: "x@example.com", lang: "en", at: Date.now() - age }));
  /** Another window changed the storage; this one only gets the browser's event. */
  const heard = (key: string | null = KEY) => act(async () => { window.dispatchEvent(new window.StorageEvent("storage", { key }) as any); });
  const gone = async (what: string) => { await until(what, () => localStorage.getItem(KEY) === null, 1500); };
  const signedOut = async () => { await open("/"); localStorage.clear(); await here(null); await settle(); };
  await signedOut(); put(DAY - 250); await heard(); assert.ok(localStorage.getItem(KEY)); await gone("written by another window, which then closed");
  await signedOut(); put(0); await heard(); put(DAY - 250); await heard(); await gone("changed by another window to one that ends sooner");
  await signedOut(); put(DAY - 250); await heard(); put(0); await heard(); await settle(400); assert.ok(localStorage.getItem(KEY), "changed to a newer one: it gets its own day"); 
  await signedOut(); put(DAY - 250); await heard(); localStorage.removeItem(KEY); await heard(null); put(0); await settle(400); assert.ok(localStorage.getItem(KEY), "taken away, and a new one written since: the old end doesn't reach it");
  await signedOut(); put(DAY + 1); await heard(); assert.equal(localStorage.getItem(KEY), null, "over already");
  // A tab the browser put to sleep heard and timed nothing: coming back to it is enough.
  for (const [target, name] of [[document, "visibilitychange"], [window, "pageshow"]] as const) {
    await signedOut(); put(DAY + 1); await act(async () => { target.dispatchEvent(new window.Event(name) as any); });
    assert.equal(localStorage.getItem(KEY), null, name);
  }
});
