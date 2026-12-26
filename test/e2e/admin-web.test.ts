import { test } from "node:test";
import { act } from "react";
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
      counters_pending: loads === 2,
      embeddings: loads === 3 ? null : {
        sweep: { calls: 5, input_tokens: 1000000, failures: 1, estimated_cost_usd: 0.13 },
        recall: { calls: 1, input_tokens: 1, failures: 0, estimated_cost_usd: 0.00000013 },
        write: { calls: 0, input_tokens: 0, failures: 0, estimated_cost_usd: 0 },
        backfill: { calls: 2, input_tokens: 500000, failures: 0, estimated_cost_usd: 0.065 },
      },
      accounts: 10, active_1d: 2, active_7d: 3, active_30d: 4, connected_apps: 17, db_bytes: 1048576,
      distribution: [2, 3, 2, 3], operations: [{ operation: "recall", calls: 10, refused: 2, failures: 1, elapsed_ms: 900 }],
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
    const page = byTest("admin-page")!;
    assert.match(page.textContent!, /connected apps/);
    assert.doesNotMatch(page.textContent!, /models/i);
    assert.equal(page.querySelector('[data-label="Refusals"]')?.textContent, "0");
    assert.equal(page.querySelector('tr:nth-child(2) [data-label="Refusals"]')?.textContent, "2");
    assert.equal(page.querySelector('[data-label="Server failures"].admin-errors')?.textContent, "1");
    assert.match(byTest("admin-pending")!.textContent!, /Showing saved totals/);
    const card = byTest("admin-embeddings")!;
    assert.equal(card.querySelector("dd")?.textContent, "$0.19500013");
    assert.deepEqual([...card.querySelectorAll("tbody tr")].map(tr =>
      [...tr.querySelectorAll("th,td")].map(cell => cell.textContent)), [
      ["Sweep", "5", "1,000,000", "1", "$0.13"],
      ["Recall", "1", "1", "0", "$0.00000013"],
      ["Write", "0", "0", "0", "$0.00"],
      ["Backfill", "2", "500,000", "0", "$0.065"],
    ]);
    await click(page.querySelector(".page-head button"));
    await until("successful refresh", () => loads === 3 && !byTest("admin-pending") && document.querySelector(".admin details"));
    const missing = byTest("admin-embeddings")!;
    assert.match(missing.textContent!, /Embedding usage unavailable/);
    assert.doesNotMatch(missing.textContent!, /\$/);
    assert.match(page.textContent!, /90 ms/);
    assert.match(page.textContent!, /1 MiB/);
    await click(page.querySelector(".page-head button"));
    await until("embedding usage restored", () => byTest("admin-embeddings")?.querySelector("dd")?.textContent === "$0.19500013");
    assert.ok(!document.body.innerHTML.includes(EMAIL));
    assert.ok(document.querySelector('a[href="/admin"]'));
  } finally { await stopApp(); }

  owner = false;
  await startApp(opts);
  try {
    await until("non-owner redirected", () => location.pathname === "/memories" && document.querySelector(".shell"));
    assert.equal(document.querySelector('a[href="/admin"]'), null);
    assert.equal(byTest("admin-page"), null);
    assert.equal(loads, 4);
  } finally { await stopApp(); }
});

test("the owner must confirm before sending sweep data to OpenAI", async () => {
  const writes: unknown[] = [];
  const fresh = fakeSession({ sid: "temporary", n: 2 });
  fake.refresh = () => json(fresh);
  let enabled = false;
  fake.api = (path, init) => {
    if (path === "/me") return json(fakeMe({ is_admin: true }));
    if (path === "/admin/recall") {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (body.enabled && new Headers(init.headers).get("X-Reauth") !== fresh.access_token)
          return json({ error: "Sign in again", code: "reauth_required" }, 403);
        writes.push(body);
        enabled = body.enabled;
      }
      return json({ enabled, locked: false, changed_at: "2026-12-23T02:00:00Z", changed_by: "you" });
    }
  };
  await startApp({ url: "https://brain.example.test/admin", session: fakeSession() });
  try {
    const toggle = () => byTest("admin-recall")?.querySelector("button");
    await until("recall control", toggle);
    let prompt = "";
    window.confirm = question => { prompt = String(question); return false; };
    await click(toggle());
    assert.match(prompt, /every account that agreed.*sweep messages.*leave this server.*OpenAI/);
    assert.deepEqual(writes, []);
    window.confirm = () => true;
    await click(toggle());
    const box = await until("password", () => byTest("reauth-password"));
    assert.deepEqual(writes, []);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(box, "synthetic");
      box.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await click(byTest("reauth-confirm"));
    await until("on", () => toggle()?.textContent === "Turn off");
    assert.match(byTest("admin-recall")!.textContent!, /Last changed by you/);
    window.confirm = () => false;
    await click(toggle());
    await until("off", () => toggle()?.textContent === "Turn on");
    assert.deepEqual(writes, [{ enabled: true, confirmed: true }, { enabled: false, confirmed: false }]);
    assert.ok(!document.body.innerHTML.includes(EMAIL));
  } finally { await stopApp(); }
});

test("an unreadable switch warns the owner about local fallback without exposing database errors", async () => {
  fake.api = path => {
    if (path === "/me") return json(fakeMe({ is_admin: true }));
    if (path === "/admin/recall") return json({ error: EMAIL, code: "recall_degraded" }, 503);
  };
  await startApp({ url: "https://brain.example.test/admin", session: fakeSession() });
  try {
    const alert = await until("fallback notice", () => byTest("admin-recall")?.querySelector('[role="alert"]'));
    assert.match(alert.textContent!, /MiniLM.*20270111000000/);
    assert.ok(!alert.textContent!.includes(EMAIL));
    assert.equal(byTest("admin-recall")?.querySelector("button"), null);
  } finally { await stopApp(); }
});
