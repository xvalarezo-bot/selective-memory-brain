// The no-account demo's own page code on its own page: what a click or a sentence
// does to what the visitor told it. Real Chrome and Firefox do the main path too
// (test/e2e/demo-page.test.ts and windows.test.ts).
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

registerHooks({ load: (url, context, next) => url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context) });
GlobalRegistrator.register({ url: "https://brain.example.test/demo" });
after(() => GlobalRegistrator.unregister());

const body = /<body>([\s\S]*)<script /.exec(readFileSync("web/demo.html", "utf8"))![1];
let visit = 0;
async function open(lang?: string) {
  localStorage.clear(); if (lang) localStorage.setItem("lang", lang);
  document.body.innerHTML = body;
  await import(`../../web/src/demo/main.ts?visit=${visit++}`);
}
const $ = (sel: string) => document.querySelector<HTMLElement>(sel)!, all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].map(e => e.textContent!);
const box = () => $("#msg") as HTMLInputElement;
const say = (text: string) => { box().value = text; $("#form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); };
const pick = (app: string) => [...document.querySelectorAll<HTMLElement>("#apps button")].find(b => b.textContent === app)!.click();
const pressed = (sel: string) => [...document.querySelectorAll(sel)].filter(b => b.getAttribute("aria-pressed") === "true").map(b => b.textContent);
/** Everything a visitor sees or has set, but for the time of day. */
const seen = () => ({ lang: document.documentElement.lang, title: document.title, app: pressed("#apps button"), same: $("#same").textContent, memories: all("#mems li"), awake: all("#mems li.on"), count: $("#count").textContent, chat: all("#log > *"), draft: box().value });
beforeEach(() => open("en"));

test("a Spanish fact that opens with 'Como' is saved, and wakes when another app is asked", async () => {
  $("[data-lang=es]").click();
  say("Como tofu cada viernes.");
  assert.equal(all("#mems li b")[0], "Como tofu cada viernes.");
  assert.equal(all("#log .ai").at(-1), "Entendido. Lo recordaré.");
  pick("ChatGPT"); say("¿Qué tofu como?");
  assert.deepEqual(all("#mems li.on b"), ["Como tofu cada viernes."]);
  assert.equal(all("#log .ai").at(-1), "Esto es lo que me has contado que encaja: Como tofu cada viernes.");
});

test("clicking the language already in use changes nothing, and remembers it as the choice", async () => {
  for (const lang of ["en", "es"]) {
    await open(lang);
    say(lang === "en" ? "I eat tofu every Friday." : "Como tofu cada viernes."); pick("Grok"); say("tofu?"); $("#same").click(); say("tofu?"); box().value = "half a tho";
    const before = seen();
    assert.equal(before.memories.length, 11); assert.ok(before.chat.length > 4);
    $(`[data-lang=${lang}]`).click();
    assert.deepEqual(seen(), before, lang);
    pick("Claude"); assert.ok(all("#log .me").some(x => /tofu/.test(x)), "the other chats are kept too");
  }
  await open(); const own = document.documentElement.lang;
  $(`[data-lang=${own}]`).click();
  assert.equal(localStorage.getItem("lang"), own);
});

test("changing the language starts over in the other one, and keeps what is typed but not sent", () => {
  say("I eat tofu every Friday."); pick("Grok"); $("#same").click(); box().value = "Como tofu cada viernes.";
  $("[data-lang=es]").click();
  const now = seen();
  assert.equal(now.lang, "es"); assert.equal(now.memories.length, 10); assert.deepEqual(now.app, ["Claude"]); assert.equal(now.same, "Mismo cerebro: sí");
  assert.ok(!now.memories.some(m => /tofu/.test(m)));
  assert.equal(now.draft, "Como tofu cada viernes.");
});

test("Start over puts the page back as it opened, with nothing left in the box", async () => {
  for (const lang of ["en", "es"]) {
    await open(lang);
    const opened = seen();
    say("I eat tofu every Friday."); pick("Muse"); $("#same").click(); say("tofu?"); box().value = "half a tho";
    $("#reset").click();
    assert.deepEqual(seen(), opened, lang);
    assert.equal(box().value, "");
  }
});
