// The rehearsal's evaluation set reader. Synthetic data only: every memory
// comes from test/unit/migration-fixture.ts, every message is made up here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MigrationError, parseImport } from "../../src/migration.js";
import { EVAL_FORMAT, parseEvalSet } from "../../src/rehearsal.js";
import { REV, fixture } from "./migration-fixture.js";

/** The fixture with node-a1 as an ERROR memory, so it is the one guardrail. */
const input = () => {
  const f = fixture(d => { d.memories[0].claim_kind = "ERROR"; });
  return parseImport(f.file, f.manifest, REV);
};

const SECRET = "Synthetic private paraphrase about the keeper";
const good = () => ({
  format: EVAL_FORMAT,
  guardrails: [{ source_id: "node-a1", paraphrase: SECRET }],
  paraphrases: [{ source_id: "node-c3", question: "when should the basil get water" }, { source_id: "node-e5", question: "pelican trip?" }],
  off_topic: ["what is the capital of a made-up country", "recommend a synthetic song"],
});

function refused(set: unknown): string[] {
  try { parseEvalSet(JSON.stringify(set), input()); }
  catch (e) {
    assert.ok(e instanceof MigrationError);
    // Problems name ids and positions, never the set's own text.
    assert.ok(!e.message.includes(SECRET), "a refusal must not repeat the set's text");
    return (e as MigrationError).problems;
  }
  assert.fail("the set was accepted");
}

test("a well-formed evaluation set is read, with the sha256 of its bytes", () => {
  const bytes = JSON.stringify(good());
  const { set, sha256 } = parseEvalSet(bytes, input());
  assert.equal(sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(set.guardrails, [{ source_id: "node-a1", paraphrase: SECRET }]);
  assert.equal(set.paraphrases.length, 2);
  assert.equal(set.off_topic.length, 2);
});

test("every active ERROR memory needs exactly one guardrail paraphrase, and only those", () => {
  assert.deepEqual(refused({ ...good(), guardrails: [] }), ["guardrails: node-a1 has no paraphrase"]);
  assert.deepEqual(refused({ ...good(), guardrails: [...good().guardrails, { source_id: "node-a1", paraphrase: "again" }] }),
    ["guardrails[1]: node-a1 is listed twice"]);
  assert.deepEqual(refused({ ...good(), guardrails: [...good().guardrails, { source_id: "node-c3", paraphrase: "x" }] }),
    ["guardrails[1]: node-c3 is not an ERROR memory"]);
  // An archived memory is not recalled, so it can't be a test target.
  assert.deepEqual(refused({ ...good(), guardrails: [...good().guardrails, { source_id: "node-b2", paraphrase: "x" }] }),
    ["guardrails[1]: node-b2 is not an active memory of this import"]);
});

test("paraphrases name active memories once each", () => {
  const base = good();
  assert.deepEqual(refused({ ...base, paraphrases: [...base.paraphrases, { source_id: "node-d4", question: "x" }] }),
    ["paraphrases[2]: node-d4 is not an active memory of this import"]);
  assert.deepEqual(refused({ ...base, paraphrases: [...base.paraphrases, { source_id: "node-c3", question: "again" }] }),
    ["paraphrases[2]: node-c3 is listed twice"]);
  assert.deepEqual(refused({ ...base, paraphrases: [{ source_id: "node-c3b", question: "x" }] }),
    ["paraphrases[0]: node-c3b is not an active memory of this import"]);
});

test("text must be there, within limits, and off-topic messages are not repeated", () => {
  const base = good();
  assert.deepEqual(refused({ ...base, paraphrases: [{ source_id: "node-c3", question: "  " }] }), ["paraphrases[0].question must be non-empty text"]);
  assert.deepEqual(refused({ ...base, paraphrases: [{ source_id: "node-c3", question: "x".repeat(8001) }] }),
    ["paraphrases[0].question is over 8000 characters"]);
  assert.deepEqual(refused({ ...base, off_topic: ["same", "same"] }), ["off_topic[1] repeats an earlier message"]);
  assert.deepEqual(refused({ ...base, off_topic: [7] }), ["off_topic[0] must be non-empty text"]);
});

test("the set's shape is checked: format, fields and lists", () => {
  assert.deepEqual(refused({ ...good(), format: "other" }), [`format must be ${EVAL_FORMAT}`]);
  assert.deepEqual(refused({ ...good(), extra: 1 }), ['unknown field "extra"']);
  assert.deepEqual(refused({ ...good(), off_topic: "x" }), ["off_topic must be a list"]);
  assert.deepEqual(refused({ ...good(), paraphrases: [{ source_id: "node-c3", question: "q", hint: "h" }] }),
    ['paraphrases[0] has unknown field "hint"']);
  assert.throws(() => parseEvalSet("not json", input()), /not JSON/);
  assert.throws(() => parseEvalSet("[]", input()), /must be a JSON object/);
});
