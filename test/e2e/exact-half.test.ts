import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { startServer, signUp, type Harness, type User } from "./harness.js";
import { normalizeText } from "../../src/text.js";

// The exact-cue bonus at half strength (20261231000000_sweep_exact_half).
// Synthetic memories only, with hand-made vectors, so each case controls how
// close in meaning every cue is.

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const DIM = 384;
let axis = 1;
/** A unit vector whose similarity to the query (axis 0) is `s`, or null for no embedding. */
function near(s: number | null): string | null {
  if (s === null) return null;
  const v = new Array(DIM).fill(0);
  v[0] = s;
  v[axis++ % (DIM - 1) + 1] = Math.sqrt(1 - s * s);
  return `[${v.map(x => x.toFixed(6)).join(",")}]`;
}
const QUERY = `[1${",0".repeat(DIM - 1)}]`;
const admin = () => createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false } });

async function remember(u: User, items: { summary: string; cue: string; sim: number | null }[]): Promise<string[]> {
  const db = admin();
  const { data, error } = await db.from("memories")
    .insert(items.map(i => ({ owner_id: u.id, actor: "test", summary: i.summary, summary_norm: normalizeText(i.summary) })))
    .select("id");
  assert.equal(error, null);
  const ids = (data ?? []).map((r: any) => r.id as string);
  const { error: e } = await db.from("memory_cues").insert(items.map((i, k) => ({
    memory_id: ids[k], owner_id: u.id, kind: "semantic", cue_text: i.cue, cue_norm: normalizeText(i.cue), embedding: near(i.sim),
  })));
  assert.equal(e, null);
  return ids;
}

type Row = { memory_id: string; exact: boolean; best_similarity: number | null; lexical: number; activation: number };

async function match(u: User, message: string, limit = 15): Promise<Row[]> {
  const { data, error } = await admin().rpc("brain_match_cues", {
    p_owner: u.id, p_embedding: QUERY, p_message_norm: normalizeText(message), p_threshold: 0.4, p_limit: limit, p_message: message,
  });
  assert.equal(error, null, error?.message);
  return (data ?? []) as Row[];
}

function filler(n = 20) {
  return Array.from({ length: n }, (_, i) => ({ summary: `Weekly notes ${i}`, cue: `weekly notes about errands batch ${i}`, sim: 0.1 }));
}

const words = (s: string) => normalizeText(s).split(" ").filter(Boolean).length;

/** The matcher's activation, rebuilt from a row's parts. */
function expected(r: Row, cover: number | null, penalized: boolean, exactBase = 0.25): number {
  const sim = Math.max(0, Math.min(1, Number(r.best_similarity ?? 0)));
  const sem = 1 - (1 - sim) * (1 - 0.5 * Number(r.lexical));
  const a = cover === null ? sem : 1 - (1 - (exactBase + exactBase * Math.min(1, cover))) * (1 - sem);
  return a * (penalized ? 0.8 : 1);
}

const close = (got: number, want: number, why: string) =>
  assert.ok(Math.abs(Number(got) - want) < 1e-6, `${why}: activation ${got}, expected ${want}`);

test("a message that is exactly one cue no longer scores 1: the exact part is 0.25 + 0.25 * cover", async () => {
  const u = await signUp();
  const [shed] = await remember(u, [
    { summary: "Garden shed roof repair", cue: "garden shed roof repair", sim: 0.5 },
    ...filler(),
  ]);
  const message = "garden shed roof repair";
  const r = (await match(u, message)).find(x => x.memory_id === shed)!;
  assert.equal(r.exact, true);
  close(r.activation, expected(r, 1, false), "whole-message cue");
  assert.ok(r.activation < 1, "an exact hit is strong evidence, not a certainty");
  assert.ok(Number(r.activation) < expected(r, 1, false, 0.5), "below the old full-strength bonus");
});

