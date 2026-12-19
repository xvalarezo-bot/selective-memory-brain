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

test("round3: the same invited name with different capitalization has one latest TURN", async () => {
  const { Rooms } = await import("../../src/rooms.js");
  const { actorFromLabel } = await import("../../src/auth.js");
  const { boundActor } = await import("../../src/mcp.js");
  const postedAs = (label: string) => boundActor(undefined, actorFromLabel(label));
  const first = postedAs("Muse (desktop)");
  const second = postedAs("muse (phone)");
  const invited = Rooms.cleanInvited([first, second]);
  assert.deepEqual(invited, ["Muse"]);
  const c = consensus([turn(1, first, false), turn(2, second, true)], invited);
  assert.deepEqual(c.missing, []);
  assert.equal(c.all_ready, true, JSON.stringify(c));
  assert.equal(Object.keys(c.participants).length, 1);
});

test("round 3: invited names and readiness use one comparison, and nothing else is merged", () => {
  // Invited as Muse: a later "muse: yes" replaces the earlier "Muse: no".
  assert.equal(consensus([turn(1, "Muse", false), turn(2, "muse", true)], ["Muse"]).all_ready, true);
  // And the other way round: the latest TURN wins whatever its spelling.
  assert.equal(consensus([turn(1, "muse", true), turn(2, " MUSE ", false)], ["Muse"]).all_ready, false);
  // A different app posting through Muse's connection is still someone else.
  const via = consensus([turn(1, "Muse", true), turn(2, "Gemini (via Muse)", false)], ["Muse"]);
  assert.equal(via.all_ready, false);
  assert.deepEqual(Object.keys(via.participants).sort(), ["Gemini (via Muse)", "Muse"]);
  // With no invite list, names are kept exactly as they posted, as before.
  assert.deepEqual(Object.keys(consensus([turn(1, "Muse", false), turn(2, "muse", true)]).participants).sort(), ["Muse", "muse"]);
});
