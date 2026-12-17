// PR 59 round 4: receipts saved with each chunk, restoring a file again on
// purpose, failures nobody waited for, the row limit, and a restore that ends
// when its sign-in changes. Synthetic local data only.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { Brain } from "../../src/brain.js";
import { createEmbedder } from "../../src/embeddings.js";
import { RestoreCancelled, restoreFile, type RestoreTransport, type RunStatus } from "../../web/src/restore.js";

before(() => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname)));

const instant = async () => {};

async function fixture() {
  const db = admin();
  const { id } = await signUp();
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 10000 });
  return { db, id, brain };
}

const garden = (n: number) => Array.from({ length: n }, (_, i) => ({ summary: `Garden bed ${i} planting plan`, body: `Bed ${i}: tomatoes`, cues: [`garden bed ${i}`] }));

function transport(h: Harness, user: User): RestoreTransport {
  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await web(h, user, path, init);
    if (r.status >= 300) throw Object.assign(new Error(String((r.body as any)?.error ?? r.status)), { status: r.status });
    return r.body;
  };
  return {
    start: body => call("/import/runs", { body }),
    piece: (id, n, body) => call(`/import/runs/${id}/pieces/${n}`, { method: "PUT", body }),
    status: id => call(`/import/runs/${id}`),
  };
}

test("an interruption between two chunks of a piece leaves exact counts and no extra evidence", async () => {
  const { db, id, brain } = await fixture();
  const memories = garden(120); // three chunks of up to 50
  const run = await brain.startImportRun({ fingerprint: "c".repeat(64), pieces: 1, memory_pieces: 1, memories: 120 });
  const real = db.rpc.bind(db) as any;
  let writes = 0;
  (db as any).rpc = (name: string, ...args: any[]) => {
    if (name === "import_chunk_write" && ++writes === 2) throw new Error("simulated interruption between chunks");
    return real(name, ...args);
  };
  await assert.rejects(brain.importPiece(run.id, 0, { memories }), /between chunks/);
  (db as any).rpc = real;
  const answer = await brain.importPiece(run.id, 0, { memories });
  assert.equal(answer.state, "done");
  const final = await brain.importRunStatus(run.id);
  assert.deepEqual([final.status, final.totals.imported, final.totals.merged], ["done", 120, 0]);
  const { data } = await db.from("memories").select("evidence_count").eq("owner_id", id).eq("status", "active");
  assert.equal(data!.length, 120);
  assert.ok(data!.every(r => r.evidence_count === 1), "no memory gained evidence from the second try");
});

test("an interruption after a piece's last write counts from its receipts on the next try", async () => {
  const { db, brain } = await fixture();
  const memories = garden(60);
  const run = await brain.startImportRun({ fingerprint: "d".repeat(64), pieces: 1, memory_pieces: 1, memories: 60 });
  const real = db.rpc.bind(db) as any;
  let writes = 0;
  (db as any).rpc = (name: string, ...args: any[]) => {
    const p = real(name, ...args);
    // The write commits, then its answer is lost.
    if (name === "import_chunk_write" && ++writes === 2) return Promise.resolve(p).then(() => { throw new Error("answer lost after the last write"); });
    return p;
  };
  await assert.rejects(brain.importPiece(run.id, 0, { memories }), /answer lost/);
  (db as any).rpc = real;
  await brain.importPiece(run.id, 0, { memories });
  const final = await brain.importRunStatus(run.id);
  assert.deepEqual([final.totals.imported, final.totals.merged], [60, 0]);
});

test("restoring a file already restored says so, and restoring it again brings back a deleted memory", async () => {
  const h = await startServer({});
  try {
    const u = await signUp();
    const file = JSON.stringify({ memories: garden(3) });
    const t = transport(h, u);
    const first = await restoreFile(file, t, { sleep: instant });
    assert.equal(first.imported, 3);
    assert.equal(first.previously, undefined);
    const brain = new Brain(admin(), u.id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5 });
    const { data: gone } = await admin().from("memories").select("id").eq("owner_id", u.id).eq("summary", "Garden bed 1 planting plan").single();
    assert.ok(await brain.archive(gone!.id as string));
    const again = await restoreFile(file, t, { sleep: instant });
    assert.equal(again.previously, true, "the result says the file was restored before");
    const active = async () => (await admin().from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id).eq("status", "active")).count;
    assert.equal(await active(), 2, "nothing was sent, so the deleted memory is still gone");
    const fresh = await restoreFile(file, t, { sleep: instant, again: true });
    assert.equal(fresh.previously, undefined);
    assert.deepEqual([fresh.imported, fresh.merged], [1, 2]);
    assert.equal(await active(), 3, "restoring again on purpose brings the deleted memory back");
  } finally { await h.stop(); }
});

