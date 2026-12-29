// The no-account demo at /demo: its matcher, its words, and what the page must not do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../../src/app.js";
import { HashEmbedder } from "../../src/embeddings.js";
import { APPS, cuesFor, isQuestion, reply, seeds, visible, wake } from "../../web/src/demo/core.js";
import { WORDS, type DemoLang } from "../../web/src/demo/text.js";
import { testConfig } from "./helpers.js";

const LANGS: DemoLang[] = ["en", "es"];
const ids = (hits: ReturnType<typeof wake>) => hits.map(h => h.mem.id).sort();

test("each suggested question wakes exactly its memories and gets the answer that uses them", () => {
  for (const lang of LANGS) for (const q of WORDS[lang].questions) {
    const hits = wake(seeds(lang), q.ask);
    assert.deepEqual(ids(hits), [...q.needs].sort(), `${lang}: ${q.ask}`);
    assert.ok(isQuestion(q.ask, lang), q.ask);
    assert.equal(reply(q.ask, hits, lang), q.knows);
  }
});

test("without the same brain, another app knows none of it", () => {
  for (const lang of LANGS) for (const app of APPS.filter(a => a !== "Claude")) for (const q of WORDS[lang].questions) {
    const seen = visible(seeds(lang), app, false);
    assert.ok(seen.every(m => m.from === app));
    const hits = wake(seen, q.ask);
    assert.deepEqual(ids(hits), [], `${lang} ${app}: ${q.ask}`);
    assert.equal(reply(q.ask, hits, lang), q.blank);
  }
});

test("a forgotten memory is not used by a scripted answer", () => {
  for (const lang of LANGS) {
    const q = WORDS[lang].questions[1], hits = wake(seeds(lang).filter(m => m.id !== "dog"), q.ask);
    assert.deepEqual(ids(hits), ["trip"]);
    assert.notEqual(reply(q.ask, hits, lang), q.knows);
  }
});

test("a typed fact gets cues that wake it, and unrelated questions wake nothing", () => {
  const cases: Record<DemoLang, [string, string][]> = {
    en: [["My son Leo starts guitar lessons in June.", "When does Leo start guitar?"], ["I can't stand cilantro in food.", "What should I cook on Friday?"], ["I'd rather take trains than fly.", "Plan my trip"]],
    es: [["Mi hijo Leo empieza clases de guitarra en junio.", "¿Cuándo empieza Leo la guitarra?"], ["No soporto el cilantro en la comida.", "¿Qué puedo cocinar el viernes?"], ["Prefiero el tren al avión.", "¿Qué me falta para el viaje?"]],
  };
  for (const lang of LANGS) {
    for (const [fact, ask] of cases[lang]) {
      assert.ok(!isQuestion(fact, lang), fact);
      const mem = { id: "typed", text: fact, cues: cuesFor(fact, lang), from: "Claude" as const };
      assert.ok(ids(wake([mem], ask)).includes("typed"), `${fact} / ${ask} / ${mem.cues}`);
    }
    for (const x of WORDS[lang].tell) assert.ok(!isQuestion(x, lang), x);
    assert.deepEqual(wake(seeds(lang), lang === "en" ? "Who won the match?" : "¿Quién ganó el partido?"), []);
  }
});

test("English and Spanish have the same parts, and both say it is simulated and independent", () => {
  assert.deepEqual(Object.keys(WORDS.es.page), Object.keys(WORDS.en.page));
  assert.deepEqual(WORDS.es.seeds.map(s => [s[0], s[1]]), WORDS.en.seeds.map(s => [s[0], s[1]]));
  assert.deepEqual(WORDS.es.questions.map(q => q.needs), WORDS.en.questions.map(q => q.needs));
  assert.match(WORDS.en.page.real2, /simulated.*scripted.*No AI/);
  assert.match(WORDS.es.page.real2, /simulados.*No hay ninguna IA/);
  assert.match(WORDS.en.page.independent, /none of these apps made it or endorse it/);
  assert.match(WORDS.es.page.independent, /ninguna de estas apps lo hizo ni lo respalda/);
  assert.deepEqual([...APPS], ["Claude", "ChatGPT", "Gemini", "Grok", "Muse", "Manus", "Copilot"]);
});

test("the page has every word it asks for, no inline script, and its code sends nothing anywhere", () => {
  const html = readFileSync("web/demo.html", "utf8");
  for (const [, key] of html.matchAll(/data-(?:t|label)="(\w+)"/g)) assert.ok(key in WORDS.en.page, key);
  assert.deepEqual([...html.matchAll(/<script([^>]*)>([^<]*)<\/script>/g)].map(m => [m[1].trim(), m[2]]), [['type="module" src="/src/demo/main.ts"', ""]]);
  assert.doesNotMatch(html, /https?:\/\//);
  for (const f of readdirSync("web/src/demo")) {
    const code = readFileSync(`web/src/demo/${f}`, "utf8");
    assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|supabase|https?:\/\//i, f);
  }
  // The keys it shares with the app without loading it.
  assert.match(readFileSync("web/src/i18n.ts", "utf8"), /const KEY = "lang";/);
  assert.match(readFileSync("web/src/theme.ts", "utf8"), /const KEY = "theme";/);
});

test("/demo is served as its own page, and every other path is still the app's", async () => {
  const webDir = mkdtempSync(path.join(tmpdir(), "demo-"));
  writeFileSync(path.join(webDir, "index.html"), "the app"); writeFileSync(path.join(webDir, "demo.html"), "the demo");
  const app = createApp({ cfg: testConfig({ webDir }), db: {} as never, embedder: new HashEmbedder() });
  const server = app.listen(0, "127.0.0.1"); await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const [p, want] of [["/demo", "the demo"], ["/demo?x=1", "the demo"], ["/", "the app"], ["/demos", "the app"], ["/demo/x", "the app"], ["/memories", "the app"]]) {
      const r = await fetch(base + p);
      assert.equal(await r.text(), want, p);
      assert.match(r.headers.get("content-security-policy") ?? "", /script-src 'self';/);
    }
  } finally { await new Promise(r => server.close(r)); rmSync(webDir, { recursive: true, force: true }); }
});
