// The database client sends a request again only for pgvector's own error about
// an index entry a cleanup has just emptied (src/db.ts). The database is a
// stand-in here; test/e2e/retry-save.test.ts uses a real one.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { RETRY_WAITS_MS, RETRY_WITHIN_MS, connect, emptiedIndexEntry } from "../../src/db.js";

type Step = () => Response | Promise<Response>;
const answer = (body: unknown, status: number): Step => () => Response.json(body, { status });
const ERROR = { code: "22000", details: null, hint: null, message: "different vector dimensions 384 and 0" };
const OTHER = { code: "23505", details: null, hint: null, message: "duplicate key value violates unique constraint" };
const emptied = answer(ERROR, 400), other = answer(OTHER, 409), saved = answer({ outcome: "saved" }, 200);
const lost: Step = () => { throw new TypeError("fetch failed"); };

/** The client the server makes, with a database that gives these answers in turn. */
function client(t: TestContext, steps: Step[]) {
  const sent: { url: string; method?: string; headers: unknown; body: unknown }[] = [], at: number[] = [], logged: string[] = [];
  t.mock.method(console, "warn", (line: string) => { logged.push(line); });
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    sent.push({ url: String(url), method: init?.method, headers: [...new Headers(init?.headers)], body: init?.body });
    at.push(Date.now());
    assert.ok(steps[sent.length - 1], `request ${sent.length} was not expected`);
    return steps[sent.length - 1]();
  });
  return { db: connect("https://example.invalid", "synthetic"), sent, at, logged };
}
const save = (db: ReturnType<typeof connect>) => db.rpc("memory_write_batch", { p_owner: "a", p_ops: [{ summary: "made up" }] });

for (const [name, steps, want, logs] of [
  ["no error", [saved], "saved", []],
  ["once, then saved", [emptied, saved], "saved", ["again"]],
  ["twice, then saved", [emptied, emptied, saved], "saved", ["again", "again"]],
  ["every time: the last error is handed back", [emptied, emptied, emptied], ERROR, ["again", "again", "giving up"]],
  ["once, then another error: that one is handed back", [emptied, other], OTHER, ["again"]],
  ["another error first", [other], OTHER, []],
  ["the answer is lost: it may have been saved, so it isn't sent again", [lost], "TypeError: fetch failed", []],
  ["once, then the answer is lost: the same", [emptied, lost], "TypeError: fetch failed", ["again"]],
] as [string, Step[], unknown, string[]][]) test(`a save that meets the error: ${name}`, async t => {
  const { db, sent, at, logged } = client(t, steps);
  const { data, error } = await save(db);
  if (want === "saved") { assert.equal(error, null); assert.deepEqual(data, { outcome: "saved" }); }
  else {
    assert.equal(data, null);
    if (typeof want === "string") assert.equal(error!.message, want);
    else assert.deepEqual({ code: error!.code, details: error!.details, hint: error!.hint, message: error!.message }, want);
  }
  assert.equal(sent.length, steps.length, "every answer was asked for, and no more");
  for (const s of sent) assert.deepEqual(s, sent[0], "the very same request");
  at.slice(1).forEach((x, i) => assert.ok(x - at[i] >= RETRY_WAITS_MS[i] - 2, `wait ${i + 1}`));
  assert.deepEqual(logged.map(l => l.replace(/^.*, (sending it )?/, "")), logs);
});

