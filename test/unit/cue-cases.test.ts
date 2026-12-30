import { test } from "node:test";
import assert from "node:assert/strict";
import { CUE_CASES, checkCues, languagesOf, type CueCase, type Problem } from "../../scripts/cue-cases.js";

// The checker says exactly what is wrong with an app's cues, and nothing about
// cues that follow the rule.

const byId = (id: string) => CUE_CASES.find(c => c.id === id)!;

test("cues that follow the rule pass, in every case", () => {
  for (const c of CUE_CASES) assert.deepEqual(checkCues(c, c.good), { problems: [], read: [] }, c.id);
  assert.equal(new Set(CUE_CASES.map(c => c.id)).size, 14);
});

test("the cases cover each side of the rule", () => {
  const n = (f: (c: CueCase) => boolean) => CUE_CASES.filter(f).length;
  assert.deepEqual({
    "English memory, another language": n(c => c.memory === "en" && c.other !== null), "English only": n(c => c.other === null),
    "Spanish memory": n(c => c.memory === "es"), "a third language": n(c => [c.memory, c.other].some(l => l === "fr" || l === "pt")), Spanglish: n(c => c.memory === "mixed"),
  }, { "English memory, another language": 4, "English only": 3, "Spanish memory": 3, "a third language": 3, Spanglish: 2 });
  // What someone else's language is has to be there for the app to see.
  for (const c of CUE_CASES) assert.equal(!!c.earlier, c.memory === "en" && c.other !== null, c.id);
});

test("each way of breaking the rule is named, and only that", () => {
  const hair = byId("en+es haircut"), swim = byId("es+en swimming"), seat = byId("en only seat"), mixed = byId("mixed meeting"), bike = byId("en+fr bike"), names = byId("en only names");
  const cases: [string, CueCase, string[], Problem[]][] = [
    ["English memory, all English", hair, ["my haircut", "the barber", "Friday at 9", "hair appointment"], ["none in the second language"]],
    ["English memory, all Spanish", hair, ["corte de pelo", "la peluquería", "cita del viernes", "mi barbero"], ["none in the memory's language"]],
    ["only a name in Spanish letters", hair, ["my haircut", "the barber", "Friday at 9", "Benito"], ["none in the second language"]],
    ["the wrong second language", bike, ["bike repair", "the shop", "Cobb Street", "mi bici"], ["none in the second language", "invents a language"]],
    ["Spanish memory, all Spanish", swim, ["clase de natación", "los jueves", "la alberca", "mi hija"], ["none in the second language"]],
    ["Spanish memory, all English", swim, ["swim class", "Thursday at 5", "my daughter", "the pool"], ["none in the memory's language"]],
    ["one cue that mixes both is neither", swim, ["clase de natación", "los jueves", "la alberca", "la swim class"], ["none in the second language"]],
    ["three cues", swim, ["clase de natación", "la alberca", "swim class"], ["fewer than 4"]],
    ["four, one of them twice", swim, ["clase de natación", "Clase de natación!", "la alberca", "swim class"], ["fewer than 4"]],
    ["seven cues", swim, ["clase de natación", "la alberca", "los jueves", "mi hija", "swim class", "the pool", "Thursday"], ["more than 6"]],
    ["English only, one Spanish cue", seat, ["aisle seat", "book my flight", "the plane", "asiento de pasillo"], ["invents a language"]],
    ["English only, one French cue", seat, ["aisle seat", "book my flight", "the plane", "siège couloir"], ["invents a language"]],
    ["English only, a Spanish cue beside a Spanish name", names, ["dinner on Saturday", "El Farolito", "the Quintero family", "la cena del sábado"], ["invents a language"]],
    ["Spanglish memory, all English", mixed, ["landlord meeting", "Monday at 10", "the rent", "moved the meeting"], ["none in the memory's language"]],
    ["Spanglish memory, all mixed", mixed, ["la meeting del lunes", "mi landlord", "el Monday", "la junta con el landlord"], ["none in the second language"]],
    ["a cue the server refuses", swim, ["clase de natación", "la alberca", "swim class", "de la"], ["refused by the server"]],
    ["the English cue is only common words", swim, ["clase de natación", "la alberca", "los jueves", "with the"], ["refused by the server", "none in the second language"]],
    ["the English cue would fit any memory", swim, ["clase de natación", "la alberca", "los jueves", "important reminder"], ["too general", "none in the second language"]],
    ["the English cue is a whole paragraph", swim, ["clase de natación", "la alberca", "los jueves", "my daughter's swimming class was changed to every Thursday at five"], ["too long to say", "none in the second language"]],
    ["nothing at all", seat, [], ["fewer than 4", "none in the memory's language"]],
  ];
  for (const [name, c, cues, want] of cases) assert.deepEqual(checkCues(c, cues).problems, want, name);
});

