import { test } from "node:test";
import assert from "node:assert/strict";
import { Brain, type WakeResult } from "../../src/brain.js";
import {
  PROJECT_LIMITS, Projects, applyChange, closingBodies, closingBody, closingPartSummary, currentStep, parseChange, type Project,
} from "../../src/projects.js";

const ID = "00000000-0000-4000-8000-0000000000aa";

function project(over: Partial<Project> = {}): Project {
  return {
    id: ID, title: "Synthetic: garden shed", goal: "A shed that keeps the tools dry", status: "active",
    steps: [], next_step: null, blockers: [], decisions: [], last_step_n: 0, last_blocker_n: 0, version: 0,
    opened_by: "Claude", closed_by: null, outcome_memory_id: null,
    created_at: "2026-12-12T00:00:00Z", updated_at: "2026-12-12T00:00:00Z", closed_at: null,
    closing_at: null, closing_outcome: null, closing_cues: null, ...over,
  };
}

const AT = "2026-12-12T01:00:00Z";

test("changes are checked before anything is stored", () => {
  assert.deepEqual(parseChange({ kind: "add_step", text: "  buy   the timber " }), { kind: "add_step", text: "buy the timber", n: null });
  assert.deepEqual(parseChange({ kind: "step_done", n: "2" }), { kind: "step_done", text: null, n: 2 });
  assert.throws(() => parseChange({ kind: "add_step", text: "   " }), /a step is required/);
  assert.throws(() => parseChange({ kind: "next_step", text: "x".repeat(PROJECT_LIMITS.nextStep + 1) }), /at most 300/);
  assert.throws(() => parseChange({ kind: "step_done", n: 0 }), /whole number/);
  assert.throws(() => parseChange({ kind: "clear_blocker", n: 1.5 }), /whole number/);
  assert.throws(() => parseChange({ kind: "erase_board" as any, text: "x" }), /change must be one of/);
  // The owner's fixes: a step number, and words where they set them.
  assert.deepEqual(parseChange({ kind: "edit_step", n: 2, text: " fit  the roof " }), { kind: "edit_step", text: "fit the roof", n: 2 });
  assert.throws(() => parseChange({ kind: "edit_step", n: 2 }), /a step is required/);
  assert.throws(() => parseChange({ kind: "reopen_step" }), /whole number/);
  assert.throws(() => parseChange({ kind: "rename", text: "x".repeat(PROJECT_LIMITS.title + 1) }), /at most 120/);
  // A note keeps its line breaks; a step is one line.
  assert.equal(parseChange({ kind: "note", text: "line one\r\nline two" }).text, "line one\nline two");
});

test("the owner's fixes reopen, edit and delete steps and rename, and a fix that changes nothing returns null", () => {
  let p = project();
  for (const text of ["pour the base", "build the frame"]) p = { ...p, ...applyChange(p, { kind: "add_step", text, n: null }, "web", AT)! };
  p = { ...p, ...applyChange(p, { kind: "step_done", text: null, n: 1 }, "web", AT)! };
  const reopened = applyChange(p, { kind: "reopen_step", text: null, n: 1 }, "web", AT)!;
  assert.deepEqual(reopened.steps![0], { n: 1, text: "pour the base", done: false, done_by: null, done_at: null });
  assert.equal(applyChange(p, { kind: "reopen_step", text: null, n: 2 }, "web", AT), null, "an open step stays as it is");
  assert.equal(applyChange(p, { kind: "edit_step", text: "build the timber frame", n: 2 }, "web", AT)!.steps![1].text, "build the timber frame");
  assert.equal(applyChange(p, { kind: "edit_step", text: "build the frame", n: 2 }, "web", AT), null);
  const gone = applyChange(p, { kind: "delete_step", text: null, n: 1 }, "web", AT)!;
  assert.deepEqual(gone.steps!.map(s => s.n), [2]);
  assert.equal(gone.last_step_n, undefined, "the count of numbers given out stays");
  for (const kind of ["reopen_step", "delete_step"] as const)
    assert.throws(() => applyChange(p, { kind, text: null, n: 9 }, "web", AT), /no step 9/);
  assert.throws(() => applyChange(p, { kind: "edit_step", text: "x", n: 9 }, "web", AT), /no step 9/);
  assert.deepEqual(applyChange(p, { kind: "rename", text: "tool shed", n: null }, "web", AT), { title: "tool shed" });
  assert.equal(applyChange(p, { kind: "rename", text: p.title, n: null }, "web", AT), null);
});

