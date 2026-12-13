// The go-live check's browser items, run in headless Chrome against the fixture
// site. Every outside request the bad fixture makes is recorded and blocked, so
// nothing leaves 127.0.0.1. GitHub's Ubuntu runners have Chrome, so in CI
// (CI=true) a missing Chrome fails; elsewhere the test is skipped and says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { browserChecks, findChrome } from "../../.claude/skills/golive-check/scanner/browser-checks.js";
import { startFixtureSite } from "../../.claude/skills/golive-check/scanner/fixtures/site.js";
import type { Result } from "../../.claude/skills/golive-check/scanner/types.js";
import { readFileSync } from "node:fs";
import { parseDraft } from "../../.claude/skills/golive-check/scanner/disclaimer.js";

const disclaimer = parseDraft(readFileSync(".claude/skills/golive-check/drafts/beta-disclaimer.json", "utf8"));
// The fixture "signs in" by opening its main screen; its consent screen is /connect.
const account = (base: string) => ({
  disclaimer,
  signIn: async (page: import("playwright-core").Page) => { await page.goto(`${base}/app`, { waitUntil: "domcontentloaded" }); },
  consentUrl: async () => `${base}/connect?client_id=fixture&code_challenge=abc&state=xyz`,
});

const chromePath = findChrome();
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

const NOTICE = "Accounts are stored with Supabase. We don't use your memories to train AI models.";
const IDS = ["1.6", "2.1", "2.2", "2.3", "2.4", "2.7", "3.1", "4.1", "4.3", "4.7", "5.1", "5.2", "6.6", "12.3"];
const show = (r: Record<string, Result>) => Object.entries(r).map(([id, x]) => `${id} ${x.status}: ${x.summary} | ${x.evidence.slice(0, 4).join(" | ")}`).join("\n");

test("browser checks catch every planted violation on the bad fixture", { skip, timeout: 300_000 }, async () => {
  const site = await startFixtureSite("bad");
  try {
    const r = await browserChecks({ target: site.base, chromePath: chromePath!, notice: NOTICE, ...account(site.base) });
    for (const id of [...IDS, "3.4"]) assert.equal(r[id]?.status, "fail", `${id} should fail\n${show(r)}`);
    assert.match(r["2.1"].evidence.join(), /googletagmanager\.com/);
    assert.match(r["3.1"].evidence.join(), /fonts\.googleapis\.com/);
    assert.match(r["2.2"].evidence.join(), /_ga/);
    assert.match(r["5.1"].evidence.join("\n"), /image-alt/);
    assert.match(r["5.1"].evidence.join("\n"), /html-has-lang/);
    assert.match(r["2.7"].evidence.join(), /_ga/);
    assert.match(r["4.7"].evidence.join(), /draft wording isn't on the screen/);
    const bare = await browserChecks({ target: site.base, chromePath: chromePath!, notice: NOTICE });
    assert.equal(bare["4.3"], undefined, "signed-in items need an account");
  } finally { await site.stop(); }
});

test("browser checks pass the clean fixture", { skip, timeout: 300_000 }, async () => {
  const site = await startFixtureSite("good");
  try {
    const r = await browserChecks({ target: site.base, chromePath: chromePath!, notice: NOTICE, ...account(site.base) });
    for (const id of IDS) assert.equal(r[id]?.status, "pass", `${id} should pass\n${show(r)}`);
    assert.equal(r["3.4"].status, "info", "the clean page contacts no outside origin");
    assert.match(r["4.7"].evidence.join(), /\(es\): shows the draft wording/);
    assert.doesNotMatch(r["4.7"].evidence.join(), /abc|xyz/, "the consent address is masked in the evidence");
  } finally { await site.stop(); }
});
