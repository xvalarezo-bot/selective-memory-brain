// Batch E, whiteboard screen: tap a step to take it from to do to in progress
// to done and back, Edit a step
// (Esc asks before dropping a change), Delete with a confirm, Rename the
// project, and the log newest first with Show all and a search, in English
// and Spanish. Runs against a made-up backend (fake-app.ts): every board here
// is invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession, fakeMe } from "./fake-app.js";

const PID = "00000000-0000-4000-8000-000000000051";
interface Entry { id: string; project_id: string; actor: string; kind: string; text: string | null; n: number | null; status: "applied"; created_at: string; applied_at: string }
let project: any;
let log: Entry[];
let calls: { kind: string; text: unknown; n: unknown }[];
let expected: unknown[];
let confirmAnswer = true;
let confirmAsked: string[] = [];
let paused = false;

function entry(i: number, actor: string, kind: string, text: string | null, n: number | null = null): Entry {
  const at = new Date(Date.UTC(2026, 11, 1, 12, i)).toISOString();
  return { id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, project_id: PID, actor, kind, text, n, status: "applied", created_at: at, applied_at: at };
}

const stateOf = (s: any) => s.done ? "done" : s.started_at ? "in_progress" : "todo";
function setState(s: any, to: string, by: string) {
  delete s.started_by; delete s.started_at;
  const at = "2026-12-18T12:00:00Z", done = to === "done";
  Object.assign(s, { done, done_by: done ? by : null, done_at: done ? at : null }, to === "in_progress" ? { started_by: by, started_at: at } : {});
}

function projectApi(path: string, init: RequestInit & { method: string }): Response | undefined {
  const p = path.split("?")[0];
  if (p === "/me") return json(fakeMe({ settings: { paused, onboarded: true, review_writes: false }, project_active_count: 1 }));
  if (p === `/projects/${PID}` && init.method === "GET") return json({ project, log, log_earlier: 0, pending: 0 });
  if (p === `/projects/${PID}/update` && init.method === "POST") {
    const b = JSON.parse(String(init.body));
    calls.push({ kind: b.kind, text: b.text, n: b.n }); expected.push(b.expect);
    const s = project.steps.find((x: any) => x.n === b.n);
    // Like the server: an edit or delete made against an older step text, or a
    // tap against an older state, is refused, unless the step is already there.
    const to = ({ reopen_step: "todo", step_in_progress: "in_progress", step_done: "done" } as Record<string, string>)[b.kind];
    if (to && stateOf(s) === to) return json({ project, entry: null, staged: false });
    if (b.expect !== undefined && s && (to ? stateOf(s) : s.text) !== b.expect)
      return json({ error: "step was changed somewhere else since you saw it; nothing was changed." }, 409);
    if (to) setState(s, to, "web");
    if (b.kind === "edit_step") s.text = String(b.text).trim();
    if (b.kind === "delete_step") project.steps = project.steps.filter((x: any) => x !== s);
    if (b.kind === "rename") project.title = String(b.text).trim();
    const e = entry(log.length + 1, "web", b.kind, b.text ?? null, b.n ?? null);
    log.push(e);
    return json({ project, entry: e, staged: false });
  }
  return undefined;
}

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
  window.confirm = (q?: string) => { confirmAsked.push(String(q)); return confirmAnswer; };
});
after(async () => { await stopApp(); });
beforeEach(() => {
  project = {
    id: PID, title: "Synthetic: garden shed", goal: "Synthetic: a dry shed for the tools", status: "active",
    steps: [
      { n: 1, text: "Synthetic: pour the base", done: true, done_by: "Claude", done_at: "2026-12-02T12:00:00Z" },
      { n: 2, text: "Synthetic: build the frame", done: false, done_by: null, done_at: null },
      { n: 3, text: "Synthetic: fit the roof", done: false, done_by: null, done_at: null },
    ],
    next_step: "Synthetic: build the frame", blockers: [], decisions: [], last_step_n: 3, last_blocker_n: 0, version: 5,
    opened_by: "Claude", closed_by: null, outcome_memory_id: null, created_at: "2026-12-01T12:00:00Z", updated_at: "2026-12-02T12:00:00Z",
    closed_at: null, closing_at: null, closing_outcome: null, closing_cues: null,
  };
  log = [entry(1, "Claude", "opened", "Synthetic: garden shed")];
  for (let i = 2; i <= 11; i++) log.push(entry(i, i % 2 ? "ChatGPT" : "Claude", "note", `Synthetic: note number ${i}`));
  calls = []; expected = []; confirmAsked = []; confirmAnswer = true; paused = false;
  fake.api = projectApi;
});

