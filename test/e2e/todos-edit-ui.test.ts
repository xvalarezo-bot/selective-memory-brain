// Batch E, to-dos screen: labeled fields, due dates on open and completed
// to-dos, Edit (Esc asks before dropping a change), Delete with a confirm,
// Reopen, and Undo right after Done, in English and Spanish. Runs against a
// made-up backend (fake-app.ts): every to-do here is invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession } from "./fake-app.js";

interface Row { id: string; text: string; due_on: string | null; status: "open" | "done"; added_by: string; completed_by: string | null; created_at: string; completed_at: string | null }
let rows: Row[];
let calls: string[];
let bodies: any[] = [];
let confirmAnswer = true;
let confirmAsked: string[] = [];
let paused = false;

const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
function todo(n: number, text: string, due: string | null, status: Row["status"] = "open"): Row {
  return { id: id(n), text, due_on: due, status, added_by: "Claude", completed_by: status === "done" ? "web" : null,
    created_at: "2026-12-01T12:00:00Z", completed_at: status === "done" ? "2026-12-02T12:00:00Z" : null };
}

function todoApi(path: string, init: RequestInit & { method: string }): Response | undefined {
  const p = path.split("?")[0];
  const body = () => (typeof init.body === "string" ? JSON.parse(init.body) : {});
  if (p === "/me") return json(meNow());
  if (p === "/todos" && init.method === "GET") {
    const open = rows.filter(r => r.status === "open");
    return json({ open, display_order: open.map(r => r.id), open_total: open.length, open_more: false,
      done: rows.filter(r => r.status === "done"), done_more: false, staged: 0 });
  }
  if (!p.startsWith("/todos/")) return undefined;
  calls.push(`${init.method} ${p}`);
  const m = /^\/todos\/([^/]+)(\/(complete|reopen))?$/.exec(p);
  const r = m && rows.find(x => x.id === m[1]);
  if (!m || !r) return json({ error: "no to-do with that id" }, 404);
  if (m[3] === "complete") { Object.assign(r, { status: "done", completed_by: "web", completed_at: "2026-12-18T12:00:00Z" }); return json(r); }
  if (m[3] === "reopen") { Object.assign(r, { status: "open", completed_by: null, completed_at: null }); return json(r); }
  if (init.method === "DELETE") { rows = rows.filter(x => x !== r); return new Response(null, { status: 204 }); }
  if (init.method === "PATCH") {
    const b = body();
    bodies.push(b);
    // Like the server: a field whose `was` no longer matches refuses the save.
    if ((b.text !== undefined && b.was?.text !== undefined && b.was.text !== r.text) ||
        ("due" in b && b.was && "due" in b.was && (b.was.due ?? null) !== r.due_on))
      return json({ error: "that to-do was changed somewhere else while you edited it; nothing was saved." }, 409);
    if (b.text !== undefined) r.text = String(b.text).trim();
    if ("due" in b) r.due_on = b.due;
    return json(r);
  }
  return undefined;
}
function meNow() {
  return {
    id: "00000000-0000-4000-8000-00000000000a", email: "pat.example@example.com", mcp_url: "https://brain.example.test/mcp", embeddings: "ready",
    settings: { paused, onboarded: true, review_writes: false }, memory_count: 0, memory_limit: null, staged_count: 0,
    todo_open_count: rows.filter(r => r.status === "open").length, todo_staged_count: 0, project_active_count: 0, project_staged_count: 0,
    link_staged_count: 0, dream_pending_count: 0, sharing: false, disclaimer: { version: "test", accepted: true, accepted_at: "2026-01-01T00:00:00Z" },
  };
}

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
  window.confirm = (q?: string) => { confirmAsked.push(String(q)); return confirmAnswer; };
});
after(async () => { await stopApp(); });
beforeEach(() => {
  rows = [todo(1, "Synthetic: buy fish oil", "2099-03-01"), todo(2, "Synthetic: call the plumber", null),
    todo(3, "Synthetic: return the library book", "2026-11-30", "done")];
  calls = []; bodies = []; confirmAsked = []; confirmAnswer = true; paused = false;
  fake.api = todoApi;
});

