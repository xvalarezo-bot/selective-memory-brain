// An answer can come in long after the press, when something else is open or
// typed. So on Review and Memories one change is made at a time: while its answer
// is awaited nothing else there can be started, and every answer, or none, ends
// the wait. Text typed since, or for a save that was refused, is never lost.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { byTest, button, click, fake, fakeSession, hang, json, mount, sleep, startApp, stopApp, unmount, until, STORAGE_KEY } from "../e2e/fake-app.js";

/** As long as the page waits for an answer in these tests. */
const PATIENCE = 400;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const memory = (id: string, summary: string, status: string, more = {}) => ({ id, type: "semantic", status, summary, body: null, salience: 0.5, version: 1,
  actor: "An app", owner_approved: false, created_at: "2026-12-30T10:00:00Z", updated_at: "2026-12-30T10:00:00Z", last_fired_at: null, archived_at: null,
  cues: [{ id: `${id}-c`, kind: "semantic", cue_text: `${summary} cue`, auto: false, fires_after: null, fired_at: null }], strength: 1, fire_count: 0, valence: 0,
  evidence_count: 1, staged_supersedes: [], staged_reason: null, claim_kind: null, archive_reason: null, superseded_by: null, ...more });
type Mem = ReturnType<typeof memory>;
let memories: Mem[] = [], todos: any[] = [], dups: any[] = [], full = false, started = false;
const by = { added_by: "An app", opened_by: "An app", created_by: "An app", actor: "An app", created_at: "2026-12-30T10:00:00Z" };
const TODO = { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", text: "Synthetic to-do", status: "staged", due_on: null, ...by };
const PROJECT = { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", title: "Synthetic project", goal: "", ...by };
const CHANGE = { id: "ffffffff-ffff-4fff-8fff-ffffffffffff", kind: "note", text: "Synthetic note", n: null, project_title: "Synthetic project", ...by };
const LINK = { id: "99999999-9999-4999-8999-999999999999", type: "related", from_summary: "One", to_summary: "Two", note: null, ...by };
const DREAM = { id: "88888888-8888-4888-8888-888888888888", kind: "related", score: 0.8, bulk_eligible: true, a: { id: A, summary: "One", status: "active" }, b: { id: B, summary: "Two", status: "active" }, ...by };
/** The slow requests: what each is, and what it answers once let go (as usual, when it has no answer of its own). */
let slow: { is: (m: string, p: string) => boolean; answer?: () => Response; here: () => void; go: Promise<void> }[] = [];
function hold(is: (m: string, p: string) => boolean, answer?: () => Response) {
  let arrived!: () => void, go!: () => void;
  const here = new Promise<void>(r => { arrived = r; }), on = new Promise<void>(r => { go = r; });
  slow.push({ is, answer, here: arrived, go: on });
  const sent = Promise.race([here, sleep(3000).then(() => { throw new Error("the request was never sent"); })]);
  sent.catch(() => {});
  return { here: sent, go: async () => { await act(async () => { go(); await sleep(60); }); } };
}
fake.api = async (path, init) => {
  const [p, q = ""] = path.split("?");
  const s = slow.find(x => x.is(init.method, p));
  if (s) { slow = slow.filter(x => x !== s); s.here(); await Promise.race([s.go, hang(init.signal)]); if (s.answer) return s.answer(); }
  if (p === "/memories" && init.method === "POST") return json(memory(C, "Gamma", "active"));
  if (p === "/memories" && init.method === "GET") { const list = memories.filter(m => m.status === (q.includes("status=staged") ? "staged" : q.includes("archived") ? "archived" : "active")); return json({ memories: list, total: list.length }); }
  const id = p.match(/^\/memories\/([0-9a-f-]{36})(\/.*)?$/);
  if (id) { const m = memories.find(x => x.id === id[1]); if (!id[2]) return m ? json(m) : json({ error: "not found" }, 404); if (id[2] === "/links") return json({ links: [], more: false }); return json({ error: "not found" }, 404); }
  if (p === "/todos/staged") return json({ todos });
  if (/^\/todos\/.+\/approve$/.test(p)) { todos = []; memories = [memory(C, "Gamma", "staged"), ...memories]; return json({}); }
  if (p === "/projects/staged") return json({ projects: full ? [PROJECT] : [], changes: full ? [CHANGE] : [] });
  if (p === "/dreams") return json({ dreams: full ? [DREAM] : [] });
  if (p === "/links/staged") return json({ links: full ? [LINK] : [] });
  if (p === "/search") return json({ hits: [memory(B, "Beta", "active")] });
  if (p === "/memories/review-duplicates") return json({ duplicates: dups, individual: [] });
  return undefined;
};
async function open(at: string) {
  slow = []; fake.apiModule && (fake.apiModule.apiSettings.timeoutMs = 20_000);
  const ready = () => { localStorage.clear(); localStorage.setItem("lang", "en"); localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession())); window.confirm = () => true; };
  if (!started) { started = true; await startApp({ url: `https://brain.example.test${at}`, before: ready }); }
  else { await unmount(); ready(); window.history.replaceState(null, "", at); await mount(); }
  await act(async () => { await sleep(60); });
}
after(async () => { if (started) await stopApp(); });
const type = async (el: Element | null | undefined, value: string) => act(async () => {
  assert.ok(el, "a box to type in");
  if ((el as HTMLInputElement).readOnly || blocked(el)) return;   // a person can't either
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement : window.HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
});
/** Out of a person's reach: switched off, or in a part of the page that is. */
const blocked = (el: Element) => (el as HTMLButtonElement).disabled || !!el.closest("[inert]");
const press = async (el: Element | null | undefined) => { if (el && !blocked(el)) await click(el); };
/** What the boxes and chips on the page hold. */
const held = () => [...[...document.querySelectorAll("input, textarea")].map(e => (e as HTMLInputElement).value), ...[...document.querySelectorAll(".cues-editor .chip")].map(c => c.textContent!.trim())];

