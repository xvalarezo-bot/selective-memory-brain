// Routing and request fixes from Batch E: an address the app sends you away
// from is replaced, not stacked, so Back never lands on it again; only a
// screen's own address or one under it opens that screen (/memoriesfoo is not
// /memories); a write sent twice while the first is on its way reaches the
// server once; an older link search never replaces a newer one; the timeline
// opens on today's date where you are, not in UTC; and in Spanish, the
// server's English reasons are shown in Spanish.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; the account and every memory here are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession, STORAGE_KEY } from "./fake-app.js";

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession(), before: () => { window.localStorage.setItem("memoriesView", "list"); } });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => { fake.api = () => undefined; fake.calls.length = 0; });

const NOW = "2026-12-01T12:00:00Z";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const memory = (n: number, summary = `Made-up memory number ${n}`) => ({
  id: id(n), actor: "web", type: "semantic", summary, body: "A made-up note for a test.", salience: 0.5, strength: 1, fire_count: 0,
  status: "active", created_at: NOW, updated_at: NOW, last_fired_at: null, cues: [], valence: 0, claim_kind: null, evidence_count: 0,
  archive_reason: null, archived_at: null, superseded_by: null, staged_supersedes: [], staged_reason: null, owner_approved: false,
});
const hit = (n: number, summary: string) => ({ id: id(n), summary, type: "semantic", actor: "web", match: "exact", matched_cue: summary, similarity: null });
function later() {
  let send!: (r: Response) => void;
  const answer = new Promise<Response>(r => { send = r; });
  return { answer, send };
}
async function setValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}
async function inSpanish(run: () => Promise<void>) {
  await click(button("ES"));
  try { await run(); } finally { await click(button("EN")); }
}

test("routing: an unknown address is replaced by Memories, so Back doesn't return to it", async () => {
  await go("/review");
  const before = window.history.length;
  await go("/nowhere-at-all");
  await until("sent to memories", () => window.location.pathname === "/memories");
  // One new entry for the address typed, then replaced: Back from Memories goes to Review, not to /nowhere-at-all.
  assert.equal(window.history.length, before + 1, "the redirect replaced the unknown address instead of adding another entry");
});

test("routing: /memoriesfoo is not Memories, while an address under a screen still opens it", async () => {
  await go("/todosfoo");
  await until("sent to memories", () => window.location.pathname === "/memories");
  assert.equal(document.querySelector('.side-nav a[aria-current="page"]')?.getAttribute("href"), "/memories", "only Memories is marked current");

  await go("/projectsx");
  await until("sent to memories", () => window.location.pathname === "/memories");

  fake.api = path => path.startsWith("/projects/") ? json({ error: "no project with that id" }, 404) : path.startsWith("/projects") ? json({ projects: [], staged: [] }) : undefined;
  await go(`/projects/${id(9)}`);
  await act(async () => { await sleep(100); });
  assert.equal(window.location.pathname, `/projects/${id(9)}`, "a project's own address stays on Projects");
  assert.equal(document.querySelector('.side-nav a[aria-current="page"]')?.getAttribute("href"), "/projects");
});

test("writes: the same write sent twice while the first is on its way reaches the server once", async () => {
  const api = fake.apiModule.api as (p: string, i?: object) => Promise<any>;
  const slow = later();
  let posts = 0;
  fake.api = (path, init) => {
    if (path === "/todos" && init.method === "POST") { posts++; return slow.answer; }
    return undefined;
  };
  const a = api("/todos", { body: { text: "Made-up errand", due: null } });
  const b = api("/todos", { body: { text: "Made-up errand", due: null } });
  slow.send(json({ todo: { id: id(1) } }, 201));
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(posts, 1, "one request reached the server");
  assert.deepEqual(ra, rb, "both callers get the same answer");

  // A different body, or the same one once the first has finished, goes out again.
  fake.api = (path, init) => { if (path === "/todos" && init.method === "POST") { posts++; return json({ todo: { id: id(2) } }, 201); } return undefined; };
  await Promise.all([api("/todos", { body: { text: "Made-up errand", due: null } }), api("/todos", { body: { text: "Another made-up errand", due: null } })]);
  assert.equal(posts, 3);
  await api("/todos", { body: { text: "Made-up errand", due: null } });
  assert.equal(posts, 4, "once the first answered, the same write can be sent again");

  // Reads are never held back.
  let reads = 0;
  fake.api = path => { if (path === "/status") { reads++; return json({ ok: true }); } return undefined; };
  await Promise.all([api("/status"), api("/status")]);
  assert.equal(reads, 2);
});

