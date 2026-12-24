import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PlanError, clampSigned, cueHistogram, formatConsolidation, formatDeep, formatStatus, formatTimeline, gradeDecay,
  mergedValence, normalizePrefix, parseConsolidationPlan, type StatusReport,
} from "../../src/maintenance.js";
import { strengthAlpha } from "../../web/src/graphLayout.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cycle = id(99);

test("a consolidation plan is checked before anything changes", () => {
  const ok = parseConsolidationPlan({ cycle_id: cycle.toUpperCase(), merges: [{ ids: [id(1), id(2)], summary: " Likes tea ", cues: ["tea", "Tea ", "mornings"] }],
    contradictions: [{ keep_id: id(3), drop_id: id(4) }] });
  assert.equal(ok.cycle_id, cycle);
  assert.equal(ok.merges[0].summary, "Likes tea");
  assert.deepEqual(ok.contradictions, [{ keep_id: id(3), drop_id: id(4) }]);
  assert.deepEqual(parseConsolidationPlan({ cycle_id: cycle }), { cycle_id: cycle, merges: [], contradictions: [] });

  const bad: [unknown, RegExp][] = [
    [null, /object/],
    [{ cycle_id: "nope" }, /cycle_id/],
    [{ cycle_id: cycle, merges: [{ ids: [id(1)], summary: "x", cues: ["a", "b"] }] }, /2 to 12/],
    [{ cycle_id: cycle, merges: [{ ids: [id(1), id(2)], summary: "x", cues: ["a", "A "] }] }, /distinct cues/],
    [{ cycle_id: cycle, merges: [{ ids: [id(1), id(2)], summary: "", cues: ["a", "b"] }] }, /summary/],
    [{ cycle_id: cycle, merges: [{ ids: [id(1), id(2)], summary: "x", cues: ["a", "b"] }], contradictions: [{ keep_id: id(2), drop_id: id(5) }] }, /more than once/],
    [{ cycle_id: cycle, contradictions: [{ keep_id: "x", drop_id: id(5) }] }, /not a memory id/],
    [{ cycle_id: cycle, merges: Array(11).fill(null) }, /at most 10/],
  ];
  for (const [raw, msg] of bad) assert.throws(() => parseConsolidationPlan(raw), (e: unknown) => e instanceof PlanError && msg.test((e as Error).message));
});

test("small helpers: valence, cue histogram, prefixes", () => {
  assert.equal(mergedValence([0.2, -0.7, 0.5]), -0.7, "the strongest feeling wins, so a painful lesson stays painful");
  assert.equal(mergedValence([]), 0);
  assert.equal(clampSigned("2"), 1);
  assert.equal(clampSigned(Number.NaN), 0);
  assert.deepEqual(cueHistogram([0, 1, 1, 2, 7]), { "0": 1, "1": 2, "2": 1, "3": 0, "4": 0, "5+": 1 });
  assert.equal(normalizePrefix("  The PLANT, food"), "the plant food");
  assert.throws(() => normalizePrefix("a!"), PlanError);
});

test("decay is graded by how long it has waited", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  assert.equal(gradeDecay(null, now).level, "WARN");
  assert.equal(gradeDecay("2026-12-10T12:00:00Z", now).level, "OK");
  assert.equal(gradeDecay("2026-12-02T12:00:00Z", now).level, "WARN");
  const old = gradeDecay("2026-11-20T12:00:00Z", now);
  assert.equal(old.level, "FAIL");
  assert.equal(old.hours_since, 504);
});

