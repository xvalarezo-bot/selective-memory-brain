import { test } from "node:test";
import assert from "node:assert/strict";
import { consensus } from "../../src/rooms.js";

const turn = (seq: number, actor: string, ready: boolean | null, post_type: "TURN" | "NOTE" | "CHAIR" = "TURN") =>
  ({ seq, actor, ready, post_type, content: "", prompt: null, handoff: null, created_at: "" }) as any;

test("consensus needs a TURN from someone", () => {
  assert.equal(consensus([]).all_ready, false);
  assert.equal(consensus([turn(1, "web", null, "CHAIR")]).all_ready, false);
});

test("consensus follows each actor's latest TURN only", () => {
  const turns = [turn(1, "Claude", true), turn(2, "GPT", false), turn(3, "GPT", true, "TURN"), turn(4, "GPT", null, "NOTE")];
  assert.equal(consensus(turns).all_ready, true);
  const waiting = consensus([...turns, turn(5, "Claude", false)]);
  assert.equal(waiting.all_ready, false);
  assert.match(waiting.detail, /Claude/);
});

test("with apps invited, consensus also waits for each invited app to post; names match whatever their case or spacing", () => {
  const turns = [turn(1, "Claude", true)];
  const c = consensus(turns, ["claude", "ChatGPT"]);
  assert.equal(c.all_ready, false);
  assert.deepEqual(c.missing, ["ChatGPT"]);
  assert.match(c.detail, /ChatGPT \(no TURN yet\)/);
  assert.equal(consensus([...turns, turn(2, "chat  gpt", true)], ["Claude", "Chat GPT"]).all_ready, true);
  // An app posting through another connection is not the invited app.
  assert.equal(consensus([...turns, turn(2, "ChatGPT (via Grok)", true)], ["Claude", "ChatGPT"]).all_ready, false);
  assert.deepEqual(consensus([], ["Claude"]).missing, ["Claude"]);
  assert.deepEqual(consensus(turns).missing, []);
});
