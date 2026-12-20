import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../../src/app.js";
import { adminOwnerId } from "../../src/config.js";
import { countCall } from "../../src/admin.js";
import { testConfig } from "./helpers.js";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const secret = "never-return@example.test";
const overview = {
  accounts: 2, models: 3, distribution: [1, 0, 0, 1], db_bytes: 1000,
  active_1d: 1, active_7d: 2, active_30d: 2,
  operations: [{ operation: "write", calls: 1, elapsed_ms: 500, errors: 0, argument: secret }],
  days: Array.from({ length: 30 }, (_, i) => ({
    day: "2026-11-" + String(i + 1).padStart(2, "0"), memories: 0, signups: 0, summary: secret,
  })),
  email: secret, owner_id: owner,
};

test("admin accepts a single configured UUID and defaults off", () => {
  assert.equal(adminOwnerId(undefined), undefined);
  assert.equal(adminOwnerId("  "), undefined);
  assert.equal(adminOwnerId(" " + owner.toUpperCase()), owner);
  for (const v of ["*", secret, owner + "," + owner]) assert.throws(() => adminOwnerId(v), /ADMIN_OWNER_ID/);
});

test("only the server's configured user gets the allowlisted admin report", async t => {
  let reads = 0;
  let data: unknown = overview;
  const db = {
    auth: { getUser: async (id: string) => ({ data: { user: { id, user_metadata: { is_admin: true } } } }) },
    from: () => ({
      select() { return this; }, eq() { return this; }, in() { return this; },
      limit() { return { data: [{}] }; },
    }),
    rpc(name: string) {
      assert.equal(name, "admin_overview");
      reads++;
      if (!data) throw new Error(secret);
      return { data };
    },
  };
  async function run(id?: string) {
    const server = createApp({ cfg: testConfig({ adminOwnerId: id }), db: db as any }).listen(0, "127.0.0.1");
    t.after(() => { server.close(); });
    await new Promise(r => server.once("listening", r));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    assert.ok(!(await (await fetch(base + "/config.js")).text()).includes(owner));
    return (jwt?: string) => fetch(base + "/api/admin?owner_id=" + owner, {
      headers: jwt ? { authorization: "Bearer " + jwt } : {},
    });
  }
  const get = await run(owner);
  assert.equal((await get()).status, 401);
  assert.equal((await get("smb_personal")).status, 401);
  assert.equal((await get("another-user")).status, 404);
  assert.equal((await (await run())(owner)).status, 404);
  assert.equal(reads, 0);
  const response = await get(owner);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const report = await response.json();
  assert.equal(report.accounts, 2);
  assert.doesNotMatch(JSON.stringify(report), /never-return|owner_id|summary|email|argument/);
  for (const invalid of [null, { ...overview, operations: [{ ...overview.operations[0], operation: secret }] }]) {
    data = invalid;
    const r = await get(owner);
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: "metrics unavailable" });
  }
});

test("counting uses only fixed aggregate fields and tolerates an unavailable database", async () => {
  let seen;
  const db = { rpc(name: string, row: unknown) { seen = [name, row]; throw new Error("unavailable"); } };
  await countCall(db as any, "recall", true, 42.2);
  assert.deepEqual(seen, ["admin_count", { p_operation: "recall", p_failed: true, p_ms: 42 }]);
});