test("upkeep text: staged merges, paused status, empty timeline, first version", () => {
  const cons = formatConsolidation({ merged: [{ id: id(9), summary: "Likes tea", sources: [id(1), id(2)], staged: true }], refuted: [] } as any);
  assert.match(cons, /staged a merge of 2 .* waits for the owner's review/);
  assert.match(formatConsolidation({ merged: [], refuted: [] } as any), /nothing to merge/);
  // A contradiction that changed nothing is never reported as resolved.
  assert.equal(formatConsolidation({ merged: [], refuted: [{ keep_id: id(1), drop_id: id(2) }], not_refuted: [
    { keep_id: id(3), drop_id: id(4), gone: "drop" }, { keep_id: id(5), drop_id: id(6), gone: "keep" }] }), [
    "consolidated: 0 merge(s), 1 contradiction(s) resolved, 2 not applied. The sleep cycle is done.",
    `- archived [${id(2)}], kept [${id(1)}]`,
    `- not applied: [${id(4)}] was archived or deleted before this step, so nothing changed`,
    `- not applied: [${id(5)}], the one to keep, was archived or deleted before this step, so [${id(6)}] was left active`,
  ].join("\n"));
  assert.match(formatConsolidation({ merged: [], refuted: [], not_refuted: [{ keep_id: id(3), drop_id: id(4), gone: "drop" }] }), /0 contradiction\(s\) resolved, 1 not applied/);
  // A merge that could no longer be made whole is never reported as made, and says why.
  assert.equal(formatConsolidation({ merged: [], refuted: [], not_merged: [
    { summary: "Likes tea", sources: [id(1), id(2), id(3)], gone: [id(1)], locked: [] },
    { summary: "Likes figs", sources: [id(4), id(5)], gone: [id(4), id(5)], locked: [] },
    { summary: "Likes\nplums", sources: [id(6), id(7)], gone: [id(6)], locked: [id(7)] }] }), [
    "consolidated: 0 merge(s), 0 contradiction(s) resolved, 3 not applied. The sleep cycle is done.",
    `- not merged: Likes tea: [${id(1)}] was archived or deleted before this step, so nothing was saved and [${id(2)}], [${id(3)}] stayed as they were`,
    `- not merged: Likes figs: [${id(4)}], [${id(5)}] were archived or deleted before this step, so nothing was saved`,
    `- not merged: Likes plums: [${id(6)}] was archived or deleted before this step, and [${id(7)}] became a DECISION or ERROR, which merges leave out, so nothing was saved and [${id(7)}] stayed as it was`,
  ].join("\n"));
  // Nor is one that can't be saved as it is written. The reason quotes the plan, so it stays on its line.
  assert.equal(formatConsolidation({ merged: [], refuted: [], not_merged: [
    { summary: "the and of it", sources: [id(1), id(2)], gone: [], locked: [], problem: "cue \"it\nmerged 9\" is only common words" }] }), [
    "consolidated: 0 merge(s), 0 contradiction(s) resolved, 1 not applied. The sleep cycle is done.",
    `- not merged: the and of it: it can't be saved as written (cue "it merged 9" is only common words), so nothing was saved and [${id(1)}], [${id(2)}] stayed as they were. To merge them, run brain_sleep and send that merge corrected in the new cycle`,
  ].join("\n"));

  const paused = formatStatus({ paused: true, now: "t" } as StatusReport);
  assert.match(paused, /PAUSED/);
  assert.doesNotMatch(paused, /memories:/);

  const around = new Date("2026-03-12T00:00:00Z");
  assert.match(formatTimeline(around, 3, [], false), /from 2026-03-09 to 2026-03-15:\n\(empty window\)/);
  assert.match(formatTimeline(around, 3, [{ id: id(1), created_at: "2026-03-10T09:00:00Z", type: "semantic", summary: "Tea" }], true), /2026-03-10 \[semantic\] Tea .*\n<<<end memory data>>>\n\(more in this window/);

  const deep = formatDeep({ id: id(1), summary: "Tea", body: "Edited", origin_body: "Original", type: "semantic", claim_kind: "FACT", status: "archived",
    archive_reason: "SUPERSEDED", actor: "Claude", strength: 0.5, salience: 0.5, valence: 0, fire_count: 2, evidence_count: 1,
    created_at: "2026-03-10", last_fired_at: null, archived_at: "2026-03-11", cues: ["tea"],
    superseded_by: { id: id(2), summary: "Green tea" }, replaces: [] } as any);
  assert.match(deep, /status: archived \(superseded\)/);
  assert.match(deep, /replaced by: \[.*\] Green tea/);
  assert.match(deep, /first version \(kept as written\):\n\| Original\n<<<end memory data>>>$/);
});

test("graph nodes fade with weak memories and brighten with strong ones", () => {
  assert.equal(strengthAlpha(0), 0.3);
  assert.equal(strengthAlpha(1), 0.95);
  assert.equal(strengthAlpha(2), 0.95);
  assert.equal(strengthAlpha(Number.NaN), strengthAlpha(0.5), "an unknown strength draws as middling");
  assert.ok(strengthAlpha(0.8) > strengthAlpha(0.2));
});
