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

/** What the page does with one sentence: it is saved with these cues, or it wakes these of the made-up memories. */
const heard = (text: string, lang: DemoLang) => isQuestion(text, lang) ? `woke: ${ids(wake(seeds(lang), text)).join(" ")}`.trim() : "saved";

test("a fact is saved and a question is asked, however it opens and with or without its accents and marks", () => {
  const saved: Record<DemoLang, string[]> = {
    es: [
      // Codex's sentence, and the same opening with more behind it. "Como" is also "since".
      "Como tofu cada viernes", "Como tofu cada viernes.", "como tofu cada viernes", "COMO TOFU CADA VIERNES", "  Como tofu.  ", "¡Como tofu cada viernes!", "Como vivo lejos, salgo temprano.", "Como mucho pan",
      "Cuando viajo, llevo a Canela.", "cuando llueve no corro", "Cuando es verano voy a la playa", "Donde vivo hace frío.", "Donde trabajo no hay cafetería",
      "Que no se te olvide: soy alérgico al maní.", "Que conste que odio el cilantro", "Quien me cuida el perro es Ana.", "Quien manda en casa es mi hija", "Quien cocina en casa soy yo", "Quienes me conocen saben que odio el cilantro", "Que tengas buen día", "Que yo sepa, Leo no come nueces", "Muestra de sangre el lunes", "Cuanto más corro, mejor duermo.", "Cuanto menos pan, mejor", "Porque trabajo de noche, duermo de día.",
      "Puedo trabajar los lunes.", "Debo tomar agua", "Puedes llamarme Leo.", "Recuérdame comprar pan.", "Recuerdame llamarla el lunes", "Recuérdame que tengo dentista", "Planeo un viaje a Roma", "Busco trabajo", "¡Qué rico el tofu!", "Qué rico el tofu!", "¡Cómo me gusta el café!",
      "Sé cómo llegar a casa de Ana", "No sé qué cocinar", "Mi hija me preguntó qué como",
    ],
    en: [
      "When I travel I need an aisle seat.", "When I travel, I need an aisle seat", "when it rains I run indoors", "When Leo travels he takes trains", "Where I live it snows.", "Where Ana works there is no parking",
      "What I love most is jazz.", "What my son likes is guitar", "What matters most to me is sleep", "What a trip!", "What a great trip to Rome", "What fun that trip was!", "Who I trust most is Ana.", "Who my boss is changed in May", "Why I moved: a new job.", "How I take coffee: black", "How my sister cooks rice is a secret", "How I love tofu!", "Which means I'm free on Friday.", "Which is why I run",
      "Can openers are in the left drawer.", "Can only eat soft food", "Can't eat gluten", "Could eat tofu every day", "Should be home by five", "Do yoga every Friday", "Don't call me before nine", "Did my first 10K in May", "Do my taxes in March",
      "Plan B is the beach.", "Plan A is the beach", "Plan B: the beach", "Plan is to move in May", "Help is on the way", "Help desk closes at five", "Draft beer gives me a headache", "Show dogs are my hobby", "Pick up Leo at five on Mondays", "Make sure I never get nuts", "Make my own bread every week", "Write every morning", "Remind me to call Ana", "Remind me that rent is due",
      "I know what I like", "My favorite show is Who Wants To Be a Millionaire", "I read https://example.com/?q=tofu daily",
    ],
  };
  const asked: Record<DemoLang, [string, string][]> = {
    es: [
      ["¿Qué tofu como?", ""], ["Que tofu como?", ""], ["Qué tofu como", ""], ["¿Qué tofu como", ""], ["¿Como tofu?", ""], ["¿Como tofu", ""], ["Como tofu?", ""],
      ["¿Cómo se llama mi perra?", "dog"], ["cómo se llama mi perra", "dog"], ["como se llama mi perra?", "dog"], ["COMO SE LLAMA MI PERRA?", "dog"], ["Co\u0301mo se llama mi perra", "dog"],
      ["¿Cuándo es mi viaje?", "dog trip"], ["cuándo es mi viaje", "dog trip"], ["cuando es mi viaje?", "dog trip"], ["¿Cuando es mi viaje? Es urgente.", "dog trip"], ["¿Dónde queda Lisboa?", "trip"], ["dónde queda Lisboa", "trip"], ["donde queda Lisboa?", "trip"], ["¿Adónde es el vuelo?", "trip"],
      ["que puedo cocinar el viernes", "veg"], ["qué puedo cocinar", "veg"], ["De qué color es la pintura", "paint"], ["Con quién es el viaje", "dog trip"], ["quien es Ana", "ana"], ["Quién es mi hermana", "ana"], ["cuanto falta para el lanzamiento", "launch"], ["cuánto falta para el lanzamiento", "launch"], ["cual es el correo", "mail"], ["por que entreno", "run"], ["Por qué entreno", "run"],
      ["Escribe un correo sobre el lanzamiento.", "launch mail"], ["¡Escribe un correo!", "mail"], ["Recomiéndame un restaurante", "veg"], ["Recuérdame el viaje", "dog trip"], ["Recuérdame qué día es el lanzamiento", "launch"], ["Dime cuándo sale el vuelo", "trip"], ["Puedes redactar un correo", "mail"], ["Mi perra come sola?", "dog"], ["¡¿Y mi perra?!", "dog"], ["«¿Y mi perra?»", "dog"],
    ],
    en: [
      ["What should I cook on Friday?", "veg"], ["what should i cook on friday", "veg"], ["What's left to do for my trip", "dog trip"], ["Whats left to do for my trip", "dog trip"], ["What\u2019s left to do for my trip", "dog trip"], ["what time is my flight", "trip"], ["When is my flight", "trip"], ["When's my flight", "trip"], ["when does book club meet", "book"], ["When I travel, what do I need?", "dog trip"],
      ["Where is my trip", "dog trip"], ["Who is my sister", "ana"], ["who likes email", "mail"], ["Why did the launch move", "launch"], ["How is the kitchen", "paint"], ["how much paint is left", "paint"], ["Which restaurant is good", "veg"],
      ["Can I run today", "run"], ["Can openers?", ""], ["Can you draft an email", "mail"], ["Should I service the car", "car"], ["Could my sister like it", "ana"], ["Will I need a kennel", "dog"], ["Is the dog ok", "dog"], ["Are my flights booked", "trip"], ["Does Ana like it", "ana"], ["Do I have a deadline", "launch"], ["Did I tell you about my trip", "dog trip"], ["Am I free for the trip", "dog trip"],
      ["Draft an email about the launch.", "launch mail"], ["Draft an email!", "mail"], ["Plan a trip", "dog trip"], ["Plan dinner for Friday", "veg"], ["Find me a restaurant", "veg"], ["Give me a recipe", "veg"], ["Help with my car", "car"], ["Tell me about the launch", "launch"], ["Remind me about the trip", "dog trip"], ["Make a dinner menu", "veg"], ["Dog?!", "dog"], ["\"Any trip?\"", "dog trip"], ["My dog eats what? \u{1F642}", "dog"],
    ],
  };
  for (const lang of LANGS) {
    for (const x of saved[lang]) assert.equal(heard(x, lang), "saved", x);
    for (const [x, woke] of asked[lang]) assert.equal(heard(x, lang), `woke: ${woke}`.trim(), x);
  }
});

