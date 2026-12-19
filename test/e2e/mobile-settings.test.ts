// Batch E mobile and settings fixes: Esc, Cancel or a tap beside the memory
// editor never throw away typed changes without asking; focus stays inside the
// editor and the full-screen Sky while they are open; language, theme and the
// account have one home (Profile and settings), with More pointing there; and
// the page reaches the phone's safe area with dynamic viewport heights.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; the account and every memory here are invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession } from "./fake-app.js";

let answer = true;
const asked: string[] = [];
before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession(), before: () => { window.localStorage.setItem("memoriesView", "list"); } });
  window.confirm = (m?: string) => { asked.push(String(m)); return answer; };
  await until("the app", () => document.querySelector(".shell"));
});
after(async () => { await stopApp(); });
beforeEach(() => { fake.api = () => undefined; asked.length = 0; answer = true; });

const NOW = "2026-12-01T12:00:00Z";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const memory = (n: number) => ({
  id: id(n), actor: "web", type: "semantic", summary: `Made-up memory number ${n}`, body: "A made-up note.", salience: 0.5, strength: 1, fire_count: 0,
  status: "active", created_at: NOW, updated_at: NOW, last_fired_at: null, cues: [], valence: 0, claim_kind: null, evidence_count: 0,
  archive_reason: null, archived_at: null, superseded_by: null, staged_supersedes: [], staged_reason: null, owner_approved: false,
});
async function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}
const press = (key: string, shiftKey = false) => act(async () => {
  (document.activeElement ?? document).dispatchEvent(new window.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
});
const drawer = () => document.querySelector('form.drawer[role="dialog"]') as HTMLFormElement | null;

async function openEditor(label: string) {
  fake.api = path => path.startsWith("/memories?status=") ? json({ memories: [memory(1)], total: 1 }) : undefined;
  await go("/review"); await go("/memories");
  const b = await until("new memory", () => button(label));
  b.focus();   // as a keyboard user reaches it
  await click(b);
  return until("editor", drawer);
}

for (const lang of ["EN", "ES"] as const) {
  const words = lang === "EN"
    ? { create: "New memory", cancel: "Cancel", discard: "Throw away the changes you typed?" }
    : { create: "Nuevo recuerdo", cancel: "Cancelar", discard: "¿Descartar los cambios que escribiste?" };

  test(`editor (${lang}): Esc, Cancel and a tap beside it ask before throwing away typed changes`, async () => {
    if (lang === "ES") await click(button("ES"));
    try {
      // Nothing typed: Esc closes without asking.
      await openEditor(words.create);
      await press("Escape");
      await until("closed", () => !drawer());
      assert.deepEqual(asked, []);

      // Typed, then Esc, and the person keeps the changes.
      let d = await openEditor(words.create);
      await setValue(d.querySelector("input") as HTMLInputElement, "A made-up summary I typed");
      answer = false;
      await press("Escape");
      assert.deepEqual(asked, [words.discard]);
      assert.ok(drawer(), "the editor stays open");
      assert.equal((drawer()!.querySelector("input") as HTMLInputElement).value, "A made-up summary I typed", "the typed words are still there");

      // Cancel and a tap beside the drawer ask too.
      await click(button(words.cancel, drawer()!));
      assert.equal(asked.length, 2);
      assert.ok(drawer());
      await click(document.querySelector(".overlay"));
      assert.equal(asked.length, 3);
      assert.ok(drawer());

      // Saying yes throws them away.
      answer = true;
      await press("Escape");
      await until("closed", () => !drawer());
      assert.equal(asked.length, 4);
    } finally { if (lang === "ES") await click(button("EN")); }
  });
}

test("editor: focus moves into it, Tab and Shift+Tab stay inside, and focus goes back to New memory", async () => {
  const d = await openEditor("New memory");
  await act(async () => { await sleep(20); });
  assert.ok(d.contains(document.activeElement), "focus is in the editor");
  const all = [...d.querySelectorAll<HTMLElement>("button, input, select, textarea")].filter(el => !(el as HTMLButtonElement).disabled);
  all.at(-1)!.focus();
  await press("Tab");
  assert.equal(document.activeElement, all[0], "Tab from the last control goes to the first");
  await press("Tab", true);
  assert.equal(document.activeElement, all.at(-1), "Shift+Tab from the first goes to the last");
  await press("Escape");
  await until("closed", () => !drawer());
  assert.equal(document.activeElement?.textContent?.trim(), "New memory", "focus goes back to the button that opened it");
});

test("Sky: in full screen, Tab and Shift+Tab stay inside it", async () => {
  fake.api = path => {
    if (path.startsWith("/memories?status=")) return json({ memories: [memory(1), memory(2)], total: 2 });
    if (path.startsWith("/links/graph") || path.startsWith("/graph")) return json({ links: [], nodes: [] });
    return undefined;
  };
  await go("/review");
  window.localStorage.setItem("memoriesView", "graph");
  await go("/memories");
  await click(await until("expand", () => button(/Expand graph/) ?? document.querySelector('[data-testid="graph-expand"]')));
  const dialog = await until("full screen", () => document.querySelector('.mgraph.expanded[role="dialog"]') as HTMLElement | null);
  const all = [...dialog.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(el => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0);
  all.at(-1)!.focus();
  await press("Tab");
  assert.equal(document.activeElement, all[0], "Tab wraps to the first control");
  await press("Tab", true);
  assert.equal(document.activeElement, all.at(-1), "Shift+Tab wraps to the last control");
  // Focus that somehow left is brought back in.
  (document.querySelector(".tabbar a, .side-nav a") as HTMLElement).focus();
  await press("Tab");
  assert.ok(dialog.contains(document.activeElement), "Tab from outside lands inside");
  await press("Escape");
  await until("closed", () => !document.querySelector(".mgraph.expanded"));
  window.localStorage.setItem("memoriesView", "list");
});

for (const lang of ["EN", "ES"] as const) {
  test(`settings (${lang}): language, theme and the account have one home, and More points there`, async () => {
    if (lang === "ES") await click(button("ES"));
    try {
      const title = lang === "EN" ? "Profile and settings" : "Perfil y ajustes";
      await go("/more");
      const more = await until("more", () => byTest("more-page"));
      assert.equal(more.querySelectorAll(".seg.lang, .theme-choice, [data-testid=theme-choice]").length, 0, "More has no language or theme controls of its own");
      assert.equal(button("ES", more), undefined);
      const link = [...more.querySelectorAll("a")].find(a => a.textContent?.includes(title));
      assert.equal(link?.getAttribute("href"), "/profile", "More links to Profile and settings");

      await go("/profile");
      const page = await until("profile", () => byTest("profile-page"));
      await until("settings", () => byTest("profile-settings"));
      assert.equal(page.querySelector("h1")?.textContent, title);
      const grid = page.querySelector(".profile-grid")!;
      assert.equal(grid.firstElementChild?.getAttribute("data-testid"), "profile-settings", "settings come first");
      assert.ok(button("EN", byTest("profile-settings")!) && button("ES", byTest("profile-settings")!), "language is here");
      // Pausing, export and import live on Privacy & data; Profile points there and keeps the account's own controls.
      assert.equal(page.querySelectorAll('[data-testid="pause-card"], [data-testid="data-card"]').length, 0);
      assert.equal(byTest("profile-data-elsewhere")?.querySelector("a")?.getAttribute("href"), "/privacy");
    } finally { if (lang === "ES") await click(button("EN")); }
  });
}

test("phone layout: the page reaches the safe area, and full-height parts use the dynamic viewport height", () => {
  const html = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
  assert.match(html, /viewport-fit=cover/, "env(safe-area-inset-*) needs viewport-fit=cover");
  const css = readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");
  for (const line of css.split("\n").filter(l => /\b100vh\b/.test(l))) {
    assert.match(line, /100dvh/, `a 100vh height also gives the dynamic height: ${line.trim()}`);
  }
  assert.match(css, /body \{ padding-inline: env\(safe-area-inset-left\) env\(safe-area-inset-right\); \}/);
  assert.match(css, /\.tabbar \{[^}]*env\(safe-area-inset-left\)/);
});

test("review71: Escape with a cue still in the input asks before discarding it", async () => {
  const editor = await openEditor("New memory");
  const cue = editor.querySelector(".cues-editor input") as HTMLInputElement;
  cue.focus(); await setValue(cue, "Synthetic pending cue");
  answer = false;
  await press("Escape");
  assert.ok(drawer() && asked.length === 1, "the pending cue disappeared without a question");
});