const settle = async () => { await act(async () => { await sleep(60); }); };
async function open() { await go("/memories"); await settle(); await go(`/projects/${PID}`); await until("the board", () => byTest("project-board")); }
const step = (text: string) => [...byTest("project-steps")!.querySelectorAll("li")].find(e => e.textContent?.includes(text)) as HTMLElement | undefined;
const tapOn = (text: string) => step(text)?.querySelector(".step-tap") as HTMLButtonElement;
/** The state a step shows, read from its icon. */
const shown = (text: string) => step(text)?.querySelector(".step-mark")?.getAttribute("class")?.replace("step-mark ", "");
const shape = (svg: Element) => [...svg.children].map(c => `${c.tagName} ${c.getAttribute("d")} ${c.getAttribute("fill")}`).join();
const logLines = () => [...byTest("project-log")!.querySelectorAll("li")].map(l => l.textContent ?? "");
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function key(el: Element, k: string) {
  await act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true })); });
}
async function setLang(l: "EN" | "ES") { await click(button(l)); await settle(); }

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { edit: "Edit", del: "Delete", save: "Save", cancel: "Cancel", rename: "Rename", states: ["To do", "In progress", "Done"], hint: "Tap a step to move it on.",
        todo: ": to do. Press to mark it in progress.", doing: ": in progress. Press to mark it done.", done: ": done. Press to put it back to to do.",
        said: [": now to do", ": now in progress", ": now done"], by: "in progress · web · ", logged: ["put step 1 back to to do", "marked step 1 in progress", "marked step 1 done"],
        discard: "Throw away", search: "Search the log", showAll: "Show all 11", fewer: "Show fewer", noMatch: "Nothing in the log matches.",
        renamed: 'renamed the project to "Synthetic: tool shed"', deleted: "deleted step 3", newest: "Newest first." }
    : { edit: "Editar", del: "Eliminar", save: "Guardar", cancel: "Cancelar", rename: "Renombrar", states: ["Por hacer", "En curso", "Hecho"], hint: "Toca un paso para avanzarlo.",
        todo: ": por hacer. Pulsa para marcarlo en curso.", doing: ": en curso. Pulsa para marcarlo como hecho.", done: ": hecho. Pulsa para volver a dejarlo por hacer.",
        said: [": ahora por hacer", ": ahora en curso", ": ahora hecho"], by: "en curso · web · ", logged: ["volvió a dejar el paso 1 por hacer", "marcó el paso 1 en curso", "marcó el paso 1 como hecho"],
        discard: "Descartar", search: "Buscar en el registro", showAll: "Mostrar las 11", fewer: "Mostrar menos", noMatch: "Nada del registro coincide.",
        renamed: 'renombró el proyecto a "Synthetic: tool shed"', deleted: "eliminó el paso 3", newest: "Lo más reciente primero." };

  test(`${lang}: a tap takes a step from to do to in progress to done and back, one state a tap, and says so without color`, async () => {
    await setLang(lang);
    setState(project.steps[0], "todo", "web");
    await open();
    assert.deepEqual([...byTest("step-legend")!.querySelectorAll("li")].map(l => [l.textContent?.trim(), l.querySelector(".step-mark")!.getAttribute("class")]),
      [[w.states[0], "step-mark todo"], [w.states[1], "step-mark in_progress"], [w.states[2], "step-mark done"]]);
    const shapes = [...byTest("step-legend")!.querySelectorAll("svg")].map(shape);
    assert.equal(new Set(shapes).size, 3, "three shapes");
    assert.ok(byTest("project-board")!.textContent!.includes(w.hint));
    const text = "Synthetic: pour the base", names = { todo: w.todo, in_progress: w.doing, done: w.done };
    for (const [from, to, i] of [["todo", "in_progress", 1], ["in_progress", "done", 2], ["done", "todo", 0]] as const) {
      const b = tapOn(text);
      assert.deepEqual([shown(text), b.getAttribute("aria-label"), b.disabled], [from, text + names[from], false]);
      b.focus();
      await click(b);
      await until(to, () => shown(text) === to);
      assert.equal(document.activeElement, tapOn(text), "the keyboard stays on the step");
      assert.equal(byTest("step-said")!.textContent, text + w.said[i]);
      assert.equal(shape(step(text)!.querySelector("svg")!), shapes[i], "the legend's shape");
      assert.ok(logLines()[0].endsWith(w.logged[i]), logLines()[0]);
      assert.equal(step(text)!.textContent!.includes(w.by), to === "in_progress", "who and since when, while it is in progress");
      assert.equal(step(text)!.className, to);
    }
    assert.deepEqual(calls.map((c, i) => [c.kind, c.n, expected[i]]), [["step_in_progress", 1, "todo"], ["step_done", 1, "in_progress"], ["reopen_step", 1, "done"]]);
    await setLang("EN");
  });

  test(`${lang}: a tap on a step another app just changed changes nothing, shows the change and says so`, async () => {
    await setLang(lang);
    await open();
    setState(project.steps[1], "done", "Blue");
    await click(tapOn("build the frame"));
    await until("told", () => document.querySelector("[role=alert]")?.textContent?.includes(lang === "EN" ? "your tap changed nothing" : "tu toque no cambió nada"));
    assert.deepEqual([shown("build the frame"), project.steps[1].done_by, calls.length], ["done", "Blue", 1], "the board shows Blue's change, and nothing more was sent");
    assert.equal(byTest("step-said")!.textContent, "", "no state is announced");
    // The next tap is made on what the board shows now.
    await click(tapOn("build the frame"));
    await until("reopened", () => shown("build the frame") === "todo");
    assert.equal(document.querySelector("[role=alert]"), null);
    await setLang("EN");
  });

  test(`${lang}: Edit a step saves it; Esc with a change asks first; Delete asks and sends nothing on No`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.edit, step("build the frame")!));
    const form = await until("the edit form", () => byTest("step-edit"));
    const input = form.querySelector("input") as HTMLInputElement;
    assert.equal(document.activeElement, input, "the text field has focus");
    assert.equal(button(w.edit, step("fit the roof")!)?.disabled, true, "only one step is edited at a time");

    await type(input, "Synthetic: build the timber frame");
    confirmAnswer = false;
    await key(input, "Escape");
    assert.ok(confirmAsked.some(q => q.includes(w.discard)), "Esc asks before dropping the change");
    assert.equal((byTest("step-edit")!.querySelector("input") as HTMLInputElement).value, "Synthetic: build the timber frame", "the change is kept");
    await click(button(w.save, byTest("step-edit")!));
    await until("saved", () => !byTest("step-edit"));
    assert.deepEqual(calls, [{ kind: "edit_step", text: "Synthetic: build the timber frame", n: 2 }]);
    await until("the new text", () => step("build the timber frame"));

    // Unchanged, Esc closes without asking and sends nothing.
    confirmAsked = [];
    await click(button(w.edit, step("fit the roof")!));
    await key(byTest("step-edit")!.querySelector("input")!, "Escape");
    assert.equal(byTest("step-edit"), null);
    assert.deepEqual(confirmAsked, []);

    confirmAnswer = false;
    await click(button(w.del, step("fit the roof")!));
    assert.ok((confirmAsked as string[]).some(q => q.includes("Synthetic: fit the roof")), "the confirm names the step");
    assert.ok(step("fit the roof"), "No keeps it");
    confirmAnswer = true;
    await click(button(w.del, step("fit the roof")!));
    await until("gone", () => !step("fit the roof"));
    assert.deepEqual(calls.map(c => c.kind), ["edit_step", "delete_step"]);
    assert.ok(logLines()[0].includes(w.deleted), "the newest log line is first");
    await setLang("EN");
  });

  test(`${lang}: Rename the project; Cancel with a change asks first`, async () => {
    await setLang(lang);
    await open();
    await click(byTest("project-rename-open"));
    assert.equal(byTest("project-rename-open"), null);
    const input = byTest("project-rename")!.querySelector("input") as HTMLInputElement;
    assert.equal(input.value, "Synthetic: garden shed");
    await type(input, "Synthetic: tool shed");
    confirmAnswer = false;
    await click(button(w.cancel, byTest("project-rename")!));
    assert.ok(byTest("project-rename"), "No keeps the form open");
    await click(button(w.save, byTest("project-rename")!));
    await until("renamed", () => document.querySelector("h1")?.textContent === "Synthetic: tool shed");
    assert.deepEqual(calls.map(c => [c.kind, c.text]), [["rename", "Synthetic: tool shed"]]);
    assert.ok(logLines()[0].includes(w.renamed));
    await setLang("EN");
  });

  test(`${lang}: the log shows the newest 8 first, Show all expands it, and search finds older lines`, async () => {
    await setLang(lang);
    await open();
    assert.ok(byTest("project-board")!.textContent!.includes(w.newest));
    let lines = logLines();
    assert.equal(lines.length, 8);
    assert.ok(lines[0].includes("note number 11"), "newest first");
    const toggle = byTest("project-log-toggle")!;
    assert.equal(toggle.textContent, w.showAll);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    await click(toggle);
    lines = logLines();
    assert.equal(lines.length, 11);
    assert.ok(lines[10].includes("Synthetic: garden shed"), "the opening line is last");
    assert.equal(byTest("project-log-toggle")!.textContent, w.fewer);
    await click(byTest("project-log-toggle"));
    assert.equal(logLines().length, 8);

    const search = byTest("project-log-search") as HTMLInputElement;
    assert.equal(search.getAttribute("aria-label"), w.search);
    await type(search, "NUMBER 3");
    assert.deepEqual(logLines().map(l => /note number \d+/.exec(l)?.[0]), ["note number 3"], "search is case-blind and reaches past the newest 8");
    assert.equal(byTest("project-log-toggle"), null, "no toggle while searching");
    await type(search, "chatgpt");
    assert.equal(logLines().length, 5, "search matches who wrote it too");
    await type(search, "nothing like this");
    assert.equal(logLines().length, 0);
    assert.equal(byTest("project-log-nomatch")!.textContent, w.noMatch);
    await setLang("EN");
  });
}

