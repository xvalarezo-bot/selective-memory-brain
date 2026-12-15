import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanTodoText, parseDueOn, TodoList, type Todo } from "../../src/todos.js";
import { Brain, type WakeResult } from "../../src/brain.js";

test("a due day is a real calendar day written YYYY-MM-DD", () => {
  assert.equal(parseDueOn(undefined), null);
  assert.equal(parseDueOn(""), null);
  assert.equal(parseDueOn("2027-01-31"), "2027-01-31");
  assert.equal(parseDueOn("2028-02-29"), "2028-02-29", "a leap day exists in a leap year");
  for (const bad of ["2027-02-30", "2027-13-01", "31/01/2027", "2027-01-31T09:00:00Z", "tomorrow"])
    assert.throws(() => parseDueOn(bad), /YYYY-MM-DD/, bad);
});

test("to-do text is trimmed to one line and bounded", () => {
  assert.equal(cleanTodoText("  buy   fish oil \n"), "buy fish oil");
  assert.throws(() => cleanTodoText("   "), /needs some text/);
  assert.equal(cleanTodoText("x".repeat(500)).length, 500);
  assert.throws(() => cleanTodoText("x".repeat(501)), /at most 500/);
});

const todo = (over: Partial<Todo> = {}): Todo => ({
  id: "00000000-0000-4000-8000-000000000001", text: "Synthetic: water the plants", due_on: null, status: "open",
  added_by: "Claude", completed_by: null, created_at: "2026-12-01T10:00:00Z", completed_at: null, ...over,
});

test("the list says when it is cut, and staged to-dos are counted, not shown", () => {
  const text = TodoList.formatListing({
    open: [todo({ due_on: "2026-12-20" })], open_total: 3, open_more: true,
    done: [todo({ status: "done", completed_at: "2026-12-02T10:00:00Z", completed_by: "ChatGPT" })], done_more: false, staged: 1,
  });
  assert.match(text, /open to-dos \(3\):/);
  assert.match(text, /water the plants \(due 2026-12-20\)/);
  assert.match(text, /2 more open/);
  assert.match(text, /recently completed:\n<<<to-do data: quoted from the to-do list[^\n]*>>>\n.*by ChatGPT\n<<<end to-do data>>>/);
  assert.match(text, /1 to-do added by apps waits for the owner's review/);
  assert.match(TodoList.formatListing({ open: [], open_total: 0, open_more: false, done: [], done_more: false, staged: 0 }), /^no open to-dos$/);
});

test("a second complete is reported as already done", () => {
  const r = { id: todo().id, text: "x", completed_at: "2026-12-02T10:00:00Z", completed_by: "Claude" };
  assert.match(TodoList.formatReceipt({ ...r, already_done: false }), /^completed /);
  assert.match(TodoList.formatReceipt({ ...r, already_done: true }), /^already complete .*nothing changed/);
  assert.match(TodoList.formatAdded(todo({ status: "staged" })), /^staged for review/);
});

test("wake lists open to-dos and how many more there are, and nothing while paused", () => {
  const base: WakeResult = { session_id: "s", now: "2026-12-12T00:00:00Z", last_session: null, memory_count: 0,
    standing_rules: [], reminders: [], todos: { items: [{ id: todo().id, text: "Synthetic: call the plumber", due_on: "2026-12-13" }], more: 4 },
    projects: { items: [], more: 0 }, dreams_pending: 0, paused: false };
  const text = Brain.formatWake(base, null);
  assert.match(text, /open to-dos:\n<<<to-do data: [^\n]*>>>\n- \[.*\] Synthetic: call the plumber \(due 2026-12-13\)\n<<<end to-do data>>>\n\(4 more open/);
  assert.doesNotMatch(Brain.formatWake({ ...base, paused: true }, null), /to-do|plumber/);
});
