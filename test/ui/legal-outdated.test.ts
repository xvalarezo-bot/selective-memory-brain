// A tick counts only for the words it was made on. The page names what its own
// boxes showed, wherever they are; a tick another build of the page left in the
// browser isn't sent; and a refusal says to reload. The real app in a made-up browser.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, fakeMe, fakeSession, json, mount, unmount, sleep, startApp, stopApp, until, click, byTest, EMAIL, USER_ID } from "../e2e/fake-app.js";
import { PAGE_OUTDATED } from "../../src/legal-consent.js";
import { MIN_AGE, PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-versions.js";

const KEY = "pending-legal-accept", Q = "client_id=c1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&state=s&code_challenge=x&code_challenge_method=S256";
const SHOWN = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE };
/** The server says these versions apply now: newer than this page. */
const NEWER = { terms: "2031-01-01", privacy: "2031-01-02" };
let sent: any[] = [], blocked = true, asks = true, refuse = false;
fake.api = async (path, init) => {
  if (path === "/me") return json(fakeMe({ tour_done: true, legal: { blocked, ask: asks, ...NEWER } }));
  if (path.startsWith("/oauth/client")) return json({ client_name: "An app", redirect_host: "app.example.com", reserved_name: null, provider_domains: [], name_verified: false });
  if (path !== "/legal/accept") return;
  sent.push(JSON.parse(String(init.body)));
  if (refuse) return json({ error: PAGE_OUTDATED }, 400);
  blocked = asks = false;
  return json({ blocked, ask: asks, ...NEWER }, 201);
};
let started = false;
async function open(path: string, o: { lang?: "en" | "es"; blocked?: boolean; refuse?: boolean; waiting?: object } = {}) {
  if (started) await unmount();
  sent = []; blocked = o.blocked ?? true; asks = true; refuse = !!o.refuse;
  const store = () => {
    localStorage.setItem("lang", o.lang ?? "en"); localStorage.removeItem(KEY);
    if (o.waiting) localStorage.setItem(KEY, JSON.stringify({ email: EMAIL, lang: "en", at: Date.now(), ...o.waiting }));
  };
  if (!started) { started = true; await startApp({ url: `https://brain.example.test${path}`, session: fakeSession(), before: store }); }
  else { store(); window.history.replaceState(null, "", path); await mount(); }
}
after(async () => { if (started) await stopApp(); });
const settle = () => act(async () => { await sleep(250); });
const tick = async () => { for (const id of ["accept-terms", "accept-privacy"]) { const box = await until(id, () => byTest(id)) as HTMLInputElement; if (!box.checked) await click(box); } };
const submitNote = () => click(byTest("legal-note")!.querySelector('button[type="submit"]'));

test("the accept screen, an app's request and the note send the versions and the age of this page's own boxes, not the server's", async () => {
  for (const lang of ["en", "es"] as const) for (const [path, screen] of [["/memories", "gate"], [`/connect?${Q}`, "gate"], ["/memories", "notice"]] as const) {
    await open(path, { lang, blocked: screen === "gate" });
    await tick();
    assert.match(document.body.textContent!, lang === "en" ? /I'm 18 or older/ : /Tengo 18 años o más/);
    if (screen === "gate") await click(byTest("beta-accept")); else await submitNote();
    await until("sent", () => sent.length);
    assert.deepEqual(sent, [{ account: USER_ID, ...SHOWN, screen, lang }], `${path} ${screen} ${lang}`);
  }
});

test("what was ticked at sign-up is sent only if the form said these versions and this age; anything else is erased and asked again", async () => {
  const { min_age: _, ...unnamed } = SHOWN;
  for (const [what, waiting, goes] of [
    ["this wording", SHOWN, true],
    ["a page from before 18 that had the new versions from the server", unnamed, false],
    ["13", { ...SHOWN, min_age: 13 }, false], ["older versions", { ...unnamed, terms: "2026-12-26", privacy: "2026-12-28" }, false],
    ["older Terms", { ...SHOWN, terms: "2026-12-26" }, false], ["older Privacy Policy", { ...SHOWN, privacy: "2026-12-28" }, false], ["nothing named", {}, false],
  ] as [string, object, boolean][]) {
    await open("/memories", { waiting });
    if (goes) await until("the app", () => sent.length > 0 && !!document.querySelector(".shell")); else await until("the accept screen", () => byTest("accept-terms"));
    await settle();
    assert.deepEqual(sent, goes ? [{ account: USER_ID, ...SHOWN, screen: "signup", lang: "en" }] : [], what);
    assert.equal(localStorage.getItem(KEY), null, `${what}: nothing waits any more`);
    if (!goes) for (const id of ["accept-terms", "accept-privacy"]) assert.equal((byTest(id) as HTMLInputElement).checked, false, `${what}: ${id} starts empty`);
  }
});

test("the sign-up form keeps the versions and the age it showed", async () => {
  await open("/memories", { blocked: false });
  const { rememberSignupLegal } = await import("../../web/src/legal-accept.tsx" as string);
  rememberSignupLegal("New@example.com ", "es", 1_000 + Date.now());
  const { at: _, ...kept } = JSON.parse(localStorage.getItem(KEY)!);
  assert.deepEqual(kept, { email: "New@example.com", ...SHOWN, lang: "es" });
});

test("a page the server finds out of date says to reload, in both languages, and stays usable until then", async () => {
  for (const [lang, says] of [["en", /they changed since this page was opened\. Reload the page/], ["es", /cambiaron\. Recarga la página/]] as const) {
    await open("/memories", { lang, refuse: true });
    await tick(); await click(byTest("beta-accept"));
    await until("the reason", () => says.test(byTest("beta-gate")!.querySelector('[role="alert"]')?.textContent ?? ""));
    assert.equal((byTest("beta-accept") as HTMLButtonElement).disabled, false);
    await open("/memories", { lang, refuse: true, blocked: false });
    await tick(); await submitNote();
    await until("the reason", () => says.test(byTest("legal-note")!.querySelector('[role="alert"]')?.textContent ?? ""));
    assert.ok(document.querySelector(".shell"), "the app still works");
  }
});
