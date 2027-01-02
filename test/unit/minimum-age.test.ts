// The minimum age, 18: every place that states an age, in both languages, and
// what the pages promise to accounts from when it was lower.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { LEGAL_DOCS } from "../../src/legal.js";
import { MIN_AGE, PAGE_OUTDATED, PRIVACY_VERSION, TERMS_VERSION, legalProblem } from "../../src/legal-consent.js";
import { STRINGS } from "../../web/src/i18n.js";

const WORDS: Record<string, number> = { twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, "twenty-one": 21,
  doce: 12, trece: 13, catorce: 14, quince: 15, dieciséis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veintiún: 21, veintiuno: 21 };
const N = `(\\d{2}|${Object.keys(WORDS).join("|")})`;
const AFTER = new RegExp(`(?<![\\w.,-])${N}(?:\\+(?![\\w+])|[ -]years?[ -]old|(?: years?)? or (?:older|over)\\b|(?: years?)? (?:and|&) (?:older|over|up)\\b|(?: años)? (?:o|y) (?:más|mayor(?:es)?)\\b|(?<=(?:tener|tengo|tienes|menos|de|cumplir|cumplido) \\S+) años)`, "giu");
const BEFORE = new RegExp(`\\b(?:aged?|(?:minimum|legal) age(?: is| of|:)?|age of|older than|younger than|mayor(?:es)? de|menor(?:es)? de|edad(?: mínima)?(?: es)?(?: de|:)?) ${N}(?![\\w%]| ?(?:seconds?|minutes?|min|hours?|days?|weeks?|months?|segundos?|minutos?|horas?|d[ií]as?|semanas?|mes(?:es)?)\\b)`, "giu");
/** Every age a text states, in order, wherever its lines break. */
function ages(text: string): number[] {
  const flat = text.replace(/\n[ \t]*(?:\/\/|\*(?!\*)|--|>)?[ \t]*/g, " ").replace(/<[^>]*>|\*\*/g, "").replace(/\s+/g, " ");
  const found = new Map<number, number>();
  for (const re of [AFTER, BEFORE]) for (const m of flat.matchAll(re)) found.set(m.index! + m[0].toLowerCase().indexOf(m[1].toLowerCase()), WORDS[m[1].toLowerCase()] ?? Number(m[1]));
  return [...found].sort((a, b) => a[0] - b[0]).map(f => f[1]);
}

/** What people can read or be sent, and the server and app that say it. */
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.posix.join(dir, e.name);
  return e.isDirectory() ? (["node_modules", "dist"].includes(e.name) ? [] : files(p)) : /\.(md|tsx?|html|json|txt)$/.test(e.name) ? [p] : [];
});
const PLACES = ["README.md", ...["docs", "src", "web", "supabase/templates"].flatMap(files)];

test("the reader of ages sees them in every form, across lines, and not other numbers", () => {
  for (const [text, want] of [
    ["You must be at least 13 years old", [13]], ["at least\n13 years old", [13]], ["  // \"I'm 13\n  // or older\"", [13]], ["I'm thirteen or older", [13]], ["Ages: 13+", [13]], ["a 13-year-old", [13]],
    ["anyone younger than 13", [13]], ["the minimum age is 13", [13]], ["age 13", [13]], ["13 and over", [13]], ["**13** or older", [13]],
    ["Tengo 13 años o más", [13]], ["al menos 13 años", [13]], ["al menos\n  trece años", [13]], ["mayor de 13", [13]], ["menores de 13 años", [13]], ["edad mínima: 13", [13]],
    ["I'm 18 or older; not 13 or older", [18, 13]], ["13 memories, 2 or more, 90 days, 0.13, 1.13+x", []], ["hace 3 años", []], ["older than 15 minutes", []], ["5+ cues", []], ["page 13", []],
  ] as const) assert.deepEqual(ages(text), want, text);
});

test("18 is the only age stated anywhere, in exactly these places", () => {
  const stated = Object.fromEntries(PLACES.map(f => [f, ages(readFileSync(f, "utf8"))]).filter(([, a]) => a.length));
  assert.deepEqual(stated, {
    "docs/CONNECT.md": [18],                     // Google's own rule for custom apps
    "docs/GUIDE.es.md": [18], "docs/GUIDE.md": [18], // the step that makes an account
    "docs/PRIVACY.es.md": [18, 18, 18], "docs/PRIVACY.md": [18, 18, 18],
    "docs/STORE-LISTING.md": [18],               // the draft of what the directory shows
    "docs/TERMS.es.md": [18], "docs/TERMS.md": [18],
    "web/src/i18n.ts": [18, 18, 18, 18],         // the box and the note, English then Spanish
    "web/src/pages/Auth.tsx": [18],              // a comment
  });
});

