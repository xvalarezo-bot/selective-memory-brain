// One press, several steps: it sends something, waits for the answer, and goes on
// (a second request, the list read again, another page, something kept in the browser).
// Here the server saves the first step and its answer is held while another account
// takes the page over. Once it arrives, nothing more may happen: nothing sent, nobody
// signed out, nothing drawn, moved or kept for the account that is here now.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, unmount, sleep, startApp, stopApp, until, click, button, byTest, whoSent, INVITE_CODE, leaveInvite, EMAIL, OTHER_EMAIL, OTHER_USER_ID as B, STORAGE_KEY, SUPABASE, USER_ID as A } from "../e2e/fake-app.js";
import { MIN_AGE, PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-versions.js";

const NOW = "2026-12-01T12:00:00Z", ID = "00000000-0000-4000-8000-000000000001", OTHER = "00000000-0000-4000-8000-000000000002";
const LEGAL = { blocked: true, ask: true, terms: "t", privacy: "p" }, BETA = { version: "test", accepted: false, accepted_at: null };
const NEW = { settings: { paused: false, onboarded: false, review_writes: true } };
const Q = "client_id=c1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&state=s&code_challenge=x&code_challenge_method=S256";
const memory = (over: object = {}) => ({ id: ID, actor: "App", type: "semantic", summary: "Made-up memory", body: "A made-up note.", salience: 0.5, strength: 1, fire_count: 0, version: 1,
  status: "active", created_at: NOW, updated_at: NOW, last_fired_at: null, cues: [{ id: OTHER, kind: "semantic", cue_text: "made up", auto: false, fires_after: null, fired_at: null }], valence: 0, claim_kind: null, evidence_count: 0,
  archive_reason: null, archived_at: null, superseded_by: null, staged_supersedes: [], staged_reason: null, owner_approved: false, ...over });
const todo = { id: ID, text: "Made-up errand", due_on: null, status: "open", added_by: "web", completed_by: null, created_at: NOW, completed_at: null };
const project = { id: ID, title: "Made-up project", goal: null, status: "active", steps: [], next_step: null, blockers: [], decisions: [], opened_by: "web", closed_by: null, outcome_memory_id: null, created_at: NOW, updated_at: NOW, closed_at: null };

/** What the server saved, and for whom. */
const saved: { who: string; what: string; body: any }[] = [];
let mes: Record<string, object> = {}, wentTo: string[] = [], files = 0, answer: (path: string, method: string, who: string) => unknown = () => undefined;
/** The first answer that matches waits here until it is let go. */
let held: { is: RegExp; hit: boolean; wait: Promise<void>; go: () => void; fails: boolean } | null = null;
const holdNext = (is: RegExp, fails = false) => { let go!: () => void; const wait = new Promise<void>(r => { go = r; }); held = { is, hit: false, wait, go, fails }; };
/** Gives the answer to send instead, when the one held is a failure. */
const holding = async (what: string) => {
  const h = held; if (!h || h.hit || !h.is.test(what)) return undefined;
  h.hit = true; await h.wait;
  return h.fails ? json({ error: "a made-up reason", code: "memory_changed", memory_id: ID }, 409) : undefined;
};
fake.api = async (path, init) => {
  const who = whoSent(new Headers(init.headers).get("Authorization"))?.sub ?? "nobody", p = path.split("?")[0], what = `${init.method} ${p}`;
  const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
  let own = await answer(p, init.method, who) as object | undefined;
  if (!own) own = p === "/me" ? fakeMe({ id: who, email: who === A ? EMAIL : OTHER_EMAIL, tour_done: false, ...mes[who] })
    : p.startsWith("/oauth/client") ? { client_name: "An app", redirect_host: "app.example.com", reserved_name: null, provider_domains: [], name_verified: false }
    : what === "POST /oauth/decision" ? { redirect_to: "https://app.example.com/cb" }
    : what === "POST /projects" ? { ...project, id: OTHER } : p === "/projects" ? { active: [], closed: [], staged: [], staged_count: 0 }
    : what === "POST /tokens" ? { token: "shown once", id: ID, name: "x", scope: "read", expires_at: NOW }
    : what === "POST /rooms" ? { room: { id: ID, topic: "x", state: "open", opened_by: "web", opened_at: NOW, closed_at: null, closed_by: null, summary_memory_id: null } }
    : p === "/rooms" ? { rooms: [], apps: [] } : p === "/friends" ? { friends: [], incoming: [], outgoing: [], held: [] } : p === "/blocks" ? { blocked: [] } : p === "/invites" ? { invites: [] }
    : p === "/export" ? { format: "x" } : p === "/dreams" ? { dreams: [] } : p === "/import/runs" ? { id: ID, status: "running", pieces: 1, memory_pieces: 1, memories: 1, done: [], totals: {} }
    : p === "/invites/peek" ? { owner: { username: "somebody", previous_username: null }, kind: "link" } : p === "/invites/redeem" ? { result: "requested", with: { username: "somebody", previous_username: null } }
    : init.method !== "GET" ? {} : undefined;
  if (init.method !== "GET" && p !== "/links/among" && p !== "/invites/peek" && p !== "/sweep") saved.push({ who, what, body });
  const failed = await holding(what); if (failed) return failed;
  return own instanceof Response ? own : own && json(own);
};
const auth = () => fake.apiModule.supabase.auth;
const signedInKey = () => fake.apiModule.signInKey(JSON.parse(localStorage.getItem(STORAGE_KEY)!)) as string;
const store = (s: object | null) => { if (s) auth().storage.setItem(STORAGE_KEY, JSON.stringify(s)); else auth().storage.removeItem(STORAGE_KEY); };
const first = () => fakeSession(), second = () => fakeSession({ other: true });
const settle = (ms = 40) => act(async () => { await sleep(ms); });
const here = (s: object | null) => { store(s); return act(async () => { await auth()._notifyAllSubscribers(s ? "SIGNED_IN" : "SIGNED_OUT", s, false); }); };
const WAYS: Record<string, () => Promise<void>> = {
  "another account on the same page": () => here(second()),
  "signed out, then another account": async () => { await here(null); await here(second()); },
  "another window signs in as someone else": async () => {
    store(second()); const other = new BroadcastChannel(STORAGE_KEY);
    await act(async () => { other.postMessage({ event: "SIGNED_IN", session: second() }); await sleep(40); }); other.close();
  },
};
/** Requests that went straight to the auth server. */
const authCalls: string[] = [];
let started = false;
async function open(path: string, me: object = {}, answers: typeof answer = () => undefined, before?: () => void) {
  held = null; answer = (p, m, who) => who === A ? answers(p, m, who) : undefined; mes = { [A]: me, [B]: {} };
  if (!started) {
    started = true;
    await startApp({ url: `https://brain.example.test${path}`, session: first(), before: () => {
      window.location.assign = ((u: string) => { wentTo.push(u); }) as any; window.confirm = () => true; globalThis.confirm = () => true;
      window.HTMLAnchorElement.prototype.click = function (this: any) { if (this.download) files++; };
      URL.createObjectURL = (() => "blob:x") as any; URL.revokeObjectURL = () => {};
    } });
    const app = globalThis.fetch;
    globalThis.fetch = (window as any).fetch = (async (input: any, init: any = {}) => {
      const url = String(input?.url ?? input);
      if (url.startsWith(SUPABASE)) {
        const bearer = new Headers(init.headers).get("Authorization"), who = bearer?.includes(".") ? whoSent(bearer)?.sub ?? "nobody" : "nobody", what = `${(init.method ?? "GET").toUpperCase()} ${url.slice(`${SUPABASE}/auth/v1`.length).replace(/[&?]redirect_to.*/, "")}`;
        authCalls.push(`${who === A ? "A" : who === B ? "B" : who} ${what}`);
        const r = url.includes("/signup") ? json({}, 200) : await app(input, init); return (await holding(what)) ?? r;
      }
      return app(input, init);
    }) as typeof fetch;
  } else { await unmount(); store(first()); localStorage.removeItem("pending-invite"); for (const k of Object.keys(localStorage)) if (k.startsWith("pending-")) localStorage.removeItem(k); sessionStorage.clear(); window.history.replaceState(null, "", path); }
  before?.(); if (!document.querySelector("#root")?.children.length) await mount();
  await settle(60); saved.length = 0; authCalls.length = 0; fake.logoutCalls.length = 0; wentTo = []; files = 0;
}
after(async () => { if (started) await stopApp(); });

async function type(el: Element, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
  });
}
const main = () => document.querySelector("main")!;
/** Fills in every empty box of the page (or `within`), and ticks every box. */
async function fill(words = "words", within: ParentNode = main()) {
  for (const el of [...within.querySelectorAll("input, textarea")] as HTMLInputElement[]) {
    if (el.type === "checkbox") { if (!el.checked) await click(el); }
    else if (["text", "password", "search", ""].includes(el.type ?? "") || el instanceof window.HTMLTextAreaElement) await type(el, words);
  }
}
async function cue() {
  const el = [...main().querySelectorAll("input")].find(i => i.closest(".cue-editor, .cues") || /cue/i.test(i.getAttribute("aria-label") ?? "") || /cue/i.test(i.placeholder ?? "")) as HTMLInputElement;
  await type(el, "a cue"); await act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as any); });
}
const submit = (at: string, within: ParentNode = main()) => click([...within.querySelectorAll('button[type="submit"]')].find(b => new RegExp(at).test(b.textContent!)));
const menu = async (item: string) => { await click(main().querySelector('[data-testid="memory-reader"] [aria-haspopup]')); await click([...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === item)); };
const list = (m: object) => (p: string) => p === "/memories" ? { memories: [m], total: 1 } : p === `/memories/${ID}` ? m : undefined;
const staged = (p: string) => p === "/memories" ? { memories: [memory({ status: "staged" })], total: 1 } : p === "/todos/staged" ? { todos: [{ ...todo, status: "staged" }] } : p === "/projects/staged" ? { projects: [], changes: [] }
  : p === "/links/staged" ? { links: [] } : p === "/memories/review-duplicates" ? { duplicates: [], individual: [], touches: {} } : undefined;

