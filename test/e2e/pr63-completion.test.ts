// PR 63, review round 2: runs each account-deletion scenario in
// pr63-completion.scenario.ts in a fresh process, since a deletion signs the
// page out for good. All requests and sessions are synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("./pr63-completion.scenario.ts", import.meta.url));
const scenarios: Record<string, string> = {
  navigate: "leaving Privacy after confirming with the password",
  stay: "staying on Privacy after confirming with the password",
  direct: "leaving Privacy after a deletion that needed no password",
  signedOut: "signing out before the deletion finishes",
  unreadable: "one failed read of the sign-in",
  stuck: "a sign-in that stays unreadable, then Check again",
  delayed: "a manual check for A returns after B signs in",
  failed: "a failed check for A returns after B signs in",
  unavailable: "B signs in while session reads still fail",
  stuckOther: "a sign-in that stays unreadable, then another account",
};

for (const [scenario, what] of Object.entries(scenarios)) {
  test(`account deletion finishes safely after ${what}`, () => {
    // A plain run of the file, not a nested test runner (which would skip it).
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", TSX_TSCONFIG_PATH: "web/tsconfig.json", SCENARIO: scenario };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["--test-reporter=tap", "--import", "tsx", file], {
      env,
      encoding: "utf8", timeout: 90_000,
    });
    const out = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.status, 0, out);
    assert.match(out, /# pass 1\b/, out);
  });
}
