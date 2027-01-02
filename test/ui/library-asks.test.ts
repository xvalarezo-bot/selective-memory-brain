// What Review says about apps that asked for the whole library has to be what
// they can still read: after another tab answered, an app read on, the hour ran
// out, or an answer came late, failed or never came. No count changes in most of
// these, so the list is read again by itself, and that never takes away what the
// owner was just told, nor the keyboard's place. Everything is made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { byTest, click, fake, fakeMe, fakeSession, go, json, mount, sleep, startApp, stopApp, unmount, until, STORAGE_KEY } from "../e2e/fake-app.js";
import { STRINGS } from "../../web/src/i18n.js";
const { serverError } = await import("../../web/src/server-errors.ts" as string) as { serverError: (m: string, status: number, lang: string) => string };

type Row = { id: string; app: string; status: "waiting" | "approved" | "done"; created_at: string; expires_at: string; total: number | null; reached: number };
const T = { en: STRINGS.en.library, es: STRINGS.es.library };
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
const row = (status: Row["status"], reached = 0, more: Partial<Row> = {}): Row =>
  ({ id: ID, app: "Claude", status, created_at: soon(-60_000), expires_at: soon(3_600_000), total: status === "waiting" ? null : 120, reached, ...more });

/** What the server has, and how it answers. */
let rows: Row[] = [], paused = false, listDown = false, answerDown: false | "refused" | "lost" | 423 | 409 = false, meDown = false, reads = 0, started = false;
/** The next readings of the list wait here: each keeps what the server had when it was asked. */
let held: (() => Promise<void>)[] = [], holding = 0;
fake.api = async (path, init) => {
  const [p] = path.split("?");
  if (p === "/me") return meDown ? json({ error: "me is down" }, 500)
    : json(fakeMe({ settings: { paused, onboarded: true, review_writes: false }, library_open_count: rows.length, library_waiting_count: rows.filter(r => r.status === "waiting").length }));
  if (p === "/library") {
    reads++;
    const answer = listDown ? json({ error: "the list is down" }, 500) : json({ requests: rows, size: { active: 110, archived: 10 } });
    if (holding) { holding--; await new Promise<void>(ok => held.push(() => act(async () => { ok(); await sleep(40); }))); }
    return answer;
  }
  const a = /^\/library\/([0-9a-f-]{36})\/(approve|deny|stop)$/.exec(p);
  if (a) {
    if (answerDown === "refused") return json({ error: "the answer failed" }, 500);
    if (answerDown === 423) { paused = true; return json({ error: "memory is paused by its owner: nothing can be recalled or saved until they resume it in the web app." }, 423); }
    if (answerDown === 409) { rows = rows.filter(x => x.id !== a[1]); return json({ error: "That app is no longer connected, so its library request is gone." }, 409); }
    const r = rows.find(x => x.id === a[1]);
    if (!r || (a[2] === "stop") === (r.status === "waiting")) return json({ error: "That library request isn't waiting any more. It may have run out, or been answered." }, 404);
    rows = a[2] === "approve" ? rows.map(x => x === r ? row("approved", 0, { id: r.id, app: r.app }) : x) : rows.filter(x => x !== r);
    // It counted, and the word of it got lost on the way.
    return answerDown === "lost" ? json({ error: "the answer failed" }, 502) : new Response(null, { status: 204 });
  }
  if (p === "/settings") return json({});
  if (p === "/memories" || p === "/memories/review-duplicates") return json({ memories: [], total: 0, duplicates: [], individual: [] });
  if (p === "/todos/staged") return json({ todos: [] });
  if (p === "/projects/staged") return json({ projects: [], changes: [] });
  if (p === "/links/staged") return json({ links: [] });
  if (p === "/dreams") return json({ dreams: [] });
  return undefined;
};
async function review(now: Row[], lang: "en" | "es" = "en") {
  rows = now; paused = listDown = meDown = false; answerDown = false; held = []; holding = 0;
  const ready = () => { localStorage.clear(); localStorage.setItem("lang", lang); localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession())); };
  if (!started) { started = true; await startApp({ url: "https://brain.example.test/review", before: ready }); }
  else { await unmount(); ready(); window.history.replaceState(null, "", "/review"); await mount(); }
  await until("Review", () => byTest("review-toggle"));
  await settle();
}
after(async () => { if (started) await stopApp(); });
const settle = (ms = 80) => act(async () => { await sleep(ms); });
/** Back to this tab after a while in another one. */
async function back() {
  for (const v of ["hidden", "visible"]) { Object.defineProperty(document, "visibilityState", { configurable: true, value: v }); await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await sleep(0); }); }
  await settle();
}
/** Where the keyboard is, as a name: a test that fails must not print the whole page. */
const on = () => { const e = document.activeElement as HTMLElement | null; return e?.id || e?.dataset.testid || e?.tagName || "nothing"; };
const section = () => byTest("library-asks")?.textContent ?? "";
const badge = () => byTest("review-badge")?.textContent?.trim() ?? "0";

