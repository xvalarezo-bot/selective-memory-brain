// Screen state that must not go stale (PR 55): an older search answer never
// overwrites a newer one or covers the Sky; the menu's memory count and the
// Memories screen's count come from the same, newest read; a page that fails
// to load never labels the page still shown as the one asked for; a timeline
// that is loading a new window shows nothing from the old one to click; and a
// Sky card the owner closed stays closed when the Sky size changes.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; the account and every memory here are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession, fakeMe } from "./fake-app.js";

before(async () => {
  await startApp({
    url: "https://brain.example.test/memories", session: fakeSession(),
    before: () => { window.localStorage.setItem("memoriesView", "list"); },
  });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => { fake.api = () => undefined; });

const NOW = "2026-12-01T12:00:00Z";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const memory = (n: number, summary = `Made-up memory number ${n}`, created_at = NOW) => ({
  id: id(n), actor: "web", type: "semantic", summary, body: "A made-up note for a test.", salience: 0.5, strength: 1, fire_count: 0,
  status: "active", created_at, updated_at: created_at, last_fired_at: null, cues: [], valence: 0, claim_kind: null, evidence_count: 0,
  archive_reason: null, archived_at: null, superseded_by: null, staged_supersedes: [], staged_reason: null, owner_approved: false,
});
const hit = (n: number, summary: string) => ({ id: id(n), summary, type: "semantic", actor: "web", match: "exact", matched_cue: summary, similarity: null });
/** An answer the test sends when it chooses. */
function later() {
  let send!: (r: Response) => void;
  const answer = new Promise<Response>(r => { send = r; });
  return { answer, send };
}
const alertText = () => [...document.querySelectorAll('[role="alert"]')].map(e => e.textContent).join(" | ");
async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const proto = el instanceof window.HTMLSelectElement ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}
async function searchFor(words: string) {
  const box = await until("search box", () => document.querySelector('[aria-label="Search memories"]') as HTMLInputElement | null);
  await setValue(box, words);
  await act(async () => { (box.form as HTMLFormElement).requestSubmit(); });
}
/** Opens Memories afresh in a given view. */
async function openMemories(view: "list" | "graph" | "timeline", size = "200") {
  await go("/review");
  window.localStorage.setItem("memoriesView", view);
  window.localStorage.setItem("memoriesGraphSize", size);
  await go("/memories");
}
const results = () => byTest("search-results");

test("search: an older answer that arrives late never replaces a newer one, nor covers the Sky", async () => {
  const mems = [memory(1, "Made-up memory about tea"), memory(2, "Made-up memory about kites")];
  const slow = new Map<string, ReturnType<typeof later>>();
  fake.api = path => {
    if (path.startsWith("/memories?status=active")) return json({ memories: mems, total: 2 });
    if (path.startsWith("/memories?status=archived")) return json({ memories: [], total: 0 });
    if (path.startsWith("/search?q=")) {
      const q = decodeURIComponent(path.slice("/search?q=".length));
      if (q.startsWith("slow")) { const l = later(); slow.set(q, l); return l.answer; }
      return json({ hits: [hit(2, `Newer answer for ${q}`)] });
    }
    return undefined;
  };
  await openMemories("list");
  await until("list", () => byTest("memory-list"));

  // The first search is slow; a second one answers first.
  await searchFor("slow first");
  await until("slow search asked", () => slow.has("slow first"));
  await searchFor("kites");
  await until("newer answer", () => results()?.textContent?.includes("Newer answer for kites"));
  slow.get("slow first")!.send(json({ hits: [hit(1, "Older answer for slow first")] }));
  await act(async () => { await sleep(100); });
  assert.match(results()?.textContent ?? "", /Newer answer for kites/, "the newer search's answer stays");
  assert.doesNotMatch(results()?.textContent ?? "", /Older answer/, "the older answer is dropped");

  // A search still on its way when the Sky opens never replaces the Sky.
  await searchFor("slow second");
  await until("second slow search asked", () => slow.has("slow second"));
  await click(button("Sky"));
  await until("sky", () => byTest("memory-graph"));
  slow.get("slow second")!.send(json({ hits: [hit(1, "Older answer for slow second")] }));
  await act(async () => { await sleep(100); });
  assert.equal(!!results(), false, "no search results appear over the Sky");
  assert.ok(byTest("memory-graph"), "the Sky is still shown");
  await click(button("List"));
});

test("counts: the menu and the Memories screen show the same, newest count", async () => {
  let me = 962, active = 920;
  fake.api = path => {
    if (path === "/me") return json(fakeMe({ memory_count: me }));
    if (path.startsWith("/memories?status=active")) return json({ memories: [memory(1)], total: active });
    if (path.startsWith("/memories?status=archived")) return json({ memories: [], total: 0 });
    return undefined;
  };
  const menu = () => byTest("account-link")?.textContent ?? "";
  const tab = () => [...document.querySelectorAll(".status-tabs button")].find(b => b.textContent?.startsWith("Active"))?.textContent ?? "";
  await openMemories("list");
  await until("list", () => byTest("memory-list")?.textContent?.includes("920 active memories"));
  // The menu's count was read before the list: the list's newer read is the one both show.
  await until("menu count matches", () => menu().includes("920 memories"));
  assert.ok(!menu().includes("962"), "the older count is not left in the menu");
  assert.equal(tab(), "Active920");

  // A newer read of the menu's count that differs reads the list again, so both still match.
  me = 925; active = 925;
  await go("/memories/");
  await until("menu shows the newer count", () => menu().includes("925 memories"));
  await until("list shows the newer count", () => byTest("memory-list")?.textContent?.includes("925 active memories"));
  assert.equal(tab(), "Active925");
});