const pick = (name: string) => [...document.querySelectorAll('[data-testid="review-pick"]')].find(x => x.textContent!.includes(name));
const review = () => byTest("review-item")!;
const edit = async () => press(button("Edit", review()));
const summary = () => review().querySelector("form input");
async function typeEdit(text: string) {
  await type(summary(), text);
  const box = review().querySelector(".cues-editor input");
  if (box) { await type(box, `${text} cue`); await click(review().querySelector("h3")); }
}
const changedOn = (id: string) => () => { memories = memories.map(m => m.id === id ? { ...m, version: 2, summary: `${m.summary} elsewhere` } : m); return json({ error: "this memory changed", code: "memory_changed", memory_id: id }, 409); };
const OUTCOMES: Record<string, (id: string) => () => Response> = {
  saved: id => () => { memories = memories.map(m => m.id === id ? { ...m, version: 2 } : m); return json(memories.find(m => m.id === id)); },
  "the server's trouble": () => () => json({ error: "internal error" }, 500),
  "changed elsewhere": changedOn,
};
for (const [how, answer] of Object.entries(OUTCOMES)) for (const then of ["another one is picked and edited", "another one is picked, then this one again"])
  test(`Review, an edit saved slowly (${how}), and ${then}: no text is lost`, async () => {
    memories = [memory(A, "Alpha", "staged"), memory(B, "Beta", "staged")]; todos = [];
    await open("/review");
    await press(pick("Alpha")); await edit(); await typeEdit("Alpha typed");
    const req = hold((m, p) => m === "PATCH" && p === `/memories/${A}`, answer(A));
    await click(review().querySelector('button[type="submit"]')); await req.here;
    // As far as the page lets a person go.
    await press(pick("Beta"));
    if (then.endsWith("again")) await press(pick("Alpha"));
    await edit();
    await typeEdit("typed meanwhile");
    const meanwhile = held().some(v => v === "typed meanwhile");
    await req.go();
    if (meanwhile) assert.ok(held().includes("typed meanwhile") && held().includes("typed meanwhile cue"), "what was typed meanwhile is still there");
    if (how !== "saved") assert.ok(held().includes("Alpha typed") && held().includes("Alpha typed cue"), "what wasn't saved is still there");
    else if (!meanwhile) assert.equal(summary(), null, "saved and closed");
    // And the page is free again.
    await press(pick("Beta")); await edit(); await typeEdit("Beta typed");
    assert.ok(held().includes("Beta typed") && held().includes("Beta typed cue"));
  });