for (const lang of ["en", "es"] as const) test(`each state says what the app can still read, and offers to end it while it can (${lang})`, async () => {
  const t = T[lang];
  const CASES: [string, Row, boolean, string[], string[], string[]][] = [
    // what it is, the row, paused, said, not said, buttons
    ["waiting", row("waiting"), false, [t.asks("Claude"), t.what(120, 110, 10), t.terms], [t.again, t.held, t.paused], ["approve", "deny"]],
    ["waiting, paused", row("waiting"), true, [t.asks("Claude"), t.paused], [t.held], ["approve", "deny"]],
    ["nothing read yet", row("approved", 0), false, [t.mayRead("Claude"), t.reached(0, 120)], [t.again, t.held], ["stop"]],
    ["part read", row("approved", 50), false, [t.mayRead("Claude"), t.reached(50, 120)], [t.again, t.held], ["stop"]],
    ["part read, paused", row("approved", 50), true, [t.mayRead("Claude"), t.held], [t.again], ["stop"]],
    ["read to the end", row("done", 120), false, [t.hasRead("Claude"), t.reached(120, 120), t.again], [t.held], ["stop"]],
    ["read to the end, paused", row("done", 120), true, [t.hasRead("Claude"), t.again, t.held], [], ["stop"]],
    ["nothing to read", row("done", 0, { total: 0 }), false, [t.reached(0, 0), t.again], [], ["stop"]],
  ];
  for (const [what, r, held, says, not, buttons] of CASES) {
    await review([r], lang);
    if (held) { paused = true; await go("/memories"); await go("/review"); await settle(); }
    for (const s of says) assert.ok(section().includes(s), `${what}: ${s}\n${section()}`);
    for (const s of not) assert.ok(!section().includes(s), `${what}, not: ${s}`);
    assert.deepEqual([...byTest("library-asks")!.querySelectorAll("button")].map(b => b.getAttribute("data-testid")), buttons.map(b => `library-${b}`), what);
  }
  // How far it got is never called what it was given.
  for (const n of [0, 50, 120]) assert.doesNotMatch(t.reached(n, 120), /given|received|recibió|entreg/i);
});

test("back to the tab, or any newer count, shows what changed meanwhile though no count did", async () => {
  await review([row("approved", 0)]);
  assert.ok(section().includes(T.en.reached(0, 120)));
  rows = [row("approved", 100)];
  await back();
  assert.ok(section().includes(T.en.reached(100, 120)), "read on");
  rows = [row("done", 120)];
  await back();
  assert.ok(section().includes(T.en.hasRead("Claude")) && byTest("library-stop"), "read to the end");
  // One ended and another began: still one, and not the same one.
  rows = [row("waiting", 0, { id: OTHER, app: "ChatGPT" })];
  await back();
  assert.ok(section().includes(T.en.asks("ChatGPT")) && !section().includes("Claude"));
  assert.equal(badge(), "1", "the menu counts again too");
  // Answered elsewhere, or its app disconnected.
  rows = [];
  await back();
  assert.ok(byTest("library-asks") === null);
  assert.equal(badge(), "0");
  // And one that came while this tab showed none.
  rows = [row("waiting")];
  await back();
  assert.ok(byTest("library-waiting"));
  assert.equal(badge(), "1");
  // A newer /me for any other reason reads it again as well.
  rows = [row("approved", 50)];
  await click(byTest("review-toggle"));
  await settle();
  assert.ok(section().includes(T.en.reached(50, 120)), "after a change elsewhere on Review");
  rows = [row("approved", 100)];
  await go("/memories"); await go("/review"); await settle();
  assert.ok(section().includes(T.en.reached(100, 120)), "after another screen");
});