test("pages: a page that fails to load leaves the page shown labeled as itself, and Next tries again", async () => {
  const all = Array.from({ length: 150 }, (_, i) => memory(1000 + i));
  let failSecond = true;
  fake.api = path => {
    if (path.startsWith("/memories?status=active")) {
      const offset = Number(new URLSearchParams(path.split("?")[1]).get("offset"));
      if (offset === 100 && failSecond) return json({ error: "page two is unavailable" }, 500);
      return json({ memories: all.slice(offset, offset + 100), total: 150 });
    }
    if (path.startsWith("/memories?status=archived")) return json({ memories: [], total: 0 });
    return undefined;
  };
  const label = () => byTest("memory-pager")?.querySelector('[role="status"]')?.textContent;
  await openMemories("list");
  await until("page one", () => label() === "1–100 of 150");
  await click(button("Next", byTest("memory-pager")!));
  await until("page error", () => alertText().includes("page two is unavailable"));
  assert.equal(label(), "1–100 of 150", "the rows still shown are page one, and say so");
  assert.ok(document.querySelector(`[data-memory="${id(1000)}"]`), "page one's rows are the ones shown");
  assert.equal(button("Previous", byTest("memory-pager")!)?.disabled, true, "there is no page before page one");

  // Next asks for page two again.
  failSecond = false;
  await click(button("Next", byTest("memory-pager")!));
  await until("page two", () => label() === "101–150 of 150");
  assert.ok(document.querySelector(`[data-memory="${id(1100)}"]`));
  assert.ok(!alertText().includes("page two is unavailable"), "the error goes once the page loads");
});

test("timeline: while a new date loads, nothing from the old window can be clicked", async () => {
  const old = memory(1, "Made-up memory from the old window", NOW);
  const fresh = memory(2, "Made-up memory from the new window", "2026-11-01T12:00:00Z");
  let pending: ReturnType<typeof later> | null = null;
  fake.api = path => {
    if (path.startsWith("/memories?status=active")) return json({ memories: [old, fresh], total: 2 });
    if (path.startsWith("/memories?status=archived")) return json({ memories: [], total: 0 });
    if (path.startsWith("/timeline?")) {
      if (path.includes("2026-11-01")) { pending = later(); return pending.answer; }
      return json({ rows: [old], more: false, total: 1 });
    }
    return undefined;
  };
  await openMemories("timeline");
  const tl = await until("timeline", () => byTest("memory-timeline"));
  await until("old row", () => tl.querySelector(`[data-memory="${old.id}"]`));

  await setValue(tl.querySelector('input[type="date"]') as HTMLInputElement, "2026-11-01");
  await until("new window asked", () => pending);
  const stale = tl.querySelector(`[data-memory="${old.id}"]`) as HTMLButtonElement | null;
  assert.ok(!stale || stale.disabled, "the old window's memory can't be clicked while the new date loads");
  pending!.send(json({ rows: [fresh], more: false, total: 1 }));
  await until("new row", () => tl.querySelector(`[data-memory="${fresh.id}"]`));
  assert.equal(!!tl.querySelector(`[data-memory="${old.id}"]`), false, "the old row is gone");
  assert.equal((tl.querySelector(`[data-memory="${fresh.id}"]`) as HTMLButtonElement).disabled, false, "the new window's rows can be opened");
});

test("Sky: a card the owner closed stays closed when the Sky size changes", async () => {
  const mems = [memory(1, "Made-up memory about tea"), memory(2, "Made-up memory about kites"), memory(3, "Made-up memory about maps")];
  let asked = 0;
  fake.api = path => {
    if (path.startsWith("/memories?status=active")) { asked++; return json({ memories: mems, total: 3 }); }
    if (path.startsWith("/memories?status=archived")) return json({ memories: [], total: 0 });
    if (path === `/memories/${mems[1].id}`) return json(mems[1]);
    if (path === `/memories/${mems[1].id}/deep`) return json({ ...mems[1], origin_body: null, replaces: [] });
    if (path === `/memories/${mems[1].id}/links`) return json({ links: [], more: false });
    if (path === `/memories/${mems[1].id}/provenance`) return json({ provenance: null });
    return undefined;
  };
  await openMemories("graph", "200");
  await until("sky", () => byTest("memory-graph"));
  // Show it in Memory Sky opens the memory's card.
  await act(async () => { window.history.pushState({}, "", `/memories?m=${mems[1].id}`); window.dispatchEvent(new window.PopStateEvent("popstate")); });
  const show = await until("show in sky", () => document.querySelector('[aria-label="Show it in Memory Sky"]') as HTMLButtonElement | null);
  await click(show);
  const card = await until("pinned card", () => document.querySelector("#mgraph-preview.pinned"));
  assert.match(card.textContent ?? "", /Made-up memory about kites/);
  // The owner closes it, then picks a bigger sky.
  await click(card.querySelector('[aria-label="Close preview"]'));
  await until("card closed", () => !document.querySelector("#mgraph-preview"));
  const before = asked;
  await click(button("500", byTest("graph-size")!));
  await until("bigger sky loaded", () => asked > before && !button("500", byTest("graph-size")!)?.disabled);
  await act(async () => { await sleep(100); });
  assert.equal(!!document.querySelector("#mgraph-preview.pinned"), false, "the closed card does not open again");
  assert.equal(button("500", byTest("graph-size")!)?.getAttribute("aria-pressed"), "true");
  window.localStorage.setItem("memoriesView", "list");
  await go("/review");
});
