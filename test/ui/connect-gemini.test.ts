// Gemini has instructions of its own, and has to be told which app to use with
// an @. Whoever sets it up sees both, on the Connect page and in the welcome.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { STRINGS } from "../../web/src/i18n.js";
import { button, click, fake, fakeMe, fakeSession, json, mount, startApp, stopApp, unmount, until } from "../e2e/fake-app.js";

let onboarded = true;
fake.api = path => path === "/me" ? json(fakeMe({ settings: { paused: false, onboarded, review_writes: false }, tour_done: true })) : path === "/tokens" ? json({ personal: [], apps: [] }) : undefined;
after(stopApp);

async function check(lang: "en" | "es", where: string) {
  const c = STRINGS[lang].connect, at = `${lang}, ${where}`;
  const shown = await until(`the Gemini version (${at})`, () => document.querySelector(`pre[aria-label="${c.geminiTitle}"]`));
  assert.equal(shown.textContent, c.instructionGemini, at);
  const text = document.body.textContent!;
  for (const line of [c.geminiHow, c.geminiTag, c.versionsHow]) assert.ok(text.includes(line), `${at}: ${line}`);
  assert.equal(document.querySelector('[data-testid="instruction-gemini-count"]')?.textContent, c.characters(c.instructionGemini.length));
  // Each button copies the version above it, and nothing else.
  for (const [label, want] of [[c.copyInstructions, c.instruction], [c.copyShort, c.instructionShort], [c.copyGemini, c.instructionGemini]]) {
    copied = "";
    // It reads "Copied" for a moment after a press, then has its name back.
    await click(await until(`the button ${label} (${at})`, () => button(label)));
    await until(`${label} (${at})`, () => copied);
    assert.equal(copied, want, `${at}: ${label}`);
  }
}

let copied = "";
test("the Gemini version and the @ tip show on the Connect page and in the welcome, in both languages", async () => {
  await startApp({ url: "https://brain.example.test/connect-apps", session: fakeSession(), before: () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s: string) => { copied = s; } } });
  } });
  await check("en", "Connect");
  await click(button("ES"));
  await check("es", "Connect");
  // Someone new, whose welcome ends on the same steps.
  await unmount(); onboarded = false; window.history.replaceState(null, "", "/welcome"); await mount();
  await click(await until("the step before", () => button(STRINGS.es.onboarding.skip)));
  await check("es", "welcome");
});
