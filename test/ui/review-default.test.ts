// The screens someone new meets say how Review stands for this account, in
// English and Spanish, and where to change it: off (how a new account starts),
// on, and on with something waiting.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { STRINGS } from "../../web/src/i18n.js";
import { button, click, fake, fakeMe, fakeSession, json, mount, startApp, stopApp, unmount, until } from "../e2e/fake-app.js";

let onboarded = true, on = false, waiting = 0, tour_done = true;
const patched: unknown[] = [];
fake.api = (path, init) => {
  if (path === "/me") return json(fakeMe({ settings: { paused: false, onboarded, review_writes: on }, tour_done, staged_count: waiting, memory_count: 0 }));
  if (path === "/settings") { const b = JSON.parse(String(init.body)); patched.push(b); on = b.review_writes; return json({ paused: false, onboarded, review_writes: on }); }
  if (path === "/todos/staged") return json({ todos: [] });
  if (path === "/projects/staged") return json({ projects: [], changes: [] });
  if (path === "/links/staged") return json({ links: [] });
  if (path === "/memories/review-duplicates") return json({ duplicates: [], individual: [] });
  if (path.startsWith("/dreams")) return json({ dreams: [], proposals: [] });
  if (path.startsWith("/memories")) return json({ memories: [], total: 0 });
  return undefined;
};
after(stopApp);

const at = (id: string) => document.querySelector(`[data-testid="${id}"]`);
const shows = (id: string, want: string) => until(`${id}: ${want}`, () => at(id)?.textContent?.includes(want));
async function open(path: string, lang: "en" | "es") {
  await unmount(); localStorage.setItem("lang", lang); window.history.replaceState(null, "", path); await mount();
}

test("Connect, the welcome, an empty Memories and Review each say how Review stands and where to switch it", async () => {
  await startApp({ url: "https://brain.example.test/connect-apps", session: fakeSession() });
  for (const lang of ["en", "es"] as const) {
    const t = STRINGS[lang], other = STRINGS[lang === "en" ? "es" : "en"];
    for (const state of [{ on: false, waiting: 0 }, { on: true, waiting: 0 }, { on: true, waiting: 2 }, { on: false, waiting: 1 }]) {
      ({ on, waiting } = state);
      const now = `${lang}, review ${on ? "on" : "off"}, ${waiting} waiting`;
      const saves = on ? t.connect.savesOn : t.connect.savesOff;
      await open("/connect-apps", lang); await shows("connect-saves", saves);
      assert.equal(at("connect-saves")!.textContent, saves, now);
      onboarded = false;
      await open("/welcome", lang); await click(await until("the step before", () => button(t.onboarding.skip)));
      await shows("connect-saves", saves);
      onboarded = true;
      await open("/memories", lang);
      const line = waiting ? t.memories.noneWaiting(waiting) : on ? t.memories.noneOn : t.memories.noneOff;
      await shows("memories-review", line);
      assert.equal(at("memories-review")!.textContent, `${line} ${t.memories.toReview}`, now);
      // Its link opens Review, which has the switch.
      await click(at("memories-review")!.querySelector("a"));
      await shows("review-lead", on ? t.review.lead : t.review.leadOff);
      await shows("review-settings", on ? t.review.on : t.review.off);
      assert.equal(at("review-toggle")!.textContent, on ? t.review.turnOff : t.review.turnOn, now);
      assert.ok(!document.body.textContent!.includes(on ? t.review.off : t.review.on), now);
      assert.ok(!document.body.textContent!.includes(other.review.turnOn), now);
    }
  }
});

test("someone new turns Review on from there with one press", async () => {
  on = false; waiting = 0; patched.length = 0;
  await open("/review", "es");
  await click(await until("the switch", () => at("review-toggle")));
  await shows("review-toggle", STRINGS.es.review.turnOff);
  await shows("review-lead", STRINGS.es.review.lead);
  assert.deepEqual(patched, [{ review_writes: true }]);
});

test("the tour's last card is true with Review on and off, in both languages", async () => {
  for (const [lang, want] of [["en", /goes straight in, unless review is on: then you approve it first/], ["es", /entra directo, salvo con la revisión activada: entonces lo apruebas antes/]] as const) {
    onboarded = false; tour_done = false;
    await open("/welcome", lang);
    for (let i = 0; i < 3; i++) await click(await until("next", () => button(STRINGS[lang].onboarding.next)));
    await until("the last card", () => want.test(at("tour")?.textContent ?? ""));
  }
});