test("the box and the note say the age the app sends, in both languages", () => {
  assert.equal(STRINGS.en.legal.agreeTerms, "I'm 18 or older, and I agree to the");
  assert.equal(STRINGS.es.legal.agreeTerms, "Tengo 18 años o más y acepto los");
  for (const lang of ["en", "es"] as const) {
    const { agreeTerms, noteBody, later } = STRINGS[lang].legal;
    assert.deepEqual([ages(agreeTerms), ages(noteBody)], [[MIN_AGE], [MIN_AGE]], lang);
    assert.match(noteBody, lang === "en" ? /New accounts.*yours stays open/ : /cuentas nuevas.*la tuya sigue abierta/);
    assert.ok(noteBody.includes(later), `${lang}: the note names the button that puts it aside`);
  }
});

test("the rule is for making an account; one from when the age was lower can stay, and nothing on the pages says otherwise", () => {
  const flat = (d: "terms" | "privacy", lang: "en" | "es") => readFileSync(`docs/${LEGAL_DOCS[d].file}${lang === "es" ? ".es" : ""}.md`, "utf8").replace(/\s+/g, " ");
  for (const d of ["terms", "privacy"] as const) {
    const en = flat(d, "en"), es = flat(d, "es");
    assert.match(en, /You must be at least 18 years old to create an account\. If you accepted an earlier version of (these|the) .{0,20}erms.{0,12}, when the minimum age was lower, you can keep your account/);
    assert.match(es, /Debes tener al menos 18 años para crear una cuenta\. Si aceptaste una versión anterior de (estos|los) .{0,3}érminos.{0,15}, cuando la edad mínima era menor, puedes conservar tu cuenta/);
    assert.match(en, /In either case, if the law where you live sets a higher age/); assert.match(es, /En cualquiera de los dos casos, si la ley de donde vives fija una edad mayor/);
    assert.doesNotMatch(en, /years old to use|anyone younger/); assert.doesNotMatch(es, /años para usar|nadie más joven/);
  }
  // An acceptance from before was of the age asked then: the page doesn't say everyone said 18.
  assert.match(flat("privacy", "en"), /that you said you met the minimum age in them \(18 or older in the current ones\)/);
  assert.match(flat("privacy", "es"), /que dijiste cumplir la edad mínima que piden \(18 años o más en las actuales\)/);
});

test("the versions differ from the ones that said 13, so the record shows which age was accepted", () => {
  assert.ok(TERMS_VERSION > "2026-12-26", TERMS_VERSION); assert.ok(PRIVACY_VERSION > "2026-12-28", PRIVACY_VERSION);
});

test("only an accept that names both versions and 18 counts; any other wording is told to reload, in words older pages put into Spanish", async () => {
  const { serverError } = await import("../../web/src/server-errors.ts" as string);
  const ok = { account: "a", terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: 18, screen: "gate", lang: "en" };
  assert.equal(MIN_AGE, 18); assert.equal(legalProblem(ok), null);
  const { min_age: _, ...none } = ok;
  for (const [what, sent] of Object.entries({
    "a page from before 18, naming the versions the server gave it": { ...none, age_ok: true },
    "the same, with its own versions": { ...none, age_ok: true, terms: "2026-12-26", privacy: "2026-12-28" },
    "13": { ...ok, min_age: 13 }, "17": { ...ok, min_age: 17 }, "21": { ...ok, min_age: 21 }, "words": { ...ok, min_age: "18" }, "true": { ...ok, min_age: true }, "a list": { ...ok, min_age: [18] },
    "older Terms": { ...ok, terms: "2026-12-26" }, "older Privacy Policy": { ...ok, privacy: "2026-12-28" }, "newer Terms": { ...ok, terms: "2027-06-01" },
    "a page from before the username and storage lines": { ...ok, terms: "2026-12-30", privacy: "2026-12-30" },
  })) assert.equal(legalProblem(sent), PAGE_OUTDATED, what);
  // The rule for it is in the pages already deployed: /^accept the current (Terms|Privacy Policy)/i.
  assert.match(PAGE_OUTDATED, /^accept the current (Terms|Privacy Policy)/i); assert.match(PAGE_OUTDATED, /Reload the page/);
  assert.equal(serverError(PAGE_OUTDATED, 400, "es"), "Los Términos o la Política de privacidad cambiaron. Recarga la página y léelos de nuevo.");
  assert.equal(serverError(PAGE_OUTDATED, 400, "en"), PAGE_OUTDATED);
});
