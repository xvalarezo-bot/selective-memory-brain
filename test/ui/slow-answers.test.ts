// An answer can come in long after the press, when something else is open or
// typed. It may close, clear or unlock only what it is about: text typed since,
// or typed for a save that was refused, is never thrown away.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { byTest, button, click, fake, fakeSession, json, mount, sleep, startApp, stopApp, unmount, until, STORAGE_KEY } from "../e2e/fake-app.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const memory = (id: string, summary: string, status: string, more = {}) => ({ id, type: "semantic", status, summary, body: null, salience: 0.5, version: 1,
  actor: "An app", owner_approved: false, created_at: "2026-12-30T10:00:00Z", updated_at: "2026-12-30T10:00:00Z", last_fired_at: null, archived_at: null,
  cues: [{ id: `${id}-c`, kind: "semantic", cue_text: `${summary} cue`, auto: false, fires_after: null, fired_at: null }], strength: 1, fire_count: 0, valence: 0,
  evidence_count: 1, staged_supersedes: [], staged_reason: null, claim_kind: null, archive_reason: null, superseded_by: null, ...more });
type Mem = ReturnType<typeof memory>;
let memories: Mem[] = [], todos: any[] = [], started = false;
/** The one slow request: what it is, and what it answers once let go. */
let slow: { is: (m: string, p: string) => boolean; answer: () => Response; here: () => void; go: Promise<void> } | null = null;
function hold(is: (m: string, p: string) => boolean, answer: () => Response) {
  let arrived!: () => void, go!: () => void;
  const here = new Promise<void>(r => { arrived = r; }), on = new Promise<void>(r => { go = r; });
  slow = { is, answer, here: arrived, go: on };
  const sent = Promise.race([here, sleep(3000).then(() => { throw new Error("the request was never sent"); })]);
  sent.catch(() => {});
  return { here: sent, go: async () => { await act(async () => { go(); await sleep(60); }); } };
}
fake.api = async (path, init) => {
  const [p, q = ""] = path.split("?");
  if (slow?.is(init.method, p)) { const s = slow; slow = null; s.here(); await s.go; return s.answer(); }
  if (p === "/memories" && init.method === "GET") { const list = memories.filter(m => m.status === (q.includes("status=staged") ? "staged" : q.includes("archived") ? "archived" : "active")); return json({ memories: list, total: list.length }); }
  const id = p.match(/^\/memories\/([0-9a-f-]{36})(\/.*)?$/);
  if (id) { const m = memories.find(x => x.id === id[1]); if (!id[2]) return m ? json(m) : json({ error: "not found" }, 404); if (id[2] === "/links") return json({ links: [], more: false }); return json({ error: "not found" }, 404); }
  if (p === "/todos/staged") return json({ todos });
  if (/^\/todos\/.+\/approve$/.test(p)) { todos = []; memories = [memory(C, "Gamma", "staged"), ...memories]; return json({}); }
  if (p === "/projects/staged") return json({ projects: [], changes: [] });
  if (p === "/dreams") return json({ dreams: [] });
  if (p === "/links/staged") return json({ links: [] });
  if (p === "/memories/review-duplicates") return json({ duplicates: [], individual: [] });
  return undefined;
};
async function open(at: string) {
  slow = null;
  const ready = () => { localStorage.clear(); localStorage.setItem("lang", "en"); localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession())); window.confirm = () => true; };
  if (!started) { started = true; await startApp({ url: `https://brain.example.test${at}`, before: ready }); }
  else { await unmount(); ready(); window.history.replaceState(null, "", at); await mount(); }
  await act(async () => { await sleep(60); });
}
after(async () => { if (started) await stopApp(); });
const type = async (el: Element | null | undefined, value: string) => act(async () => {
  assert.ok(el, "a box to type in");
  if ((el as HTMLInputElement).readOnly || (el as HTMLInputElement).disabled) return;   // a person can't either
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement : window.HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
});
const press = async (el: Element | null | undefined) => { if (el && !(el as HTMLButtonElement).disabled) await click(el); };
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
for (const [how, answer] of Object.entries({ ...OUTCOMES, saved: (id: string) => () => { memories = memories.filter(m => m.id !== id); return json({}); } }))
  test(`Review, an approval answered slowly (${how}) while another memory is edited: that edit stays open`, async () => {
    memories = [memory(A, "Alpha", "staged"), memory(B, "Beta", "staged")]; todos = [];
    await open("/review");
    await press(pick("Alpha"));
    const req = hold((m, p) => p === `/memories/${A}/approve`, answer(A));
    await press(button("Approve", review())); await req.here;
    await press(pick("Beta")); await edit(); await typeEdit("Beta typed");
    await req.go();
    assert.ok(held().includes("Beta typed") && held().includes("Beta typed cue"));
    const save = hold((m, p) => m === "PATCH" && p === `/memories/${B}`, OUTCOMES.saved(B));
    await click(review().querySelector('button[type="submit"]')); await save.here; await save.go();
    assert.equal(summary(), null);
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

const editor = () => document.querySelector(".drawer");
test("Memories, an editor closed while it saves and another opened: that one stays", async () => {
  memories = [memory(A, "Alpha", "active"), memory(B, "Beta", "active")];
  await open(`/memories?m=${A}`);
  await press(await until("edit", () => button("Edit")));
  await type(editor()!.querySelector("input"), "Alpha typed");
  const req = hold((m, p) => m === "PATCH" && p === `/memories/${A}`, OUTCOMES.saved(A));
  await click(editor()!.querySelector('button[type="submit"]')); await req.here;
  await type(editor()!.querySelector("textarea"), "typed too late");
  assert.ok(!held().includes("typed too late"), "nothing goes in that the save would leave out");
  await press(button("Cancel", editor()!));
  await press(button("New memory"));
  await type(editor()!.querySelector("input"), "New one typed");
  await req.go();
  assert.ok(held().includes("New one typed"));
});
test("Memories, an archive answered slowly while another memory is being written: that one stays", async () => {
  memories = [memory(A, "Alpha", "active"), memory(B, "Beta", "active")];
  await open(`/memories?m=${A}`);
  const req = hold((m, p) => m === "PATCH" && p === `/memories/${A}`, OUTCOMES.saved(A));
  await click((await until("the reader", () => byTest("memory-reader"))).querySelector('[aria-haspopup]'));
  await click(await until("archive", () => [...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === "Archive"))); await req.here;
  await press(button("New memory"));
  await type(editor()!.querySelector("input"), "New one typed");
  await req.go();
  assert.ok(held().includes("New one typed"));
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
