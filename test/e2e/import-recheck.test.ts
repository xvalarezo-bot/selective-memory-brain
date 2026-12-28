// Importing asks for a recent sign-in at every step that saves something. The
// whole table, against the real server and the local database: each step, with
// the page's own sign-in recent or not, and with each kind of second sign-in.
// What a refused step leaves behind is checked too: nothing. Synthetic only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { admin, freshSignIn, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { restoreFile, type RestoreTransport } from "../../web/src/restore.js";

let recent: Harness, strict: Harness;
/** On `strict` a sign-in is recent for this long. */
const RECENT_MS = 5_000;
before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.SUPABASE_URL!).hostname));
  recent = await startServer();
  strict = await startServer({ reauthWindowMs: RECENT_MS, rateLimits: { apiPerMinute: 100_000, mcpPerMinute: 100_000, sweepPerMinute: 100_000, wakePerMinute: 100_000, importPerHour: 3 } });
});
after(async () => { await recent.stop(); await strict.stop(); });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const memories = async (u: User) => (await admin().from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id)).count!;
const runs = async (u: User) => (await admin().from("import_runs").select("id, status").eq("owner_id", u.id)).data!;
const sha = () => randomUUID().replaceAll("-", "").repeat(2);
const start = (fingerprint: string) => ({ fingerprint, pieces: 2, memory_pieces: 2, memories: 2 });
const piece = (n: number) => ({ memories: [{ id: randomUUID(), summary: `Synthetic: jar ${n} is on the shelf`, cues: [`jar ${n}`] }] });
const send = (s: Harness, u: User, path: string, body: unknown, method = "POST", fresh?: string) =>
  web(s, u, path, { method, body, reauth: "none", ...(fresh ? { headers: { "X-Reauth": fresh } } : {}) });

/** Each step that saves, sent once; what it needs first is set up on the other server. */
const STEPS: Record<string, { prepare?: (u: User) => Promise<string>; go: (u: User, on: Harness, id: string, fresh?: string) => Promise<{ status: number; body: any }>; saves: number }> = {
  "a whole file": { saves: 1, go: (u, s, _id, f) => send(s, u, "/import", piece(1), "POST", f) },
  "starting a restore": { saves: 0, go: (u, s, _id, f) => send(s, u, "/import/runs", start(sha()), "POST", f) },
  "picking one up": { saves: 0, prepare: async u => { const f = sha(); assert.equal((await send(recent, u, "/import/runs", start(f))).status, 200); return f; },
    go: (u, s, id, f) => send(s, u, "/import/runs", start(id), "POST", f) },
  "a piece": { saves: 1, prepare: async u => { const r = await send(recent, u, "/import/runs", start(sha())); assert.equal(r.status, 200); return (r.body as any).id; },
    go: (u, s, id, f) => send(s, u, `/import/runs/${id}/pieces/0`, piece(0), "PUT", f) },
};

for (const [name, step] of Object.entries(STEPS)) {
  test(`${name}: only on a recent sign-in of the same account`, async t => {
    const other = await signUp();
    const old = await signUp();
    const id = await step.prepare?.(old) ?? "";
    const stale = await freshSignIn(old);
    await sleep(RECENT_MS + 1_500);
    const before = { memories: await memories(old), runs: await runs(old) };
    const refused: [string, () => Promise<string | undefined>][] = [
      ["no second sign-in", async () => undefined],
      ["a second sign-in that is no longer recent", async () => stale],
      ["another account's, just made", () => freshSignIn(other)],
      ["something that isn't one", async () => "not-a-sign-in"],
    ];
    for (const [what, make] of refused) await t.test(`${what}: refused`, async () => {
      const r = await step.go(old, strict, id, await make());
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.equal(r.body.code, "reauth_required");
      assert.deepEqual({ memories: await memories(old), runs: await runs(old) }, before, "and nothing changed");
    });
    // Four refusals, with three imports an hour allowed: a refused one never used the allowance.
    await t.test("a fresh one of the same account: goes through", async () => {
      const r = await step.go(old, strict, id, await freshSignIn(old));
      assert.ok([200, 202].includes(r.status), JSON.stringify(r.body));
      assert.equal(await memories(old), before.memories + step.saves);
    });
    await t.test("the page's own sign-in, while recent: goes through", async () => {
      const u = await signUp();
      const mine = await step.prepare?.(u) ?? "";
      const r = await step.go(u, recent, mine);
      assert.ok([200, 202].includes(r.status), JSON.stringify(r.body));
      assert.equal(await memories(u), step.saves);
    });
  });
}

test("another account's restore can't be written to, however fresh the sign-in", async () => {
  const [mine, other] = [await signUp(), await signUp()];
  const run = (await send(recent, mine, "/import/runs", start(sha()))).body as any;
  const r = await send(recent, other, `/import/runs/${run.id}/pieces/0`, piece(0), "PUT", await freshSignIn(other));
  assert.ok(r.status >= 400, String(r.status));
  assert.equal(await memories(mine) + await memories(other), 0);
});

test("a restore whose sign-in runs out partway is refused at one piece, keeps its place, and finishes with each memory once", async () => {
  const u = await signUp();
  // Three pieces, as the web app cuts them.
  const file = { memories: Array.from({ length: 450 }, (_, i) => ({ id: randomUUID(), summary: `Synthetic: crate ${i}`, type: "semantic", status: "active",
    memory_cues: [{ kind: "semantic", cue_text: `crate ${i}`, auto: false, fires_after: null, fires_until: null, fired_at: null }] })) };
  let fresh: string | undefined = await freshSignIn(u);
  const answers: string[] = [];
  const via = (stopAfter = Infinity): RestoreTransport => {
    const call = async (path: string, body: unknown, method: string) => {
      const r = await send(strict, u, path, body, method, fresh);
      if (method === "PUT") answers.push(`${path.split("/").pop()}:${r.status}`);
      if (r.status >= 300) throw Object.assign(new Error((r.body as any).code ?? JSON.stringify(r.body)), { status: r.status });
      return r.body as any;
    };
    return {
      start: body => call("/import/runs", body, "POST"),
      piece: async (id, n, body) => { if (n === stopAfter) await sleep(RECENT_MS + 1_500); return call(`/import/runs/${id}/pieces/${n}`, body, "PUT"); },
      status: async id => (await web(strict, u, `/import/runs/${id}`, { reauth: "none" })).body as any,
    };
  };
  await assert.rejects(restoreFile(JSON.stringify(file), via(2), { sleep: async () => {} }), /reauth_required/);
  assert.deepEqual(answers, ["0:200", "1:200", "2:403"]);
  assert.equal(await memories(u), 400, "what was saved stays");
  answers.length = 0;
  fresh = await freshSignIn(u);
  const r = await restoreFile(JSON.stringify(file), via(), { sleep: async () => {} });
  assert.deepEqual(answers, ["2:200"], "it went on from the piece that was refused");
  assert.equal(r.imported, 450);
  assert.equal(await memories(u), 450);
  assert.deepEqual((await runs(u)).map(x => x.status), ["done"]);
});
