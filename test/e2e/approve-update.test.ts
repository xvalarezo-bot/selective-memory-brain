// Approving an update keeps the update, and approving a correction takes what it
// corrects out of Review too, in whatever order the owner decides. Saved as an
// app does it (MCP) and decided as the Review page does it (the versions it was
// given), on the real database. Every account and memory is made up.
//
// BODIES and STORIES are the tables: each row says exactly what must be left.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { admin, idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

type App = Awaited<ReturnType<typeof mcp>>;
interface Account { u: User; app: App; other: App }
/** An account with Review on, said here and not left to what a new account starts with. */
async function account(): Promise<Account> {
  const u = await signUp();
  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } })).status, 200);
  return { u, app: await mcp(h, (await personalToken(h, u, "write", "Synthetic one")).token), other: await mcp(h, (await personalToken(h, u, "write", "Synthetic two")).token) };
}
const close = async (a: Account) => { await a.app.close(); await a.other.close(); };
/** Saved by an app: it waits. Returns its id. */
async function says(a: Account, summary: string, over: Record<string, unknown> = {}): Promise<string> {
  const r = await a.app.call("brain_write", { memories: [{ summary, cues: [`cue for ${summary}`], ...over }] });
  assert.match(r.text, /^staged for review/, r.text);
  return idsIn(r.text)[0];
}
const row = async (id: string) => (await admin().from("memories").select("*, memory_cues(cue_text, auto, embedding)").eq("id", id).maybeSingle()).data as any;
const live = async (u: User) => ((await admin().from("memories").select("summary, body").eq("owner_id", u.id).eq("status", "active").order("summary")).data ?? []) as { summary: string; body: string | null }[];

/** What Review has on screen: the memories that wait, and what deciding each one also touches. */
async function page(u: User) {
  const [list, more] = await Promise.all([web(h, u, "/memories?status=staged&limit=200"), web(h, u, "/memories/review-duplicates")]);
  return { waiting: list.body.memories as any[], ...more.body as { duplicates: any[]; updates?: any[]; individual: string[]; touches: Record<string, any[]>; replaces: Record<string, number> } };
}
type Page = Awaited<ReturnType<typeof page>>;
/** The button Review shows for it, pressed on that page. */
function approve(u: User, p: Page, id: string) {
  const m = p.waiting.find(w => w.id === id), replace = p.duplicates.some(d => d.staged_id === id);
  return web(h, u, `/memories/${id}/approve`, { body: { replace, seen: [{ id, version: m?.version ?? 1, status: "staged" }, ...(p.touches[id] ?? [])] } });
}
const reject = (u: User, p: Page, id: string) => {
  const m = p.waiting.find(w => w.id === id);
  return web(h, u, `/memories/${id}/reject`, { body: { seen: { id, version: m?.version ?? 1, status: "staged" } } });
};