test("writes: pressing Add twice on a to-do makes one to-do", async () => {
  const slow = later();
  let posts = 0;
  fake.api = (path, init) => {
    if (path === "/todos" && init.method === "POST") { posts++; return slow.answer; }
    return undefined;
  };
  await go("/todos");
  const form = await until("to-do form", () => document.querySelector("main form") as HTMLFormElement | null);
  await setValue(form.querySelector('input:not([type="date"])') as HTMLInputElement, "Made-up errand to buy string");
  await act(async () => { form.requestSubmit(); form.requestSubmit(); });
  await until("asked", () => posts > 0);
  slow.send(json({ todo: { id: id(3) } }, 201));
  await act(async () => { await sleep(100); });
  assert.equal(posts, 1, "a double press sends one to-do");
});

test("links: an older search answer never replaces the newer one", async () => {
  const m = memory(1, "Made-up memory about tide pools");
  const slow = later();
  fake.api = path => {
    if (path === `/memories/${m.id}`) return json(m);
    if (path === `/memories/${m.id}/links`) return json({ memory: { id: m.id, summary: m.summary, status: "active" }, links: [], more: false, staged: 0 });
    if (path === `/memories/${m.id}/provenance`) return json({ provenance: null });
    if (path.startsWith(`/memories/${m.id}/`)) return json({ error: "not in this test" }, 404);
    if (path.startsWith("/memories?status=")) return json({ memories: [m], total: 1 });
    if (path.startsWith("/search?q=")) {
      const q = decodeURIComponent(path.slice("/search?q=".length));
      if (q === "slow words") return slow.answer;
      return json({ hits: [hit(2, `Newer answer for ${q}`)] });
    }
    return undefined;
  };
  await go(`/memories?m=${m.id}`);
  const section = await until("links section", () => byTest("memory-links"));
  await click(button("Add a link", section) ?? button(/link/i, section));
  const box = await until("link search", () => section.querySelector('input[type="search"]') as HTMLInputElement | null);
  await setValue(box, "slow words");
  await click(button("Find", section));
  await setValue(box, "kites");
  await click(button("Find", section));
  await until("newer answer", () => section.textContent?.includes("Newer answer for kites"));
  slow.send(json({ hits: [hit(3, "Older answer for slow words")] }));
  await act(async () => { await sleep(100); });
  assert.match(section.textContent ?? "", /Newer answer for kites/);
  assert.doesNotMatch(section.textContent ?? "", /Older answer/, "the older answer is dropped");
});

test("timeline: it opens on today's date in this browser's time zone, not in UTC", async () => {
  const { localDay } = await import("../../web/src/ui.tsx" as string);
  const zone = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    // 9 PM on Dec 18 in New York is already Dec 19 in UTC.
    assert.equal(localDay(new Date("2026-12-19T02:00:00Z")), "2026-12-18");
    process.env.TZ = "Asia/Tokyo";
    assert.equal(localDay(new Date("2026-12-18T16:00:00Z")), "2026-12-19");
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }

  fake.api = path => {
    if (path.startsWith("/memories?status=")) return json({ memories: [], total: 0 });
    if (path.startsWith("/timeline?")) return json({ rows: [], more: false, total: 0 });
    return undefined;
  };
  await go("/review");
  window.localStorage.setItem("memoriesView", "timeline");
  await go("/memories");
  const tl = await until("timeline", () => byTest("memory-timeline"));
  assert.equal((tl.querySelector('input[type="date"]') as HTMLInputElement).value, localDay(new Date()));
  window.localStorage.setItem("memoriesView", "list");
});