test("while paused, tapping, Edit, Delete and Rename are all turned off", async () => {
  paused = true;
  await open();
  await settle();
  for (const el of [tapOn("pour the base"), button("Edit", step("pour the base")!), button("Delete", step("pour the base")!), byTest("project-rename-open")])
    assert.equal((el as HTMLButtonElement | null)?.disabled, true, el?.outerHTML ?? "missing");
});

for (const lang of ["EN", "ES"] as const) {
  const now = lang === "EN" ? { todo: ": now to do", in_progress: ": now in progress", done: ": now done" } : { todo: ": ahora por hacer", in_progress: ": ahora en curso", done: ": ahora hecho" };
  const text = "Synthetic: build the frame", said = () => byTest("step-said")!.textContent;
  test(`${lang}: what is announced after a tap is the state the board shows, whatever happened before it was read again`, async () => {
    await setLang(lang);
    for (const from of ["todo", "in_progress", "done"] as const) for (const other of ["todo", "in_progress", "done", "gone"] as const) {
      setState(project.steps[1], from, "web");
      fake.api = projectApi;
      await open();
      // Saved, and then another writer gets in before the page reads the board.
      fake.api = (path, init) => {
        const r = projectApi(path, init);
        if (init.method === "POST") { if (other === "gone") project.steps = project.steps.filter((s: any) => s.n !== 2); else setState(project.steps[1], other, "Blue"); }
        return r;
      };
      const kept = project.steps;
      await click(tapOn(text));
      await settle();
      assert.equal(said(), other === "gone" ? "" : text + now[other], `${from}, then ${other}`);
      assert.equal(shown(text), other === "gone" ? undefined : other);
      // It is never left standing beside a board that says otherwise.
      if (other !== "gone") {
        fake.api = (path, init) => { if (init.method === "POST") setState(project.steps[1], "todo", "Blue"); return projectApi(path, init); };
        await click(tapOn("fit the roof"));
        await settle();
        assert.ok(!said()!.startsWith(text), said()!);
      }
      project.steps = kept;
    }
    await setLang("EN");
  });

  test(`${lang}: a tap that was saved while the board can't be read says so, announces nothing, and Try again shows and announces what is there`, async () => {
    await setLang(lang);
    await open();
    let down = true;
    fake.api = (path, init) => down && init.method === "GET" && path.startsWith("/projects/") ? json({ error: "Synthetic: offline" }, 503) : projectApi(path, init);
    await click(tapOn(text));
    await until("told", () => document.querySelector("[role=alert]")?.textContent?.includes(lang === "EN" ? "Your tap was saved, but the board couldn't be refreshed" : "Tu toque se guardó, pero el tablero no se pudo actualizar"));
    assert.deepEqual([said(), shown(text), stateOf(project.steps[1])], ["", "todo", "in_progress"]);
    setState(project.steps[1], "done", "Blue");
    down = false;
    await click(byTest("error-retry"));
    await until("refreshed", () => shown(text) === "done");
    assert.equal(said(), text + now.done);
    assert.equal(document.querySelector("[role=alert]"), null);
    assert.equal(calls.length, 1, "Try again only reads");
    await setLang("EN");
  });
}

