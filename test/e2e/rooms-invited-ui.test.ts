// Batch E, meeting room screen: the chair ticks which apps take part (the
// connected ones first), the room shows who it still waits on, and a
// meeting's summary links back to its meeting, even one older than the five
// listed. English and Spanish. Runs against a made-up backend (fake-app.ts):
// every room, app and memory here is invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession } from "./fake-app.js";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const NOW = "2026-12-01T12:00:00Z";
let posted: any[];
let live: any | null;
let pastRooms: any[];

function closedRoom(n: number, topic: string, day: number) {
  return { id: id(n), topic, state: "closed", opened_by: "chair", opened_at: `2026-11-${String(day).padStart(2, "0")}T10:00:00Z`,
    chair_approved_at: null, closed_at: `2026-11-${String(day).padStart(2, "0")}T11:00:00Z`, closed_by: "Claude", summary_memory_id: id(100 + n), invited: null };
}
const OLD = closedRoom(1, "Synthetic: the old garden meeting", 1);
const memory = {
  id: id(101), actor: "Claude", type: "episodic", summary: 'Meeting "Synthetic: the old garden meeting": plant tomatoes', body: null, salience: 0.7,
  strength: 0.5, fire_count: 0, status: "active", created_at: NOW, updated_at: NOW, last_fired_at: null, cues: [], valence: 0, claim_kind: null,
  evidence_count: 0, archive_reason: null, archived_at: null, superseded_by: null, staged_supersedes: [], staged_reason: null, owner_approved: false,
};

function api(path: string, init: RequestInit & { method: string }): Response | undefined {
  const p = path.split("?")[0];
  if (p === "/tokens") return json({ personal: [{ name: "Muse" }], apps: [{ name: "Claude" }, { name: "claude" }] });
  if (p === "/rooms" && init.method === "GET") return json({ rooms: [...(live ? [live] : []), ...pastRooms] });
  if (p === "/rooms" && init.method === "POST") {
    const body = JSON.parse(String(init.body));
    posted.push(body);
    live = { id: id(50), topic: body.topic, state: "open", opened_by: "chair", opened_at: NOW, chair_approved_at: null,
      closed_at: null, closed_by: null, summary_memory_id: null, invited: body.invited ?? null };
    return json({ room: live, joined: false }, 201);
  }
  if (p === `/rooms/${id(50)}` && live) return json({
    room: live, presence: [{ actor: "Claude", last_seen_seq: 1, last_seen_at: NOW }],
    turns: [{ seq: 1, actor: "Claude", post_type: "TURN", content: "My turn\nInput\nSynthetic\nReady: yes\nHandoff: none", prompt: null, ready: true, handoff: null, created_at: NOW }],
    consensus: { all_ready: false, detail: "waiting on Gemini (no TURN yet)", participants: { Claude: true }, missing: ["Gemini"] },
  });
  if (p === `/rooms/${OLD.id}`) return json({ room: OLD, turns: [], presence: [], consensus: { all_ready: false, detail: "", participants: {}, missing: [] } });
  if (p === `/memories/${memory.id}`) return json(memory);
  if (p === `/memories/${memory.id}/meeting`) return json({ meeting: { id: OLD.id, topic: OLD.topic, closed_at: OLD.closed_at } });
  return undefined;
}

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => {
  posted = []; live = null;
  // Six newer meetings, so the old one is not among the five listed.
  pastRooms = [2, 3, 4, 5, 6, 7].map(n => closedRoom(n, `Synthetic: weekly meeting ${n}`, 10 + n));
  fake.api = api;
});

const settle = async () => { await act(async () => { await sleep(80); }); };
async function setLang(l: "EN" | "ES") { await click(button(l)); await settle(); }
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const appBoxes = () => [...document.querySelectorAll('[data-testid="room-invite"] .invite-app')] as HTMLLabelElement[];
const box = (name: string) => appBoxes().find(l => l.textContent?.trim() === name)?.querySelector("input") as HTMLInputElement | undefined;

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { legend: "Who should take part?", other: "Another app's name", add: "Add", open: "Open meeting", invited: "Invited: Claude, Gemini",
        waiting: "Waiting on Gemini", none: "no turn yet", see: "See the meeting", from: "Saved when the meeting “Synthetic: the old garden meeting” closed." }
    : { legend: "¿Quién debe participar?", other: "Nombre de otra app", add: "Agregar", open: "Abrir reunión", invited: "Invitadas: Claude, Gemini",
        waiting: "Esperando a Gemini", none: "sin turno aún", see: "Ver la reunión", from: "Se guardó al cerrar la reunión «Synthetic: the old garden meeting»." };

  test(`${lang}: the picker offers the connected apps once each, sends the ticked ones, and the room shows who hasn't posted`, async () => {
    await setLang(lang);
    await go("/memories"); await settle();
    await go("/rooms");
    await until("picker", () => byTest("room-invite"));
    await until("connected names", () => box("Muse"));
    assert.ok(byTest("room-invite")!.textContent!.includes(w.legend));
    assert.deepEqual(appBoxes().map(l => l.textContent?.trim()), ["Claude", "Muse"], "connected names once each, no generic list");
    await act(async () => { box("Claude")!.click(); });
    const other = document.querySelector(`[aria-label="${w.other}"]`) as HTMLInputElement;
    await type(other, "  Gemini ");
    await click(button(w.add));
    assert.equal(box("Gemini")?.checked, true, "an added name is ticked");
    await type(document.getElementById("meeting-topic") as HTMLInputElement, "Synthetic: pick a paint colour");
    await click(button(w.open));
    await until("room", () => byTest("room-detail"));
    assert.deepEqual(posted, [{ topic: "Synthetic: pick a paint colour", invited: ["Claude", "Gemini"] }]);
    await until("readiness", () => byTest("room-detail")!.textContent!.includes(w.waiting));
    assert.equal(byTest("room-invited")?.textContent, w.invited);
    assert.ok(byTest("room-detail")!.textContent!.includes(w.none));
    await setLang("EN");
  });

  test(`${lang}: a meeting summary links back to its meeting, which opens highlighted though it's older than the five listed`, async () => {
    await setLang(lang);
    await go("/review"); await settle();
    await go(`/memories?m=${memory.id}`);
    const from = await until("back-link", () => byTest("from-meeting"));
    assert.ok(from.textContent!.startsWith(w.from), from.textContent!);
    await click(button(w.see, from) ?? from.querySelector("a"));
    const row = await until("highlighted meeting", () => byTest("room-wanted"));
    assert.equal(window.location.pathname, "/rooms");
    assert.ok(row.textContent!.includes("the old garden meeting"));
    assert.equal(row.getAttribute("aria-current"), "true");
    assert.equal((document.querySelector("details.past") as HTMLDetailsElement).open, true, "the list is opened to show it");
    assert.equal(document.querySelectorAll(".past-row").length, 6, "the five newest plus the one asked for");
    await setLang("EN");
  });
}

