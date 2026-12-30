// What an account that accepted an earlier version sees once the versions
// change: a note over a working app, that can be put aside and is back at the
// next opening. The real app in a made-up browser, against made-up answers.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fake, fakeMe, fakeSession, json, mount, unmount, startApp, stopApp, until, click, button, byTest } from "../e2e/fake-app.js";

const sent: string[] = [];
fake.api = async (path, init) => {
  if (init.method !== "GET") sent.push(`${init.method} ${path}`);
  if (path === "/me") return json(fakeMe({ tour_done: true, legal: { blocked: false, ask: true, terms: "t", privacy: "p" } }));
};
after(async () => { await stopApp(); });

test("an existing account is told about the new age, keeps working without accepting, and Not now holds until the app is opened again", async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession(), before: () => localStorage.setItem("lang", "en") });
  const note = async () => (await until("the note", () => byTest("legal-note"))).textContent!;
  const words = await note();
  assert.match(words, /New accounts are now only for people 18 or older; yours stays open\./);
  assert.match(words, /I'm 18 or older, and I agree to the Terms/);
  assert.ok(document.querySelector(".shell") && !byTest("beta-gate"), "the app is open, behind no gate");

  await click(button("Not now"));
  assert.equal(byTest("legal-note"), null);
  await click(document.querySelector('a[href="/profile"]'));
  assert.equal(window.location.pathname, "/profile");
  assert.equal(byTest("legal-note"), null, "not on the next screen either");

  await unmount(); localStorage.setItem("lang", "es"); await mount();
  const es = await note();
  assert.match(es, /Las cuentas nuevas ahora son solo para personas de 18 años o más; la tuya sigue abierta\./);
  assert.match(es, /Tengo 18 años o más y acepto los Términos/);
  await click(button("Ahora no"));
  assert.equal(byTest("legal-note"), null);
  assert.deepEqual(sent.filter(s => /legal/.test(s)), [], "putting it aside accepts nothing");
});