test("the announcement goes when the board is read again for anything else", async () => {
  await open();
  await click(tapOn("build the frame"));
  await until("announced", () => byTest("step-said")!.textContent === "Synthetic: build the frame: now in progress");
  setState(project.steps[1], "done", "Blue");
  confirmAnswer = true;
  await click(button("Delete", step("fit the roof")!));
  await until("deleted", () => !step("fit the roof"));
  assert.deepEqual([shown("build the frame"), byTest("step-said")!.textContent], ["done", ""]);
});

test("a tap refused for another reason than a change of that step gives the server's reason", async () => {
  await open();
  const busy = "the board kept changing while saving; try again";
  fake.api = (path, init) => init.method === "POST" ? json({ error: busy }, 409) : projectApi(path, init);
  await click(tapOn("build the frame"));
  await until("told", () => document.querySelector("[role=alert]")?.textContent?.includes(busy));
  assert.ok(!document.querySelector("[role=alert]")!.textContent!.includes("another tab"));
  assert.equal(byTest("step-said")!.textContent, "");
});

test("taps while one is being saved send nothing more, and the step is not turned off meanwhile", async () => {
  await open();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fake.api = async (path, init) => { if (init.method === "POST") await gate; return projectApi(path, init); };
  await click(tapOn("fit the roof"));
  assert.deepEqual([tapOn("fit the roof").disabled, tapOn("fit the roof").getAttribute("aria-busy")], [false, "true"], "turning it off would take the keyboard's place");
  await click(tapOn("fit the roof")); await click(tapOn("build the frame"));
  release();
  await until("saved", () => shown("fit the roof") === "in_progress");
  await settle();
  assert.deepEqual(calls.map(c => [c.kind, c.n]), [["step_in_progress", 3]]);
});

