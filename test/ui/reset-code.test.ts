// A password reset link that this browser asked for comes back with a code, used once as
// the app starts: every window then asks for the new password.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { byTest, fake, fakeSession, json, mount, startApp, stopApp, unmount, until, writesTo, STORAGE_KEY, USER_ID } from "../e2e/fake-app.js";

after(stopApp);
let written: string[] = [];
test("a reset link's code: this window asks for the new password, and so does any other", async () => {
  fake.refresh = () => json(fakeSession({ sid: "sid-code" }));   // the exchange
  await startApp({ url: "https://brain.example.test/?code=00000000-0000-4000-8000-0000000000cc", before: () => { localStorage.setItem(`${STORAGE_KEY}-code-verifier`, JSON.stringify(`${"v".repeat(56)}/recovery`)); written = writesTo("password-recovery"); } });
  await until("the new password's screen", () => byTest("recover-page")); assert.equal(localStorage.getItem("password-recovery"), `${USER_ID}:sid-code`);
  assert.equal(written[0], `password-recovery, with ${STORAGE_KEY} absent`, "no window can read the sign-in without the mark");
  // Another window: it kept nothing of its own.
  await unmount(); sessionStorage.clear(); fake.calls = []; await mount(); await until("the new password's screen", () => byTest("recover-page")); assert.deepEqual(fake.calls.map(c => c.path).filter(p => p !== "/tokens"), []);
});
