// No dead ends on the screens: a screen that breaks shows a way out instead of a
// blank page; a list that didn't load says so with Try again instead of looking
// empty; archive, delete and disconnect that fail say so; Copy says "Copied"
// only when the text was copied; a friend's code can always be set aside; and
// onboarding that can't finish says so.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; the account, its memories and its tokens are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import {
  fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession, fakeMe,
  leaveInvite, inviteLeft, MCP_URL,
} from "./fake-app.js";

const copied: string[] = [];
let clipboardWorks = true;

before(async () => {
  await startApp({
    url: "https://brain.example.test/memories", session: fakeSession(),
    before: () => {
      window.localStorage.setItem("memoriesView", "list");
      Object.defineProperty(window.navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (s: string) => { if (!clipboardWorks) throw new DOMException("not allowed", "NotAllowedError"); copied.push(s); } },
      });
      // The older copy command isn't available either when the clipboard refuses.
      (document as any).execCommand = () => false;
      (window as any).confirm = () => true;
    },
  });
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => { fake.api = () => undefined; clipboardWorks = true; copied.length = 0; });

const text = () => document.body.textContent ?? "";
const alertText = () => [...document.querySelectorAll('[role="alert"]')].map(e => e.textContent).join(" | ");
const NOW = "2026-12-01T00:00:00Z";
const memory = (id: string, summary: string, status: "active" | "archived" = "active") => ({
  id, actor: "web", type: "semantic", summary, body: "A made-up note for a test.", salience: 0.5, strength: 1, fire_count: 0,
  status, created_at: NOW, updated_at: NOW, last_fired_at: null, cues: [], valence: 0, claim_kind: null, evidence_count: 0,
  archive_reason: status === "archived" ? "FORGOTTEN" : null, archived_at: null, superseded_by: null, staged_supersedes: [],
  staged_reason: null, owner_approved: false,
});

test("a screen that breaks shows a way out, not a blank page; another screen still opens", async () => {
  // A malformed answer makes the to-do screen fail while drawing.
  fake.api = path => path === "/todos" ? json({ open: null, display_order: null, done: null }) : undefined;
  const quiet = console.error; console.error = () => {};
  try {
    await go("/todos");
    const crash = await until("crash note", () => byTest("screen-crashed"));
    assert.match(crash.textContent ?? "", /This screen ran into a problem/);
    assert.ok(button("Try again", crash), "Try again is offered");
    assert.ok(document.querySelector(".shell .sidebar"), "the menu is still there");
  } finally { console.error = quiet; }
  fake.api = () => undefined;
  await go("/memories");
  await until("memories", () => !byTest("screen-crashed") && text().includes("No memories yet"));
});

test("Copy on the MCP address says Copied only when it was copied", async () => {
  await go("/connect-apps");
  const line = await until("mcp address", () => byTest("mcp-url")?.parentElement);
  const copy = line.querySelector("button")!;
  await click(copy);
  await until("copied", () => copy.textContent === "Copied");
  assert.deepEqual(copied, [MCP_URL]);
  assert.equal(copy.getAttribute("data-copy-state"), "copied");

  // The browser refuses: it never says Copied, and says how to copy by hand.
  await sleep(1600);
  clipboardWorks = false;
  await click(copy);
  await until("copy failed", () => copy.getAttribute("data-copy-state") === "failed");
  assert.equal(copy.textContent, "Couldn't copy");
  assert.match(byTest("copy-failed")?.textContent ?? "", /didn't allow copying/);
  assert.notEqual(copy.textContent, "Copied");
});

test("Copy on a new token says Copied only when it was copied", async () => {
  fake.api = (path, init) => path === "/tokens" && init.method === "POST"
    ? json({ token: "sb_test_made_up_token_0001", name: "laptop", created_at: NOW, expires_at: null }) : undefined;
  await go("/connect-apps");
  const name = await until("name box", () => document.querySelector('input[aria-label="Token name"]') as HTMLInputElement);
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(name), "value")!.set!;
    set.call(name, "laptop");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { (name.form as HTMLFormElement).requestSubmit(); });
  const code = await until("new token", () => [...document.querySelectorAll(".codeline code")].find(c => c.textContent === "sb_test_made_up_token_0001"));
  const copy = code.parentElement!.querySelector("button")!;
  clipboardWorks = false;
  await click(copy);
  await until("copy failed", () => copy.getAttribute("data-copy-state") === "failed");
  assert.equal(copy.textContent, "Couldn't copy");
  assert.equal(copied.length, 0);

  clipboardWorks = true;
  await sleep(50);
  const again = [...document.querySelectorAll(".codeline code")].find(c => c.textContent === "sb_test_made_up_token_0001")!.parentElement!.querySelector("button")!;
  await click(again);
  await until("copied", () => again.textContent === "Copied");
  assert.deepEqual(copied, ["sb_test_made_up_token_0001"]);
});