test("a tap on a step deleted somewhere else refreshes the board and gives the reason", async () => {
  await open();
  fake.api = async (path, init) => init.method === "POST" ? json({ error: "there is no step 3 on this board" }, 404) : projectApi(path, init);
  project.steps = project.steps.filter((s: any) => s.n !== 3);
  await click(tapOn("fit the roof"));
  await until("told", () => document.querySelector("[role=alert]")?.textContent?.includes("no step 3"));
  assert.equal(step("fit the roof"), undefined);
});

test("review69: changing a step in another tab invalidates a stale delete confirmation", async () => {
  await open();
  const old = step("build the frame")!;
  project.steps[1].text = "Synthetic: update the blueprint";
  project.version++;
  await click(button("Delete", old));
  await settle();
  assert.ok(project.steps.some((s: any) => s.n === 2), "removed the new text after confirming the old text " + JSON.stringify({confirmAsked,calls}));
});

test("round2: updating another step cannot silently rebase an open draft", async () => {
  await open();
  await click(button("Edit", step("build the frame")!));
  const input = byTest("step-edit")!.querySelector("input") as HTMLInputElement;
  await type(input, "Synthetic: local draft");
  project.steps[1].text = "Synthetic: remote draft";
  project.version++;
  await click(tapOn("fit the roof"));
  await settle();
  assert.equal(stateOf(project.steps[2]), "in_progress");
  assert.equal(input.value, "Synthetic: local draft");
  await click(button("Save", byTest("step-edit")!));
  await settle();
  assert.equal(project.steps[1].text, "Synthetic: remote draft", "a draft must still be checked against the text present when Edit was opened");
});

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { edit: "Edit", save: "Save", newer: "Now on the board: Synthetic: remote draft", told: "Your draft is still here" }
    : { edit: "Editar", save: "Guardar", newer: "Ahora en el tablero: Synthetic: remote draft", told: "Tu borrador sigue aquí" };
  test(`${lang}: a refused step save keeps the draft, shows the newer text, and a second Save knowingly replaces it`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.edit, step("build the frame")!));
    const input = byTest("step-edit")!.querySelector("input") as HTMLInputElement;
    await type(input, "Synthetic: local draft");
    project.steps[1].text = "Synthetic: remote draft";
    await click(button(w.save, byTest("step-edit")!));
    await until("refused", () => document.querySelector(".error, [role=alert]")?.textContent?.includes(w.told));
    assert.equal(project.steps[1].text, "Synthetic: remote draft", "nothing overwritten");
    assert.equal((byTest("step-edit")!.querySelector("input") as HTMLInputElement).value, "Synthetic: local draft", "the draft stays");
    await until("the newer text shows", () => byTest("step-edit-newer")?.textContent === w.newer);
    await click(button(w.save, byTest("step-edit")!));
    await until("saved", () => !byTest("step-edit"));
    assert.equal(project.steps[1].text, "Synthetic: local draft");
    await setLang("EN");
  });
}