test("the list is read when the tab is looked at, even if the counts can't be", async () => {
  await review([row("approved", 0)]);
  meDown = true; rows = [row("done", 120)];
  await back();
  assert.ok(section().includes(T.en.hasRead("Claude")));
});

test("one that runs out on the screen goes by itself, and the keyboard isn't lost with it", async () => {
  for (const status of ["waiting", "approved", "done"] as const) {
    await review([row(status, 0, { expires_at: soon(900) }), row("approved", 50, { id: OTHER, app: "ChatGPT" })]);
    assert.ok(byTest(`library-${status}`));
    (byTest(status === "waiting" ? "library-deny" : "library-stop") as HTMLElement).focus();
    rows = rows.slice(1);
    await until(`${status} to go`, () => !section().includes("Claude"), 4000);
    await settle(0);
    assert.equal(document.activeElement?.id, "library-asks", status);
    assert.ok(section().includes("ChatGPT"));
  }
  // The only one: what was there is said where it was.
  await review([row("done", 120, { expires_at: soon(900) })]);
  (byTest("library-stop") as HTMLElement).focus();
  rows = [];
  await until("the only one to go", () => !byTest("library-done"), 4000);
  await settle(0);
  assert.equal(byTest("library-notice")!.textContent, T.en.over);
  assert.equal(document.activeElement?.id, "library-asks");
  // Nobody was on it: it goes without a word.
  await review([row("done", 120, { expires_at: soon(900) })]);
  (byTest("review-toggle") as HTMLElement).focus();
  rows = [];
  await until("the section to go", () => !byTest("library-asks"), 4000);
  assert.equal(on(), "review-toggle");
});

test("a reading that fails keeps the list, says it may be old, and Try again settles it", async () => {
  await review([row("approved", 0)]);
  listDown = true; rows = [row("done", 120)];
  await back();
  assert.ok(section().includes("the list is down") && section().includes(T.en.stale));
  assert.ok(section().includes(T.en.mayRead("Claude")) && byTest("library-stop"), "still there to stop");
  listDown = false;
  (byTest("error-retry") as HTMLElement).focus();
  await click(byTest("error-retry"));
  await settle();
  assert.ok(section().includes(T.en.hasRead("Claude")) && !section().includes("the list is down") && !section().includes(T.en.stale));
  assert.equal(document.activeElement?.id, "library-asks");
});

test("what an answer said stays when the list is read again, done or failed, and so does the keyboard's place", async () => {
  await review([row("waiting"), row("done", 120, { id: OTHER, app: "ChatGPT" })]);
  await click(byTest("library-approve"));
  await settle();
  assert.equal(byTest("library-notice")!.textContent, T.en.approved("Claude"));
  (byTest("library-stop") as HTMLElement).focus();
  await back();
  assert.equal(byTest("library-notice")!.textContent, T.en.approved("Claude"));
  assert.equal(on(), "library-stop");
  // Failed: said until the next answer, not wiped by the next reading.
  answerDown = "refused";
  await click(byTest("library-stop"));
  await settle();
  assert.ok(section().includes("the answer failed"));
  await back();
  assert.ok(section().includes("the answer failed"));
  assert.ok(byTest("library-stop"), "it can still be tried");
  answerDown = false;
  await click(byTest("library-stop"));
  await settle();
  assert.ok(!section().includes("the answer failed"));
});

test("an older reading never covers a newer one, or an answer", async () => {
  await review([row("approved", 0)]);
  // Two readings at once, and the first comes back last.
  holding = 1;
  await back();
  const late = held.shift()!;
  rows = [row("done", 120)];
  await back();
  assert.ok(section().includes(T.en.hasRead("Claude")));
  await late();
  assert.ok(section().includes(T.en.hasRead("Claude")), "the older one counts for nothing");
  // One asked before Stop that comes back after it.
  holding = 1;
  await back();
  const before = held.shift()!;
  await click(byTest("library-stop"));
  await settle();
  assert.ok(byTest("library-done") === null);
  await before();
  assert.ok(byTest("library-done") === null, "stopped stays stopped");
  assert.equal(byTest("library-notice")!.textContent, T.en.stopped("Claude"));
});

