import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeRowsForXv, bucketEdges, parseBand, parseQuestionSpec, parseThresholds, selectItems } from "../../scripts/eval/gate.js";

test("question specs: label, path and an optional category filter", () => {
  assert.deepEqual(parseQuestionSpec("sealed=/home/x/sealed.json"), { label: "sealed", path: "/home/x/sealed.json", categories: null });
  assert.deepEqual(parseQuestionSpec("rehearsal=q.json:guardrail,off_topic"),
    { label: "rehearsal", path: "q.json", categories: ["guardrail", "off_topic"] });
  // A colon that is not a category list stays part of the path.
  assert.equal(parseQuestionSpec("a=c:/dir/q.json").path, "c:/dir/q.json");
  for (const bad of ["q.json", "=q.json", "Big=q.json", "a="]) assert.throws(() => parseQuestionSpec(bad));
});

test("selectItems keeps the asked categories, prefixes ids, and never shows question text in errors", () => {
  const items = [
    { id: "1", category: "general", question: "secret one" },
    { id: "2", category: "guardrail", question: "secret two", expected: { xv_memory_id: "xv-2" } },
    { id: "3", category: "off_topic", question: "secret three" },
  ];
  const got = selectItems(items, parseQuestionSpec("r=q.json:guardrail,off_topic"));
  assert.deepEqual(got.map(i => i.id), ["r:2", "r:3"]);
  assert.equal(selectItems(items, parseQuestionSpec("s=q.json")).length, 3);
  for (const bad of [[{ id: "1", category: "weird", question: "secret four" }], [{ id: "", category: "general", question: "secret five" }]]) {
    assert.throws(() => selectItems(bad, parseQuestionSpec("s=q.json")), (e: Error) => !/secret/.test(e.message));
  }
  assert.throws(() => selectItems({}, parseQuestionSpec("s=q.json")));
});

test("thresholds must include the gate and come back highest first; band is lo,hi", () => {
  assert.deepEqual(parseThresholds("0.30,0.40,0.25,0.35,0.40", 0.4), [0.4, 0.35, 0.3, 0.25]);
  assert.throws(() => parseThresholds("0.35,0.30", 0.4));
  assert.throws(() => parseThresholds("0.4,1.2", 0.4));
  assert.deepEqual(parseBand("0.30,0.40"), { lo: 0.3, hi: 0.4 });
  for (const bad of ["0.4,0.3", "0.3", "0,0.4", "0.3,0.4,0.5"]) assert.throws(() => parseBand(bad));
});

test("bridge rows are kept only for the xv ids that general and guardrail questions name", () => {
  const items = [
    { id: "r:1", category: "guardrail", question: "", expected: { xv_memory_id: "xv-1" } },
    { id: "r:2", category: "off_topic", question: "", expected: { xv_memory_id: "xv-2" } },
  ];
  const bridge = [
    { memory_id: "00000000-0000-4000-8000-000000000001", source_id: "xv-1" },
    { memory_id: "00000000-0000-4000-8000-000000000002", source_id: "xv-2" },
    { memory_id: "00000000-0000-4000-8000-000000000003", source_id: "xv-3" },
  ];
  assert.deepEqual(bridgeRowsForXv(items, bridge).map(b => b.source_id), ["xv-1"]);
});

test("bucket edges follow the swept thresholds", () => {
  assert.deepEqual(bucketEdges([0.3, 0.4, 0.35]).map(e => e.label), [">= 0.40", "0.35-0.40", "0.30-0.35"]);
});