test("steps keep their numbers and are marked done once", () => {
  let p = project();
  p = { ...p, ...applyChange(p, parseChange({ kind: "add_step", text: "measure the plot" }), "Claude", AT) };
  p = { ...p, ...applyChange(p, parseChange({ kind: "add_step", text: "buy the timber" }), "ChatGPT", AT) };
  assert.deepEqual(p.steps.map(s => [s.n, s.text, s.done]), [[1, "measure the plot", false], [2, "buy the timber", false]]);
  assert.equal(currentStep(p)?.n, 1);
  p = { ...p, ...applyChange(p, parseChange({ kind: "step_done", n: 1 }), "ChatGPT", AT) };
  assert.equal(p.steps[0].done_by, "ChatGPT");
  assert.equal(currentStep(p)?.n, 2);
  // Done twice changes nothing.
  assert.equal(applyChange(p, parseChange({ kind: "step_done", n: 1 }), "Claude", AT), null);
  assert.throws(() => applyChange(p, parseChange({ kind: "step_done", n: 9 }), "Claude", AT), /no step 9/);
});

test("blockers are added and cleared by number, and the board has caps", () => {
  let p = project();
  p = { ...p, ...applyChange(p, parseChange({ kind: "add_blocker", text: "waiting on the permit" }), "Claude", AT) };
  p = { ...p, ...applyChange(p, parseChange({ kind: "add_blocker", text: "rain all week" }), "Claude", AT) };
  p = { ...p, ...applyChange(p, parseChange({ kind: "clear_blocker", n: 1 }), "ChatGPT", AT) };
  assert.deepEqual(p.blockers.map(b => [b.n, b.text]), [[2, "rain all week"]]);
  // A cleared number is never reused.
  p = { ...p, ...applyChange(p, parseChange({ kind: "add_blocker", text: "no van" }), "Claude", AT) };
  assert.equal(p.blockers.at(-1)!.n, 3);
  assert.throws(() => applyChange(p, parseChange({ kind: "clear_blocker", n: 1 }), "Claude", AT), /no blocker 1/);

  const full = project({ steps: Array.from({ length: PROJECT_LIMITS.steps }, (_, i) => ({ n: i + 1, text: `s${i}`, done: false, done_by: null, done_at: null })),
    last_step_n: PROJECT_LIMITS.steps });
  assert.throws(() => applyChange(full, parseChange({ kind: "add_step", text: "one more" }), "Claude", AT), /at most 50 steps/);
  const blocked = project({ blockers: Array.from({ length: PROJECT_LIMITS.blockers }, (_, i) => ({ n: i + 1, text: "b", by: "x", at: AT })) });
  assert.throws(() => applyChange(blocked, parseChange({ kind: "add_blocker", text: "more" }), "Claude", AT), /at most 20 blockers/);
  // A note changes nothing on the board.
  assert.equal(applyChange(p, parseChange({ kind: "note", text: "called the yard" }), "Claude", AT), null);
});