// ---------------------------------------------------------------- the details an approval leaves
const JAN5 = "Tuesday Jan 5 at 3 PM", JAN11 = "MOVED: Monday Jan 11 at 4 PM";
const BODIES: [name: string, had: string | null, update: string | null, left: string | null][] = [
  ["new details take the place of the old ones", JAN5, JAN11, JAN11],
  ["details for a memory that had none", null, JAN11, JAN11],
  ["the same details again", JAN5, JAN5, JAN5],
  ["no details: the old ones stay", JAN5, null, JAN5],
  ["empty details: the old ones stay", JAN5, "", JAN5],
  ["spaces: the old ones stay", JAN5, "   ", JAN5],
  ["line breaks and tabs: the old ones stay", JAN5, "\n\t \r\n", JAN5],
  ["none on either side", null, null, null],
  ["one character is a detail", JAN5, "?", "?"],
];
test("approving an update leaves these details, whether an app saved it or it is already in the database so", async () => {
  const a = await account();
  const wrong: string[] = [];
  for (const [how, plant] of [["saved", false], ["planted", true]] as const) for (const [name, had, update, left] of BODIES) {
    const summary = `Synthetic dentist visit, ${how}, ${name}`;
    const first = await says(a, summary, { body: had ?? undefined, salience: 0.7, cues: ["synthetic dentist"] });
    assert.equal((await approve(a.u, await page(a.u), first)).status, 200);
    const was = await row(first);
    const next = await says(a, summary, { body: update ?? undefined, salience: 0.2, cues: ["synthetic moved visit"] });
    // What the server would tidy away as it is saved, put in the table as it is.
    if (plant) assert.ifError((await admin().from("memories").update({ body: update }).eq("id", next)).error);
    const done = await approve(a.u, await page(a.u), next), now = await row(first);
    const got = { status: done.status, id: done.body.id, said: done.body.body, body: now.body, gone: await row(next) };
    const want = { status: 200, id: first, said: left, body: left, gone: null };
    if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${how}, ${name}: ${JSON.stringify(got)}`);
    // All else is as it was: its words, its kind and its importance, with the evidence and the cues of both.
    assert.deepEqual([now.summary, now.type, now.salience, now.owner_approved, now.status, now.origin_body, now.evidence_count],
      [was.summary, was.type, was.salience, true, "active", had, 2], name);
    assert.deepEqual(now.memory_cues.filter((c: any) => !c.auto).map((c: any) => c.cue_text).sort(), ["synthetic dentist", "synthetic moved visit"], name);
    assert.equal(now.memory_cues.filter((c: any) => c.auto && c.embedding).length, 1, "the summary's own cue, once, with its vector");
    // Its version counts the new details, and the cue that came with them.
    assert.equal(now.version - was.version, (left === had ? 0 : 1) + 1, name);
  }
  assert.deepEqual(wrong, []);
  await close(a);
});

test("the new details are what every app reads, what export holds and what import brings back", async () => {
  const a = await account(), b = await signUp();
  const first = await says(a, "Synthetic: dentist appointment with Dr. Vega", { body: JAN5, cues: ["synthetic dentist"] });
  await approve(a.u, await page(a.u), first);
  // The same summary in other letters is the same memory: its own spelling stays.
  const next = await says(a, "synthetic: DENTIST appointment with Dr. Vega", { body: JAN11, cues: ["synthetic dentist"] });
  assert.equal((await approve(a.u, await page(a.u), next)).status, 200);
  const read = (await a.other.call("brain_recall", { id: first })).text, deep = (await a.other.call("brain_recall_deep", { id: first })).text;
  assert.match(read, /Dr\. Vega/); assert.ok(read.includes(JAN11)); assert.ok(!read.includes(JAN5));
  assert.ok(deep.indexOf(JAN11) >= 0 && deep.indexOf(JAN11) < deep.indexOf("first version"), "the new details are the memory");
  assert.ok(deep.indexOf(JAN5) > deep.indexOf("first version"), "the first ones are still there as its first version");
  const file = (await web(h, a.u, "/export")).body;
  assert.deepEqual(file.memories.map((m: any) => [m.summary, m.body, m.status]), [["Synthetic: dentist appointment with Dr. Vega", JAN11, "active"]]);
  assert.equal((await web(h, b, "/import", { body: { memories: file.memories } })).status, 200);
  assert.deepEqual(await live(b), [{ summary: "Synthetic: dentist appointment with Dr. Vega", body: JAN11 }]);
  await close(a);
});

// ---------------------------------------------------------------- corrections, in every order
/** `save` makes the memories and returns the ids that wait, by a letter; whatever is done with them, `end` is what is active. */
interface Story { save: (a: Account) => Promise<Record<string, string>>; orders: Record<string, { active: string[]; refused?: string[] }> }
const own = async (a: Account, summary: string, body: string) => (await web(h, a.u, "/memories", { body: { summary, body, cues: [`cue for ${summary}`] } })).body.id as string;
const STORIES: Record<string, Story> = {
  "a correction of one that waits": {
    save: async a => { const A = await says(a, "Synthetic gym costs $40"); return { A, B: await says(a, "Synthetic gym costs $55", { supersedes: [A] }) }; },
    orders: { "A B": { active: ["$55"] }, "B A": { active: ["$55"], refused: ["A"] }, "B": { active: ["$55"] }, "A": { active: ["$40"] }, "-A B": { active: ["$55"] }, "-B A": { active: ["$40"] }, "B -A": { active: ["$55"], refused: ["A"] } },
  },
  "a chain of three": {
    save: async a => { const A = await says(a, "Synthetic gym costs $40"), B = await says(a, "Synthetic gym costs $55", { supersedes: [A] }); return { A, B, C: await says(a, "Synthetic gym costs $60", { supersedes: [B] }) }; },
    orders: {
      "A B C": { active: ["$60"] }, "A C B": { active: ["$60"], refused: ["B"] }, "B A C": { active: ["$60"], refused: ["A"] }, "B C A": { active: ["$60"], refused: ["A"] },
      "C A B": { active: ["$60"], refused: ["A", "B"] }, "C B A": { active: ["$60"], refused: ["B", "A"] }, "C": { active: ["$60"] }, "A C": { active: ["$60"] }, "A -B C": { active: ["$60"] }, "-B C A": { active: ["$60"], refused: ["A"] }, "-C B": { active: ["$55"] },
    },
  },
  "a correction of one that corrects a live one": {
    save: async a => { const L = await own(a, "Synthetic gym costs $30", "old"), A = await says(a, "Synthetic gym costs $40", { supersedes: [L] }); return { A, B: await says(a, "Synthetic gym costs $55", { supersedes: [A] }) }; },
    orders: { "A B": { active: ["$55"] }, "B A": { active: ["$55"], refused: ["A"] }, "B": { active: ["$55"] }, "-A B": { active: ["$55"] }, "-B A": { active: ["$40"] } },
  },
  "a correction of an update to a live one": {
    save: async a => { await own(a, "Synthetic gym costs $40", "since May"); const A = await says(a, "Synthetic gym costs $40", { body: "since June" }); return { A, B: await says(a, "Synthetic gym costs $55", { supersedes: [A] }) }; },
    orders: { "A B": { active: ["$55"] }, "B A": { active: ["$55"], refused: ["A"] }, "B": { active: ["$55"] }, "A": { active: ["$40"] }, "-B A": { active: ["$40"] } },
  },
  "the owner writes the old one by hand after the correction: their own word stays, beside it": {
    save: async a => { const A = await says(a, "Synthetic gym costs $40"), B = await says(a, "Synthetic gym costs $55", { supersedes: [A] }); await own(a, "Synthetic gym costs $40", "I know"); return { A, B }; },
    orders: { "A B": { active: ["$40", "$55"] }, "B A": { active: ["$40", "$55"], refused: ["A"] } },
  },
  "a correction of one in the archive, whose summary a live one has now: the live one isn't what it corrects": {
    save: async a => {
      const old = await own(a, "Synthetic gym costs $40", "old");
      assert.equal((await web(h, a.u, `/memories/${old}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
      await own(a, "Synthetic gym costs $40", "I know");
      return { B: await says(a, "Synthetic gym costs $55", { supersedes: [old] }) };
    },
    orders: { "B": { active: ["$40", "$55"] } },
  },
  "going back to the first": {
    save: async a => { const A = await says(a, "Synthetic gym costs $40"), B = await says(a, "Synthetic gym costs $55", { supersedes: [A] }); assert.equal(await says(a, "Synthetic gym costs $40", { supersedes: [B] }), A); return { A, B }; },
    orders: { "A B": { active: ["$40"], refused: ["B"] }, "B A": { active: ["$40"] }, "A": { active: ["$40"] } },
  },
  // Codex on c8f7336, medium 1: saved $20, $30 for $20, $40 for $30, then $20 again for $40. The last word is $20.
  "going back to the first after two corrections": {
    save: async a => {
      const A = await says(a, "Synthetic gym costs $20"), B = await says(a, "Synthetic gym costs $30", { supersedes: [A] }), C = await says(a, "Synthetic gym costs $40", { supersedes: [B] });
      assert.equal(await says(a, "Synthetic gym costs $20", { supersedes: [C] }), A);
      return { A, B, C };
    },
    orders: {
      "A B C": { active: ["$20"], refused: ["B", "C"] }, "A C B": { active: ["$20"], refused: ["C", "B"] }, "B A C": { active: ["$20"], refused: ["C"] },
      "B C A": { active: ["$20"] }, "C A B": { active: ["$20"], refused: ["B"] }, "C B A": { active: ["$20"], refused: ["B"] },
      "-A B C": { active: ["$40"] }, "-A C B": { active: ["$40"], refused: ["B"] }, "-C A B": { active: ["$20"], refused: ["B"] }, "-C B A": { active: ["$20"] }, "-B C A": { active: ["$20"] },
    },
  },
  // Codex on c8f7336, medium 2: a live $10, $20 waits, $30 for $20, then $20 again, now for the $10.
  "what a waiting one replaces is said after its correction": {
    save: async a => {
      const L = await own(a, "Synthetic gym costs $10", "live"), A = await says(a, "Synthetic gym costs $20"), B = await says(a, "Synthetic gym costs $30", { supersedes: [A] });
      assert.equal(await says(a, "Synthetic gym costs $20", { supersedes: [L] }), A);
      return { A, B };
    },
    orders: { "A B": { active: ["$30"] }, "B A": { active: ["$30"], refused: ["A"] }, "B": { active: ["$30"] }, "A": { active: ["$20"] }, "-A B": { active: ["$30"] }, "-B A": { active: ["$20"] } },
  },
  "a correction of a merge that waits": {
    save: async a => {
      const one = await own(a, "Synthetic gym costs $40", "one"), two = await own(a, "Synthetic gym is forty dollars", "two"), A = await says(a, "Synthetic gym costs $40 a month", { supersedes: [one, two] });
      assert.ifError((await admin().from("memories").update({ staged_reason: "MERGED" }).eq("id", A)).error);
      return { A, B: await says(a, "Synthetic gym costs $55", { supersedes: [A] }) };
    },
    orders: { "A B": { active: ["$55"] }, "B A": { active: ["$55"], refused: ["A"] }, "B": { active: ["$55"] } },
  },
};
test("a correction ends the same in every order it is approved", async () => {
  const wrong: string[] = [];
  let ran = 0;
  await Promise.all(Object.entries(STORIES).map(async ([name, story]) => {
    for (const [order, want] of Object.entries(story.orders)) {
      const a = await account(), ids = await story.save(a), refused: string[] = [];
      for (const step of order.split(" ")) {
        const letter = step.replace("-", ""), p = await page(a.u);
        const r = await (step.startsWith("-") ? reject : approve)(a.u, p, ids[letter]);
        if (r.status >= 300) { assert.equal(r.status, 404, `${name}, ${order}: ${JSON.stringify(r.body)}`); assert.ok(!p.waiting.some(w => w.id === ids[letter]), "and Review doesn't show it any more"); refused.push(letter); }
      }
      const got = { active: (await live(a.u)).map(m => /\$\d+/.exec(m.summary)?.[0] ?? m.summary), refused };
      if (JSON.stringify(got) !== JSON.stringify({ active: want.active, refused: want.refused ?? [] })) wrong.push(`${name}, ${order}: ${JSON.stringify(got)}`);
      ran++;
      await close(a);
    }
  }));
  assert.deepEqual(wrong.sort(), []);
  assert.equal(ran, 54);
});