test("connected apps that didn't load say so with Try again, not 'No app has signed in yet'", async () => {
  let fail = true;
  fake.api = path => path === "/tokens" && fail ? json({ error: "tokens are unavailable" }, 500) : undefined;
  await go("/memories");
  await go("/connect-apps");
  await until("error", () => alertText().includes("tokens are unavailable"));
  assert.ok(!text().includes("No app has signed in yet."), "an error is not shown as an empty list");
  fail = false;
  await click(byTest("error-retry"));
  await until("empty list", () => text().includes("No app has signed in yet."));
  assert.ok(!alertText().includes("tokens are unavailable"));
});

test("a disconnect that fails says so, and the button works again", async () => {
  fake.api = (path, init) => {
    if (path === "/tokens" && init.method === "GET") return json({ personal: [], apps: [{ id: "t1", name: "Made-up App", scope: "write", created_at: NOW, last_used_at: null }] });
    if (path === "/tokens/t1" && init.method === "DELETE") return json({ error: "could not disconnect" }, 500);
    return undefined;
  };
  await go("/memories");
  await go("/connect-apps");
  const btn = await until("disconnect", () => button("Disconnect"));
  await click(btn);
  await until("error", () => alertText().includes("could not disconnect"));
  assert.equal(button("Disconnect")!.disabled, false, "not left as a dead button");
  assert.ok(text().includes("Made-up App"), "the app is still listed");
});

test("memories that didn't load say so with Try again, not 'No memories yet'", async () => {
  let fail = true;
  fake.api = path => path.startsWith("/memories?") && fail ? json({ error: "memories are unavailable" }, 500) : undefined;
  await go("/review");
  await go("/memories");
  await until("error", () => alertText().includes("memories are unavailable"));
  assert.ok(!text().includes("No memories yet"), "an error is not shown as an empty brain");
  fail = false;
  await click(byTest("error-retry"));
  await until("empty", () => text().includes("No memories yet"));
});

test("an archive or a delete that fails says so on the screen", async () => {
  const m = memory("00000000-0000-4000-8000-0000000000b1", "Made-up memory about tea");
  fake.api = (path, init) => {
    if (path.startsWith("/memories?status=active")) return json({ memories: [m], total: 1 });
    if (path.startsWith("/memories?status=archived")) return json({ memories: [], total: 0 });
    if (path === `/memories/${m.id}` && init.method === "GET") return json(m);
    if (path === `/memories/${m.id}` && init.method === "PATCH") return json({ error: "archive failed here" }, 500);
    if (path === `/memories/${m.id}` && init.method === "DELETE") return json({ error: "delete failed here" }, 500);
    return undefined;
  };
  await go("/review");
  await go("/memories");
  const card = await until("card", () => document.querySelector(`[data-memory="${m.id}"]`));
  await click(card);
  await click(await until("more actions", () => document.querySelector('[aria-label="More actions"]')));
  await click(await until("archive", () => button("Archive")));
  await until("archive error", () => alertText().includes("archive failed here"));
  assert.ok(document.querySelector(`[data-memory="${m.id}"]`), "the memory is still listed");

  await click(document.querySelector(`[data-memory="${m.id}"]`));
  await click(await until("more actions", () => document.querySelector('[aria-label="More actions"]')));
  await click(await until("delete", () => button("Delete")));
  await until("delete error", () => alertText().includes("delete failed here"));
  assert.ok(document.querySelector(`[data-memory="${m.id}"]`), "the memory is still listed");
});