test("what can be read both ways is saved, and asked with its question mark", () => {
  // Without a mark or an accent nothing tells these from "Cuando es verano voy a la playa" or "Did my first 10K in May".
  for (const [lang, x] of [["es", "como se llama mi perra"], ["es", "cuando es mi viaje"], ["es", "puedo comer pescado"], ["es", "quien cuida a Canela"], ["en", "Did my sister call"], ["en", "can Leo eat nuts"], ["en", "please draft an email"]] as [DemoLang, string][]) {
    assert.equal(heard(x, lang), "saved", x);
    assert.match(heard(`${x}?`, lang), /^woke:/, x);
  }
  // Known limits: these tell, and are taken for a question or a request.
  for (const [lang, x] of [["es", "Qué rico el tofu"], ["es", "Busca trabajo mi hermano"], ["en", "What people miss is that I hate tofu"], ["en", "Give blood twice a year"]] as [DemoLang, string][]) assert.match(heard(x, lang), /^woke:/, x);
});

test("a saved fact wakes for what it says, and not for the words it opens with", () => {
  const cases: [DemoLang, string, string, boolean][] = [
    ["es", "Como tofu cada viernes", "¿Qué tofu como?", true], ["es", "Como tofu cada viernes", "¿Qué puedo cocinar?", true], ["es", "Los viernes como tofu", "¿Qué receta me das?", true], ["es", "No como mariscos", "¿Qué puedo cocinar?", true], ["es", "Soy de Quito. Como de todo", "¿Qué puedo cocinar?", true],
    // "como" is also "as", and "papa" a potato: neither is about eating, or family.
    ["es", "Trabajo como enfermera", "¿Qué puedo cocinar?", false], ["es", "Leo quiere ser como Messi", "¿Qué puedo cocinar?", false], ["es", "No sé cómo llegar al museo", "¿Qué puedo cocinar?", false], ["es", "La papa frita está rica", "¿Qué regalo compro?", false], ["es", "Mi papá vive en Quito", "¿Qué regalo compro?", true], ["es", "Papá vive en Quito", "¿Qué regalo compro?", true],
    ["es", "Cuando viajo llevo a Canela", "¿Cuándo es el lanzamiento?", false], ["es", "Donde vivo hace frío", "¿Dónde está el auto?", false], ["es", "Donde vivo hace frío", "¿Hace frío?", true], ["es", "Quien me cuida el perro es Ana", "¿Quién ganó?", false], ["es", "Puedo trabajar los lunes", "¿Qué puedo cocinar?", false], ["es", "Porque duermo poco, tomo té", "¿Por qué?", false],
    ["en", "What I love most is jazz", "What should I cook on Friday?", false], ["en", "What I love most is jazz", "Any jazz?", true], ["en", "Where I live it snows", "Where is the car?", false], ["en", "Who I trust most is Leo", "Who won?", false], ["en", "Why I moved: a new job", "Why not?", false], ["en", "How I take coffee: black", "How is the car?", false], ["en", "How I take coffee: black", "How do I take my coffee?", true], ["en", "Which means Monday is free", "Which car?", false], ["en", "Could eat tofu daily", "Could I run?", false], ["en", "Should be home by five", "Should I run?", false],
  ];
  for (const [lang, fact, ask, wakes] of cases) {
    assert.equal(heard(fact, lang), "saved", fact); assert.ok(isQuestion(ask, lang), ask);
    const mem = { id: "typed", text: fact, cues: cuesFor(fact, lang), from: "Claude" as const };
    assert.equal(wake([mem], ask).length > 0, wakes, `${fact} / ${ask} / ${mem.cues}`);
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