test("an answer counts though the list can't be read after it: a yes can be stopped, and a stopped one is gone", async () => {
  await review([row("waiting"), row("approved", 50, { id: OTHER, app: "ChatGPT" })]);
  listDown = true;
  await click(byTest("library-approve"));
  await settle();
  assert.equal(byTest("library-notice")!.textContent, T.en.approved("Claude"));
  assert.ok(!byTest("library-waiting") && section().includes(T.en.mayRead("Claude")));
  assert.equal(document.querySelectorAll('[data-testid="library-stop"]').length, 2);
  await click(byTest("library-stop"));
  await settle();
  assert.equal(byTest("library-notice")!.textContent, T.en.stopped("Claude"));
  assert.ok(!section().includes(T.en.mayRead("Claude")) && section().includes(T.en.mayRead("ChatGPT")));
});

test("while an answer is awaited, looking at the tab again reads nothing and frees no button", async () => {
  await review([row("waiting")]);
  let let_go!: () => void;
  const was = fake.api;
  fake.api = async (path, init) => { if (path.endsWith("/approve")) await new Promise<void>(r => { let_go = r; }); return was(path, init); };
  try {
    await click(byTest("library-approve"));
    const n = reads;
    await back();
    assert.equal(reads, n);
    assert.equal((byTest("library-deny") as HTMLButtonElement).disabled, true);
    await act(async () => { let_go(); await sleep(80); });
    assert.ok(byTest("library-approved") && !(byTest("library-stop") as HTMLButtonElement).disabled);
    // A reading asked for before the press finds the request gone, and comes in while the answer is still awaited: the section waits with it.
    await review([row("waiting")]);
    rows = []; holding = 9;
    await back();
    holding = 0;
    await act(async () => { (byTest("library-approve") as HTMLElement).focus(); });
    await click(byTest("library-approve"));
    (document.activeElement as HTMLElement).blur();
    while (held.length) await held.shift()!();
    assert.ok(byTest("library-asks") !== null && byTest("library-waiting") === null, "still there, without the request");
    await act(async () => { let_go(); await sleep(80); });
    assert.deepEqual([...document.querySelectorAll("[data-testid=library-asks] .error")].map(e => e.textContent), [GONE]);
    assert.equal(on(), "library-asks");
  } finally { fake.api = was; }
});

// ---------------------------------------------------------------- the two tables
const ME: Row = row("approved", 50, { id: OTHER, app: "ChatGPT" });
const NEW_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const press = async (what: string) => { await act(async () => { (byTest(`library-${what}`) as HTMLElement).focus(); }); await click(byTest(`library-${what}`)); await settle(); };
/** Every line this section says about what happened, as it shows: what was said, and what went wrong. */
const says = () => [byTest("library-notice")?.textContent ?? null, ...[...(byTest("library-asks")?.querySelectorAll(".error") ?? [])].map(e => e.firstChild!.textContent)].filter(x => x !== null);
/** The request as it is now, or gone: stopped or answered elsewhere, run out and its app disconnected are the same to this page. */
const set = (status: Row["status"] | "gone", reached = 0) => () => { const others = rows.filter(r => r.id !== ID); rows = status === "gone" ? others : [row(status, reached), ...others]; };
const LATER: Record<string, () => void> = {
  "nothing": () => {},
  "the app read on": set("approved", 50),
  "the app read to the end": set("done", 120),
  "over": set("gone"),
  "paused": () => { paused = true; },
  "a list that can't be read": () => { set("gone")(); listDown = true; },
  "another app's request": () => { rows = [...rows, row("waiting", 0, { id: NEW_ID, app: "Gemini" })]; },
  "a newer request of the same app": () => { rows = [row("waiting", 0, { id: NEW_ID }), ...rows]; },
};
const DOWN = { en: "the list is down", es: serverError("the list is down", 500, "es") }, FAILED = { en: "the answer failed", es: serverError("the answer failed", 500, "es") };
const GONE = "That library request isn't waiting any more. It may have run out, or been answered.", PAUSED = "memory is paused by its owner: nothing can be recalled or saved until they resume it in the web app.", CUT = "That app is no longer connected, so its library request is gone.";