test("a timeline that fails to load clears the old window: no rows, no count, nothing left loading", async () => {
  const m = memory("00000000-0000-4000-8000-0000000000c1", "Made-up memory from this week");
  let fail = false;
  fake.api = path => {
    if (path.startsWith("/memories?status=active")) return json({ memories: [m], total: 1 });
    if (path.startsWith("/timeline?")) return fail ? json({ error: "timeline is unavailable" }, 500) : json({ rows: [m], more: false, total: 1 });
    return undefined;
  };
  await go("/review");
  await go("/memories");
  await click(await until("timeline button", () => button("Timeline")));
  const tl = await until("timeline", () => byTest("memory-timeline"));
  await until("a row", () => tl.querySelector(`[data-memory="${m.id}"]`));
  assert.ok(byTest("timeline-count"), "the window is counted");
  fail = true;
  const days = tl.querySelector("select") as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(days, "30");
    days.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await until("timeline error", () => alertText().includes("timeline is unavailable"));
  await until("not loading", () => !tl.querySelector(".loading"));
  assert.equal(tl.querySelector(`[data-memory="${m.id}"]`), null, "the old window's rows are gone");
  assert.equal(byTest("timeline-count"), null, "the old window is not counted");
  await click(button("List")!);
});

test("review items that didn't load say so with Try again, not 'Nothing waiting'", async () => {
  let fail = true;
  const empty = (path: string) => path.startsWith("/memories?status=staged") ? json({ memories: [] })
    : path === "/todos/staged" ? json({ todos: [] }) : path === "/projects/staged" ? json({ projects: [], changes: [] })
    : path === "/links/staged" ? json({ links: [] }) : path === "/memories/review-duplicates" ? json({ duplicates: [], individual: [] }) : undefined;
  fake.api = path => path.startsWith("/memories?status=staged") && fail ? json({ error: "review is unavailable" }, 500) : empty(path);
  await go("/memories");
  await go("/review");
  await until("error", () => alertText().includes("review is unavailable"));
  assert.ok(!text().includes("Nothing waiting"), "an error is not shown as nothing to review");
  fail = false;
  await click(byTest("error-retry"));
  await until("empty", () => text().includes("Nothing waiting"));
});

test("a friend's code that can't be used yet can be set aside with Not now", async () => {
  // No username yet: the code can't be used, and Not now is the way out.
  fake.api = path => path === "/profile" ? json({ username: null, previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: false }) : undefined;
  leaveInvite();
  await go("/add");
  const notNow = await until("not now", () => byTest("add-not-now"));
  assert.ok(byTest("add-friend"));
  await click(notNow);
  assert.equal(inviteLeft(), null, "the code is forgotten");
  await until("memories", () => window.location.pathname === "/memories");
});

test("a friend's code whose check fails offers Try again and Not now", async () => {
  let fail = true;
  fake.api = path => path === "/invites/peek" && fail ? json({ error: "check failed" }, 503) : undefined;
  leaveInvite();
  await go("/add");
  await until("error", () => alertText().includes("check failed"));
  assert.ok(byTest("add-not-now"), "Not now is there");
  assert.ok(byTest("error-retry"), "Try again is there");
  assert.ok(inviteLeft(), "a check that failed keeps the code for another try");
  await click(byTest("add-not-now"));
  assert.equal(inviteLeft(), null);
  fail = false;
});

test("onboarding that can't finish says so, and Finish works again", async () => {
  let onboarded = false;
  let finishFails = true;
  fake.api = (path, init) => {
    if (path === "/me") return json(fakeMe({ settings: { paused: false, onboarded, review_writes: false } }));
    if (path === "/settings" && init.method === "PATCH") {
      if (finishFails) return json({ error: "could not save" }, 500);
      onboarded = true; return json({ ok: true });
    }
    return undefined;
  };
  await go("/todos");
  await until("welcome", () => window.location.pathname === "/welcome" && button("Next"));
  await click(button("Skip the tour"));
  await click(await until("skip", () => button("Skip")));
  const finish = await until("finish", () => byTest("onboarding-finish") as HTMLButtonElement);
  await click(finish);
  await until("error", () => alertText().includes("could not save"));
  assert.equal((byTest("onboarding-finish") as HTMLButtonElement).disabled, false, "Finish is not a dead button");

  finishFails = false;
  await click(byTest("onboarding-finish"));
  await until("app", () => window.location.pathname === "/memories" && document.querySelector(".shell"));
});