test("a meeting opened with nothing ticked sends only the topic", async () => {
  await go("/memories"); await settle();
  await go("/rooms");
  await until("picker", () => box("Claude"));
  await type(document.getElementById("meeting-topic") as HTMLInputElement, "Synthetic: no list");
  await click(button("Open meeting"));
  await until("room", () => byTest("room-detail"));
  assert.deepEqual(posted, [{ topic: "Synthetic: no list" }]);
});

test("review68: late connected list preserves a checked app visibly", async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  fake.api = async (path, init) => {
    if (path === "/tokens") await gate;
    return api(path, init);
  };
  await go("/memories"); await settle(); await go("/rooms");
  await until("picker", () => box("Gemini"));
  await act(async () => { box("Gemini")!.click(); });
  assert.equal(box("Gemini")?.checked, true);
  release(); await until("connections", () => box("Muse"));
  const visible = !!box("Gemini")?.checked;
  await type(document.getElementById("meeting-topic") as HTMLInputElement, "Synthetic: review");
  await click(button("Open meeting"));
  await until("post", () => posted.length);
  assert.ok(visible || !posted[0].invited?.includes("Gemini"), "sent an invisible participant " + JSON.stringify(posted[0]));
});

test("review68: invite a connection by its displayed label and count its default ready turn", async () => {
  const { actorFromLabel } = await import("../../src/auth.js");
  const { consensus } = await import("../../src/rooms.js");
  const { boundActor } = await import("../../src/mcp.js");
  const name = "Muse (connector)";
  fake.api = (path, init) => path === "/tokens" ? json({ personal: [{ name, scope:"write" }], apps: [] }) : api(path, init);
  await go("/memories"); await settle(); await go("/rooms");
  await until("connected app", () => box(name) || box("Muse"));
  await act(async () => { (box(name) || box("Muse"))!.click(); });
  await type(document.getElementById("meeting-topic") as HTMLInputElement, "Synthetic: review");
  await click(button("Open meeting"));
  await until("post", () => posted.length);
  const actor = boundActor(undefined, actorFromLabel(name));
  const c = consensus([{seq: 1, actor, ready: true,post_type:"TURN"} as any], posted[0].invited);
  assert.equal(c.all_ready,true,JSON.stringify({actor, invited:posted[0].invited, detail:c.detail}));
});

test("the picker's fallback name for a connection matches the name the server records its posts under", async () => {
  const { postingName } = await import("../../web/src/pages/Rooms.tsx" as string);
  const { actorFromLabel } = await import("../../src/auth.js");
  const { boundActor } = await import("../../src/mcp.js");
  for (const name of ["Muse (connector)", "Claude", "  Chat  GPT  ", "(only brackets)", "Owner", "user (laptop)", "Gemini (work) (2)", "Café bot", "x".repeat(80)])
    assert.equal(postingName(name), boundActor(undefined, actorFromLabel(name)), JSON.stringify(name));
});

test("a read-only connection is not offered, since it can't post a turn", async () => {
  fake.api = (path, init) => path === "/tokens" ? json({ personal: [{ name: "Muse", scope: "write" }, { name: "Peeker", scope: "read" }], apps: [] }) : api(path, init);
  await go("/memories"); await settle(); await go("/rooms");
  await until("connected app", () => box("Muse"));
  assert.equal(box("Peeker"), undefined);
});

test("round2: a connected app with a 64-character posting name can be invited", async () => {
  const { Rooms } = await import("../../src/rooms.js");
  const { actorFromLabel } = await import("../../src/auth.js");
  const { boundActor } = await import("../../src/mcp.js");
  const name = "A".repeat(64);
  const actor = boundActor(undefined, actorFromLabel(name));
  fake.api = (path, init) => path === "/tokens" ? json({ personal: [{ name, actor, scope: "write" }], apps: [] }) : api(path, init);
  await go("/memories"); await settle(); await go("/rooms");
  await until("connected app", () => box(name));
  await act(async () => { box(name)!.click(); });
  await type(document.getElementById("meeting-topic") as HTMLInputElement, "Synthetic: review");
  await click(button("Open meeting"));
  await until("post", () => posted.length);
  assert.deepEqual(Rooms.cleanInvited(posted[0].invited), [actor]);
});