for (const lang of ["en", "es"] as const) test(`whatever was said goes once it isn't so any more, and a list that can't be read takes back nothing (${lang})`, async () => {
  const t = T[lang], claude = "Claude";
  const old = (alone: boolean) => `${DOWN[lang]}${alone ? "" : ` ${t.stale}`}`;
  // How it came to be said, what it says, and what of it is left after each thing that can happen later ("-": it goes; absent: can't happen to it).
  // "a list that can't be read" adds its own line, with or without rows that may be old.
  const SAID: [string, () => Promise<void>, string, Partial<Record<keyof typeof LATER, "stays" | "-" | "over">>][] = [
    ["approved", async () => { await review([row("waiting")], lang); await press("approve"); }, t.approved(claude),
      { "nothing": "stays", "the app read on": "-", "the app read to the end": "-", "over": "-", "paused": "-", "a list that can't be read": "stays", "another app's request": "stays", "a newer request of the same app": "stays" }],
    ["approved, though the word of it got lost", async () => { await review([row("waiting")], lang); answerDown = "lost"; await press("approve"); }, t.approved(claude),
      { "nothing": "stays", "the app read on": "-", "over": "-", "paused": "-", "a list that can't be read": "stays" }],
    ["denied", async () => { await review([row("waiting")], lang); await press("deny"); }, t.denied(claude),
      { "nothing": "stays", "paused": "stays", "a list that can't be read": "stays", "another app's request": "stays", "a newer request of the same app": "-" }],
    ["stopped", async () => { await review([row("approved", 50)], lang); await press("stop"); }, t.stopped(claude),
      { "nothing": "stays", "paused": "stays", "a list that can't be read": "stays", "another app's request": "stays", "a newer request of the same app": "-" }],
    ["stopped after the last page", async () => { await review([row("done", 120)], lang); await press("stop"); }, t.stopped(claude),
      { "nothing": "stays", "a list that can't be read": "stays", "a newer request of the same app": "-" }],
    ["stopped, though the word of it got lost", async () => { await review([row("approved", 50)], lang); answerDown = "lost"; await press("stop"); }, t.ended(claude),
      { "nothing": "stays", "paused": "stays", "a list that can't be read": "stays", "another app's request": "stays", "a newer request of the same app": "-" }],
    ["the last one went from under the keyboard", async () => { await review([row("approved", 50)], lang); (byTest("library-stop") as HTMLElement).focus(); rows = []; await back(); }, t.over,
      { "nothing": "stays", "paused": "stays", "a list that can't be read": "stays", "another app's request": "-", "a newer request of the same app": "-" }],
    ["an answer that failed", async () => { await review([row("waiting")], lang); answerDown = "refused"; await press("approve"); }, FAILED[lang],
      { "nothing": "stays", "the app read on": "-", "the app read to the end": "-", "over": "-", "paused": "stays", "a list that can't be read": "stays", "another app's request": "stays", "a newer request of the same app": "stays" }],
    ["answered elsewhere first", async () => { await review([row("waiting")], lang); rows = []; await press("approve"); }, serverError(GONE, 404, lang),
      { "nothing": "stays", "paused": "stays", "a list that can't be read": "stays", "another app's request": "-", "a newer request of the same app": "-" }],
    ["a yes refused, because memory was paused elsewhere", async () => { await review([row("waiting")], lang); answerDown = 423; await press("approve"); }, serverError(PAUSED, 423, lang),
      { "nothing": "stays", "paused": "stays", "over": "-", "a list that can't be read": "stays", "another app's request": "stays" }],
    ["a yes refused, because the app was disconnected", async () => { await review([row("waiting")], lang); answerDown = 409; await press("approve"); }, serverError(CUT, 409, lang),
      { "nothing": "stays", "a list that can't be read": "stays", "another app's request": "-", "a newer request of the same app": "-" }],
  ];
  for (const [how, say, line, after] of SAID) for (const [later, left] of Object.entries(after)) {
    const cell = `${how}, then ${later}`;
    await say();
    assert.deepEqual(says(), [line], `${how}, at first`);
    // Nobody's keyboard is in here, so that nothing is said for its sake.
    await act(async () => { (byTest("review-toggle") as HTMLElement).focus(); });
    const before = rows.length;
    LATER[later]();
    await back();
    const down = later === "a list that can't be read" ? [old(!before && !byTest("library-approved") && !byTest("library-waiting") && !byTest("library-done"))] : [];
    assert.deepEqual(says(), [...(left === "stays" ? [line] : []), ...down], cell);
    assert.equal(on(), "review-toggle", `${cell}: the keyboard is left alone`);
    // Gone is gone: it doesn't come back when things are as they were.
    if (later === "paused" && left === "-") { paused = false; await back(); assert.deepEqual(says(), [], `${cell}, and resumed`); }
  }
  // Refused while paused: no longer said once memory is on again.
  await review([row("waiting")], lang); answerDown = 423; await press("approve"); paused = false; await back();
  assert.deepEqual(says(), []);
  // The hour runs out with the page open and nobody doing anything: no word of a yes is left.
  await review([row("waiting")], lang);
  await press("approve");
  rows = [row("approved", 0, { expires_at: soon(900) })];
  await back();
  assert.deepEqual(says(), [t.approved(claude)]);
  await act(async () => { (byTest("review-toggle") as HTMLElement).focus(); });
  rows = [];
  await until("the hour to end", () => !byTest("library-asks"), 4000);
});

