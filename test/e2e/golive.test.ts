// Runs the whole go-live check once against the real app and a local Supabase
// stack, with one synthetic account that it deletes at the end. This test checks
// that every part of the check ran and left nothing behind; it does not require
// the app to pass, because the report's findings are for the owner to act on.
// The report is printed so the run's findings show in the CI log.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { CATALOG } from "../../.claude/skills/golive-check/scanner/catalog.js";
import { findChrome } from "../../.claude/skills/golive-check/scanner/browser-checks.js";
import { markdown, verdict } from "../../.claude/skills/golive-check/scanner/report.js";
import { runScan, SIGNOFFS_PATH } from "../../.claude/skills/golive-check/scanner/run.js";
import { readFileSync } from "node:fs";
import { admin, startServer, type Harness } from "./harness.js";

const chromePath = findChrome();
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h?.stop(); });

test("the go-live check runs end to end on synthetic data and cleans up", { timeout: 300_000 }, async () => {
  const usersBefore = await syntheticUsers();
  const { findings, info } = await runScan({
    repo: ".", target: h.base, chromePath: chromePath ?? null,
    signOffs: JSON.parse(readFileSync(SIGNOFFS_PATH, "utf8")),
    account: { supabaseUrl: process.env.SUPABASE_URL!, anonKey: process.env.SUPABASE_ANON_KEY!, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY! },
  });
  console.log(markdown(findings, info));
  console.log(`GOLIVE VERDICT: ${verdict(findings).line}`);

  assert.equal(findings.length, CATALOG.length, "every item is in the report");
  assert.ok(!info.notes.some(n => /stopped early/.test(n)), `no live check stopped early: ${info.notes.join(" | ")}`);
  assert.ok(!info.notes.some(n => /Ignored a sign-off/.test(n)), `every sign-off in the repo's file counts: ${info.notes.join(" | ")}`);
  for (const f of findings.filter(f => f.method === "account")) assert.notEqual(f.status, "not_run", `${f.id} ran: ${f.summary}`);
  if (chromePath) for (const f of findings.filter(f => f.method === "browser")) assert.notEqual(f.status, "not_run", `${f.id} ran: ${f.summary}`);
  for (const f of findings.filter(f => f.tag === "HUMAN" || f.tag === "LAWYER")) assert.equal(f.status, "review", `${f.id} waits on a person`);
  for (const f of findings.filter(f => f.status !== "not_run" && (f.method === "account" || f.method === "browser" || f.method === "http")))
    assert.ok(f.evidence.length, `${f.id} gives evidence`);
  assert.equal(await syntheticUsers(), usersBefore, "the synthetic account is gone");
});

async function syntheticUsers(): Promise<number> {
  let n = 0;
  for (let page = 1; ; page++) {
    const { data, error } = await admin().auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    n += data.users.filter(u => u.email?.startsWith("golive-")).length;
    if (data.users.length < 1000) return n;
  }
}
