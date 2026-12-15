import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { idsIn, mcp, personalToken, signUp, startServer, type Harness, type User } from "./harness.js";
import { normalizeText } from "../../src/text.js";

// Word weighting is tested straight against the matcher, with hand-made
// vectors, so each case controls exactly how close in meaning every cue is.

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const DIM = 384;
let axis = 1; // every cue gets its own direction, so cues only share the query axis
/** A unit vector whose similarity to the query (axis 0) is `s`. */
function near(s: number): string {
  const v = new Array(DIM).fill(0);
  v[0] = s;
  v[axis++ % (DIM - 1) + 1] = Math.sqrt(1 - s * s);
  return `[${v.map(x => x.toFixed(6)).join(",")}]`;
}
const QUERY = `[1${",0".repeat(DIM - 1)}]`;
const admin = () => createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false } });

async function remember(u: User, items: { summary: string; cue: string; sim: number }[]): Promise<string[]> {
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

async function match(u: User, message: string | null, text = message ?? "", limit = 15) {
  const { data, error } = await admin().rpc("brain_match_cues", {
    p_owner: u.id, p_embedding: QUERY, p_message_norm: normalizeText(text), p_threshold: 0.4, p_limit: limit,
    ...(message === null ? {} : { p_message: message }),
  });
  assert.equal(error, null, error?.message);
  return (data ?? []) as { memory_id: string; activation: number; lexical: number }[];
}

/** Twenty everyday memories, far in meaning, so the words below are rare in the account. */
function filler(n = 20) {
  return Array.from({ length: n }, (_, i) => ({ summary: `Weekly notes ${i}`, cue: `weekly notes about errands batch ${i}`, sim: 0.1 }));
}

test("a message naming PR 9 ranks the PR 9 memory above a closer-sounding PR 31 one", async () => {
  const u = await signUp();
  const [pr9, pr31] = await remember(u, [
    { summary: "Third review of PR 9 found two blockers", cue: "pr 9 third review blockers", sim: 0.55 },
    { summary: "Review comments on PR 31 were addressed", cue: "pr 31 review comments addressed", sim: 0.6 },
    ...filler(),
  ]);
  const message = "What was still holding up PR 9 after the third review?";

  const meaningOnly = await match(u, null, message);
  assert.equal(meaningOnly[0].memory_id, pr31, "on meaning alone the PR 31 memory is closer");

  const rows = await match(u, message);
  assert.equal(rows[0].memory_id, pr9, "the memory with the named PR comes first");
  assert.ok(rows[0].lexical > 0, "shared rare words count");
  const other = rows.find(r => r.memory_id === pr31)!;
  assert.ok(other.activation < 0.6, "a memory about another PR is marked down");
});

test("another account's words never change my ranking", async () => {
  const me = await signUp();
  const them = await signUp();
  await remember(me, [
    { summary: "Third review of PR 9 found two blockers", cue: "pr 9 third review blockers", sim: 0.55 },
    { summary: "Review comments on PR 31 were addressed", cue: "pr 31 review comments addressed", sim: 0.6 },
    { summary: "Phase 5 testing with real clients", cue: "phase 5 testing with real clients", sim: 0.5 },
    ...filler(),
  ]);
  const message = "What was still holding up PR 9 after the third review in phase 5?";
  const before = await match(me, message);

  // The other account says "pr 9" and "third review" everywhere, so pooled
  // statistics would make those words common and worthless.
  await remember(them, Array.from({ length: 200 }, (_, i) => ({
    summary: `PR 9 third review round ${i}`, cue: `pr 9 third review blockers phase 5 round ${i}`, sim: 0.7,
  })));
  const after = await match(me, message);
  assert.deepEqual(after, before, "same memories, same order, same scores");

  const theirs = await match(them, message);
  const mine = new Set(before.map(r => r.memory_id));
  assert.ok(theirs.length > 0 && theirs.every(r => !mine.has(r.memory_id)), "each account sees only its own memories");
});

test("shared words alone never wake a memory: an unrelated message still wakes nothing", async () => {
  const u = await signUp();
  await remember(u, [
    { summary: "Third review of PR 9 found two blockers", cue: "pr 9 third review blockers", sim: 0.2 },
    ...filler(),
  ]);
  const rows = await match(u, "Remind me what PR 9 was about");
  assert.deepEqual(rows, [], "words only re-rank what meaning or an exact cue already woke");
});

test("with no distinctive words, ranking is meaning alone", async () => {
  const u = await signUp();
  await remember(u, [
    { summary: "Planning the spring garden", cue: "spring garden planting plan", sim: 0.7 },
    { summary: "Buying seeds for the garden", cue: "garden seeds shopping list", sim: 0.6 },
    { summary: "Garden shed repair", cue: "garden shed roof repair", sim: 0.5 },
    ...filler(),
  ]);
  const scores = (rows: { memory_id: string; activation: number }[]) => rows.map(r => [r.memory_id, r.activation]);
  // Words that appear nowhere in the account, and words that appear in most
  // of it ("weekly notes"), add nothing.
  for (const message of ["How is everything going today?", "weekly notes please"]) {
    assert.deepEqual(scores(await match(u, message)), scores(await match(u, null, message)), message);
  }
});

test("archived memories don't count toward how rare a word is", async () => {
  const u = await signUp();
  const [target] = await remember(u, [
    { summary: "Bucket retention for the backups", cue: "backups bucket retention rule", sim: 0.5 },
    ...filler(),
  ]);
  const message = "What was the backups bucket retention rule?";
  const live = (await match(u, message)).find(r => r.memory_id === target)!;

  // Ten archived memories that all say "bucket retention".
  const archived = await remember(u, Array.from({ length: 10 }, (_, i) => ({
    summary: `Old bucket note ${i}`, cue: `backups bucket retention rule draft ${i}`, sim: 0.1,
  })));
  const { error } = await admin().from("memories").update({ status: "archived", archived_at: new Date().toISOString() }).in("id", archived);
  assert.equal(error, null);
  const again = (await match(u, message)).find(r => r.memory_id === target)!;
  assert.equal(again.activation, live.activation);
});

test("through the sweep, the memory about the PR the message names comes first", async () => {
  const u = await signUp();
  const { token } = await personalToken(h, u);
  const c = await mcp(h, token);
  const w = await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Review comments on PR 31 were addressed and pushed", cues: ["pr 31 review comments addressed"] },
    { summary: "Review comments on PR 9 were addressed and pushed", cues: ["pr 9 review comments addressed"] },
  ] });
  assert.equal(w.isError, false, w.text);
  const [pr31, pr9] = idsIn(w.text);
  const swept = await c.call("brain_sweep", { message: "were the review comments on pr 9 addressed" });
  assert.ok(swept.text.includes(pr9), swept.text);
  if (swept.text.includes(pr31)) assert.ok(swept.text.indexOf(pr9) < swept.text.indexOf(pr31), swept.text);
  await c.close();
});

