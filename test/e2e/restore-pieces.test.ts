// Restoring large exports in pieces, with the progress kept on the server
// (Xavier's acceptance criteria for large restores). Synthetic local data only.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { admin, freshSignIn, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { RESTORE_PIECE_BYTES, RESTORE_PIECE_CUES, RESTORE_PIECE_LINKS, RESTORE_PIECE_MEMORIES } from "../../src/brain.js";
import { PIECE_LIMITS, restoreFile, splitFile, type RestoreTransport } from "../../web/src/restore.js";

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)));

const instant = async () => {};

/** The web app's three requests, as `user` with `jwt`. An HTTP error carries
 *  its status; `drop` makes the piece numbered so lose its answer after the
 *  server has replied, as a dropped connection would. */
function transport(h: Harness, user: User, opts: { jwt?: string; drop?: Set<number>; calls?: number[] } = {}): RestoreTransport {
  const as = { ...user, jwt: opts.jwt ?? user.jwt };
  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await web(h, as, path, init);
    if (r.status >= 300) throw Object.assign(new Error(String((r.body as any)?.error ?? r.status)), { status: r.status });
    return r.body;
  };
  return {
    start: body => call("/import/runs", { body }),
    piece: async (id, n, body) => {
      opts.calls?.push(n);
      const answer = await call(`/import/runs/${id}/pieces/${n}`, { method: "PUT", body });
      if (opts.drop?.delete(n)) throw Object.assign(new Error("connection lost"), { status: 0 });
      return answer;
    },
    status: id => call(`/import/runs/${id}`),
  };
}

const count = async (table: string, owner: string, f: (q: any) => any = q => q) =>
  (await f(admin().from(table).select("*", { count: "exact", head: true }).eq("owner_id", owner))).count as number;

const sha = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, "0").repeat(8);

test("restore pieces stay inside the server's limits", () => {
  assert.ok(PIECE_LIMITS.bytes < RESTORE_PIECE_BYTES);
  assert.ok(PIECE_LIMITS.memories <= RESTORE_PIECE_MEMORIES);
  assert.ok(PIECE_LIMITS.cues <= RESTORE_PIECE_CUES);
  assert.ok(PIECE_LIMITS.links <= RESTORE_PIECE_LINKS);
  const long = Array.from({ length: 530 }, (_, i) => ({ summary: "garden record " + i, body: "x".repeat(20000) }));
  const split = splitFile({ memories: long });
  for (const p of split.pieces) assert.ok(Buffer.byteLength(JSON.stringify(p)) <= PIECE_LIMITS.bytes);
  assert.equal(split.memoryPieces, split.pieces.length);
  assert.equal(split.memories, 530);
});

/** 5,001 short memories (and 10 archived ones), each with two cues, every
 *  50th with a reminder that already fired, links that cross pieces and one
 *  rejected dream: the shape of a real export. */
function bigFile() {
  const ids = Array.from({ length: 5011 }, () => randomUUID());
  const memories = ids.map((id, i) => ({
    id, summary: `seed packet note ${i}`, body: `sown in tray ${i % 40}`, type: "semantic",
    status: i < 5001 ? "active" : "archived",
    memory_cues: [
      { kind: "semantic", cue_text: `seed packet ${i}`, auto: false, fires_after: null, fires_until: null, fired_at: null },
      { kind: "semantic", cue_text: `tray number ${i}`, auto: false, fires_after: null, fires_until: null, fired_at: null },
      ...(i % 50 === 0 && i < 5001 ? [{ kind: "temporal", cue_text: "reminder", auto: false, fires_after: "2020-01-01T00:00:00.000Z", fires_until: null, fired_at: "2020-01-02T00:00:00.000Z" }] : []),
    ],
  }));
  const memory_links = [
    ...Array.from({ length: 50 }, (_, k) => ({ from_id: ids[k * 100], to_id: ids[4999 - k * 100], type: "supports", status: "active" })),
    { from_id: ids[1], to_id: ids[5005], type: "supports", status: "active" }, // to an archived memory: skipped
  ];
  const dream_proposals = [{ a_id: ids[2], b_id: ids[4002], kind: "related", score: 0.7, status: "rejected" }];
  return { ids, file: { memories, memory_links, dream_proposals } };
}