test("Review, a list that grew while a memory is edited: the same edit stays on the screen", async () => {
  memories = [memory(A, "Alpha", "staged"), memory(B, "Beta", "staged")];
  todos = [{ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", text: "Synthetic to-do", status: "staged", due_on: null, added_by: "An app", created_at: "2026-12-30T10:00:00Z" }];
  await open("/review");
  await edit(); await typeEdit("Alpha typed");
  await press(button("Approve", byTest("review-todo")!));
  await until("the new one", () => pick("Gamma"));
  assert.ok(held().includes("Alpha typed") && held().includes("Alpha typed cue"));
});

// ---- One change at a time: every action, while every other one waits for its answer.
type Hold = ReturnType<typeof hold>;
const row = (id: string) => byTest(id)!;
const approveIn = (id: string) => button("Approve", row(id));
const reviewButton = (label: string) => button(label, review());
const on = (m: string, p: string | RegExp) => (method: string, path: string) => method === m && (typeof p === "string" ? p === path : p.test(path));
const bulkOn = async () => { await press(button("Bulk actions")); await press(button("Select eligible")); };
/** What can be started on Review: the press, and the request it sends. `before` gets the page there. */
const REVIEW: Record<string, { press: () => Element | null | undefined; is: (m: string, p: string) => boolean; before?: () => Promise<void>; asks?: true }> = {
  "save an edit": { before: async () => { await edit(); await typeEdit("Alpha typed"); }, press: () => review().querySelector('button[type="submit"]'), is: on("PATCH", `/memories/${A}`) },
  "approve a memory": { press: () => reviewButton("Approve"), is: on("POST", `/memories/${A}/approve`), asks: true },
  "reject a memory": { press: () => reviewButton("Reject"), is: on("POST", `/memories/${A}/reject`) },
  "replace a memory": { before: async () => { await press(pick("Beta")); }, press: () => byTest("review-replace"), is: on("POST", `/memories/${B}/approve`), asks: true },
  "decide a to-do": { press: () => approveIn("review-todo"), is: on("POST", /^\/todos\/.+\/approve$/) },
  "decide a project": { press: () => approveIn("review-project"), is: on("POST", /^\/projects\/e.+\/approve$/) },
  "decide a project change": { press: () => approveIn("review-change"), is: on("POST", /^\/projects\/changes\/.+\/approve$/) },
  "decide a link": { press: () => approveIn("review-link"), is: on("POST", /^\/links\/.+\/approve$/) },
  "decide several at once": { before: bulkOn, press: () => document.querySelector(".batch-tools .btn.primary"), is: on("POST", "/review/bulk"), asks: true },
  "switch Review on or off": { press: () => byTest("review-toggle"), is: on("PATCH", "/settings"), asks: true },
};
/** Everything that could then be pressed or typed in. */
const SECOND: Record<string, () => Element | null | undefined> = {
  "pick another memory": () => pick("Beta"), "pick this one": () => pick("Alpha"),
  "its edit, or the edit's boxes": () => reviewButton("Edit") ?? summary(), "approve, replace or save it": () => reviewButton("Approve") ?? byTest("review-replace") ?? review().querySelector('button[type="submit"]'),
  "reject it, or leave its edit": () => reviewButton("Reject") ?? reviewButton("Cancel"),
  "decide a to-do": () => approveIn("review-todo"), "decide a project": () => approveIn("review-project"), "decide a project change": () => approveIn("review-change"),
  "decide a link": () => approveIn("review-link"), "decide a dream": () => approveIn("review-dream"), "look for dreams": () => byTest("dream-run"),
  "start or leave bulk": () => button(/^(Bulk actions|Exit selection)$/), "switch Review on or off": () => byTest("review-toggle"),
};
async function openReview(first: string) {
  memories = [memory(A, "Alpha", "staged"), memory(B, "Beta", "staged")]; todos = [TODO]; full = true;
  dups = [{ staged_id: B, memory: { id: C, actor: "An app", type: "semantic", summary: "Beta", body: null, salience: 0.5, created_at: by.created_at } }];
  await open("/review");
  await REVIEW[first].before?.();
}
const freed = (how: string) => { for (const [what, el] of Object.entries(SECOND)) { const e = el(); if (e) assert.ok(!e.closest("[inert]"), `${how}: ${what} works again`); } assert.equal(document.querySelector("[inert]"), null, how); };
for (const first of Object.keys(REVIEW)) test(`Review, while the answer to "${first}" is awaited nothing else can be started, and every answer ends the wait`, async () => {
  const { press: what, is } = REVIEW[first];
  const answers: Record<string, () => Response> = {
    "done": () => json({ count: 1 }), "the server's trouble": () => json({ error: "internal error" }, 500), "a conflict": () => json({ error: "this memory changed", code: "memory_changed", memory_id: A }, 409),
    "gone": () => json({ error: "not found" }, 404), "no connection": () => { throw new TypeError("Failed to fetch"); },
  };
  for (const [how, answer] of Object.entries(answers)) {
    await openReview(first);
    const req: Hold = hold(is, answer);
    await press(what()); await req.here;
    for (const [second, el] of Object.entries(SECOND)) { const e = el(); assert.ok(e, `${second} is on the page`); assert.ok(blocked(e), `${first}, then ${second}: blocked`); }
    await req.go();
    freed(how);
  }
  // No answer at all.
  await openReview(first);
  fake.apiModule.apiSettings.timeoutMs = PATIENCE;
  const never = hold(is, () => json({}));
  await press(what()); await never.here;
  await until("the wait is given up", () => !document.querySelector("[inert]"), PATIENCE + 3000);
  freed("no answer in time");
  await never.go();
});
for (const first of Object.keys(REVIEW).filter(f => f !== "switch Review on or off")) for (const [how, answer] of Object.entries({ done: () => json({ count: 1 }), failed: () => json({ error: "this memory changed", code: "memory_changed", memory_id: A }, 409) }))
  test(`Review, "${first}" is answered (${how}) but the list after it is slow: nothing else can be started until the list is here`, async () => {
    await openReview(first);
    const req = hold(REVIEW[first].is, answer), list = hold(on("GET", "/memories"));
    await press(REVIEW[first].press()); await req.here; await req.go();
    // A to-do or project that failed reads nothing again, so it is over already.
    if (slow.length) { assert.equal(how, "failed"); freed(how); return; }
    for (const [second, el] of Object.entries(SECOND)) { const e = el(); if (e) assert.ok(blocked(e), `${first}, then ${second}: blocked`); }
    await list.go(); freed(how);
    await press(button("Exit selection")); await press(pick("Beta")); await edit(); await typeEdit("Beta typed");
    assert.ok(held().includes("Beta typed"));
  });
for (const first of Object.keys(REVIEW).filter(f => REVIEW[f].asks)) test(`Review, "${first}" asks for the password: only the prompt works until it is answered, and Cancel ends the wait`, async () => {
  await openReview(first);
  const req = hold(REVIEW[first].is, () => json({ error: "Confirm it's you", code: "reauth_required" }, 403));
  await press(REVIEW[first].press()); await req.here; await req.go();
  const prompt = await until("the prompt", () => byTest("reauth"));
  assert.ok(blocked(pick("Beta")!) && !blocked(button("Cancel", prompt)!) && !blocked(prompt.querySelector("input")!));
  await click(button("Cancel", prompt));
  await act(async () => { await sleep(40); });
  freed("cancelled");
});
for (const first of ["decide a dream", "look for dreams"]) for (const ok of [true, false]) test(`Review, "${first}" answered slowly (${ok ? "done" : "failed"}) changes nothing that was opened or typed since`, async () => {
  await openReview("approve a memory");
  const req = hold(on("POST", /^\/dreams\//), () => ok ? json({ outcome: "nothing", created: 0, scanned: 1 }) : json({ error: "internal error" }, 500));
  await press(SECOND[first]()); await req.here;
  await press(pick("Beta")); await edit(); await typeEdit("Beta typed");
  await req.go();
  assert.ok(held().includes("Beta typed") && held().includes("Beta typed cue"));
});

const editor = () => document.querySelector(".drawer");
const reader = () => byTest("memory-reader")!;
const menu = (label: string) => async () => {
  await click((await until("the reader", reader)).querySelector("[aria-haspopup]"));
  return (await until(label, () => [...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === label)));
};
const MEMORIES: Record<string, { status: string; find: () => Promise<Element>; is: (m: string, p: string) => boolean; asks?: true }> = {
  "archive": { status: "active", find: menu("Archive"), is: on("PATCH", `/memories/${A}`) },
  "restore": { status: "archived", find: menu("Restore"), is: on("PATCH", `/memories/${A}`), asks: true },
  "restore from the list": { status: "archived", find: async () => { await click(button(/^Archived/)); return until("the row", () => document.querySelector(".row-with-action > .btn")); }, is: on("PATCH", `/memories/${A}`), asks: true },
  "delete": { status: "active", find: menu("Delete"), is: on("DELETE", `/memories/${A}`) },
};
const THEN: Record<string, () => Element | null | undefined> = {
  "edit it": () => button("Edit", reader()), "archive, restore or delete it": () => reader().querySelector("[aria-haspopup]"), "write a new one": () => button("New memory"),
  "open another": () => document.querySelector("[data-memory]"), "link it": () => button(/^(Add a link|Link)/, reader()) ?? reader().querySelector('[data-testid="memory-links"] button'), "close it": () => reader().querySelector(".reader-close"),
};
/** Alpha open beside the list. */
async function openA() {
  await open(`/memories?m=${A}`);
  await press(button("List"));
  await until("the list", () => document.querySelector(".mem-list-col [data-memory], .mem-list-col .empty"));
}
async function openMemories(first: string) {
  memories = [memory(A, "Alpha", MEMORIES[first].status), memory(B, "Beta", "active")]; full = false; dups = [];
  await openA();
  await until("the reader", reader);
  return MEMORIES[first].find();
}
const nothingLocked = (how: string) => assert.equal(document.querySelector("[inert]"), null, how);
for (const first of Object.keys(MEMORIES)) test(`Memories, while the answer to "${first}" is awaited nothing else can be started, and every answer ends the wait`, async () => {
  const gone = () => { memories = memories.filter(m => m.id !== A); return json({}); };
  const answers: Record<string, () => Response> = { ...Object.fromEntries(Object.entries(OUTCOMES).map(([k, v]) => [k, v(A)])), ...(first === "delete" ? { saved: gone } : {}),
    "no connection": () => { throw new TypeError("Failed to fetch"); } };
  for (const [how, answer] of Object.entries(answers)) {
    const button = await openMemories(first);
    const req = hold(MEMORIES[first].is, answer);
    await press(button); await req.here;
    for (const [second, el] of Object.entries(THEN)) { const e = el(); assert.ok(e, `${second} is on the page`); assert.ok(blocked(e), `${first}, then ${second}: blocked`); }
    await req.go(); nothingLocked(how);
  }
  const button = await openMemories(first);
  fake.apiModule.apiSettings.timeoutMs = PATIENCE;
  const never = hold(MEMORIES[first].is, () => json({}));
  await press(button); await never.here;
  await until("the wait is given up", () => !document.querySelector("[inert]"), PATIENCE + 3000);
  await never.go();
  if (!MEMORIES[first].asks) return;
  const again = await openMemories(first);
  const ask = hold(MEMORIES[first].is, () => json({ error: "Confirm it's you", code: "reauth_required" }, 403));
  await press(again); await ask.here; await ask.go();
  const prompt = await until("the prompt", () => byTest("reauth"));
  assert.ok(blocked(THEN["edit it"]()!) && !blocked(prompt.querySelector("input")!));
  await click([...prompt.querySelectorAll("button")].at(-1));
  await act(async () => { await sleep(40); });
  nothingLocked("cancelled");
});
// What is read again after the answer is part of the wait: the memory that is open, as it says now. One that was deleted has nothing to read again.
for (const first of Object.keys(MEMORIES)) for (const [how, answer] of Object.entries({ done: first === "delete" ? () => now(A, null)() : OUTCOMES.saved(A), "changed elsewhere": OUTCOMES["changed elsewhere"](A) }))
  test(`Memories, "${first}" is answered (${how}), ${first === "delete" && how === "done" ? "and nothing is read again: the page is free at once" : "but the memory is read again slowly: nothing else can be started until it is here"}`, async () => {
    const button = await openMemories(first);
    const req = hold(MEMORIES[first].is, answer);
    await press(button); await req.here;
    // Changed elsewhere, it is read twice: what it says now, and then what is open here.
    const reads = Array.from({ length: how !== "done" ? 2 : first === "delete" ? 0 : 1 }, () => hold(on("GET", `/memories/${A}`)));
    await req.go();
    for (const again of reads) {
      await again.here;
      for (const [second, el] of Object.entries(THEN)) { const e = el(); assert.ok(e, `${second} is on the page`); assert.ok(blocked(e), `${first}, then ${second}: blocked`); }
      await press(newOne()); assert.equal(editor(), null, "nothing opens");
      await again.go();
    }
    nothingLocked(how);
    await press(newOne());
    await type(editor()!.querySelector("input"), "New one typed");
    assert.ok(held().includes("New one typed"));
  });
for (const [how, answer] of Object.entries(OUTCOMES)) test(`Memories, an edit saved slowly (${how}), its editor closed meanwhile: nothing else can be started until the answer`, async () => {
  memories = [memory(A, "Alpha", "active"), memory(B, "Beta", "active")]; full = false; dups = [];
  await openA();
  await press(await until("edit", () => button("Edit")));
  await type(editor()!.querySelector("input"), "Alpha typed");
  const req = hold(on("PATCH", `/memories/${A}`), answer(A));
  await click(editor()!.querySelector('button[type="submit"]')); await req.here;
  await type(editor()!.querySelector("textarea"), "typed too late");
  assert.ok(!held().includes("typed too late"), "nothing goes in that the save would leave out");
  await press(button("Cancel", editor()!));
  assert.equal(editor(), null);
  for (const [second, el] of Object.entries(THEN)) assert.ok(blocked(el()!), `${second}: blocked`);
  await req.go(); nothingLocked(how);
  await press(button("New memory"));
  await type(editor()!.querySelector("input"), "New one typed");
  assert.ok(held().includes("New one typed"));
});
// Three in a row. What each one reads again afterwards is slow too, and an editor can be closed by hand while its save waits.
const newOne = () => button("New memory");
const saveIn = async (text: string, is: (m: string, p: string) => boolean, answer: () => Response, cancelled: boolean) => {
  await type(editor()!.querySelector("input"), text);
  const box = editor()!.querySelector(".cues-editor input");
  await type(box, `${text} cue`); await click(editor()!.querySelector("h2"));
  const req = hold(is, answer);
  await click(editor()!.querySelector('button[type="submit"]')); await req.here;
  if (cancelled) { await press(button("Cancel", editor()!)); assert.equal(editor(), null); }
  return req;
};
const now = (id: string, change: Partial<Mem> | null) => () => { memories = memories.flatMap(m => m.id !== id ? [m] : change ? [{ ...m, ...change }] : []); return json(memories.find(m => m.id === id) ?? {}); };
/** The memory open beside the list; another one when that was deleted. */
const openOne = async () => { if (!reader()) await press(document.querySelector(`[data-memory="${memories[0].id}"]`)); await until("the reader", reader); return new URLSearchParams(window.location.search).get("m")!; };
const STEPS: Record<string, (answer?: () => Response) => Promise<Hold>> = {
  "save an edit": async a => { const id = await openOne(); await press(button("Edit", reader())); return saveIn("Edit typed", on("PATCH", `/memories/${id}`), a ?? now(id, { version: 2 }), false); },
  "save an edit and cancel it meanwhile": async a => { const id = await openOne(); await press(button("Edit", reader())); return saveIn("Edit typed", on("PATCH", `/memories/${id}`), a ?? now(id, { version: 2 }), true); },
  "save a new one": async a => { await press(newOne()); return saveIn("New typed", on("POST", "/memories"), a ?? (() => json(memory(C, "Gamma", "active"), 201)), false); },
  "save a new one and cancel it meanwhile": async a => { await press(newOne()); return saveIn("New typed", on("POST", "/memories"), a ?? (() => json(memory(C, "Gamma", "active"), 201)), true); },
  "archive or restore": async a => {
    const id = await openOne(), archived = memories.find(m => m.id === id)!.status === "archived";
    const item = await menu(archived ? "Restore" : "Archive")();
    const req = hold(on("PATCH", `/memories/${id}`), a ?? now(id, { status: archived ? "active" : "archived" }));
    await press(item); await req.here; return req;
  },
  "delete": async a => { const id = await openOne(), item = await menu("Delete")(), req = hold(on("DELETE", `/memories/${id}`), a ?? now(id, null)); await press(item); await req.here; return req; },
};
/** What a step reads again afterwards: the list, and the memory it was about, unless that is gone or new. */
const refresh = (step: string) => { const all = [...(/^delete|^save a new/.test(step) ? [] : [hold(on("GET", /^\/memories\/[^/]+$/))]), hold(on("GET", "/memories"))]; return async () => { for (const h of all) await h.go(); }; };
const pageLocked = () => !!document.querySelector("section[inert]");
/** An archive or restore that was done ends only once the memory is read again. A save, a delete and whatever failed end with their answer. */
const endsWithRefresh = (step: string) => step === "archive or restore";
for (const first of Object.keys(STEPS)) for (const second of Object.keys(STEPS).filter(s => s !== "save an edit" && s !== "save a new one")) for (const order of ["the first one's refresh, then the second answer", "the second answer, then the first one's refresh"])
  test(`Memories, "${first}", then "${second}", then another is typed; ${order}: its text stays and the page is free`, async () => {
    for (const [how, answer] of Object.entries({ done: undefined, failed: () => json({ error: "internal error" }, 500) })) {
      memories = [memory(A, "Alpha", "active"), memory(B, "Beta", "active")]; full = false; dups = [];
      await openA();
      const one = await STEPS[first]();
      assert.ok(pageLocked(), "locked by the first");
      const late = refresh(first);
      await one.go();
      assert.equal(pageLocked(), endsWithRefresh(first), "the first is answered, and its refresh isn't here");
      if (endsWithRefresh(first)) await late();
      assert.ok(!pageLocked(), "free once the first is over");
      const two = await STEPS[second](answer);
      const typeThird = async () => { if (editor()) return; await press(newOne()); if (editor()) await type(editor()!.querySelector("input"), "Third typed"); };
      const lockedByTwo = async (when: string) => { assert.ok(pageLocked(), `locked by the second, ${when}`); await typeThird(); assert.equal(editor(), null, `nothing opens, ${when}`); };
      await lockedByTwo("at first");
      if (order.startsWith("the first")) { await late(); await lockedByTwo("when the first one's refresh is here"); }
      const later = refresh(second);
      await two.go();
      const waits = endsWithRefresh(second) && how === "done";
      assert.equal(pageLocked(), waits, `${how}: the second is answered, and its refresh isn't here`);
      await typeThird();                       // at once, when the second is over with its answer
      const typed = !!editor();
      assert.equal(typed, !waits, `${how}: another opens only once the second is over`);
      await late(); await later();
      if (!typed) await typeThird();
      assert.ok(held().includes("Third typed"), `${how}: what was typed third is still there`);
      assert.ok(!pageLocked(), `${how}: free`);
    }
  });
test("Memories, a refused save: the editor keeps what was typed and can be saved again", async () => {
  memories = [memory(A, "Alpha", "active")]; full = false; dups = [];
  await openA();
  await press(await until("edit", () => button("Edit")));
  await type(editor()!.querySelector("input"), "Alpha typed");
  const req = hold(on("PATCH", `/memories/${A}`), OUTCOMES["the server's trouble"](A));
  await click(editor()!.querySelector('button[type="submit"]')); await req.here; await req.go();
  assert.ok(held().includes("Alpha typed"));
  await type(editor()!.querySelector("input"), "Alpha typed more");
  const again = hold(on("PATCH", `/memories/${A}`), OUTCOMES.saved(A));
  await click(editor()!.querySelector('button[type="submit"]')); await again.here; await again.go();
  assert.equal(editor(), null);
});
test("Memories, a standing rule's approval answered slowly, its editor closed and another opened: that one stays", async () => {
  memories = [memory(A, "Alpha", "active", { type: "procedural", salience: 0.8 }), memory(B, "Beta", "active")]; full = false; dups = [];
  await openA();
  await press(await until("edit", () => button("Edit")));
  const req = hold(on("POST", `/memories/${A}/standing-rule`), () => json(memories[0]));
  await press(byTest("rule-toggle")); await req.here;
  await press(button("Cancel", editor()!));
  await press(document.querySelector(`[data-memory="${B}"]`));
  await until("the other one", () => reader()?.textContent?.includes("Beta"));
  await press(button("Edit", reader()));
  await type(editor()!.querySelector("input"), "Beta typed");
  await req.go();
  assert.ok(held().includes("Beta typed"));
  assert.ok(reader().textContent!.includes("Beta") && !reader().querySelector("h2")!.textContent!.includes("Alpha"), "and the memory being read is still that one");
});

for (const [how, answer] of Object.entries({ saved: () => json({ link: LINK, existed: false }), failed: () => json({ error: "internal error" }, 500) })) test(`Memories, a link added slowly (${how}): its form can't be used until the answer, and an editor opened since stays as it is`, async () => {
  memories = [memory(A, "Alpha", "active"), memory(B, "Beta", "active")]; full = false; dups = [];
  await open(`/memories?m=${A}`);
  const form = () => byTest("link-add");
  const fill = async (note: string) => {
    if (!form()) await press(await until("the links", () => button("Add a link")));
    await type(form()!.querySelector('input[type="search"]'), "Beta");
    await press(button("Find", form()!));
    await press(await until("the match", () => form()!.querySelector(".row")));
    await type([...form()!.querySelectorAll("input")].at(-1)!, note);
  };
  await fill("A note");
  const req = hold(on("POST", "/links"), answer), links = hold(on("GET", `/memories/${A}/links`));
  await press(form()!.querySelector(".btn.primary")); await req.here;
  for (const el of form()!.querySelectorAll("button, input, select")) assert.ok(blocked(el), "nothing in it can be used");
  await press(button("Edit", reader()));
  await type(editor()!.querySelector("input"), "Alpha typed");
  await req.go();
  if (how === "saved") { await press(button("Add a link")); assert.ok([...form()!.querySelectorAll("input")].every(blocked), "nor until the links are here"); }
  await links.go();
  assert.ok(held().includes("Alpha typed"));
  nothingLocked(how);
  if (how === "failed") assert.ok(held().includes("A note"), "and what was typed for it is still there"); else await fill("Another note");
});

test("Meeting room, the next note typed while the last one is being posted: it stays in the box", async () => {
  const room = { id: A, topic: "Synthetic: a picnic", state: "open", invited: [], created_at: "2026-12-30T10:00:00Z", closed_at: null, closed_by: null, summary_memory_id: null };
  const more = fake.api;
  fake.api = async (path, init) => {
    const p = path.split("?")[0];
    if (p === "/rooms") return json({ rooms: [room] });
    if (p === `/rooms/${A}`) return json({ room, turns: [], consensus: { all_ready: false, participants: {}, missing: [] }, presence: [] });
    return more(path, init);
  };
  try {
    await open("/rooms");
    const note = await until("the note box", () => document.querySelector<HTMLInputElement>('[data-testid="room-detail"] form input'));
    await type(note, "first note");
    const req = hold((m, p) => m === "POST" && p === `/rooms/${A}/note`, () => json({}));
    await click(note.form!.querySelector("button")); await req.here;
    await type(note, "second note");
    await req.go();
    assert.equal(note.value, "second note");
    const last = hold((m, p) => m === "POST" && p === `/rooms/${A}/note`, () => json({}));
    await click(note.form!.querySelector("button")); await last.here; await last.go();
    assert.equal(note.value, "", "and a note that was posted as it stands leaves the box");
  } finally { fake.api = more; }
});