// ---- Checks asked for before PR 26 lands (council and Grok reviews) ----

async function terms(text: string): Promise<string[]> {
  const { data, error } = await admin().rpc("brain_lex_terms", { p_text: text });
  assert.equal(error, null, error?.message);
  return data as string[];
}

test("every way of writing a PR number names the same identifier", async () => {
  for (const text of ["PR 26", "pr26", "PR-26", "PR #26", "pr #26 review"]) {
    assert.ok((await terms(text)).includes("pr:26"), text);
  }
  assert.ok(!(await terms("#26")).includes("pr:26"), "a bare number names no kind");
});

test("an identifier of another kind with the same number is not the one named", async () => {
  const u = await signUp();
  const [pr9, phase9] = await remember(u, [
    { summary: "PR 9 review found blockers", cue: "pr 9 review blockers", sim: 0.5 },
    { summary: "Phase 9 review found blockers", cue: "phase 9 review blockers", sim: 0.52 },
    ...filler(),
  ]);
  const rows = await match(u, "what blocked pr 9 in review");
  assert.equal(rows[0].memory_id, pr9, "pr:9 is not phase:9");
  const p = rows.find(r => r.memory_id === phase9)!;
  assert.ok(p.activation >= 0.52, "a phase memory has no PR identifiers, so it is not marked down");
});

test("a memory that names both the old and the new identifier is not marked down", async () => {
  const u = await signUp();
  const [both, other] = await remember(u, [
    { summary: "PR 26 replaces PR 9 for word weighting", cue: "pr 26 replaces pr 9 word weighting", sim: 0.5 },
    { summary: "PR 31 word weighting tweak", cue: "pr 31 word weighting tweak", sim: 0.52 },
    ...filler(),
  ]);
  const rows = await match(u, "is pr 9 still the word weighting one");
  assert.equal(rows[0].memory_id, both);
  assert.ok(rows[0].activation > 0.5, "it carries the named PR, so no penalty");
  assert.ok(rows.find(r => r.memory_id === other)!.activation < 0.52 + 0.48 * 0.5, "the PR 31 memory is marked down");
});