/** Every press that goes on after its first answer: where it is, how it is pressed, which answer is held, and what is saved in all when nobody interrupts. */
interface Press { at: string; me?: object; answers?: (p: string, method: string) => unknown; before?: () => void; press: () => Promise<unknown>; first: RegExp; other?: object;
  /** The old read only draws the page again, and any drawing of it opens the next account's own waiting invite: none is left. */ noInvite?: true }
const PRESSES: Record<string, Press> = {
  "accept: Terms, Privacy and beta notice": { at: "/memories", me: { legal: LEGAL, disclaimer: BETA }, other: { legal: LEGAL, disclaimer: BETA }, press: async () => { await fill(); await click(byTest("beta-accept")); }, first: /POST \/legal\/accept/ },
  "accept: Terms and Privacy": { at: "/memories", me: { legal: LEGAL }, other: { legal: LEGAL }, press: async () => { await fill(); await click(byTest("beta-accept")); }, first: /POST \/legal\/accept/ },
  "accept: beta notice": { at: "/memories", me: { disclaimer: BETA }, other: { disclaimer: BETA }, press: () => click(byTest("beta-accept")), first: /POST \/disclaimer\/accept/ },
  "accept: the note": { at: "/todos", me: { legal: { ...LEGAL, blocked: false } }, other: { legal: { ...LEGAL, blocked: false } }, press: async () => { const n = byTest("legal-note")!; await fill("", n); await submit("accept", n); }, first: /POST \/legal\/accept/ },
  "app approval": { at: `/connect?${Q}`, press: async () => { await click(byTest("beta-accept")); await click(button("Allow read and write")); }, first: /POST \/oauth\/decision/ },
  "introduction: skip the tour": { at: "/welcome", me: NEW, other: NEW, press: () => click(byTest("tour-skip")), first: /POST \/onboarding\/tour/ },
  "introduction: first memory": { at: "/welcome", me: { ...NEW, tour_done: true }, other: NEW, press: async () => { await type(main().querySelector("input")!, "words"); await cue(); await submit("Save"); }, first: /POST \/memories/ },
  "introduction: finish": { at: "/welcome", me: { ...NEW, tour_done: true }, other: NEW, press: async () => { await click(button("Skip")); await click(byTest("onboarding-finish")); }, first: /PATCH \/settings/ },
  "memory: new": { at: "/memories", press: async () => { await click(button("New memory")); const f = [...main().querySelectorAll("form")].pop()!; await fill("words", f); await cue(); await submit("Save", f); }, first: /POST \/memories/ },
  "memory: archive": { at: `/memories?m=${ID}`, answers: list(memory()), press: () => menu("Archive"), first: /PATCH \/memories/ },
  "memory: delete": { at: `/memories?m=${ID}`, answers: list(memory()), press: () => menu("Delete"), first: /DELETE \/memories/ },
  "to-do: add": { at: "/todos", press: async () => { await type(main().querySelector('form input:not([type="date"])')!, "words"); await click(main().querySelector('form button[type="submit"]')); }, first: /POST \/todos/ },
  "to-do: complete": { at: "/todos", answers: p => p === "/todos" ? { open: [todo], display_order: [ID], open_total: 1, open_more: false, done: [], done_more: false, staged: 0 } : undefined, press: () => click([...main().querySelectorAll("button, input")].find(b => /Done|Complete|Mark/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))), first: /POST \/todos\/.*complete/ },
  "project: new": { at: "/projects", press: async () => { await fill(); await click(main().querySelector('form button[type="submit"]')); }, first: /POST \/projects/ },
  "project: a note": { at: `/projects/${ID}`, answers: p => p === `/projects/${ID}` ? { project, log: [], log_earlier: 0, pending: 0 } : undefined, press: async () => { const f = [...main().querySelectorAll("form.todo-form")].at(-1)!; await fill("words", f); await click(f.querySelector('button[type="submit"]')); }, first: /POST \/projects\/.*(update|close)/ },
  "meeting: open": { at: "/rooms", press: async () => { await type(main().querySelector('form input:not([type="checkbox"])')!, "words"); await click(main().querySelector('form button[type="submit"]')); }, first: /POST \/rooms/ },
  "token: new": { at: "/connect-apps", press: async () => { await type([...main().querySelectorAll("input")].find(f => f.type !== "checkbox" && f.type !== "radio")!, "x"); await click(main().querySelector('form button[type="submit"]')); }, first: /POST \/tokens/ },
  "review: approve a to-do": { at: "/review", answers: staged, press: () => click([...main().querySelectorAll("button")].filter(b => b.textContent === "Approve").at(-1)), first: /POST \/todos\/.*approve/ },
  "review: approve a memory": { at: "/review", answers: staged, press: () => click(button("Approve")), first: /POST \/(memories|todos)\/.*approve/ },
  "friend's code": { at: "/add", before: leaveInvite, press: async () => { await until("the code", () => main().querySelector("button.primary")); await click(main().querySelector("button.primary")); }, first: /POST \/invites\/redeem/ },
  "username": { at: "/friends", answers: p => p === "/profile" ? { username: null, requests_qr_only: false } : undefined, press: async () => { const f = main().querySelector("form")!; await fill("a_name", f); await click(f.querySelector('button[type="submit"]')); }, first: /PUT \/profile\/username/ },
  "pause": { at: "/privacy", press: () => click(byTest("pause-toggle")), first: /PATCH \/settings/ },
  "export": { at: "/privacy", press: () => click(button("Export JSON")), first: /GET \/export/ },
  "import": { at: "/privacy", press: async () => { const el = main().querySelector('input[type="file"]')!; Object.defineProperty(el, "files", { configurable: true, value: [new File([JSON.stringify({ memories: [{ summary: "x", cues: ["y"] }] })], "x.json")] });
    await act(async () => { el.dispatchEvent(new window.Event("change", { bubbles: true }) as any); }); }, first: /POST \/import\/runs$/ },
  "delete the account": { at: "/privacy", press: async () => { await type([...main().querySelectorAll("input")].find(i => i.getAttribute("aria-label") === "Confirm delete")!, "delete my brain"); await click(button("Delete everything")); }, first: /DELETE \/account/ },
  "password: checking the current one": { at: "/profile", press: async () => { const f = byTest("profile-password")!; await fill("a-long-password-1", f); await submit("Change", f); }, first: /POST \/token/ },
  "password: saving the new one": { at: "/profile", press: async () => { const f = byTest("profile-password")!; await fill("a-long-password-1", f); await submit("Change", f); }, first: /PUT \/user/ },
  "password: after a reset link": { at: "/", before: () => localStorage.setItem("password-recovery", signedInKey()), press: async () => { await fill("a-long-password-1"); await submit("Save"); }, first: /PUT \/user/ },
  "moving to another page": { at: "/todos", press: async () => { await act(async () => { [...document.querySelectorAll("a")].find(a => a.getAttribute("href") === "/rooms")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as any); }); }, first: /GET \/me/, noInvite: true },
  "signing in, with a box ticked on the form": { at: "/todos", me: { disclaimer: BETA }, press: async () => { await unmount(); sessionStorage.setItem("pending-disclaimer-accept", JSON.stringify({ version: "test", lang: "en", email: EMAIL })); await mount(); }, first: /POST \/disclaimer\/accept/ },
  "sign out": { at: "/profile", press: () => click([...main().querySelectorAll("button")].find(b => b.textContent === "Sign out")), first: /POST \/logout/ },
};
/** All that a late step could touch. */
const world = () => ({ saved: saved.map(s => `${s.who === A ? "A" : "B"} ${s.what}`),
  // The sign-in made only to check the first account's password is ended, by its own token.
  auth: authCalls.filter(c => c !== "A POST /logout?scope=local"), requests: fake.calls.length, at: `${window.location.pathname}${window.location.search} (${window.history.length})`, wentTo: [...wentTo], files,
  // The first account's own mark may go: its tour was saved.
  kept: JSON.stringify([Object.entries(localStorage).filter(([k]) => k !== `pending-tour-done-${A}`), Object.entries(sessionStorage)]), page: document.body.innerHTML });

