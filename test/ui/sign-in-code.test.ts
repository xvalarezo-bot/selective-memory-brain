// A sign-in link that this browser asked for comes back with a code too, and asks for no
// new password.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { byTest, fake, fakeSession, json, startApp, stopApp, until, STORAGE_KEY } from "../e2e/fake-app.js";

after(stopApp);
test("a sign-in link's code opens the app", async () => {
  fake.refresh = () => json(fakeSession({ sid: "sid-code" }));   // the exchange
  await startApp({ url: "https://brain.example.test/?code=00000000-0000-4000-8000-0000000000cc", before: () => { localStorage.setItem(`${STORAGE_KEY}-code-verifier`, JSON.stringify(`${"v".repeat(56)}`)); } });
  await until("the app", () => document.querySelector(".shell")); assert.equal(byTest("recover-page"), null); assert.equal(localStorage.getItem("password-recovery"), null);
});
