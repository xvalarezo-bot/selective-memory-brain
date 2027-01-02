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

type Row = { id: string; app: string; status: "waiting" | "approved" | "done"; created_at: string; expires_at: string; total: number | null; reached: number };
const T = { en: STRINGS.en.library, es: STRINGS.es.library };
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
const row = (status: Row["status"], reached = 0, more: Partial<Row> = {}): Row =>
  ({ id: ID, app: "Claude", status, created_at: soon(-60_000), expires_at: soon(3_600_000), total: status === "waiting" ? null : 120, reached, ...more });

/** What the server has, and how it answers. */
let rows: Row[] = [], paused = false, listDown = false, answerDown = false, meDown = false, reads = 0, started = false;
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
    if (answerDown) return json({ error: "the answer failed" }, 500);
    const r = rows.find(x => x.id === a[1]);
    if (!r || (a[2] === "stop") === (r.status === "waiting")) return json({ error: "That library request isn't waiting any more. It may have run out, or been answered." }, 404);
    rows = a[2] === "approve" ? rows.map(x => x === r ? row("approved", 0, { id: r.id, app: r.app }) : x) : rows.filter(x => x !== r);
    return new Response(null, { status: 204 });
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
  rows = now; paused = listDown = answerDown = meDown = false; held = []; holding = 0;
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
  assert.equal(byTest("library-asks"), null);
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
  assert.equal(document.activeElement, byTest("review-toggle"));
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
  const on = document.activeElement;
  await back();
  assert.equal(byTest("library-notice")!.textContent, T.en.approved("Claude"));
  assert.equal(document.activeElement, on);
  // Failed: said until the next answer, not wiped by the next reading.
  answerDown = true;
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
  assert.equal(byTest("library-done"), null);
  await before();
  assert.equal(byTest("library-done"), null, "stopped stays stopped");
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
  } finally { fake.api = was; }
});