const settle = async () => { await act(async () => { await sleep(60); }); };
async function open() { await go("/memories"); await settle(); await go("/todos"); await until("the list", () => byTest("todo-open")); }
const item = (text: string) => [...document.querySelectorAll('[data-testid="todo-item"]')].find(e => e.textContent?.includes(text)) as HTMLElement | undefined;
const doneItem = (text: string) => [...document.querySelectorAll('[data-testid="todo-done-item"]')].find(e => e.textContent?.includes(text)) as HTMLElement | undefined;
const labelText = (input: Element | null) => input?.closest("label")?.childNodes[0]?.textContent?.trim();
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
    ? { text: "New to-do", due: "Due date (optional)", noDue: "No due date", wasDue: "Was due", edit: "Edit", save: "Save", cancel: "Cancel",
        del: "Delete", reopen: "Reopen", done: "Done", undo: "Undo", markedDone: "Marked done", back: "Back on the list", deleted: "Deleted", discard: "Discard" }
    : { text: "Nuevo pendiente", due: "Fecha límite (opcional)", noDue: "Sin fecha límite", wasDue: "Vencía el", edit: "Editar", save: "Guardar", cancel: "Cancelar",
        del: "Eliminar", reopen: "Reabrir", done: "Hecho", undo: "Deshacer", markedDone: "Marcado como hecho", back: "De vuelta en la lista", deleted: "Eliminado", discard: "Descartar" };

  test(`${lang}: the add form's fields have visible labels, and due dates show on open and completed to-dos`, async () => {
    await setLang(lang);
    await open();
    assert.equal(labelText(byTest("todo-new-text")), w.text);
    assert.equal(labelText(byTest("todo-new-due")), w.due);
    assert.match(item("buy fish oil")!.textContent!, /2099/);
    assert.ok(item("call the plumber")!.textContent!.includes(w.noDue), "an open to-do with no day says so");
    assert.ok(doneItem("library book")!.textContent!.includes(w.wasDue), "a completed one keeps its day");
    await setLang("EN");
  });

  test(`${lang}: Edit saves new text and a cleared due day; Esc with a change asks first, and Cancel keeps nothing`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.edit, item("buy fish oil")!));
    const form = await until("the edit form", () => byTest("todo-edit"));
    const text = form.querySelector("input:not([type=date])") as HTMLInputElement;
    assert.equal(document.activeElement, text, "the text field has focus");
    assert.equal(labelText(form.querySelector("input[type=date]")), w.due);

    // A change, then Esc, and the person says keep editing: nothing is lost.
    await type(text, "Synthetic: buy fish oil and eggs");
    confirmAnswer = false;
    await key(text, "Escape");
    assert.ok(confirmAsked.some(q => q.includes(w.discard)), "Esc asks before dropping the change");
    assert.ok(byTest("todo-edit"), "the form stays open");
    assert.equal((byTest("todo-edit")!.querySelector("input:not([type=date])") as HTMLInputElement).value, "Synthetic: buy fish oil and eggs");

    await click(button(w.cancel === "Cancel" ? "No due date" : "Sin fecha", byTest("todo-edit")!));
    await click(button(w.save, byTest("todo-edit")!));
    await until("saved", () => !byTest("todo-edit"));
    assert.deepEqual(calls, [`PATCH /todos/${id(1)}`]);
    assert.equal(rows[0].text, "Synthetic: buy fish oil and eggs");
    assert.equal(rows[0].due_on, null);
    await until("the new text shows", () => item("fish oil and eggs"));
    assert.ok(item("fish oil and eggs")!.textContent!.includes(w.noDue));

    // Unchanged, Esc just closes, without asking.
    confirmAsked = [];
    await click(button(w.edit, item("call the plumber")!));
    await key(byTest("todo-edit")!.querySelector("input")!, "Escape");
    assert.equal(byTest("todo-edit"), null);
    assert.deepEqual(confirmAsked, []);
    // Changed, then Cancel and yes: the change is dropped, nothing is sent.
    await click(button(w.edit, item("call the plumber")!));
    await type(byTest("todo-edit")!.querySelector("input") as HTMLInputElement, "Synthetic: something else");
    confirmAnswer = true;
    await click(button(w.cancel, byTest("todo-edit")!));
    assert.equal(byTest("todo-edit"), null);
    assert.equal(rows[1].text, "Synthetic: call the plumber");
    assert.equal(calls.length, 1, "Cancel sends nothing");
    await setLang("EN");
  });

  test(`${lang}: Done shows Undo, and Undo puts the to-do back`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.done, item("call the plumber")!));
    const note = await until("the note", () => byTest("todo-note"));
    assert.ok(note.textContent!.includes(w.markedDone));
    await until("moved to completed", () => doneItem("call the plumber"));
    await click(byTest("todo-undo"));
    await until("back on the list", () => item("call the plumber"));
    assert.ok(byTest("todo-note")!.textContent!.includes(w.back));
    assert.deepEqual(calls, [`POST /todos/${id(2)}/complete`, `POST /todos/${id(2)}/reopen`]);
    await setLang("EN");
  });

  test(`${lang}: Reopen on a completed to-do, and Delete asks first and sends nothing on No`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.reopen, doneItem("library book")!));
    await until("reopened", () => item("library book"));
    assert.ok(byTest("todo-note")!.textContent!.includes(w.back));

    confirmAnswer = false;
    await click(button(w.del, item("call the plumber")!));
    assert.equal(confirmAsked.length, 1);
    assert.ok(confirmAsked[0].includes("call the plumber"), "the confirm names the to-do");
    assert.ok(item("call the plumber"), "No keeps it");
    confirmAnswer = true;
    await click(button(w.del, item("call the plumber")!));
    await until("gone", () => !item("call the plumber"));
    assert.ok(byTest("todo-note")!.textContent!.includes(w.deleted));
    assert.deepEqual(calls, [`POST /todos/${id(3)}/reopen`, `DELETE /todos/${id(2)}`]);
    await setLang("EN");
  });
}