test("errors: in Spanish the server's English reasons are shown in Spanish, and English is left as it is", async () => {
  const api = fake.apiModule.api as (p: string, i?: object) => Promise<any>;
  const answers: Record<string, Response | (() => Response)> = {};
  fake.api = path => { const a = answers[path]; return a ? (typeof a === "function" ? a() : a.clone()) : undefined; };
  const failWith = async (path: string) => { try { await api(path, { body: {} }); } catch (e: any) { return e.message as string; } throw new Error("no error"); };

  answers["/a"] = json({ error: "memory is paused by its owner, so the to-do was not added. They can resume it in the web app." }, 423);
  answers["/b"] = json({ error: "a step is at most 300 characters" }, 400);
  answers["/c"] = json({ error: "this brain holds at most 200 open to-dos; complete or remove some first" }, 409);
  answers["/d"] = json({ error: "a made-up reason the app has never seen" }, 400);
  answers["/e"] = new Response("cut off", { status: 500 });

  assert.match(await failWith("/b"), /^a step is at most 300 characters$/, "English is shown as the server wrote it");
  await inSpanish(async () => {
    assert.match(await failWith("/a"), /La memoria está en pausa/);
    assert.equal(await failWith("/b"), "Un paso tiene como máximo 300 caracteres.");
    assert.match(await failWith("/c"), /como máximo 200 pendientes abiertos/);
    const unknown = await failWith("/d");
    assert.match(unknown, /^El servidor no aceptó el cambio\. Su respuesta, en inglés: "a made-up reason the app has never seen"$/, "an unknown reason is introduced in Spanish and kept word for word");
    assert.match(await failWith("/e"), /^El servidor no aceptó la solicitud \(500\)/);
  });
});
test("review70: clearing the search rejects a late result", async () => {
  const m = memory(1, "Made-up memory about tide pools");
  const slow = later();
  fake.api = path => {
    if (path === `/memories/${m.id}`) return json(m);
    if (path === `/memories/${m.id}/links`) return json({ memory: { id: m.id, summary: m.summary, status: "active" }, links: [], more: false, staged: 0 });
    if (path === `/memories/${m.id}/provenance`) return json({ provenance: null });
    if (path.startsWith(`/memories/${m.id}/`)) return json({ error: "not in this test" }, 404);
    if (path.startsWith("/memories?status=")) return json({ memories: [m], total: 1 });
    if (path.startsWith("/search?q=")) {
      const q = decodeURIComponent(path.slice("/search?q=".length));
      if (q === "slow words") return slow.answer;
      return json({ hits: [hit(2, `Newer answer for ${q}`)] });
    }
    return undefined;
  };
  await go(`/memories?m=${m.id}`);
  const section = await until("links section", () => byTest("memory-links"));
  await click(button("Add a link", section) ?? button(/link/i, section));
  const box = await until("link search", () => section.querySelector('input[type="search"]') as HTMLInputElement | null);
  await setValue(box, "slow words");
  await click(button("Find", section));
  await setValue(box, "");
  slow.send(json({ hits: [hit(3, "Older answer for slow words")] }));
  await act(async () => { await sleep(100); });
  assert.equal(box.value, "");
  assert.doesNotMatch(section.textContent ?? "", /Older answer/);
});

/** The page hears of the sign-in in place now, as it does from another tab. */
const heard = (s: object) => act(async () => { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); await fake.apiModule.supabase.auth._notifyAllSubscribers("SIGNED_IN", s, false); });

test("review70: identical writes made on either side of an account switch both save", async () => {
  const { api, supabase } = fake.apiModule;
  const original = supabase.auth.getSession;
  let active = fakeSession();
  const slow = later();
  let posts = 0;
  fake.api = (path, init) => {
    if (path !== "/todos" || init.method !== "POST") return undefined;
    posts++;
    return posts === 1 ? slow.answer : json({ id: id(2) }, 201);
  };
  try {
    supabase.auth.getSession = async () => ({data: {session: active}, error: null});
    const todo = { body: { text: "Synthetic: buy milk", due: null } };
    const first = api("/todos", todo);
    await until("first save", () => posts === 1);
    active = fakeSession({ other: true });
    // The second save is pressed once the app shows the second account: before that, it is nobody's (test/ui/account-switch.test.ts).
    await heard(active);
    const second = api("/todos", todo);
    slow.send(json({id:id(1)}, 201));
    const results = await Promise.allSettled([first, second]);
    assert.equal(posts, 2, "both owners requested a save");
    assert.deepEqual(results[1], {status:"fulfilled", value:{id:id(2)}});
  } finally {
    supabase.auth.getSession = original;
    await heard(fakeSession());
  }
});