test("the keyboard is never left nowhere after an answer, and never taken from someone who moved on", async () => {
  const BUTTONS: [string, Row][] = [["approve", row("waiting")], ["deny", row("waiting")], ["stop", row("approved", 50)], ["stop", row("done", 120)]];
  const LISTS = ["fast", "slow", "failed"] as const, ANSWERS = [false, "refused", "lost", 409] as const;
  for (const [what, r] of BUTTONS) for (const alone of [true, false]) for (const list of LISTS) for (const how of ANSWERS) for (const moved of [false, true]) {
    const cell = `${what} on ${r.status}, ${alone ? "the only one" : "one of two"}, the list ${list}, the answer ${how || "done"}, ${moved ? "moved on" : "still there"}`;
    await review(alone ? [r] : [r, ME]);
    answerDown = how; listDown = list === "failed"; holding = list === "slow" ? 9 : 0;
    const button = byTest(`library-${what}`) as HTMLButtonElement;
    await act(async () => { button.focus(); });
    await act(async () => { button.click(); });
    // A browser takes the keyboard from a button that is switched off, which this one's stand-in doesn't.
    if (button.disabled && document.activeElement === button) button.blur();
    if (moved) await act(async () => { (byTest("review-toggle") as HTMLElement).focus(); });
    await settle(30);
    const want = moved ? "review-toggle" : "library-asks";
    // While a slow list is awaited after an answer that counted, and once everything is in.
    if (list === "slow" && !how) assert.equal(on(), want, `${cell}, meanwhile`);
    assert.ok(byTest("library-asks") !== null, `${cell}: the section stays`);
    holding = 0;
    while (held.length) await held.shift()!();
    await settle(30);
    assert.equal(on(), want, cell);
    assert.ok(says().length, `${cell}: and something says what happened`);
  }
});

test("someone who scrolled on while an answer was awaited isn't taken back up, and a list read again never moves the keyboard", async () => {
  await review([]);
  const calls: unknown[] = [], real = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (o?: FocusOptions) { if (this.id === "library-asks") calls.push(o?.preventScroll); return real.call(this, o); };
  const at = (y: number) => Object.defineProperty(window, "scrollY", { configurable: true, value: y });
  try {
    for (const [to, want] of [[0, false], [400, true]] as const) {
      at(0);
      await review([row("approved", 50)]);
      calls.length = 0;
      const b = byTest("library-stop") as HTMLElement, was = fake.api;
      let go!: () => void;
      fake.api = async (p, i) => { if (p.endsWith("/stop")) await new Promise<void>(r => { go = r; }); return was(p, i); };
      try { b.focus(); await click(b); at(to); await act(async () => { go(); await sleep(80); }); } finally { fake.api = was; }
      assert.deepEqual(calls, [want]);
    }
  } finally { HTMLElement.prototype.focus = real; at(0); }
  await review([row("approved", 0), ME]);
  const second = [...document.querySelectorAll<HTMLElement>('[data-testid="library-stop"]')][1];
  second.focus();
  for (const later of [set("approved", 50), set("done", 120), set("gone")]) { later(); await back(); assert.ok(document.activeElement === second); }
});
