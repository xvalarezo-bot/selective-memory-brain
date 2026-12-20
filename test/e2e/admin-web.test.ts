import { test } from "node:test";
import assert from "node:assert/strict";
import { fake, fakeMe, fakeSession, json, startApp, stopApp, until, click, byTest, EMAIL } from "./fake-app.js";

test("admin hides private fields, offers retry and shows daily totals only for the owner", async () => {
  let owner = true;
  let loads = 0;
  fake.api = path => {
    if (path === "/me") return json(fakeMe({ is_admin: owner }));
    if (path !== "/admin") return;
    if (++loads === 1) return json({ error: "private raw detail" }, 503);
    return json({
      accounts: 10, active_1d: 2, active_7d: 3, active_30d: 4, models: 17, db_bytes: 1048576,
      distribution: [2, 3, 2, 3], operations: [{ operation: "recall", calls: 10, errors: 1, elapsed_ms: 900 }],
      days: Array.from({ length: 30 }, (_, i) => ({ day: "2026-11-" + String(i + 1).padStart(2, "0"), signups: 0, memories: i })),
    });
  };
  const opts = { url: "https://brain.example.test/admin", session: fakeSession() };
  await startApp(opts);
  try {
    const retry = await until("admin retry", () => byTest("error-retry"));
    assert.ok(!document.body.textContent?.includes("private raw detail"));
    await click(retry);
    await until("aggregate table", () => document.querySelector(".admin details"));
    assert.equal(document.querySelectorAll(".admin details tbody tr").length, 30);
    assert.match(byTest("admin-page")!.textContent!, /90 ms/);
    assert.ok(!document.body.innerHTML.includes(EMAIL));
    assert.ok(document.querySelector('a[href="/admin"]'));
  } finally { await stopApp(); }

  owner = false;
  await startApp(opts);
  try {
    await until("non-owner redirected", () => location.pathname === "/memories" && document.querySelector(".shell"));
    assert.equal(document.querySelector('a[href="/admin"]'), null);
    assert.equal(byTest("admin-page"), null);
    assert.equal(loads, 2);
  } finally { await stopApp(); }
});