for (const [way, change, fails] of [...Object.entries(WAYS).map(([w, c]) => [w, c, false] as const), ["another account on the same page", WAYS["another account on the same page"], true] as const])
test(`${way}, while the first step's answer${fails ? ", a failure," : ""} is on its way: nothing follows it`, async () => {
  const bad: string[] = [];
  for (const [what, p] of Object.entries(PRESSES)) {
    await open(p.at, p.me, p.answers ?? (() => undefined), p.before); mes[B] = p.other ?? {};
    holdNext(p.first, fails); await p.press().catch(e => { bad.push(`${what}: ${String(e.message).slice(0, 300)}`); });
    try { await until(`${what}: the first step`, () => held!.hit, what === "signing in, with a box ticked on the form" ? fake.apiModule.switchSettings.waitMs + 1500 : 1500); } catch { bad.push(`${what}: never sent ${p.first}`); continue; }
    await change(); await settle(90);
    // Something of their own that the next account left in this browser meanwhile.
    if (!p.noInvite) localStorage.setItem("pending-invite", JSON.stringify({ code: "B".repeat(43), until: Date.now() + 3_600_000 }));
    localStorage.setItem("pending-legal-accept", JSON.stringify({ email: OTHER_EMAIL, terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE, lang: "en", at: Date.now() })); localStorage.setItem("password-recovery", `${B}:another-link`);
    const then = world(); held!.go(); await settle(90); const now = world();
    for (const k of Object.keys(then) as (keyof typeof then)[]) if (JSON.stringify(then[k]) !== JSON.stringify(now[k]))
      bad.push(`${what}: ${k} ${k === "page" ? `now says: ${document.body.textContent!.slice(0, 120)}` : `${JSON.stringify(then[k])} -> ${JSON.stringify(now[k])}`}`);
    if (saved.some(s => s.who !== A)) bad.push(`${what}: saved for the second account ${JSON.stringify(saved)}`);
  }
  assert.deepEqual(bad, []);
});