test("round2: identical saves still count separately when the first identity read takes time", async () => {
  const { api, supabase } = fake.apiModule;
  const original = supabase.auth.getSession;
  let active = fakeSession();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, posts = 0;
  fake.api = (path, init) => {
    if (path !== "/todos" || init.method !== "POST") return undefined;
    return json({ id: id(++posts) }, 201);
  };
  try {
    supabase.auth.getSession = async () => {
      const snapshot = active;
      if (++reads === 1) await gate;
      return { data: { session: snapshot }, error: null };
    };
    const todo = { body: { text: "Synthetic: buy milk", due: null } };
    const first = api("/todos", todo);
    await until("read started", () => reads > 0);
    active = fakeSession({ other: true });
    // The second save is pressed once the app shows the second account: before that, it is nobody's (test/ui/account-switch.test.ts).
    await heard(active);
    const second = api("/todos", todo);
    release();
    const results = await Promise.all([first, second]);
    assert.equal(posts, 2, "each owner requested a save");
    assert.notEqual(results[0].id, results[1].id);
  } finally {
    release();
    supabase.auth.getSession = original;
    await heard(fakeSession());
  }
});

test("writes: a double tap is still combined when the first tap's sign-in read is the slower one", async () => {
  const { api, supabase } = fake.apiModule;
  const original = supabase.auth.getSession;
  const session = fakeSession();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, posts = 0;
  const slow = later();
  fake.api = (path, init) => {
    if (path !== "/todos" || init.method !== "POST") return undefined;
    posts++;
    return slow.answer;
  };
  try {
    supabase.auth.getSession = async () => {
      if (++reads === 1) await gate;
      return { data: { session }, error: null };
    };
    const todo = { body: { text: "Synthetic: buy bread", due: null } };
    const first = api("/todos", todo);
    const second = api("/todos", todo);
    await until("the second tap's save is on its way", () => posts === 1);
    release();
    await act(async () => { await sleep(50); });
    slow.send(json({ id: id(7) }, 201));
    const results = await Promise.all([first, second]);
    assert.equal(posts, 1, "one save for one account's double tap");
    assert.deepEqual(results, [{ id: id(7) }, { id: id(7) }]);
  } finally {
    release();
    supabase.auth.getSession = original;
  }
});

test("round3: double submit while one identity read outlasts the entire other save", async () => {
  const { supabase } = fake.apiModule;
  const original = supabase.auth.getSession;
  const session = fakeSession();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, posts = 0;
  fake.api = (path, init) => {
    if (path === "/todos" && init.method === "POST") return json({ todo: { id: id(++posts) } }, 201);
    return undefined;
  };
  await go("/todos");
  const form = await until("to-do form", () => document.querySelector("main form") as HTMLFormElement | null);
  const input = form.querySelector('input:not([type="date"])') as HTMLInputElement;
  await setValue(input, "Synthetic: buy bread");
  try {
    supabase.auth.getSession = async () => {
      if (++reads === 2) await gate;
      return { data: { session }, error: null };
    };
    await act(async () => { form.requestSubmit(); form.requestSubmit(); });
    await until("first save completed", () => posts === 1 && input.value === "");
    release();
    await act(async () => { await sleep(100); });
    assert.equal(posts, 1, "a single double submit must produce one to-do");
  } finally {
    release();
    supabase.auth.getSession = original;
  }
});

test("writes: after one save finishes, a new submit from the same form is sent", async () => {
  let posts = 0;
  const bodies: any[] = [];
  fake.api = (path, init) => {
    if (path === "/todos" && init.method === "POST") { posts++; bodies.push(JSON.parse(String(init.body))); return json({ todo: { id: id(posts) } }, 201); }
    return undefined;
  };
  await go("/todos");
  const form = await until("to-do form", () => document.querySelector("main form") as HTMLFormElement | null);
  const input = form.querySelector('input:not([type="date"])') as HTMLInputElement;
  await setValue(input, "Synthetic: buy bread");
  await act(async () => { form.requestSubmit(); });
  await until("first saved", () => posts === 1 && input.value === "");
  await act(async () => { await sleep(50); });
  await setValue(input, "Synthetic: buy eggs");
  await act(async () => { form.requestSubmit(); });
  await until("second saved", () => posts === 2);
  assert.deepEqual(bodies.map(b => b.text), ["Synthetic: buy bread", "Synthetic: buy eggs"]);
});