test("a message stating a new value still finds the memory with the old one, to replace it", async () => {
  const u = await signUp();
  const [old] = await remember(u, [
    { summary: "The sweep limit is 5", cue: "sweep limit 5 results", sim: 0.5 },
    { summary: "PR 31 word weighting tweak", cue: "pr 31 word weighting tweak", sim: 0.52 },
    ...filler(),
  ]);
  const rows = await match(u, "the sweep limit is now 8", undefined, 5);
  assert.equal(rows[0].memory_id, old);
});

test("busy topic: one incidental rare word never pushes the topic memory out of the sweep's slots", async () => {
  const u = await signUp();
  const [topic] = await remember(u, [
    { summary: "Garden plan", cue: "garden plan beds", sim: 0.56 },
    // "garden plan" is in more than 10% of memories, so it is common here
    ...Array.from({ length: 6 }, (_, i) => ({ summary: `Garden note ${i}`, cue: `garden plan note ${i}`, sim: 0.5 + i * 0.005 })),
    // each of these carries one rare word a message might mention in passing
    ...Array.from({ length: 20 }, (_, i) => ({ summary: `Far thing ${i}`, cue: `far topic with salt${String.fromCharCode(97 + i)}word inside`, sim: 0.45 })),
    ...filler(30),
  ]);
  for (let i = 0; i < 20; i++) {
    const rows = await match(u, `how is the garden plan going, salt${String.fromCharCode(97 + i)}word came up`, undefined, 5);
    assert.ok(rows.some(r => r.memory_id === topic), `salt ${i}: the garden plan keeps a slot`);
    assert.ok(rows.filter(r => r.lexical > 0).length <= 1, `salt ${i}: only the memory with that word is lifted`);
  }
});

test("word count: the same shared identifier scores the same in a short and a long message", async () => {
  const u = await signUp();
  const [target] = await remember(u, [
    { summary: "Backups bucket retention", cue: "backups bucket retention rule", sim: 0.5 },
    ...filler(),
  ]);
  const short = (await match(u, "bucket retention rule?")).find(r => r.memory_id === target)!;
  const long = (await match(u, "so I was reading through everything from this week and thinking about the plan, the costs, "
    + "the people involved and what is still open, and one thing I want to be sure of before tomorrow is the bucket retention rule, "
    + "because the rest of the list depends on it and I keep forgetting where we left it")).find(r => r.memory_id === target)!;
  assert.ok(short.lexical > 0);
  assert.equal(long.lexical, short.lexical, "the word score doesn't shrink as the message grows");
});

test("long message: many rare words in a paste don't push out the memory it is about", async () => {
  const u = await signUp();
  const [target] = await remember(u, [
    { summary: "Garden plan", cue: "garden plan beds", sim: 0.56 },
    ...Array.from({ length: 30 }, (_, i) => ({ summary: `Far thing ${i}`, cue: `far topic tok${i}zz inside`, sim: 0.42 })),
    ...filler(30),
  ]);
  const paste = "garden plan update: " + Array.from({ length: 30 }, (_, i) => `tok${i}zz`).join(" ");
  const rows = await match(u, paste, undefined, 5);
  assert.equal(rows[0].memory_id, target);
});

test("a word that stops being rare stops counting", async () => {
  const u = await signUp();
  const [target] = await remember(u, [
    { summary: "Quokka feeding schedule", cue: "quokka feeding schedule", sim: 0.5 },
    ...filler(),
  ]);
  const message = "quokka?";
  assert.ok((await match(u, message)).find(r => r.memory_id === target)!.lexical > 0);
  // The word turns up in many new memories: it is now in more than 10% of them.
  await remember(u, Array.from({ length: 6 }, (_, i) => ({ summary: `Quokka photo ${i}`, cue: `quokka photo ${i}`, sim: 0.1 })));
  const after = (await match(u, message)).find(r => r.memory_id === target)!;
  assert.equal(after.lexical, 0);
  assert.equal(after.activation, (await match(u, null, message)).find(r => r.memory_id === target)!.activation);
});