test("a sign-up answered after another window's form was ticked leaves those ticks alone", async () => {
  await open("/"); await here(null); await until("the form", () => document.querySelector(".auth-card form"));
  await click([...document.querySelectorAll('[role="tab"]')].find(b => b.textContent === "Create account"));
  await type(main().querySelector('input[type="email"]')!, "new@example.com"); await fill("a-long-password-1");
  holdNext(/POST \/signup/, true); await submit("Create account"); await until("the sign-up", () => held!.hit);
  assert.match(localStorage.getItem("pending-legal-accept")!, /new@example.com/);
  const theirs = JSON.stringify({ email: OTHER_EMAIL, terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE, lang: "en", at: Date.now() }); localStorage.setItem("pending-legal-accept", theirs);
  held!.go(); await settle(90); assert.equal(localStorage.getItem("pending-legal-accept"), theirs);
});

test("the same presses, with nobody else signing in, go through to the end", async () => {
  const bad: string[] = [];
  for (const [what, p] of Object.entries(PRESSES)) {
    await open(p.at, p.me, p.answers ?? (() => undefined), p.before);
    holdNext(p.first); await p.press(); await until(`${what}: the first step`, () => held!.hit, what === "signing in, with a box ticked on the form" ? fake.apiModule.switchSettings.waitMs + 1500 : 1500);
    const then = world(); held!.go(); await settle(90); const now = world();
    // It reads again, goes on, hands over a file or says how it went.
    if (JSON.stringify({ ...then, kept: "" }) === JSON.stringify({ ...now, kept: "" })) bad.push(`${what}: stopped after its first step`);
    if (/sign-in changed|signed in to another account/i.test(document.body.textContent!)) bad.push(`${what}: says the account changed`);
  }
  assert.deepEqual(bad, []);
});