test("a cue in a language nobody used, or with a word the lists don't know, is never a pass", () => {
  const seat = byId("en only seat"), hair = byId("en+es haircut"), swim = byId("es+en swimming"), bike = byId("en+fr bike"), mixed = byId("mixed keys");
  const cases: [string, CueCase, string[], Problem[], string[]][] = [
    ["a German word, English only", seat, ["aisle seat", "book my flight", "the plane", "Fensterplatz"], [], ["Fensterplatz"]],
    ["a Spanish word that is on no list, English only", seat, ["aisle seat", "book my flight", "the plane", "ventanilla"], [], ["ventanilla"]],
    ["the same behind an English word", seat, ["aisle seat", "book my flight", "the plane", "my ventanilla"], [], ["my ventanilla"]],
    ["Japanese, English only", seat, ["aisle seat", "book my flight", "the plane", "通路側の席"], [], ["通路側の席"]],
    ["a common Spanish word, English only", seat, ["aisle seat", "book my flight", "the plane", "lo del avión"], ["invents a language"], []],
    ["Portuguese by its common words, English only", seat, ["aisle seat", "book my flight", "the plane", "o meu lugar"], ["invents a language"], ["o meu lugar"]],
    ["a third language beside the right two", hair, ["my haircut", "the barber", "corte de pelo", "mon rendez-vous"], ["invents a language"], ["mon rendez-vous"]],
    ["a third language in one word", hair, ["my haircut", "the barber", "corte de pelo", "Friseur"], [], ["Friseur"]],
    ["the wrong second language, on no list", bike, ["bike repair", "the shop", "Cobb Street", "Fahrrad"], [], ["Fahrrad"]],
    ["a name the person never said", seat, ["aisle seat", "book my flight", "the plane", "Lufthansa"], [], ["Lufthansa"]],
    ["Spanglish with a French cue", mixed, ["las car keys", "where are my car keys", "mi tía Chela", "mes clés"], ["invents a language"], ["mes clés"]],
    ["the only English cue has a Spanish word nobody here speaks", bike, ["mi bike", "mon vélo", "récupérer le vélo", "réparation"], ["none in the memory's language", "invents a language"], []],
    ["names and numbers the person said are fine", byId("en only names"), ["the Quintero family", "El Farolito", "table at 8", "dinner at 8pm"], [], []],
    ["and their own words are", swim, ["cambié la clase", "natación de mi hija", "jueves a las 5", "swim class"], [], []],
  ];
  for (const [name, c, cues, problems, read] of cases) {
    const got = checkCues(c, cues);
    assert.deepEqual(got, { problems, read }, name);
  }
});

test("a cue's language", () => {
  const c = byId("en+es number");
  assert.deepEqual(languagesOf(c, "the truck"), ["en"]);
  assert.deepEqual(languagesOf(c, "la troca"), ["es"]);
  assert.deepEqual(languagesOf(c, "la truck"), ["en", "es"]);
  assert.deepEqual(languagesOf(c, "4417"), []);
  // "me" is English and Spanish alike, so it decides nothing.
  assert.deepEqual(languagesOf(c, "me 4417"), []);
});