test("5,001 short records restore in pieces, resume after a dropped connection and a fresh sign-in, with exact counts", { timeout: 300_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const { file } = bigFile();
    const text = JSON.stringify(file);
    const split = splitFile(file);
    assert.ok(split.pieces.length > 25, `${split.pieces.length} pieces`);
    // The answer to piece 3 is lost after the server saved it, and the app
    // gives up there (as when the page is closed).
    const first = await restoreFile(text, transport(h, user, { drop: new Set([3]) }), { sleep: instant, tries: 1 }).then(() => "finished", e => String(e));
    assert.match(first, /connection lost/);
    const { data: run } = await admin().from("import_runs").select("id, status").eq("owner_id", user.id).single();
    assert.equal(run!.status, "running");
    const mid = await web(h, user, `/import/runs/${run!.id}`);
    assert.deepEqual(mid.body.done, [0, 1, 2, 3], "piece 3 was saved though its answer was lost");
    // A fresh sign-in, as after closing the browser, picks the run up.
    const jwt = await freshSignIn(user);
    const progress: string[] = [];
    const calls: number[] = [];
    const totals = await restoreFile(text, transport(h, user, { jwt, calls }), { sleep: instant, onProgress: (k, n) => progress.push(`${k} of ${n}`) });
    assert.equal(progress[0], `4 of ${split.pieces.length}`);
    assert.equal(progress.at(-1), `${split.pieces.length} of ${split.pieces.length}`);
    assert.ok(!calls.some(n => n <= 3), "saved pieces are not sent again");
    assert.deepEqual(totals, { memories: 5011, imported: 5001, merged: 0, skipped: 10, links: 50, links_skipped: 1, dream_rejections: 1 });

    assert.equal(await count("memories", user.id), 5001);
    assert.equal(await count("memories", user.id, q => q.neq("evidence_count", 1)), 0, "no memory gained evidence");
    assert.equal(await count("memory_cues", user.id, q => q.eq("kind", "semantic").eq("auto", false).like("cue_text", "seed packet %")), 5001);
    assert.equal(await count("memory_cues", user.id, q => q.eq("kind", "semantic").eq("auto", false).like("cue_text", "tray number %")), 5001);
    assert.equal(await count("memory_cues", user.id, q => q.eq("kind", "temporal").not("fired_at", "is", null)), 101, "reminders keep their firing state");
    assert.equal(await count("memory_cues", user.id, q => q.eq("kind", "temporal").is("fired_at", null)), 0);
    assert.equal(await count("memory_links", user.id, q => q.eq("status", "active")), 50);
    const { data: ends } = await admin().from("memories").select("id, summary").eq("owner_id", user.id).in("summary", ["seed packet note 0", "seed packet note 4999"]);
    const idOf = (s: string) => ends!.find(m => m.summary === s)!.id;
    const [a, b] = [idOf("seed packet note 0"), idOf("seed packet note 4999")];
    // Stored in either order, as the links code keeps a pair.
    const { data: link } = await admin().from("memory_links").select("id").eq("owner_id", user.id)
      .or(`and(from_id.eq.${a},to_id.eq.${b}),and(from_id.eq.${b},to_id.eq.${a})`);
    assert.equal(link!.length, 1, "a link from the first piece to the last");
    assert.equal(await count("dream_proposals", user.id, q => q.eq("status", "rejected")), 1);

    // A reload after it finished: nothing is sent again and nothing changes,
    // and the answer says the file was restored before.
    const again: number[] = [];
    assert.deepEqual(await restoreFile(text, transport(h, user, { calls: again }), { sleep: instant }), { ...totals, previously: true });
    assert.deepEqual(again, []);
    assert.equal(await count("memories", user.id, q => q.neq("evidence_count", 1)), 0);
  } finally { await h.stop(); }
});

async function smallRun(h: Harness, user: User, pieces = 1, memoryPieces = pieces, memories = 3) {
  const r = await web(h, user, "/import/runs", { body: { fingerprint: sha(randomUUID()), pieces, memory_pieces: memoryPieces, memories } });
  assert.equal(r.status, 200);
  return r.body.id as string;
}
const trio = (tag = "") => ({ memories: [0, 1, 2].map(i => ({ id: randomUUID(), summary: `compost bin ${tag}${i}`, body: "turn weekly", cues: [`compost ${tag}${i}`] })) });

test("the same piece sent twice at once is saved once, and both get its first receipt", { timeout: 60_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const id = await smallRun(h, user);
    const piece = trio();
    const put = () => web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: piece });
    const both = await Promise.all([put(), put()]);
    for (const r of both) assert.ok([200, 202].includes(r.status), String(r.status));
    // A retry after a lost answer gets the first receipt back: 3 new, not 3 already here.
    let r = await put();
    for (let k = 0; r.status === 202 && k < 50; k++) { await new Promise(res => setTimeout(res, 100)); r = await put(); }
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { state: "done", result: { memories: 3, imported: 3, merged: 0, skipped: 0 } });
    for (const d of both.filter(x => x.status === 200)) assert.deepEqual(d.body, r.body);
    assert.equal(await count("memories", user.id), 3);
    assert.equal(await count("memories", user.id, q => q.neq("evidence_count", 1)), 0);
    assert.equal((await web(h, user, `/import/runs/${id}`)).body.status, "done");
  } finally { await h.stop(); }
});