test("what a correction took out of Review is in the archive, linked to it, and restoring it makes it an ordinary memory", async () => {
  const a = await account(), text = "Synthetic details nobody approved";
  const L = await own(a, "Synthetic gym costs $30", "old"), A = await says(a, "Synthetic gym costs $40", { body: text, supersedes: [L] }), B = await says(a, "Synthetic gym costs $55", { supersedes: [A] });
  assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
  const old = await row(A);
  assert.deepEqual([old.status, old.archive_reason, old.superseded_by, old.owner_approved, !!old.archived_at, old.staged_supersedes, old.body], ["archived", "SUPERSEDED", B, false, true, [], text]);
  // The owner never approved a word of it, so no app reads one, as while it waited.
  const reads = async () => Promise.all([["brain_recall", { id: A }], ["brain_recall_deep", { id: A }], ["brain_link_list", { id: A }], ["brain_recall_deep", { id: B }], ["brain_recall", { query: "gym costs $40" }], ["brain_wake", {}]]
    .map(async ([tool, args]) => (await a.other.call(tool as string, args as Record<string, unknown>)).text));
  for (const said of await reads()) assert.doesNotMatch(said, /\$40|nobody approved/);
  assert.deepEqual((await reads()).slice(0, 3).map(t => /no memory with that id/.test(t)), [true, true, true]);
  // The owner sees all of it.
  assert.ok(((await web(h, a.u, "/memories?status=archived")).body.memories as any[]).some(m => m.id === A && m.body === text));
  assert.deepEqual((await web(h, a.u, `/memories/${B}/deep`)).body.replaces.map((r: any) => r.id), [L, A]);
  assert.equal((await web(h, a.u, `/memories/${A}`, { method: "PATCH", body: { status: "active" } })).status, 200);
  const back = await row(A);
  assert.deepEqual([back.status, back.staged_reason, back.staged_supersedes, back.superseded_by], ["active", null, [], null]);
  assert.match((await a.other.call("brain_recall", { id: A })).text, /nobody approved/);
  assert.equal((await web(h, a.u, `/memories/${A}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
  assert.match((await a.other.call("brain_recall", { id: A })).text, /nobody approved/, "archived again, it is read by its id like any other");
  // Export has them all, and importing brings back only what was active.
  const file = (await web(h, a.u, "/export")).body, b = await signUp();
  assert.deepEqual(file.memories.map((m: any) => [m.id, m.status]).sort(), [[A, "archived"], [B, "active"], [L, "archived"]].sort());
  assert.equal((await web(h, b, "/import", { body: { memories: file.memories } })).status, 200);
  assert.deepEqual((await live(b)).map(m => m.summary), ["Synthetic gym costs $55"]);
  await close(a);
});

test("one restored after its correction was approved is still replaced by the next correction, saved again or not", async () => {
  for (const again of [false, true]) {
    const a = await account(), A = await says(a, "Synthetic gym costs $20"), B = await says(a, "Synthetic gym costs $30", { supersedes: [A] }), C = await says(a, "Synthetic gym costs $40", { supersedes: [B] });
    const other = await says(a, "Synthetic gym is forty dollars");
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.equal((await web(h, a.u, `/memories/${A}`, { method: "PATCH", body: { status: "active" } })).status, 200);
    if (again) assert.equal(await says(a, "Synthetic gym costs $40", { supersedes: [other] }), C);
    const p = await page(a.u);
    assert.deepEqual(p.touches[C].map(t => [t.id, t.status]).sort(), [[A, "active"], [B, "active"], ...(again ? [[other, "staged"]] : [])].sort(), "Review says so before it is approved");
    assert.equal((await approve(a.u, p, C)).status, 200);
    assert.deepEqual((await live(a.u)).map(m => m.summary), ["Synthetic gym costs $40"]);
    await close(a);
  }
});

// ---------------------------------------------------------------- Codex on c8da78f
test("a long line, decided from the middle, then one restored and one saved again: the last correction still replaces all of it", async () => {
  // Medium 1: with E approved first and F saved again, $10 stayed beside $60.
  for (const first of [["A", "B", "C", "D", "E"], ["E"], ["C", "E"], ["-C", "E"], ["-E", "D"]]) for (const again of [true, false]) {
    const a = await account(), ids: Record<string, string> = {}, line = ["A", "B", "C", "D", "E", "F"], name = `${first.join(" ")}${again ? ", saved again" : ""}`;
    for (const [i, l] of line.entries()) ids[l] = await says(a, `Synthetic gym costs $${i + 1}0`, { supersedes: i ? [ids[line[i - 1]]] : [] });
    const G = await says(a, "Synthetic gym costs $70");
    for (const step of first) assert.ok((await (step.startsWith("-") ? reject : approve)(a.u, await page(a.u), ids[step.replace("-", "")])).status < 300, name);
    assert.equal((await web(h, a.u, `/memories/${ids.A}`, { method: "PATCH", body: { status: "active" } })).status, 200, name);
    if (again) assert.equal(await says(a, "Synthetic gym costs $60", { supersedes: [G] }), ids.F);
    const p = await page(a.u);
    assert.ok(p.touches[ids.F].some(t => t.id === ids.A && t.status === "active"), `${name}: Review says it takes the restored one`);
    assert.equal((await approve(a.u, p, ids.F)).status, 200, name);
    assert.deepEqual((await live(a.u)).map(m => m.summary), ["Synthetic gym costs $60"], name);
    assert.deepEqual((await page(a.u)).waiting.map(w => w.summary), again ? [] : ["Synthetic gym costs $70"], name);
    await close(a);
  }
});

test("a decision writes nothing in a memory the page didn't list, whatever another tab did to it meanwhile", async () => {
  // Medium 2: the update's cleared details came back as the ones of the memory the correction replaced.
  for (const [what, body] of [["cleared", null], ["emptied", " "], ["edited", "typed in another tab"], ["left alone", undefined]] as const) {
    const a = await account(), L = await own(a, "Synthetic gym costs $10", "original");
    const C = await says(a, "Synthetic gym costs $20", { supersedes: [L] }), U = await says(a, "Synthetic gym costs $10", { body: "new", supersedes: [C] });
    const p = await page(a.u);
    if (body !== undefined) assert.equal((await web(h, a.u, `/memories/${U}`, { method: "PATCH", body: { body } })).status, 200);
    const was = await row(U);
    assert.ok(!p.touches[C].some(t => t.id === U));
    assert.equal((await approve(a.u, p, C)).status, 200, what);
    assert.deepEqual(await row(U), was, what);
    await close(a);
  }
});

test("Review counts what approving takes: not one that is gone, or in the archive already", async () => {
  // Low: C still counted two after B was rejected.
  for (const how of ["reject", "approve", "deleted", "archived"] as const) {
    const a = await account(), A = await says(a, "Synthetic gym costs $10"), B = await says(a, "Synthetic gym costs $20", { supersedes: [A] }), C = await says(a, "Synthetic gym costs $30", { supersedes: [B] });
    assert.equal((await page(a.u)).replaces[C], 2);
    if (how === "reject" || how === "deleted") assert.equal((await reject(a.u, await page(a.u), B)).status, 204);
    if (how === "approve" || how === "archived") assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    if (how === "archived") assert.equal((await web(h, a.u, `/memories/${B}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
    if (how === "deleted") assert.equal((await reject(a.u, await page(a.u), A)).status, 204);
    const p = await page(a.u), takes = p.touches[C]?.filter(t => t.status !== "archived") ?? [];
    assert.deepEqual([p.replaces[C] ?? 0, takes.length], how === "deleted" || how === "archived" ? [0, 0] : [1, 1], how);
    await close(a);
  }
});

test("approving a merge folds a source that waits like the others, and carries its evidence", async () => {
  const a = await account();
  const one = await own(a, "Synthetic gym costs $40", "one"), two = await says(a, "Synthetic gym is forty dollars");
  const M = await says(a, "Synthetic gym costs $40 a month", { supersedes: [one, two] });
  assert.ifError((await admin().from("memories").update({ staged_reason: "MERGED" }).eq("id", M)).error);
  assert.equal((await approve(a.u, await page(a.u), M)).status, 200);
  for (const id of [one, two]) assert.deepEqual([(await row(id)).status, (await row(id)).archive_reason, (await row(id)).superseded_by], ["archived", "MERGED", M]);
  assert.equal((await row(M)).evidence_count, 3);
  await close(a);
});

// ---------------------------------------------------------------- what happens to the other one meanwhile
test("the one a correction replaces was edited, approved, rejected, archived or paused meanwhile", async () => {
  const start = async () => {
    const a = await account(), A = await says(a, "Synthetic gym costs $40", { body: "as shown" }), B = await says(a, "Synthetic gym costs $55", { supersedes: [A] });
    return { a, A, B, p: await page(a.u) };
  };
  const status = async (...ids: string[]) => Promise.all(ids.map(async id => (await row(id))?.status ?? "deleted"));
  // Edited in Review from another tab: refused, naming it, and nothing is done until it was seen.
  {
    const { a, A, B, p } = await start();
    assert.equal((await web(h, a.u, `/memories/${A}`, { method: "PATCH", body: { body: "edited" } })).status, 200);
    const r = await approve(a.u, p, B);
    assert.deepEqual([r.status, r.body.code, r.body.memory_id, ...await status(A, B)], [409, "memory_changed", A, "staged", "staged"]);
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.deepEqual([...await status(A, B), (await row(A)).body], ["archived", "active", "edited"]);
    await close(a);
  }
  // Approved in another tab: it isn't as the page showed it either.
  {
    const { a, A, B, p } = await start();
    assert.equal((await approve(a.u, p, A)).status, 200);
    const r = await approve(a.u, p, B);
    assert.deepEqual([r.status, r.body.memory_id, ...await status(A, B)], [409, A, "active", "staged"]);
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.deepEqual(await status(A, B), ["archived", "active"]);
    // Approved once, apps could read it, and still can by its id.
    assert.equal((await row(A)).staged_reason, null);
    assert.match((await a.other.call("brain_recall", { id: A })).text, /as shown/);
    await close(a);
  }
  // Rejected: gone, and there is nothing left to replace.
  {
    const { a, A, B, p } = await start();
    assert.equal((await reject(a.u, p, A)).status, 204);
    const r = await approve(a.u, p, B);
    assert.deepEqual([r.status, r.body.memory_id, ...await status(A, B)], [409, A, "deleted", "staged"]);
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.deepEqual(await status(A, B), ["deleted", "active"]);
    await close(a);
  }
  // Approved and then archived by hand: it keeps when and why.
  {
    const { a, A, B, p } = await start();
    await approve(a.u, p, A);
    assert.equal((await web(h, a.u, `/memories/${A}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.deepEqual([...await status(A, B), (await row(A)).archive_reason, (await row(A)).superseded_by], ["archived", "active", "FORGOTTEN", null]);
    await close(a);
  }
  // Memory paused: the owner still decides, and it ends the same.
  {
    const { a, A, B } = await start();
    assert.equal((await web(h, a.u, "/settings", { method: "PATCH", body: { paused: true } })).status, 200);
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.deepEqual(await status(A, B), ["archived", "active"]);
    await close(a);
  }
  // Approved in a selection: the correction itself is always decided on its own.
  {
    const { a, A, B, p } = await start();
    const bulk = (...ids: string[]) => web(h, a.u, "/review/bulk", { body: { action: "approve", items: ids.map(id => ({ kind: "memory", id, seen: p.waiting.find(w => w.id === id).version })) } });
    assert.equal((await bulk(A, B)).status, 409);
    assert.deepEqual(await status(A, B), ["staged", "staged"]);
    assert.equal((await bulk(A)).status, 200);
    assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
    assert.deepEqual(await status(A, B), ["archived", "active"]);
    await close(a);
  }
});

test("a live memory edited after Review was opened isn't written over", async () => {
  const a = await account(), L = await own(a, "Synthetic gym costs $40", "old"), A = await says(a, "Synthetic gym costs $40", { body: "new" }), p = await page(a.u);
  assert.equal((await web(h, a.u, `/memories/${L}`, { method: "PATCH", body: { body: "mine, just now" } })).status, 200);
  const r = await approve(a.u, p, A);
  assert.deepEqual([r.status, r.body.code, r.body.memory_id, (await row(L)).body, (await row(A)).status], [409, "memory_changed", L, "mine, just now", "staged"]);
  // Looked at again, the owner's yes is about both texts, and the new one wins.
  assert.equal((await approve(a.u, await page(a.u), A)).status, 200);
  assert.equal((await row(L)).body, "new");
  await close(a);
});

test("saved again, approved and rejected in the same instant: each is done whole or refused, and nothing waits on another for ever", async () => {
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const a = await account(), L = await own(a, "Synthetic gym costs $10", "live");
    const A = await says(a, "Synthetic gym costs $20", { supersedes: [L] }), B = await says(a, "Synthetic gym costs $30", { supersedes: [A] }), C = await says(a, "Synthetic gym costs $40", { supersedes: [B] });
    const p = await page(a.u);
    const both = [approve(a.u, p, C), reject(a.u, p, B), approve(a.u, p, A), web(h, a.u, `/memories/${A}/reject`, { body: { seen: { id: A, version: p.waiting.find(w => w.id === A).version, status: "staged" } } })];
    const again = a.other.call("brain_write", { memories: [{ summary: "Synthetic gym costs $30", cues: ["gym"], supersedes: i % 2 ? [C] : [A] }] });
    const done = await Promise.all(both);
    assert.match((await again).text, /^staged for review/);
    for (const r of done) assert.ok([200, 204, 404, 409].includes(r.status), `${r.status}: ${JSON.stringify(r.body)}`);
    // Whatever came first, no two that wait replace each other, and deciding the rest leaves the one said last or what it replaces, never both.
    for (;;) {
      const now = await page(a.u), next = now.waiting[0];
      for (const w of now.waiting) for (const o of now.waiting) assert.ok(!(w.staged_supersedes.includes(o.id) && o.staged_supersedes.includes(w.id)), "a circle");
      if (!next) break;
      assert.equal((await approve(a.u, now, next.id)).status, 200);
    }
    assert.ok(!(await live(a.u)).some(m => m.summary.endsWith("$10")) , "one that replaces it was approved");
    await close(a);
  }));
});

test("rejecting deletes only a memory that waits, whether the page says what it saw or not", async () => {
  const a = await account(), b = await account(), L = await own(a, "Synthetic gym costs $10", "live"), A = await says(a, "Synthetic gym costs $20");
  const no = (u: User, id: string, seen?: object) => web(h, u, `/memories/${id}/reject`, { body: { seen } });
  assert.equal((await no(a.u, L)).status, 404);
  assert.equal((await no(a.u, L, { id: L, version: (await row(L)).version, status: "active" })).status, 404);
  assert.equal((await no(b.u, A)).status, 404, "nor another account's");
  assert.deepEqual([(await row(L)).status, (await row(A)).status], ["active", "staged"]);
  assert.equal((await no(a.u, A)).status, 204);
  assert.equal(await row(A), null);
  await close(a); await close(b);
});

// ---------------------------------------------------------------- two that come to say the same
const TAKEN = /^another memory already has this summary: ".+"\. One of the two waits for review: write a different summary, or approve or reject the one that waits first$/;
const rename = (u: User, id: string, summary: string, over: object = {}) => web(h, u, `/memories/${id}`, { method: "PATCH", body: { summary, ...over } });

test("a waiting memory isn't given the summary of another, so every order still leaves the same", async () => {
  // Codex on b27a6c6: approving A first left $20, $30 and $40, any other order $30 and $40.
  for (const order of ["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"]) {
    const a = await account(), L = await own(a, "Synthetic canoe hire", "$10"), A = await says(a, "Synthetic canoe rental", { body: "$20" });
    const ids: Record<string, string> = { A, B: await says(a, "Synthetic boat rental", { body: "$30", supersedes: [A] }), C: await says(a, "Synthetic boat hire", { body: "$40", supersedes: [L] }) };
    const was = [await row(A), await row(L)], no = await rename(a.u, A, "Synthetic canoe hire", { body: "typed", cues: ["typed"] });
    assert.equal(no.status, 409); assert.match(no.body.error, TAKEN);
    assert.deepEqual([await row(A), await row(L)], was, "nothing of it was saved");
    for (const k of order) { const p = await page(a.u); if (p.waiting.some(w => w.id === ids[k])) assert.equal((await approve(a.u, p, ids[k])).status, 200); }
    assert.deepEqual((await live(a.u)).map(m => m.body).sort(), ["$30", "$40"], order);
    await close(a);
  }
  // And two that wait: the one approved last gave the details.
  for (const order of [[0, 1], [1, 0]]) {
    const a = await account(), two = [await says(a, "Synthetic canoe hire", { body: "$10" }), await says(a, "Synthetic canoe rental", { body: "$20" })];
    const no = await rename(a.u, two[1], "Synthetic canoe hire");
    assert.equal(no.status, 409); assert.match(no.body.error, TAKEN);
    for (const k of order) assert.equal((await approve(a.u, await page(a.u), two[k])).status, 200);
    assert.deepEqual(await live(a.u), [{ summary: "Synthetic canoe hire", body: "$10" }, { summary: "Synthetic canoe rental", body: "$20" }]);
    await close(a);
  }
});

test("which edits are refused for the summary, and which are not", async () => {
  type Is = "active" | "waits" | "archived";
  const [ONE, OTHER] = ["Synthetic café à la carte", "Synthetic something else"];
  const make = async (a: Account, is: Is, summary: string) => {
    if (is === "waits") return says(a, summary, { body: `the one that ${is}` });
    const id = await own(a, summary, `the ${is} one`);
    if (is === "archived") assert.equal((await web(h, a.u, `/memories/${id}`, { method: "PATCH", body: { status: "archived" } })).status, 200);
    return id;
  };
  const wrong: string[] = [];
  for (const edited of ["active", "waits", "archived"] as const) for (const there of ["active", "waits", "archived"] as const) {
    const a = await account(), other = await make(a, there, ONE), it = await make(a, edited, OTHER);
    const both = [edited, there].includes("waits"), want = [edited, there].includes("archived") ? 200 : 409;
    // Said the same way, or with other capitals, spaces and accents: the same summary.
    for (const summary of [ONE, "  synthetic CAFE\u0301  à la carte. "]) {
      const r = await rename(a.u, it, summary);
      if (r.status !== want || (want === 409 && TAKEN.test(r.body.error) !== both)) wrong.push(`${edited} one, to that of the ${there} one: ${r.status} ${r.body.error}`);
      if (want === 409 && both && !r.body.error.includes(`"${ONE}"`)) wrong.push(`${edited}, ${there}: doesn't name it: ${r.body.error}`);
      if (want === 409 && (await row(it)).summary !== OTHER) wrong.push(`${edited}, ${there}: saved all the same`);
    }
    // A free one is always fine, and so is the old summary said another way.
    for (const summary of ["Synthetic free", "SYNTHETIC free"]) assert.equal((await rename(a.u, it, summary)).status, 200);
    assert.equal((await row(other)).summary, ONE);
    await close(a);
  }
  assert.deepEqual(wrong, []);

  // An update that waits beside the memory it updates: either is still edited, with its summary sent along, as the pages do.
  const a = await account(), L = await own(a, ONE, "old"), U = await says(a, ONE, { body: "new" });
  for (const id of [L, U]) for (const over of [{ body: "typed" }, { cues: ["synthetic typed"] }, {}]) assert.equal((await rename(a.u, id, ONE.toUpperCase(), over)).status, 200);
  // Taken apart they are two memories, and not one again while it waits.
  assert.equal((await rename(a.u, U, OTHER)).status, 200);
  for (const [id, to] of [[U, ONE], [L, OTHER]]) { const r = await rename(a.u, id, to); assert.equal(r.status, 409); assert.match(r.body.error, TAKEN); }
  assert.equal((await approve(a.u, await page(a.u), U)).status, 200);
  assert.deepEqual((await live(a.u)).map(m => m.summary), [ONE.toUpperCase(), OTHER]);
  // Another account's memories don't count.
  const b = await account(), theirs = await says(b, "Synthetic theirs");
  assert.equal((await rename(b.u, theirs, OTHER)).status, 200);
  await close(a); await close(b);
});

test("two edits, or an edit and a save, in the same instant never leave two that wait with one summary", async () => {
  const seen = new Set<string>();
  await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    const a = await account();
    for (let k = 0; k < 4; k++) {
      const to = `Synthetic same ${k}`, one = await says(a, `Synthetic one ${k}`), two = await says(a, `Synthetic two ${k}`);
      const second = i % 2 ? rename(a.u, two, to) : a.other.call("brain_write", { memories: [{ summary: to, cues: ["synthetic"] }] });
      const [x, y] = await Promise.all([rename(a.u, one, to), second]);
      assert.ok([200, 409].includes(x.status), JSON.stringify(x.body));
      if ("text" in y) assert.match(y.text, /^staged for review/);
      const { count } = await admin().from("memories").select("id", { count: "exact", head: true }).eq("owner_id", a.u.id).eq("summary", to);
      assert.equal(count, 1);
      if (i % 2) assert.deepEqual([x.status, (y as { status: number }).status].sort(), [200, 409]);
      seen.add(`${i % 2 ? "edit" : "save"} ${x.status}`);
    }
    await close(a);
  }));
  assert.ok(seen.size >= 2, [...seen].join());
});

// ---------------------------------------------------------------- what Review shows
test("Review gives the details an approval would replace, and counts every memory it takes with it", async () => {
  const a = await account();
  const L = await own(a, "Synthetic gym costs $40", "since May"), bare = await own(a, "Synthetic pool costs $9", "");
  const A = await says(a, "Synthetic gym costs $40", { body: "since June" }), P = await says(a, "Synthetic pool costs $9", { body: "since June" }), B = await says(a, "Synthetic gym costs $55", { supersedes: [A] });
  const p = await page(a.u);
  assert.deepEqual(p.duplicates, [], "nothing here was saved without the owner");
  assert.deepEqual(p.updates!.map(u => [u.staged_id, u.memory.id, u.memory.body]).sort((x, y) => +(y[2] !== null) - +(x[2] !== null)), [[A, L, "since May"], [P, bare, null]], "one without details has none to lose, and the page still needs its kind");
  assert.deepEqual(p.touches[A].map(t => t.id), [L]);
  assert.deepEqual(p.touches[P].map(t => t.id), [bare]);
  assert.deepEqual(p.waiting.find(w => w.id === B).staged_supersedes, [A, L], "Replaces 2 memories: the one it names, and the one that updates");
  assert.deepEqual(p.touches[B].map(t => t.id).sort(), [A, L].sort());
  await close(a);
});

test("approving an update leaves the others that wait as the page shows them, when what they replace is the same", async () => {
  const a = await account(), L = await own(a, "Synthetic gym costs $40", "since May"), pool = await own(a, "Synthetic pool costs $9", "");
  const A = await says(a, "Synthetic gym costs $40", { body: "since June" }), B = await says(a, "Synthetic gym costs $55", { supersedes: [L, pool] }), C = await says(a, "Synthetic gym costs $60", { supersedes: [B] });
  const was = [await row(B), await row(C)];
  assert.equal((await approve(a.u, await page(a.u), A)).status, 200);
  for (const w of was) { const { updated_at, ...now } = await row(w.id), { updated_at: _, ...then } = w; assert.deepEqual(now, then); }
  assert.equal((await approve(a.u, await page(a.u), C)).status, 200);
  assert.deepEqual((await live(a.u)).map(m => m.summary), ["Synthetic gym costs $60"]);
  await close(a);
});

test("a long line of corrections is decided as one, and none of it stays behind", async () => {
  const a = await account(), N = 120, oak = await own(a, "Synthetic gym costs $1", "live");
  let last = oak;
  const line: string[] = [];
  for (let i = 0; i < N; i++) line.push(last = await says(a, `Synthetic gym costs $${i + 2}`, { supersedes: [last] }));
  // What the first one replaces is only said now, once it is at the end of the line.
  const late = await own(a, "Synthetic gym is a dollar", "live");
  assert.equal(await says(a, "Synthetic gym costs $2", { supersedes: [late] }), line[0]);
  const p = await page(a.u);
  assert.deepEqual([p.touches[last].length, p.touches[line[0]].length], [N + 1, 2]);
  const done = await approve(a.u, p, last);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual((await live(a.u)).map(m => m.summary), [`Synthetic gym costs $${N + 1}`]);
  assert.deepEqual((await page(a.u)).waiting, []);
  await close(a);
});

// ---------------------------------------------------------------- as many as there can be
/** `n` that wait in one line, each replacing the one before and so all before it. Planted one by one: a list is worked out as each goes in. */
async function line(a: Account, n: number, from: string[] = []): Promise<string[]> {
  const ids = [...from];
  for (let k = 0; k < n; k++) {
    const summary = `Synthetic line ${ids.length}`;
    const { data, error } = await admin().from("memories").insert({ owner_id: a.u.id, actor: "Synthetic one", type: "semantic", summary, summary_norm: summary.toLowerCase(), salience: 0.5, strength: 0.5, status: "staged",
      staged_supersedes: ids.slice(-1), staged_reason: ids.length ? "SUPERSEDED" : null }).select("id").single();
    assert.ifError(error); ids.push(data!.id);
  }
  return ids;
}
const FULL = /more than 200 memories that correct each other would wait for review, so nothing was saved/;

test("a line can hold 200 and the one on top; the next correction is refused whole, until some are decided", async () => {
  for (const how of ["approve", "reject", "restore"] as const) {
    const a = await account(), ids = await line(a, 201), top = ids.at(-1)!, write = (over: object[]) => a.app.call("brain_write", { memories: over });
    assert.equal((await row(top)).staged_supersedes.length, 200);
    const count = async () => (await admin().from("memories").select("id", { count: "exact", head: true }).eq("owner_id", a.u.id)).count;
    const was = await row(top);
    // One more, beside another memory in the same save: neither is saved, and nothing else changed.
    const no = await write([{ summary: "Synthetic beside it", cues: ["synthetic"] }, { summary: "Synthetic one more", cues: ["synthetic"], supersedes: [top] }]);
    assert.match(no.text, FULL); assert.deepEqual([await count(), await row(top)], [201, was]);
    // The first one learns that it replaces another: all above it would too.
    await write([{ summary: "Synthetic other", cues: ["synthetic"] }]);
    const { data: other } = await admin().from("memories").select("id").eq("owner_id", a.u.id).eq("summary", "Synthetic other").single();
    assert.match((await write([{ summary: "Synthetic line 0", cues: ["synthetic"], supersedes: [other!.id] }])).text, FULL);
    assert.deepEqual([await row(top), (await row(ids[0])).staged_supersedes], [was, []]);
    const p = await page(a.u);
    if (how === "approve") {
      assert.equal((await approve(a.u, p, top)).status, 200);
      assert.deepEqual((await live(a.u)).map(m => m.summary), ["Synthetic line 200"]);
    } else if (how === "reject") {
      // The ids of the rejected ones make room, in every list.
      for (const id of ids.slice(0, 3)) assert.equal((await reject(a.u, await page(a.u), id)).status, 204);
    } else {
      // One approved, replaced and restored comes back beside an update of it, in a line that is full: said too, and nothing changes.
      const gone = (await admin().from("memories").insert({ owner_id: a.u.id, actor: "web", type: "semantic", summary: "Synthetic line 0", summary_norm: "synthetic line 0", salience: 0.5, strength: 0.5, status: "archived", archive_reason: "FORGOTTEN", owner_approved: true }).select("id").single()).data!.id;
      const r = await web(h, a.u, `/memories/${gone}`, { method: "PATCH", body: { status: "active" } });
      assert.equal(r.status, 409); assert.match(r.body.error, FULL);
      assert.equal((await row(gone)).status, "archived");
      // The ids of rejected ones make room here too.
      assert.equal((await reject(a.u, await page(a.u), ids[5])).status, 204);
      assert.equal((await web(h, a.u, `/memories/${gone}`, { method: "PATCH", body: { status: "active" } })).status, 200);
      const now = (await row(top)).staged_supersedes;
      assert.deepEqual([now.length, now.includes(gone), now.includes(ids[5])], [200, true, false]);
      await close(a); continue;
    }
    const yes = await write([{ summary: "Synthetic one more", cues: ["synthetic"], supersedes: [top] }]);
    assert.match(yes.text, /^staged for review/);
    assert.equal((await row(idsIn(yes.text)[0])).staged_supersedes.length, how === "approve" ? 1 : 198);
    await close(a);
  }
});

test("what Review reads and is sent has an end, however many wait", async () => {
  const a = await account(), ids = await line(a, 201);
  // 300 more, newer, each replacing all it can: what the line above gives each.
  const rows = Array.from({ length: 300 }, (_, k) => ({ owner_id: a.u.id, actor: "Synthetic one", type: "semantic", summary: `Synthetic wide ${k}`, summary_norm: `synthetic wide ${k}`, salience: 0.5, strength: 0.5, status: "staged",
    staged_supersedes: ids.slice(0, 200), staged_reason: "SUPERSEDED", created_at: new Date(Date.now() + k * 1000).toISOString() }));
  for (let i = 0; i < rows.length; i += 20) assert.ifError((await admin().from("memories").insert(rows.slice(i, i + 20))).error);
  const p = await page(a.u);
  assert.equal(p.waiting.length, 200);
  // All the page shows can be decided, and it is told of no other.
  assert.deepEqual(Object.keys(p.touches).sort(), p.waiting.map(w => w.id).sort());
  assert.ok(Object.values(p.touches).every(t => t.length === 200));
  assert.ok(JSON.stringify(p.touches).length < 5_000_000, `${JSON.stringify(p.touches).length}`);
  const newest = p.waiting[0];
  assert.equal(newest.summary, "Synthetic wide 299");
  assert.equal((await approve(a.u, p, newest.id)).status, 200);
  assert.deepEqual([(await live(a.u)).map(m => m.summary), (await page(a.u)).replaces[p.waiting[1].id]], [["Synthetic wide 299"], 0]);
  await close(a);
});

test("the history an app reads isn't cut short by what the owner never approved", async () => {
  const a = await account(), last = await own(a, "Synthetic history, as it is now", "now");
  const old = (k: number, over: object) => ({ owner_id: a.u.id, actor: "Synthetic one", type: "semantic", summary: `Synthetic history ${k}`, summary_norm: `synthetic history ${k}`, salience: 0.5, strength: 0.5, status: "archived",
    archive_reason: "SUPERSEDED", archived_at: new Date().toISOString(), superseded_by: last, created_at: new Date(Date.parse("2026-01-01") + k * 1000).toISOString(), ...over });
  // 60 replaced while they waited, and then two the owner had approved.
  assert.ifError((await admin().from("memories").insert([...Array.from({ length: 60 }, (_, k) => old(k, { staged_reason: "SUPERSEDED", owner_approved: false })), old(60, { staged_reason: null, owner_approved: true }), old(61, { staged_reason: null, owner_approved: true })])).error);
  const text = (await a.app.call("brain_recall_deep", { id: last })).text, told = [...text.matchAll(/Synthetic history (\d+)/g)].map(m => Number(m[1]));
  assert.deepEqual([...new Set(told)], [60, 61]);
  // The owner sees them all, 50 at a time.
  const { body } = await web(h, a.u, `/memories/${last}/deep`);
  assert.deepEqual(body.replaces.map((m: any) => m.summary), Array.from({ length: 50 }, (_, k) => `Synthetic history ${k}`));
  await close(a);
});

test("all an app can name at once is replaced, with what those replace", async () => {
  const a = await account(), many = async (n: number, what: string) => {
    const r = await web(h, a.u, "/import", { body: { memories: Array.from({ length: n }, (_, i) => ({ summary: `Synthetic ${what} ${i}`, cues: [`${what} ${i}`] })) } });
    assert.equal(r.status, 200);
    return ((await admin().from("memories").select("id").eq("owner_id", a.u.id).like("summary", `Synthetic ${what} %`)).data ?? []).map(m => m.id as string);
  };
  const oak = await many(20, "oak"), A = await says(a, "Synthetic first", { supersedes: oak }), named = [A, ...await many(15, "elm")];
  const B = await says(a, "Synthetic second", { supersedes: named });
  // And as many more when it is saved again.
  const ash = await many(20, "ash");
  assert.equal(await says(a, "Synthetic second", { supersedes: ash }), B);
  const list = (await row(B)).staged_supersedes as string[];
  assert.deepEqual([list.slice(0, 16), [...list].sort()], [named, [...named, ...oak, ...ash].sort()], "those it named first come first");
  assert.equal((await approve(a.u, await page(a.u), B)).status, 200);
  assert.deepEqual((await live(a.u)).map(m => m.summary), ["Synthetic second"]);
  await close(a);
});