test("round3: a remote deletion during a board refresh cannot silently lose a draft and lock all Edit buttons", async () => {
  await open();
  await click(button("Edit", step("build the frame")!));
  const draft = "Synthetic: my unsaved work";
  await type(byTest("step-edit")!.querySelector("input") as HTMLInputElement, draft);
  project.steps = project.steps.filter((s: { n: number }) => s.n !== 2);
  project.version++;
  await click(tapOn("fit the roof"));
  await until("refreshed without the deleted step", () => byTest("project-steps")!.querySelectorAll("li").length === 2);
  await settle();
  const other = button("Edit", step("fit the roof")!)!;
  const kept = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")].some(x => x.value === draft)
    || document.body.textContent?.includes(draft);
  assert.ok(kept, "draft vanished after refresh, remaining Edit disabled = " + other.disabled);
});

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { edit: "Edit", save: "Save", gone: "was deleted in another tab or app", copy: "Copy draft", discard: "Discard draft" }
    : { edit: "Editar", save: "Guardar", gone: "se eliminó en otra pestaña o app", copy: "Copiar borrador", discard: "Descartar borrador" };
  test(`${lang}: when another tab deletes the step being edited, the draft stays with a note, can be copied, and Discard unlocks Edit`, async () => {
    // The fake server answers like the real one: a step that isn't there is not found.
    fake.api = (path, init) => {
      if (path.split("?")[0] === `/projects/${PID}/update` && init.method === "POST") {
        const b = JSON.parse(String(init.body));
        if (b.kind === "edit_step" && !project.steps.some((s: any) => s.n === b.n)) return json({ error: `there is no step ${b.n} on this board` }, 404);
      }
      return projectApi(path, init);
    };
    await setLang(lang);
    await open();
    await click(button(w.edit, step("build the frame")!));
    await type(byTest("step-edit")!.querySelector("input") as HTMLInputElement, "Synthetic: my unsaved work");
    project.steps = project.steps.filter((s: any) => s.n !== 2);
    // Saving the draft for the deleted step: refused, and the board says why.
    await click(button(w.save, byTest("step-edit")!));
    const note = await until("the note", () => byTest("step-lost"));
    assert.ok(note.textContent!.includes(w.gone), note.textContent!);
    assert.equal((byTest("step-lost-draft") as HTMLTextAreaElement).value, "Synthetic: my unsaved work");
    assert.equal(project.steps.length, 2, "the deleted step isn't put back");
    assert.ok(button(w.copy, note), "a Copy button");
    assert.equal(button(w.edit, step("fit the roof")!)!.disabled, true, "Edit waits until the draft is copied or discarded, so it can't be lost by starting another edit");
    await click(button(w.discard, note));
    assert.equal(byTest("step-lost"), null);
    assert.equal(button(w.edit, step("fit the roof")!)!.disabled, false, "Discard unlocks Edit");
    await click(button(w.edit, step("fit the roof")!));
    assert.ok(byTest("step-edit"), "editing another step works");
    await setLang("EN");
  });
}