test("while paused, Edit, Delete, Reopen and Done are all turned off", async () => {
  paused = true;
  await go("/memories"); await settle();
  await go("/todos");
  await until("the list", () => byTest("todo-open"));
  await settle();
  for (const b of [button("Edit", item("buy fish oil")!), button("Delete", item("buy fish oil")!), button("Done", item("buy fish oil")!),
    button("Reopen", doneItem("library book")!), button("Delete", doneItem("library book")!)])
    assert.equal(b?.disabled, true, b?.textContent ?? "missing button");
});

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { edit: "Edit", save: "Save", saving: "Saving…", cancel: "Cancel", elsewhere: "changed in another tab or app" }
    : { edit: "Editar", save: "Guardar", saving: "Guardando…", cancel: "Cancelar", elsewhere: "cambió en otra pestaña o app" };
  const field = () => byTest("todo-edit")!.querySelector("input:not([type=date])") as HTMLInputElement;

  test(`${lang}: review finding 1: typing during a slow save is not thrown away`, async () => {
    await setLang(lang);
    await open();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    fake.api = async (path, init) => {
      if (init.method === "PATCH") await gate;
      return todoApi(path, init);
    };
    await click(button(w.edit, item("buy fish oil")!));
    await until("the edit form", () => byTest("todo-edit"));
    await type(field(), "Synthetic: draft one");
    await click(button(w.save, byTest("todo-edit")!));
    await until("saving", () => byTest("todo-edit")?.getAttribute("aria-busy") === "true");
    // While it saves, the fields can't be typed in and Cancel is off.
    assert.equal(field().readOnly, true, "the text is read-only while saving");
    assert.equal((byTest("todo-edit")!.querySelector("input[type=date]") as HTMLInputElement).readOnly, true);
    assert.equal(button(w.cancel, byTest("todo-edit")!)!.disabled, true);
    assert.ok(byTest("todo-edit")!.textContent!.includes(w.saving));
    // Esc does nothing while saving.
    await key(field(), "Escape");
    assert.ok(byTest("todo-edit"), "Esc during the save keeps the form");
    // Even a change that gets past read-only (as in the review's repro) is kept.
    await type(field(), "Synthetic: draft two");
    release();
    await until("saved", () => rows[0].text === "Synthetic: draft one");
    await settle();
    assert.ok(byTest("todo-edit"), "the form stays open with the newer typing");
    assert.equal(field().value, "Synthetic: draft two");
    assert.equal(field().readOnly, false);
    // Saving again sends the second draft, measured against the first.
    await click(button(w.save, byTest("todo-edit")!));
    await until("closed", () => !byTest("todo-edit"));
    assert.equal(rows[0].text, "Synthetic: draft two");
    assert.deepEqual(bodies.map(b => b.was?.text), ["Synthetic: buy fish oil", "Synthetic: draft one"]);
    await setLang("EN");
  });

  test(`${lang}: review finding 2: a save sends only changed fields, and a clash in the same field is refused, keeping the typing`, async () => {
    await setLang(lang);
    await open();
    await click(button(w.edit, item("buy fish oil")!));
    await until("the edit form", () => byTest("todo-edit"));
    // Another tab moves the due day while this one edits only the text.
    rows[0].due_on = "2099-09-09";
    await type(field(), "Synthetic: buy fish oil, the big bottle");
    await click(button(w.save, byTest("todo-edit")!));
    await until("saved", () => !byTest("todo-edit"));
    assert.equal("due" in bodies[0], false, "the due day wasn't sent");
    assert.equal(rows[0].due_on, "2099-09-09", "the other tab's day stays");

    // Same field this time: another tab changes the text first.
    await click(button(w.edit, item("big bottle")!));
    await until("the edit form", () => byTest("todo-edit"));
    rows[0].text = "Synthetic: changed in the other tab";
    await type(field(), "Synthetic: mine");
    await click(button(w.save, byTest("todo-edit")!));
    await until("the clash is explained", () => document.querySelector(".error, [role=alert]")?.textContent?.includes(w.elsewhere));
    assert.ok(byTest("todo-edit"), "the form stays open");
    assert.equal(field().value, "Synthetic: mine", "what was typed is kept");
    assert.equal(rows[0].text, "Synthetic: changed in the other tab", "nothing was overwritten");
    // A second Save knowingly replaces the other change.
    await click(button(w.save, byTest("todo-edit")!));
    await until("saved", () => !byTest("todo-edit"));
    assert.equal(rows[0].text, "Synthetic: mine");
    assert.equal(bodies.at(-1).was.text, "Synthetic: changed in the other tab");
    await setLang("EN");
  });
}

test("review66: retrying a text conflict preserves the other tab's date", async () => {
  await open();
  await click(button("Edit", item("buy fish oil")!));
  const f = byTest("todo-edit")!.querySelector("input") as HTMLInputElement;
  await type(f, "Synthetic: local text");
  rows[0].text = "Synthetic: remote text";
  rows[0].due_on = "2099-09-09";
  await click(button("Save", byTest("todo-edit")!));
  await until("collision", () => document.querySelector(".error, [role=alert]"));
  await click(button("Save", byTest("todo-edit")!));
  await until("saved", () => !byTest("todo-edit"));
  assert.equal(rows[0].due_on, "2099-09-09", JSON.stringify(bodies));
});