test("a piece number can't be used again with other content", { timeout: 60_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const id = await smallRun(h, user);
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: trio("a") })).status, 200);
    const other = await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: trio("b") });
    assert.equal(other.status, 409);
    assert.match(other.body.error, /other content/);
    assert.equal(await count("memories", user.id), 3);
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/1`, { method: "PUT", body: trio("c") })).status, 400, "no piece past the run's last");
  } finally { await h.stop(); }
});

test("links wait until every memory piece is saved", { timeout: 60_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const id = await smallRun(h, user, 2, 1);
    const early = await web(h, user, `/import/runs/${id}/pieces/1`, { method: "PUT", body: { memory_links: [] } });
    assert.equal(early.status, 409);
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/1`, { method: "PUT", body: trio() })).status, 400, "memories don't go in a links piece");
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: trio() })).status, 200);
    const links = await web(h, user, `/import/runs/${id}/pieces/1`, { method: "PUT", body: { memory_links: [] } });
    assert.equal(links.status, 200);
    assert.equal((await web(h, user, `/import/runs/${id}`)).body.status, "done");
  } finally { await h.stop(); }
});

test("a piece over the limits is refused before anything is saved", { timeout: 60_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const id = await smallRun(h, user, 1, 1, 201);
    const many = { memories: Array.from({ length: 201 }, (_, i) => ({ summary: `potting mix ${i}` })) };
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: many })).status, 413);
    const cues = { memories: [{ summary: "potting mix cues", cues: Array.from({ length: 2001 }, (_, i) => `potting ${i}`) }] };
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: cues })).status, 413);
    assert.equal(await count("memories", user.id), 0);
    assert.equal(await count("import_run_pieces", user.id), 0, "a refused piece leaves no claim");
  } finally { await h.stop(); }
});

test("another account can't see or add to a restore, and starts its own", { timeout: 60_000 }, async () => {
  const owner = await signUp(), other = await signUp();
  const h = await startServer();
  try {
    const fingerprint = sha("shared file");
    const mine = await web(h, owner, "/import/runs", { body: { fingerprint, pieces: 1, memory_pieces: 1, memories: 3 } });
    assert.equal((await web(h, other, `/import/runs/${mine.body.id}`)).status, 404);
    assert.equal((await web(h, other, `/import/runs/${mine.body.id}/pieces/0`, { method: "PUT", body: trio() })).status, 404);
    const theirs = await web(h, other, "/import/runs", { body: { fingerprint, pieces: 1, memory_pieces: 1, memories: 3 } });
    assert.notEqual(theirs.body.id, mine.body.id);
    assert.equal(await count("memories", owner.id), 0);
    assert.equal(await count("memories", other.id), 0);
    // Signed-in users can't write the tracking tables themselves.
    const { createClient } = await import("@supabase/supabase-js");
    const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${other.jwt}` } } });
    assert.equal((await sb.from("import_runs").select("id").eq("id", mine.body.id)).data?.length ?? 0, 0, "RLS hides another account's run");
    const forged = await sb.from("import_runs").update({ status: "done" }).eq("id", theirs.body.id).select("id");
    assert.equal(forged.data?.length ?? 0, 0);
  } finally { await h.stop(); }
});

test("a restore nobody came back to lapses and is removed", { timeout: 60_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const id = await smallRun(h, user);
    await admin().from("import_runs").update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", id);
    assert.equal((await web(h, user, `/import/runs/${id}`)).status, 404);
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: trio() })).status, 404);
    assert.equal(await count("memories", user.id), 0);
    // The next restore anyone starts clears lapsed runs.
    await smallRun(h, await signUp());
    assert.equal((await admin().from("import_runs").select("id").eq("id", id)).data?.length, 0);
  } finally { await h.stop(); }
});

test("deleting the account removes its restores", { timeout: 60_000 }, async () => {
  const user = await signUp();
  const h = await startServer();
  try {
    const id = await smallRun(h, user, 2, 1);
    assert.equal((await web(h, user, `/import/runs/${id}/pieces/0`, { method: "PUT", body: trio() })).status, 200);
    assert.equal(await count("import_run_pieces", user.id), 1);
    assert.equal((await web(h, user, "/account", { method: "DELETE", body: { confirm: "delete my brain" } })).status, 204);
    assert.equal((await admin().from("import_runs").select("id").eq("owner_id", user.id)).data?.length, 0);
    assert.equal((await admin().from("import_run_pieces").select("piece").eq("run_id", id)).data?.length, 0);
  } finally { await h.stop(); }
});

test("a piece that takes longer than the answer time is answered at once and finishes on its own", { timeout: 120_000 }, async () => {
  const user = await signUp();
  const h = await startServer({ importAnswerMs: 1 });
  try {
    const memories = Array.from({ length: 450 }, (_, i) => ({ id: randomUUID(), summary: `rain barrel log ${i}`, cues: [`rain barrel ${i}`, `downspout ${i}`] }));
    const text = JSON.stringify({ memories });
    const answers: string[] = [];
    const t = transport(h, user);
    const traced: RestoreTransport = { ...t, piece: async (id, n, body) => { const a = await t.piece(id, n, body); answers.push(a.state); return a; } };
    const totals = await restoreFile(text, traced, { sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 200))) });
    assert.ok(answers.includes("working"), answers.join(","));
    assert.equal(totals.imported, 450);
    assert.equal(await count("memories", user.id), 450);
    assert.equal(await count("memories", user.id, q => q.neq("evidence_count", 1)), 0);
  } finally { await h.stop(); }
});