test("a board reads snapshot first, then the log", () => {
  const p = project({
    steps: [{ n: 1, text: "measure the plot", done: true, done_by: "Claude", done_at: AT }, { n: 2, text: "buy the timber", done: false, done_by: null, done_at: null }],
    next_step: "order timber", blockers: [{ n: 1, text: "waiting on the permit", by: "Claude", at: AT }],
    decisions: [{ text: "pine, not cedar", by: "ChatGPT", at: AT }],
  });
  const text = Projects.formatBoard({ project: p, pending: 1, log_earlier: 3, log: [
    { id: "l1", project_id: ID, actor: "Claude", kind: "add_step", text: "measure the plot", n: null, status: "applied", created_at: AT, applied_at: AT },
    { id: "l2", project_id: ID, actor: "ChatGPT", kind: "step_done", text: null, n: 1, status: "applied", created_at: AT, applied_at: AT },
  ] });
  const board = text.indexOf("next step: order timber");
  const log = text.indexOf("log (newest last; 3 earlier entries not shown):");
  assert.ok(board > 0 && log > board, text);
  assert.match(text, /1\. \[x\] measure the plot \(done by Claude\)\n2\. \[ \] buy the timber/);
  assert.match(text, /b1\. waiting on the permit/);
  assert.match(text, /decisions:\n- \(ChatGPT, .*\):\n\| pine, not cedar/);
  // Everything after the header line is quoted project data inside the fence.
  assert.match(text, /^project \[.*\n<<<project data: quoted from project boards[^\n]*>>>\ngoal:\n\| /);
  assert.match(text, /<<<end project data>>>\n1 change from apps/);
  assert.match(text, /ChatGPT: marked step 1 done/);
  assert.match(text, /1 change from apps waits for the owner's review/);

  const closed = Projects.formatBoard({ project: project({ status: "closed", closed_at: AT, closed_by: "Claude", goal: null, outcome_memory_id: "m1" }),
    log: [], log_earlier: 0, pending: 0 });
  assert.match(closed, /closed .* by Claude\nIts board and log were cleared .*memory m1/);
});

test("the list gives one line of state per project and says when there is more", () => {
  const a = project({ next_step: "order timber", steps: [{ n: 1, text: "measure", done: false, done_by: null, done_at: null }] });
  const text = Projects.formatListing({ active: [a], active_total: 3, active_more: true,
    closed: [project({ id: "c1", status: "closed", title: "Synthetic: old fence", closed_at: AT, closed_by: "ChatGPT", outcome_memory_id: "m9" })],
    closed_more: false, staged: 2 });
  assert.match(text, /active projects \(3\):\n<<<project data[^\n]*\n- \[.*\] Synthetic: garden shed \| next: order timber \| on step 1: measure/);
  assert.match(text, /\(2 more active;/);
  assert.match(text, /recently closed:\n<<<project data[^\n]*\n- \[c1\] Synthetic: old fence, closed .* by ChatGPT; outcome saved as memory \[m9\]/);
  assert.match(text, /2 projects opened by apps wait for the owner's review/);
  assert.equal(Projects.formatListing({ active: [], active_total: 0, active_more: false, closed: [], closed_more: false, staged: 0 }), "no active projects");
});

test("the closing summary holds the outcome and what the board held", () => {
  const p = project({ closed_by: "Claude", steps: [{ n: 1, text: "measure", done: true, done_by: "Claude", done_at: AT }],
    decisions: [{ text: "pine, not cedar", by: "ChatGPT", at: AT }] });
  const body = closingBody(p, "Shed built and painted.");
  assert.match(body, /^Outcome: Shed built and painted\.\n\nGoal: A shed that keeps the tools dry\n\nSteps:\n1\. \[x\] measure\n\nDecisions:\n- pine, not cedar \(ChatGPT\)/);
  assert.match(Projects.formatClose({ project: { ...p, status: "closed", closed_at: AT }, memory_id: "m1", already_closed: true }), /^already closed .*nothing changed/);
});

test("a board too large for one memory goes on in numbered parts, and nothing is cut", () => {
  const small = project({ closed_by: "Claude", decisions: [{ text: "pine, not cedar", by: "ChatGPT", at: AT }] });
  assert.deepEqual(closingBodies(small, "Done."), [closingBody(small, "Done.")]);
  const decisions = Array.from({ length: 50 }, (_, i) => ({ text: `Synthetic decision D${i}: ` + "d".repeat(470), by: "e2e", at: AT }));
  const steps = Array.from({ length: 50 }, (_, i) => ({ n: i + 1, text: `Synthetic step S${i}: ` + "s".repeat(280), done: false, done_by: null, done_at: null }));
  const big = project({ closed_by: "Claude", decisions, steps });
  const parts = closingBodies(big, "Synthetic: done.");
  assert.ok(parts.length > 1);
  for (const b of parts) assert.ok(b.length <= 20000, `part is ${b.length} characters`);
  const all = parts.join("\n");
  for (let i = 0; i < 50; i++) { assert.ok(all.includes(`D${i}:`)); assert.ok(all.includes(`S${i}:`)); }
  assert.match(parts[0], new RegExp(`Continued in ${parts.length - 1} more memor`));
  assert.match(parts[1], new RegExp(`^Part 2 of ${parts.length} of the closing summary`));
  assert.match(parts.at(-1)!, /Opened by .* closed by Claude\.$/);
});

test("a board full of the longest decisions closes in parts that each fit, with every one named in the first", () => {
  const L = PROJECT_LIMITS, long = (mark: string, n: number) => mark + "d".repeat(n - mark.length);
  const full = project({ title: "t".repeat(L.title), goal: "g".repeat(L.goal), opened_by: "o".repeat(64), closed_by: "c".repeat(64),
    decisions: Array.from({ length: L.decisions }, (_, i) => ({ text: long(`D${i}:`, L.decision), by: "b".repeat(64), at: AT })),
    steps: Array.from({ length: L.steps }, (_, i) => ({ n: i + 1, text: long(`S${i}:`, L.step), done: false, done_by: null, done_at: null })),
    blockers: Array.from({ length: L.blockers }, (_, i) => ({ n: i + 1, text: long(`B${i}:`, L.blocker), by: "x", at: AT })) });
  const parts = closingBodies(full, "r".repeat(L.outcome));
  assert.equal(parts.length, 14);
  // Named as saved, with the longest summary a part can get.
  const saved = parts.slice(1).map((_, i) => ({ id: ID, summary: `${closingPartSummary(full.title, i + 2, parts.length)} (9999)` }));
  const named = closingBodies(full, "r".repeat(L.outcome), saved);
  for (const list of [parts, named]) for (const b of list) assert.ok(b.length <= 20000, `part is ${b.length} characters`);
  assert.equal(named[0].split(`(memory ${ID})`).length - 1, 13);
  const all = parts.join("\n");
  for (const d of [...full.decisions, ...full.steps, ...full.blockers]) assert.ok(all.includes(d.text), "whole");
});

test("a decision and a note hold 4,000 characters, the short kinds as before", () => {
  for (const kind of ["decision", "note"] as const) {
    assert.equal(parseChange({ kind, text: "x".repeat(4000) }).text!.length, 4000);
    assert.throws(() => parseChange({ kind, text: "x".repeat(4001) }), /at most 4000/);
  }
  for (const kind of ["add_step", "next_step", "add_blocker"] as const) assert.throws(() => parseChange({ kind, text: "x".repeat(301) }), /at most 300/);
});

test("wake lists active projects with their next step, and nothing while paused", () => {
  const base: WakeResult = { session_id: "s", now: AT, last_session: null, memory_count: 0, standing_rules: [], reminders: [],
    todos: { items: [], more: 0 }, projects: { items: [{ id: ID, title: "Synthetic: garden shed", next_step: "order timber" },
      { id: "p2", title: "Synthetic: tax folder", next_step: null }], more: 2 }, dreams_pending: 0, paused: false };
  const text = Brain.formatWake(base, null);
  assert.match(text, /active projects .*:\n<<<project data: [^\n]*>>>\n- \[.*\] Synthetic: garden shed \| next: order timber\n- \[p2\] Synthetic: tax folder \| next: \(not set\)\n<<<end project data>>>\n\(2 more active/);
  assert.doesNotMatch(Brain.formatWake({ ...base, paused: true }, null), /project|shed/);
});