test("a short cue inside a long message no longer beats a memory that is clearly closer in meaning", async () => {
  const u = await signUp();
  const [shortCue, closer] = await remember(u, [
    { summary: "Falcon is the codename", cue: "falcon", sim: 0.3 },
    { summary: "Board approval record", cue: "panel approval record", sim: 0.65 },
    ...filler(),
  ]);
  const message = "did the board sign the falcon checklist after the second inspection last week";
  const rows = await match(u, message);
  const s = rows.find(x => x.memory_id === shortCue)!;
  const c = rows.find(x => x.memory_id === closer)!;
  assert.equal(s.exact, true);
  close(s.activation, expected(s, 1 / words(message), false), "short exact cue");
  close(c.activation, expected(c, null, false), "meaning match");
  assert.ok(expected(s, 1 / words(message), false, 0.5) > c.activation, "at full strength the short cue would have come first");
  assert.equal(rows[0].memory_id, closer, "at half strength the closer memory comes first");
});

test("who may wake is unchanged: an exact cue still wakes with no meaning match, and nothing else wakes", async () => {
  const u = await signUp();
  const [exactOnly] = await remember(u, [
    { summary: "Pump schedule", cue: "zorblax pump monday", sim: null },
    { summary: "Far memory", cue: "kettle descaling routine", sim: 0.2 },
    ...filler(),
  ]);
  const rows = await match(u, "is the zorblax pump monday still on");
  assert.deepEqual(rows.map(r => r.memory_id), [exactOnly], "the exact hit wakes; the far memory and the filler don't");
  assert.ok(rows[0].activation > 0, "an exact hit with no embedding still has activation");
  assert.deepEqual(await match(u, "how was the weather today"), [], "a message that woke nothing still wakes nothing");
});

test("the x0.8 identifier conflict is kept, with and without an exact cue", async () => {
  const u = await signUp();
  const [pr9, pr31, pr31exact] = await remember(u, [
    { summary: "PR 9 review found blockers", cue: "pr 9 review blockers", sim: 0.5 },
    { summary: "PR 31 review comments addressed", cue: "pr 31 review comments addressed", sim: 0.6 },
    { summary: "PR 31 release notes", cue: "release notes", sim: 0.45 },
    ...filler(),
  ]);
  const message = "what blocked pr 9 in review before the release notes";
  const rows = await match(u, message);
  const nine = rows.find(x => x.memory_id === pr9)!;
  const other = rows.find(x => x.memory_id === pr31)!;
  const exactOther = rows.find(x => x.memory_id === pr31exact)!;
  close(nine.activation, expected(nine, null, false), "the named PR: no penalty");
  close(other.activation, expected(other, null, true), "another PR: x0.8");
  // "release notes" is a cue of a memory whose summary names PR 31, but cues
  // carry the identifiers, and this cue names none, so it is not marked down.
  assert.equal(exactOther.exact, true);
  close(exactOther.activation, expected(exactOther, 2 / words(message), false), "exact cue, no identifier");
});

test("an exact cue on a memory carrying another identifier is still marked down x0.8, after the half-strength bonus", async () => {
  const u = await signUp();
  const [wrong] = await remember(u, [
    { summary: "PR 31 deploy checklist", cue: "deploy checklist", sim: 0.45 },
    // The account must know the named identifier for a conflict to count.
    { summary: "PR 9 notes", cue: "pr 9 notes on rollout", sim: 0.1 },
    ...filler(),
  ]);
  // A second cue gives the memory the identifier pr:31.
  const { error } = await admin().from("memory_cues").insert({
    memory_id: wrong, owner_id: u.id, kind: "semantic", cue_text: "pr 31 deploy", cue_norm: normalizeText("pr 31 deploy"), embedding: near(0.3),
  });
  assert.equal(error, null);
  const message = "is the deploy checklist done for pr 9";
  const w = (await match(u, message)).find(x => x.memory_id === wrong)!;
  assert.equal(w.exact, true);
  close(w.activation, expected(w, 2 / words(message), true), "half-strength exact part, then x0.8");
});