test("replay: every change in the top 5 is explained by a shared rare word or a named identifier", async () => {
  const u = await signUp();
  const topics = ["pump", "invoice", "garden", "router", "dentist", "trip"];
  const items = [];
  for (let i = 0; i < 48; i++) {
    const t = topics[i % topics.length];
    items.push({ summary: `${t} memory ${i}`, cue: `${t} notes${i % 5 === 0 ? ` pr ${i}` : ""}${i % 7 === 0 ? ` kw${i}x` : ""}`, sim: 0.4 + ((i * 37) % 25) / 100 });
  }
  const ids = await remember(u, items);
  const messages = [...topics.map(t => `what's new with the ${t}`), "status of pr 10", "pr 25 again", "kw14x and kw21x", "anything on kw35x for the trip"];
  let changed = 0;
  for (const m of messages) {
    const offRows = await match(u, null, m, 15);
    const onRows = await match(u, m, m, 15);
    const off = offRows.slice(0, 5).map(r => r.memory_id);
    const on = onRows.slice(0, 5).map(r => r.memory_id);
    const act = (rows: typeof onRows, id: string) => rows.find(r => r.memory_id === id)?.activation ?? 0;
    // A memory left the top 5 because it carries another identifier of the named kind.
    const markedDown = off.filter(x => !on.includes(x)).some(x => act(onRows, x) < act(offRows, x));
    for (const id of on.filter(x => !off.includes(x))) {
      changed++;
      assert.ok(onRows.find(r => r.memory_id === id)!.lexical > 0 || markedDown,
        `${m}: ${items[ids.indexOf(id)].summary} entered with no shared word and nothing marked down`);
    }
  }
  assert.ok(changed > 0, "the replay exercises some changes");
});

test("the word index follows write, forget, archive and consolidate", async () => {
  const u = await signUp();
  const c = await mcp(h, (await personalToken(h, u)).token);
  const words = (i: number) => Array.from({ length: 3 }, (_, k) => String.fromCharCode(97 + ((i * 7 + k * 3) % 26)) + String.fromCharCode(97 + ((i * 3 + k * 11) % 26)) + "lo").join(" ");
  const fill = await c.call("brain_write", { actor: "Claude", memories: Array.from({ length: 25 }, (_, i) => ({
    summary: `Synthetic filler ${i} about ${words(i)}`, cues: [`filler ${words(i)} ${i}`, `misc ${i}`],
  })) });
  assert.equal(fill.isError, false, fill.text);
  const fill2 = await c.call("brain_write", { actor: "Claude", memories: Array.from({ length: 10 }, (_, i) => ({
    summary: `Synthetic extra ${i} about ${words(i + 40)}`, cues: [`extra ${words(i + 40)} ${i}`, `other ${i}`],
  })) });
  assert.equal(fill2.isError, false, fill2.text);
  const [target] = idsIn((await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: the zorblax pump runs on Mondays", cues: ["zorblax pump monday", "pump schedule"] },
  ] })).text);

  const db = admin();
  const lexical = async () => {
    const { data, error } = await db.rpc("brain_match_cues", {
      // The target wakes on an exact cue; only the word "zorblax" is weighed.
      p_owner: u.id, p_embedding: null, p_message_norm: "zorblax pump monday", p_threshold: 0.4, p_limit: 50, p_message: "zorblax",
    });
    assert.equal(error, null, error?.message);
    return Number((data as any[]).find(r => r.memory_id === target)!.lexical);
  };
  const expected = async (df: number) => {
    const { count } = await db.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id).eq("status", "active");
    const n = count!;
    const s = Math.log((n - df + 0.5) / (df + 0.5) + 1);
    return s / (s + 5);
  };
  const close = async (df: number, why: string) => {
    const got = await lexical();
    assert.ok(Math.abs(got - await expected(df)) < 1e-9, `${why}: lexical ${got}, expected for ${df} memories with the word`);
  };
  await close(1, "after write");

  const [second] = idsIn((await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: the zorblax filter was swapped", cues: ["zorblax filter swap", "filter change"] },
  ] })).text);
  await close(2, "a second memory with the word");
  assert.equal((await c.call("brain_forget", { id: second })).isError, false);
  await close(1, "after forget");

  const [third] = idsIn((await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: zorblax spare parts are in the garage", cues: ["zorblax spare parts", "garage shelf"] },
  ] })).text);
  await close(2, "a third memory with the word");
  const arch = await c.call("brain_memory_archive", { id: third, reason: "RETIRED" });
  assert.equal(arch.isError, false, arch.text);
  await close(1, "after archive");

  const pair = idsIn((await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Synthetic: the zorblax manual is in the blue binder", cues: ["zorblax manual binder", "blue binder"] },
    { summary: "Synthetic: the zorblax warranty card is with the receipts", cues: ["zorblax warranty card", "receipts folder"] },
  ] })).text);
  assert.equal(pair.length, 2, "two separate memories to merge");
  await close(3, "two more memories with the word");
  const cycle = /sleep cycle ([0-9a-f-]{36})/.exec((await c.call("brain_sleep")).text)![1];
  const done = await c.call("brain_consolidate_commit", { cycle_id: cycle, merges: [
    { ids: pair, summary: "Synthetic: zorblax papers are in the blue binder", cues: ["zorblax papers", "binder papers"] },
  ] });
  assert.equal(done.isError, false, done.text);
  await close(2, "after consolidating the two into one");
  await c.close();
});