test("round4: closing a project elsewhere leaves a rejected step draft available to copy", async () => {
  await open();
  await click(button("Edit", step("build the frame")!));
  const draft = "Synthetic: frame draft when the project closed";
  await type(byTest("step-edit")!.querySelector("input") as HTMLInputElement, draft);
  Object.assign(project, { status: "closed", steps: [], next_step: null, closed_by: "web", closed_at: "2026-12-18T15:00:00Z" });
  log = [];
  fake.api = (path, init) => path === `/projects/${PID}/update` && init.method === "POST"
    ? json({ error: "that project is closed; its board was cleared when it closed" }, 409) : projectApi(path, init);
  await click(button("Save", byTest("step-edit")!));
  await until("the closed board", () => byTest("project-closed-board"));
  await settle();
  const message = document.querySelector('[role="alert"]')?.textContent || "";
  assert.ok([...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")].some(x => x.value === draft)
    || document.body.textContent?.includes(draft), "missing draft on closed project. Message shown: " + message);
  assert.doesNotMatch(message, /Save again to replace/);
});

test("round4: a deleted step followed by a failed refresh leaves a visible error and the draft", async () => {
  await open();
  await click(button("Edit", step("build the frame")!));
  const draft = "Synthetic: my frame draft";
  await type(byTest("step-edit")!.querySelector("input") as HTMLInputElement, draft);
  project.steps = project.steps.filter((s: { n: number }) => s.n !== 2);
  let refreshed = 0;
  fake.api = (path, init) => {
    if (path === `/projects/${PID}/update` && init.method === "POST") return json({ error: "there is no step 2 on this board" }, 404);
    if (path.split("?")[0] === `/projects/${PID}` && init.method === "GET") {
      refreshed++;
      return json({ error: "Synthetic: temporarily unavailable" }, 503);
    }
    return projectApi(path, init);
  };
  await click(button("Save", byTest("step-edit")!));
  await until("attempted to refresh", () => refreshed > 0);
  await settle();
  assert.ok([...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")].some(x => x.value === draft));
  assert.ok(document.querySelector('[role="alert"],.error')?.textContent?.trim(), "a refused Save and failed reload left no feedback");
});

test("round4: a refused Delete does not tell the owner to save a nonexistent draft", async () => {
  await open();
  const old = step("build the frame")!;
  project.steps[1].text = "Synthetic: changed in a different tab";
  project.version++;
  await click(button("Delete", old));
  await until("new version", () => step("changed in a different tab"));
  await settle();
  assert.equal(byTest("step-edit"), null);
  const message = document.querySelector('[role="alert"]')?.textContent || "";
  assert.ok(message, "explain the refused deletion");
  assert.doesNotMatch(message, /Your draft is still here|Save again to replace/);
});

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { edit: "Edit", save: "Save", del: "Delete", closed: "was closed in another tab or app", copy: "Copy draft", discard: "Discard draft",
        delChanged: "before you deleted it, so it wasn't deleted", failed: "the board couldn't be refreshed", retry: "Try again" }
    : { edit: "Editar", save: "Guardar", del: "Eliminar", closed: "se cerró en otra pestaña o app", copy: "Copiar borrador", discard: "Descartar borrador",
        delChanged: "antes de que lo eliminaras, así que no se eliminó", failed: "el tablero no se pudo actualizar", retry: "Reintentar" };

  test(`${lang}: a project closed elsewhere keeps the step draft on the closed board, with Copy and Discard`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.edit, step("build the frame")!));
    await type(byTest("step-edit")!.querySelector("input") as HTMLInputElement, "Synthetic: draft before the close");
    Object.assign(project, { status: "closed", steps: [], next_step: null, closed_by: "web", closed_at: "2026-12-18T15:00:00Z" });
    fake.api = (path, init) => path === `/projects/${PID}/update` && init.method === "POST"
      ? json({ error: "that project is closed; its board was cleared when it closed" }, 409) : projectApi(path, init);
    await click(button(w.save, byTest("step-edit")!));
    const note = await until("the draft on the closed board", () => byTest("project-closed-board")?.querySelector('[data-testid="step-lost"]'));
    assert.ok(note.textContent!.includes(w.closed), note.textContent!);
    assert.equal((byTest("step-lost-draft") as HTMLTextAreaElement).value, "Synthetic: draft before the close");
    assert.ok(button(w.copy, note as HTMLElement), "a Copy button");
    await click(button(w.discard, note as HTMLElement));
    assert.equal(byTest("step-lost"), null, "Discard removes it");
    await setLang("EN");
  });

  test(`${lang}: a refused save whose refresh fails keeps the error and the draft, and Retry only refreshes`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.edit, step("build the frame")!));
    await type(byTest("step-edit")!.querySelector("input") as HTMLInputElement, "Synthetic: draft while offline");
    project.steps = project.steps.filter((s: { n: number }) => s.n !== 2);
    let down = true, saves = 0;
    fake.api = (path, init) => {
      if (path === `/projects/${PID}/update` && init.method === "POST") { saves++; return json({ error: "there is no step 2 on this board" }, 404); }
      if (down && path.split("?")[0] === `/projects/${PID}` && init.method === "GET") return json({ error: "Synthetic: temporarily unavailable" }, 503);
      return projectApi(path, init);
    };
    await click(button(w.save, byTest("step-edit")!));
    const alert = await until("the error", () => [...document.querySelectorAll('[role="alert"]')].find(a => a.textContent?.includes(w.failed)));
    assert.equal((byTest("step-edit")!.querySelector("input") as HTMLInputElement).value, "Synthetic: draft while offline");
    down = false;
    await click(button(w.retry, alert as HTMLElement));
    const note = await until("the refreshed board with the draft", () => byTest("step-lost"));
    assert.equal((byTest("step-lost-draft") as HTMLTextAreaElement).value, "Synthetic: draft while offline");
    assert.equal(saves, 1, "Retry doesn't send the edit again");
    assert.ok(!document.body.textContent!.includes(w.failed), "the refresh error clears once the board refreshes");
    assert.ok(note);
    await setLang("EN");
  });

  test(`${lang}: a refused delete says the step changed and asks to check it, with no editing words`, async () => {
    await setLang(lang);
    await open();
    const old = step("build the frame")!;
    project.steps[1].text = "Synthetic: changed in another tab";
    await click(button(w.del, old));
    await until("the new text", () => step("changed in another tab"));
    const message = await until("the message", () => document.querySelector('[role="alert"]')?.textContent);
    assert.ok(message.includes(w.delChanged), message);
    assert.ok(step("changed in another tab"), "the step isn't deleted");
    assert.equal(byTest("step-edit"), null);
    await setLang("EN");
  });
}