test("an accept in two parts: the second never counts for another account, and the first account is asked only for what is missing", async () => {
  const both = { legal: LEGAL, disclaimer: BETA };
  const rows = () => saved.map(s => [s.who, s.what, s.body.screen, s.body.account ?? null]);
  // As the server has it: what is saved for an account is no longer asked of it.
  const keep = (p: string, method: string, who: string) => {
    if (p !== "/me" || method !== "GET") return undefined;
    const has = (w: string) => saved.some(s => s.who === who && s.what === w);
    return fakeMe({ id: who, email: who === A ? EMAIL : OTHER_EMAIL, legal: { ...LEGAL, blocked: !has("POST /legal/accept") }, disclaimer: { ...BETA, accepted: has("POST /disclaimer/accept") } });
  };
  const press = async () => { await fill(); await click(byTest("beta-accept")); };
  // `heard`: the page has been told of the change when the answer arrives; otherwise only the browser's storage says it.
  for (const [way, change] of [...Object.entries(WAYS), ["the page hasn't heard yet", async () => store(second())]] as [string, () => Promise<void>][]) {
    await open("/memories", both); answer = keep; holdNext(/POST \/legal\/accept/);
    await press(); await until("the first part", () => held!.hit);
    await change(); await settle(60); held!.go(); await settle(90);
    assert.deepEqual(rows(), [[A, "POST /legal/accept", "gate", A]], `${way}: only the first account's first part`);
    if (way === "the page hasn't heard yet") await here(second());
    await until("the second account's own boxes", () => byTest("accept-terms")); assert.equal([...main().querySelectorAll("input")].filter(i => i.checked).length, 0, way);
    assert.ok(!/another account/i.test(byTest("beta-gate")!.textContent!), `${way}: nothing said to the second account`);
    await press(); await until("the second account's app", () => document.querySelector(".shell"));
    assert.deepEqual(rows().slice(1), [[B, "POST /legal/accept", "gate", B], [B, "POST /disclaimer/accept", "main", null]], way);
    await here(first()); await until("the first account's screen", () => byTest("beta-gate"));
    assert.ok(!byTest("accept-terms"), `${way}: the part that was saved isn't asked again`);
    await click(byTest("beta-accept")); await until("the first account's app", () => document.querySelector(".shell"));
    assert.deepEqual(rows().slice(3), [[A, "POST /disclaimer/accept", "main", null]], way);
  }
  // The same account signs in anew in between: the old press stops too, and only the rest is asked.
  await open("/memories", both); answer = keep; holdNext(/POST \/legal\/accept/);
  await press(); await until("the first part", () => held!.hit); await here(fakeSession({ sid: "sid-2" })); held!.go(); await settle(90);
  assert.deepEqual(rows(), [[A, "POST /legal/accept", "gate", A]]);
  await until("only the notice", () => byTest("beta-gate") && !byTest("accept-terms"));
  // A second part that fails for another reason: pressed again, only it is sent.
  await open("/memories", both); let fails = true; answer = (p, m, who) => p === "/disclaimer/accept" && fails ? (fails = false, json({ error: "not now" }, 500)) : keep(p, m, who);
  await press(); await until("what went wrong", () => byTest("beta-gate")?.querySelector(".error")); await click(byTest("beta-accept")); await until("the app", () => document.querySelector(".shell"));
  assert.ok(saved.every(s => s.who === A));
});
