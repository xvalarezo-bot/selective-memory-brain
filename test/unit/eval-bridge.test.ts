import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeRowsFor, coverage, parseBridge } from "../../scripts/eval/bridge.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

test("parseBridge reads the SQL editor's CSV, quoted or not", () => {
  const rows = parseBridge(`﻿memory_id,source_id\r\n"${A.toUpperCase()}","node-1"\n${B},node-2\n\n`, "bridge.csv");
  assert.deepEqual(rows, [{ memory_id: A, source_id: "node-1" }, { memory_id: B, source_id: "node-2" }]);
});

test("parseBridge reads JSON as an array or under items", () => {
  const list = [{ memory_id: A, source_id: "node-1" }];
  assert.deepEqual(parseBridge(JSON.stringify(list), "bridge.json"), list);
  assert.deepEqual(parseBridge(JSON.stringify({ items: list }), "bridge.json"), list);
});

test("parseBridge refuses anything but two id fields", () => {
  assert.throws(() => parseBridge(JSON.stringify([{ memory_id: A, source_id: "n", summary: "x" }]), "b.json"), /only memory_id and source_id/);
  assert.throws(() => parseBridge(`memory_id,source_id,summary\n${A},n,x`, "b.csv"), /header must be exactly/);
  assert.throws(() => parseBridge(`memory_id,source_id\n${A},n,x`, "b.csv"), /expected 2 columns/);
  assert.throws(() => parseBridge(`memory_id,source_id\nnot-a-uuid,n`, "b.csv"), /memory_id must be a uuid/);
  assert.throws(() => parseBridge(JSON.stringify([{ memory_id: A, source_id: "has a space" }]), "b.json"), /no spaces/);
  assert.throws(() => parseBridge(JSON.stringify([{ memory_id: A, source_id: "x".repeat(201) }]), "b.json"), /1-200/);
  assert.throws(() => parseBridge("memory_id,source_id\n", "b.csv"), /no rows/);
});

test("parseBridge errors name the row, never the value", () => {
  try {
    parseBridge(JSON.stringify([{ memory_id: A, source_id: "ok" }, { memory_id: "secret words here", source_id: "ok" }]), "b.json");
    assert.fail("should throw");
  } catch (e) {
    assert.match((e as Error).message, /row 2/);
    assert.doesNotMatch((e as Error).message, /secret/);
  }
});

test("coverage counts how many expected ids the bridge carries", () => {
  const bridge = [{ memory_id: A, source_id: "n1" }, { memory_id: B, source_id: "n2" }];
  const items = [
    { category: "general", expected: { smb_memory_id: A.toUpperCase() } },
    { category: "guardrail", expected: { smb_memory_id: C } },
    { category: "general", expected: { xv_memory_id: "n9" } },
    { category: "general", expected: null },
    { category: "off_topic", expected: null },
  ];
  assert.deepEqual(coverage(items, bridge), {
    questions: 5, need_expected: 4, with_live_id: 2, live_id_in_bridge: 1, with_xv_id: 1, no_bridge_or_xv_id: 2, bridge_rows: 2,
  });
});

test("bridgeRowsFor keeps only the rows the questions name", () => {
  const bridge = [{ memory_id: A, source_id: "n1" }, { memory_id: A, source_id: "n1b" }, { memory_id: B, source_id: "n2" }];
  assert.deepEqual(bridgeRowsFor([{ category: "general", expected: { smb_memory_id: A } }], bridge),
    [{ memory_id: A, source_id: "n1" }, { memory_id: A, source_id: "n1b" }]);
});
