// Batch E, whiteboard screen: untick a done step to reopen it, Edit a step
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
let confirmAnswer = true;
let confirmAsked: string[] = [];
let paused = false;

function entry(i: number, actor: string, kind: string, text: string | null, n: number | null = null): Entry {
  const at = new Date(Date.UTC(2026, 11, 1, 12, i)).toISOString();
  return { id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, project_id: PID, actor, kind, text, n, status: "applied", created_at: at, applied_at: at };
}

function projectApi(path: string, init: RequestInit & { method: string }): Response | undefined {
  const p = path.split("?")[0];
  if (p === "/me") return json(fakeMe({ settings: { paused, onboarded: true, review_writes: false }, project_active_count: 1 }));
  if (p === `/projects/${PID}` && init.method === "GET") return json({ project, log, log_earlier: 0, pending: 0 });
  if (p === `/projects/${PID}/update` && init.method === "POST") {
    const b = JSON.parse(String(init.body));
    calls.push({ kind: b.kind, text: b.text, n: b.n });
    const s = project.steps.find((x: any) => x.n === b.n);
    // Like the server: an edit or delete made against an older step text is refused.
    if (b.expect !== undefined && s && s.text !== b.expect)
      return json({ error: "step was changed somewhere else since you saw it; nothing was changed." }, 409);
    if (b.kind === "reopen_step") Object.assign(s, { done: false, done_by: null, done_at: null });
    if (b.kind === "step_done") Object.assign(s, { done: true, done_by: "web", done_at: "2026-12-18T12:00:00Z" });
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
  calls = []; confirmAsked = []; confirmAnswer = true; paused = false;
  fake.api = projectApi;
});

const settle = async () => { await act(async () => { await sleep(60); }); };
async function open() { await go("/memories"); await settle(); await go(`/projects/${PID}`); await until("the board", () => byTest("project-board")); }
const step = (text: string) => [...byTest("project-steps")!.querySelectorAll("li")].find(e => e.textContent?.includes(text)) as HTMLElement | undefined;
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
    ? { edit: "Edit", del: "Delete", save: "Save", cancel: "Cancel", rename: "Rename", reopen: "Reopen step: ", markDone: "Mark step done: ",
        discard: "Throw away", search: "Search the log", showAll: "Show all 11", fewer: "Show fewer", noMatch: "Nothing in the log matches.",
        renamed: 'renamed the project to "Synthetic: tool shed"', deleted: "deleted step 3", newest: "Newest first." }
    : { edit: "Editar", del: "Eliminar", save: "Guardar", cancel: "Cancelar", rename: "Renombrar", reopen: "Reabrir paso: ", markDone: "Marcar paso como hecho: ",
        discard: "Descartar", search: "Buscar en el registro", showAll: "Mostrar las 11", fewer: "Mostrar menos", noMatch: "Nada del registro coincide.",
        renamed: 'renombró el proyecto a "Synthetic: tool shed"', deleted: "eliminó el paso 3", newest: "Lo más reciente primero." };

  test(`${lang}: unticking a done step reopens it, and ticking an open one marks it done`, async () => {
    await setLang(lang);
    await open();
    const box = step("pour the base")!.querySelector("input[type=checkbox]") as HTMLInputElement;
    assert.equal(box.checked, true);
    assert.equal(box.disabled, false, "a done step can be unticked");
    assert.equal(box.getAttribute("aria-label"), w.reopen + "Synthetic: pour the base");
    await click(box);
    await until("reopened", () => !(step("pour the base")!.querySelector("input") as HTMLInputElement).checked);
    assert.equal(step("pour the base")!.querySelector("input")!.getAttribute("aria-label"), w.markDone + "Synthetic: pour the base");
    await click(step("build the frame")!.querySelector("input"));
    await until("done", () => (step("build the frame")!.querySelector("input") as HTMLInputElement).checked);
    assert.deepEqual(calls.map(c => [c.kind, c.n]), [["reopen_step", 1], ["step_done", 2]]);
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

test("while paused, ticking, Edit, Delete and Rename are all turned off", async () => {
  paused = true;
  await open();
  await settle();
  for (const el of [step("pour the base")!.querySelector("input"), button("Edit", step("pour the base")!), button("Delete", step("pour the base")!), byTest("project-rename-open")])
    assert.equal((el as HTMLButtonElement | null)?.disabled, true, el?.outerHTML ?? "missing");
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
  await click(step("fit the roof")!.querySelector("input[type=checkbox]") as HTMLInputElement);
  await settle();
  assert.equal(project.steps[2].done, true);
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
  await click(step("fit the roof")!.querySelector("input[type=checkbox]") as HTMLInputElement);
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
  const roof = () => step("fit the roof")!.querySelector("input[type=checkbox]") as HTMLInputElement;
  try {
    await click(remove);
    await click(await until("retry", () => byTest("error-retry")));
    await until("retry started", () => reads === 2);
    if (roof().disabled) return; // Serializing retry and edits is also safe.
    await click(roof());
    await until("newer board", () => reads >= 3 && roof().checked && !roof().disabled);
    assert.equal(project.steps[2].done, true);
  } finally {
    release();
    await settle();
  }
  assert.equal(roof().checked, project.steps[2].done, "a late read reverted the displayed checkbox");
  assert.equal(document.querySelector('[role="alert"]')?.textContent ?? "", "", "an older retry replaced a successful refresh with an error");
});
