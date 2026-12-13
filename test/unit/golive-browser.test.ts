// The go-live check's browser items, run in headless Chrome against the fixture
// site. Every outside request the bad fixture makes is recorded and blocked, so
// nothing leaves 127.0.0.1. GitHub's Ubuntu runners have Chrome, so in CI
// (CI=true) a missing Chrome fails; elsewhere the test is skipped and says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { browserChecks, findChrome } from "../../.claude/skills/golive-check/scanner/browser-checks.js";
import { startFixtureSite } from "../../.claude/skills/golive-check/scanner/fixtures/site.js";
import type { Result } from "../../.claude/skills/golive-check/scanner/types.js";

const chromePath = findChrome();
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

const NOTICE = "Accounts are stored with Supabase. We don't use your memories to train AI models.";
const IDS = ["1.6", "2.1", "2.2", "2.3", "2.4", "3.1", "4.1", "5.1", "6.6", "12.3"];
const show = (r: Record<string, Result>) => Object.entries(r).map(([id, x]) => `${id} ${x.status}: ${x.summary} | ${x.evidence.slice(0, 4).join(" | ")}`).join("\n");

test("browser checks catch every planted violation on the bad fixture", { skip, timeout: 180_000 }, async () => {
  const site = await startFixtureSite("bad");
  try {
    const r = await browserChecks({ target: site.base, chromePath: chromePath!, notice: NOTICE });
    for (const id of [...IDS, "3.4"]) assert.equal(r[id]?.status, "fail", `${id} should fail\n${show(r)}`);
    assert.match(r["2.1"].evidence.join(), /googletagmanager\.com/);
    assert.match(r["3.1"].evidence.join(), /fonts\.googleapis\.com/);
    assert.match(r["2.2"].evidence.join(), /_ga/);
    assert.match(r["5.1"].evidence.join("\n"), /image-alt/);
    assert.match(r["5.1"].evidence.join("\n"), /html-has-lang/);
    assert.equal(r["4.3"], undefined, "signed-in items need an account");
  } finally { await site.stop(); }
});

test("browser checks pass the clean fixture", { skip, timeout: 180_000 }, async () => {
  const site = await startFixtureSite("good");
  try {
    const r = await browserChecks({ target: site.base, chromePath: chromePath!, notice: NOTICE });
    for (const id of IDS) assert.equal(r[id]?.status, "pass", `${id} should pass\n${show(r)}`);
    assert.equal(r["3.4"].status, "info", "the clean page contacts no outside origin");
  } finally { await site.stop(); }
});