for (const late of ["success", "error"] as const) test(`round5: late Try again ${late} cannot replace a newer board refresh`, async () => {
  await open();
  const remove = button("Delete", step("build the frame")!);
  project.steps[1].text = "Synthetic: changed elsewhere";
  project.version++;
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fake.api = async (path, init) => {
    if (path.split("?")[0] === `/projects/${PID}` && init.method === "GET") {
      if (++reads === 1) return json({ error: "Synthetic: offline" }, 503);
      if (reads === 2) {
        const snapshot = projectApi(path, init);
        await gate;
        return late === "success" ? snapshot : json({ error: "Synthetic: stale retry failed" }, 503);
      }
    }
    const result = projectApi(path, init);
    if (init.method === "POST" && result?.ok) project.version++;
    return result;
  };
  const roof = () => tapOn("fit the roof");
  try {
    await click(remove);
    await click(await until("retry", () => byTest("error-retry")));
    await until("retry started", () => reads === 2);
    if (roof().disabled) return; // Serializing retry and edits is also safe.
    await click(roof());
    await until("newer board", () => reads >= 3 && shown("fit the roof") === "in_progress" && !roof().disabled);
    assert.equal(stateOf(project.steps[2]), "in_progress");
  } finally {
    release();
    await settle();
  }
  assert.equal(shown("fit the roof"), stateOf(project.steps[2]), "a late read reverted the displayed state");
  assert.equal(document.querySelector('[role="alert"]')?.textContent ?? "", "", "an older retry replaced a successful refresh with an error");
});