test("the exact error, in both sizes and either order, and nothing that only looks like it", async t => {
  const is = (message: unknown, code: unknown = "22000") => emptiedIndexEntry({ code, message });
  for (const m of ["different halfvec dimensions 3072 and 0", "different halfvec dimensions 0 and 3072",
    "different vector dimensions 384 and 0", "different vector dimensions 0 and 384"]) assert.equal(is(m), true, m);
  for (const [m, code] of [
    ["different halfvec dimensions 3072 and 384"], ["different vector dimensions 384 and 3072"], ["different vector dimensions 384 and 1"],
    ["different vector dimensions 3072 and 0"], ["different halfvec dimensions 384 and 0"], ["different vector dimensions 1536 and 0"],
    ["different vector dimensions 0 and 0"], ["different sparsevec dimensions 384 and 0"], ["expected 384 dimensions, not 0"],
    ["save: different vector dimensions 384 and 0"], ["different vector dimensions 384 and 0."], ["different vector dimensions 384 and 01"],
    ["Different vector dimensions 384 and 0"], [""], [null], [["different vector dimensions 384 and 0"]],
    ["different vector dimensions 384 and 0", "P0001"], ["different vector dimensions 384 and 0", "XX000"],
    ["different vector dimensions 384 and 0", 22000], ["different vector dimensions 384 and 0", null],
  ] as [unknown, unknown?][]) assert.equal(is(m, code === undefined ? "22000" : code), false, `${m} ${code}`);
  for (const e of [null, undefined, "different vector dimensions 384 and 0", [], 0]) assert.equal(emptiedIndexEntry(e), false);

  // Through the client: one request, and the answer as it came.
  for (const [what, step] of [
    ["the words in another field", answer({ code: "22000", message: "another problem", details: ERROR.message }, 400)],
    ["a deadlock", answer({ code: "40P01", message: "deadlock detected" }, 500)],
    ["a statement stopped for taking too long", answer({ code: "57014", message: "canceling statement due to statement timeout" }, 500)],
    ["cues that lack a larger vector", answer({ code: "SMBRI", message: "recall_incomplete" }, 400)],
    ["a list", answer([ERROR], 400)],
    ["an answer that isn't JSON", () => new Response(`<html>${ERROR.message}</html>`, { status: 502 })],
    ["an empty answer", () => new Response("", { status: 500 })],
    ["a good answer that holds the same words", answer(ERROR, 200)],
  ] as [string, Step][]) await t.test(what, async t => {
    const { db, sent, logged } = client(t, [step]);
    const r = await save(db), plain = await step();
    assert.equal(sent.length, 1);
    assert.deepEqual(logged, []);
    assert.equal(r.status, plain.status);
    if (plain.ok) assert.deepEqual(r.data, ERROR); else assert.ok(r.error);
  });
});

test("an update made without a function is sent again as it was, and only its path is logged", async t => {
  const { db, sent, logged } = client(t, [emptied, () => new Response(null, { status: 204 })]);
  const { error } = await db.from("memory_cues").update({ fired_at: "2026-12-28T00:00:00Z" }).in("id", ["private-id"]).is("fired_at", null);
  assert.equal(error, null);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].method, "PATCH");
  assert.deepEqual(sent[1], sent[0]);
  assert.deepEqual(logged, ["vector index entry emptied by a cleanup: /rest/v1/memory_cues, try 1, sending it again"]);
});

test("a try that took long is the last one", async t => {
  let now = performance.now();
  const { db, sent, logged } = client(t, [() => { now += RETRY_WITHIN_MS; return emptied(); }]);
  t.mock.method(performance, "now", () => now);
  assert.equal((await save(db)).error!.message, ERROR.message);
  assert.equal(sent.length, 1);
  assert.match(logged[0], /try 1, giving up$/);
});

test("a try is never started late, however late the wait before it ends", async t => {
  for (const late of [1, 2]) await t.test(`the wait after try ${late}`, async t => {
    let now = performance.now(), waits = 0;
    const { db, sent, logged } = client(t, [emptied, emptied].slice(0, late));
    t.mock.method(performance, "now", () => now);
    // The server was busy: the timer asked for a short wait and rang after the time was up.
    t.mock.method(globalThis, "setTimeout", (f: () => void) => { if (++waits === late) now += RETRY_WITHIN_MS + 1; setImmediate(f); });
    assert.equal((await save(db)).error!.message, ERROR.message);
    assert.equal(sent.length, late);
    assert.match(logged.at(-1)!, new RegExp(`try ${late}, too late, giving up$`));
  });
});

test("a caller that stopped waiting is not saved for behind its back", async t => {
  const stop = new AbortController();
  const { db, sent } = client(t, [() => { setTimeout(() => stop.abort(), 10); return emptied(); }]);
  const { error } = await save(db).abortSignal(stop.signal);
  assert.match(error!.message, /AbortError/);
  assert.equal(sent.length, 1);
});

test("every client that writes memories is made by connect()", () => {
  const files = ["src", "scripts"].flatMap(d => readdirSync(d).filter(f => f.endsWith(".ts")).map(f => `${d}/${f}`));
  // openai-carry-over.ts writes one consent row and reads the rest.
  assert.deepEqual(files.filter(f => /\bcreateClient\(/.test(readFileSync(f, "utf8"))), ["src/db.ts", "scripts/openai-carry-over.ts"]);
});

test("a cue is written only by a function that checks in the same step what the save depends on", () => {
  // Claims are the exception: each is one UPDATE that says which cues, whose and held by whom.
  const files = ["src", "scripts"].flatMap(d => readdirSync(d).filter(f => f.endsWith(".ts")).map(f => `${d}/${f}`));
  const writes = files.flatMap(f => [...readFileSync(f, "utf8").matchAll(/from\("memory_cues"\)\s*\.(insert|upsert|update|delete)\(([^)]*)/g)].map(m => `${f}: ${m[1]} ${m[2]}`));
  assert.deepEqual(writes, ["src/recall-fill.ts: update { large_claimed_at: claim }", "src/recall-fill.ts: update { large_claimed_at: null }"]);
});
