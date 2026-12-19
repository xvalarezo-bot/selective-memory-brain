// Follow-up checks for PR 55. Save in test/e2e/.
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


const settle = async () => { await act(async () => { await sleep(100); }); };
const tab = () => [...document.querySelectorAll(".status-tabs button")].find(b => b.textContent?.startsWith("Active"))?.textContent;
const menu = () => byTest("account-link")?.textContent ?? "";

test("search: a failed second search never labels the first answer with the second query", async () => {
  fake.api = path => {
    if (path === "/search?q=tea") return json({ hits: [hit(1, "Jasmine tea")] });
    if (path === "/search?q=kites") return json({ error: "search unavailable" }, 500);
    return undefined;
  };
  await openMemories("list");
  await searchFor("tea");
  await until("tea result", () => results()?.textContent?.includes("Jasmine tea"));
  await searchFor("kites");
  await until("second search error", () => alertText().includes("search unavailable"));
  const text = results()?.textContent ?? "";
  assert.ok(!(text.includes("kites") && text.includes("Jasmine tea")), "tea is still displayed as a match for kites");
});

test("counts: restoring from Archived keeps the active tab in sync if the extra count request fails", async () => {
  let restored = false;
  const archived = { ...memory(2), status: "archived", archive_reason: "FORGOTTEN" };
  fake.api = (path, init) => {
    if (path === "/me") return json(fakeMe({ memory_count: restored ? 2 : 1 }));
    if (path === "/memories/" + archived.id && init.method === "PATCH") {
      restored = true;
      return json({ ...archived, status: "active" });
    }
    if (path.startsWith("/memories?status=active")) {
      if (restored && path.includes("&limit=1&")) return json({error: "count unavailable"},500);
      return json({ memories: [memory(1)], total: 1 });
    }
    if (path.startsWith("/memories?status=archived")) return json({ memories: restored ? [] : [archived], total: restored ? 0 : 1 });
    return undefined;
  };
  await openMemories("list");
  await until("active count", () => tab() === "Active1");
  await click(button(/^Archived/));
  await until("archive", () => document.querySelector(".row-with-action button.btn"));
  await click(document.querySelector(".row-with-action button.btn"));
  await until("success", () => restored && menu().includes("2 memories"));
  await settle();
  assert.equal(tab(), "Active2");
});

test("paging: filters set on the retained page are cleared when Next succeeds on retry", async () => {
  const all = Array.from({ length: 150 }, (_, i) => ({...memory(1000+i), actor: i < 99 ? "Alpha" : "Beta"}));
  let fail = true;
  fake.api = path => {
    if (path === "/me") return json(fakeMe({ memory_count: 150 }));
    if (path.startsWith("/memories?status=active")) {
      const from = Number(new URLSearchParams(path.split("?")[1]).get("offset"));
      if (from === 100 && fail) return json({ error: "page unavailable" }, 500);
      return json({memories:all.slice(from, from+100), total:150});
    }
    return undefined;
  };
  await openMemories("list");
  await until("pager", () => byTest("memory-pager"));
  const next = () => click(button("Next", byTest("memory-pager")!));
  await next();
  await until("error", () => alertText().includes("page unavailable"));
  await click(document.querySelector(".page-filters summary"));
  const source = document.querySelector(".page-filters select") as HTMLSelectElement;
  await setValue(source, "app:alpha");
  assert.equal(document.querySelectorAll(".mem-card").length, 99);
  fail = false;
  await next();
  await until("page two", () => byTest("memory-pager")?.textContent?.includes("101–150"));
  assert.equal(document.querySelectorAll(".mem-card").length, 50);
});

test("a background count update does not dismiss a failed search", async () => {
  await go("/review");
  const delayed = later();
  let asks = 0, n = 1;
  fake.api = path => {
    if (path === "/me") { asks++; return delayed.answer; }
    if (path.startsWith("/memories?status=active")) return json({ memories: [memory(1), memory(2)].slice(0,n), total: n });
    if (path.startsWith("/search?q=")) return json({error:"Search offline"}, 500);
    return undefined;
  };
  window.localStorage.setItem("memoriesView", "list");
  await go("/memories");
  await until("list and pending count", () => asks > 0 && tab() === "Active1");
  await searchFor("hello");
  await until("search error", () => alertText().includes("Search offline"));
  n = 2;
  delayed.send(json(fakeMe({ memory_count: 2 })));
  await until("new count", () => menu().includes("2 memories"));
  await settle();
  assert.match(alertText(), /Search offline/);
});