test("a restore of exactly 1,000 pieces reports every receipt", async () => {
  const { db, id, brain } = await fixture();
  const pieces = 1000;
  const run = await brain.startImportRun({ fingerprint: "e".repeat(64), pieces, memory_pieces: pieces, memories: pieces });
  const rows = Array.from({ length: pieces }, (_, piece) => ({ owner_id: id, run_id: run.id, piece, piece_hash: "b".repeat(64),
    result: { memories: 1, imported: 1 }, committed_at: new Date().toISOString() }));
  for (let n = 0; n < pieces; n += 200) assert.ifError((await db.from("import_run_pieces").insert(rows.slice(n, n + 200))).error);
  const final = await brain.importRunStatus(run.id);
  assert.deepEqual([final.done.length, final.totals.imported], [pieces, pieces]);
});

/** A fake transport for the app's side of a restore: each step is scripted. */
function scripted(o: { piece: (n: number, call: number) => Promise<any>; status?: (call: number) => Partial<RunStatus>; startStatus?: "running" | "done" }) {
  const calls = { start: 0, piece: 0, status: 0 };
  const base: RunStatus = { id: "run", status: "running", pieces: 1, memory_pieces: 1, memories: 1, done: [], totals: { memories: 0, imported: 0, merged: 0, skipped: 0, links: 0, links_skipped: 0, dream_rejections: 0 } };
  const t: RestoreTransport = {
    start: async () => { calls.start++; return { ...base, status: o.startStatus ?? "running" }; },
    piece: (_id, n) => o.piece(n, ++calls.piece),
    status: async () => ({ ...base, ...(o.status?.(++calls.status) ?? {}) }),
  };
  return { t, calls };
}
const oneMemory = JSON.stringify({ memories: [{ summary: "Compost turning schedule", cues: ["compost"] }] });

test("a changed or ended sign-in ends a restore at once, though it has no status", async () => {
  for (const kind of ["changed", "signedOut", "session"]) {
    const { t, calls } = scripted({ piece: async () => { throw Object.assign(new Error("signed in as someone else"), { status: 0, kind }); } });
    await assert.rejects(restoreFile(oneMemory, t, { sleep: instant }), /someone else/);
    assert.equal(calls.piece, 1, `${kind}: nothing was sent again`);
  }
  // A timeout is still tried again.
  const { t, calls } = scripted({ piece: async (_n, call) => { if (call === 1) throw Object.assign(new Error("timed out"), { status: 0, kind: "timeout" }); return { state: "done", result: {} }; },
    status: call => (call === 1 ? {} : { status: "done", done: [0] }) });
  await restoreFile(oneMemory, t, { sleep: instant });
  assert.equal(calls.piece, 2);
});

test("a restore called off sends nothing more, and a run that is gone is not started again", async () => {
  let wanted = true;
  const { t, calls } = scripted({ piece: async () => { wanted = false; return { state: "working" }; } });
  await assert.rejects(restoreFile(oneMemory, t, { sleep: instant, live: () => wanted }), (e: unknown) => e instanceof RestoreCancelled);
  assert.deepEqual([calls.piece, calls.status], [1, 0]);
  const gone = scripted({ piece: async () => { throw Object.assign(new Error("no restore with that id"), { status: 404 }); } });
  await assert.rejects(restoreFile(oneMemory, gone.t, { sleep: instant }), /no restore/);
  assert.deepEqual([gone.calls.start, gone.calls.piece], [1, 1], "a 404 alone does not start a new run");
});

test("a failure nobody waited for is sent again when it may pass, and ends the restore when it can't", async () => {
  const passing = scripted({
    piece: async (_n, call) => (call === 1 ? { state: "working" } : { state: "done", result: {} }),
    status: call => (call === 1 ? { failed: [{ piece: 0, code: "conflict", final: false, message: "piece 1 could not be saved this time" }] } : { status: "done", done: [0] }),
  });
  await restoreFile(oneMemory, passing.t, { sleep: instant });
  assert.equal(passing.calls.piece, 2, "the piece was sent again");
  const full = scripted({
    piece: async () => ({ state: "working" }),
    status: () => ({ failed: [{ piece: 0, code: "cap_full", final: true, message: "this brain holds at most 5 active memories; archive some memories" }] }),
  });
  await assert.rejects(restoreFile(oneMemory, full.t, { sleep: instant }), /archive some/);
  assert.deepEqual([full.calls.piece, full.calls.status], [1, 1], "no request that can't succeed was sent again");
});

test("a failed piece's code holds nothing of the file", async () => {
  const { db, id } = await fixture();
  const brain = new Brain(db, id, createEmbedder("hash"), { semanticThreshold: 0.45, sweepLimit: 5, maxMemories: 1 });
  const run = await brain.startImportRun({ fingerprint: "f".repeat(64), pieces: 1, memory_pieces: 1, memories: 2 });
  const secret = { memories: [{ summary: "Private orchard lease terms", cues: ["orchard lease"] }, { summary: "Private vineyard lease terms", cues: ["vineyard lease"] }] };
  await assert.rejects(brain.importPiece(run.id, 0, secret), /at most 1/);
  const { data } = await db.from("import_run_pieces").select("result, last_error").eq("run_id", run.id).single();
  assert.deepEqual(data, { result: null, last_error: "cap_full" });
  const status = await brain.importRunStatus(run.id);
  assert.equal(status.failed.length, 1);
  assert.equal(status.failed[0].final, true);
  assert.doesNotMatch(JSON.stringify(status), /orchard|vineyard/i);
});
