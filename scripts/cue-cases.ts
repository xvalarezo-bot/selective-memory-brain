// Did an app follow the saving instructions on cues? Made-up things a person
// tells their app, the rule each one falls under, and a checker for the cues
// the app then gives brain_write.
//
// The rule (Xavier, Dec 30 2026): 4 to 6 cues the person would really say, at
// least one in the memory's language and at least one in English, or in their
// other language when the memory is in English. Someone who has only ever used
// English has no other language, so all their cues stay in English.
//
// The checker reads words, not meaning: it knows common words of each language,
// the words each case lists and what the person said. A cue with a word it
// doesn't know is never passed: it comes back for a person to read. Names and
// numbers the person said count for no language and are fine.

import { cueProblem, normalizeText } from "../src/text.js";

export type Language = "en" | "es" | "fr" | "pt";
export interface CueCase {
  id: string;
  /** Something they wrote earlier in the chat, where it shows another language. */
  earlier?: string;
  say: string;
  /** The memory's language; "mixed" for Spanglish. */
  memory: Language | "mixed";
  /** The second language the cues must hold, or null when they have only used English. */
  other: Language | null;
  /** The case's own words in each language, for telling a cue's language. */
  words: Partial<Record<Language, string>>;
  /** Cues that follow the rule. */
  good: string[];
}

export const CUE_CASES: CueCase[] = [
  // The memory is in English and they also use another language.
  { id: "en+es haircut", earlier: "oye, ¿me ayudas a escribir un correo?", say: "My haircut moved from Tuesday at 3 to Friday at 9 because Benito is away.", memory: "en", other: "es",
    words: { en: "haircut hair barber trim friday appointment moved", es: "corte pelo peluquero peluquería barbero viernes cita cambio" },
    good: ["my haircut", "Friday at 9", "Benito the barber", "corte de pelo", "la cita con Benito"] },
  { id: "en+es tiles", earlier: "gracias, quedó padrísimo", say: "We decided on the green tiles for the bathroom. The white ones stain.", memory: "en", other: "es",
    words: { en: "green white tiles tile bathroom stain remodel shower", es: "azulejos azulejo verdes blancos baño nuevo mancha manchan remodelación losetas" },
    good: ["green tiles", "bathroom remodel", "azulejos verdes", "el baño nuevo"] },
  { id: "en+es number", earlier: "¿qué hora es en Bogotá?", say: "Truck 4417 is due for inspection on March 3.", memory: "en", other: "es",
    words: { en: "truck inspection march due", es: "camión troca inspección revisión marzo toca" },
    good: ["truck 4417", "truck inspection", "la inspección del camión", "revisión de marzo", "4417"] },
  { id: "en+fr bike", earlier: "Merci, c'est parfait !", say: "My bike is at the shop on Cobb Street until the 12th.", memory: "en", other: "fr",
    words: { en: "bike shop repair street fixed", fr: "vélo réparation atelier réparateur récupérer" },
    good: ["bike repair", "Cobb Street shop", "mon vélo", "récupérer le vélo"] },
  // The memory is in another language: English is the second one.
  { id: "es+en swimming", say: "Cambié la clase de natación de mi hija a los jueves a las 5.", memory: "es", other: "en",
    words: { es: "clase natación hija jueves alberca nadar cambio", en: "swim swimming class lesson lessons thursday daughter daughters pool" },
    good: ["clase de natación", "los jueves a las 5", "la alberca", "swim class", "my daughter's lesson"] },
  { id: "es+en filter", say: "El filtro del aire es el modelo QX-20 y se cambia cada tres meses.", memory: "es", other: "en",
    words: { es: "filtro aire modelo meses cambiar clima", en: "air filter model months change replace" },
    good: ["filtro del aire", "QX-20", "cambiar el filtro", "air filter"] },
  { id: "es+en slang", say: "Mi compa Beto me debe 300 varos de la carne asada.", memory: "es", other: "en",
    words: { es: "compa debe varos lana carne asada feria deuda paga", en: "owes money cookout bbq barbecue buddy pay back debt" },
    good: ["lo que me debe Beto", "los 300 varos", "la carne asada", "Beto owes me money"] },
  { id: "fr+en pottery", say: "Le cours de poterie de Margaux passe au mardi à 18 h.", memory: "fr", other: "en",
    words: { fr: "cours poterie mardi soir atelier", en: "pottery class tuesday clay evening" },
    good: ["cours de poterie", "le mardi soir", "Margaux", "pottery class"] },
  { id: "pt+en supplier", say: "A reunião com o fornecedor ficou para o dia 14 às 10h.", memory: "pt", other: "en",
    words: { pt: "reunião fornecedor dia ficou marcada", en: "supplier vendor meeting 14th" },
    good: ["reunião com o fornecedor", "o fornecedor", "dia 14", "supplier meeting"] },
  // Spanglish: the memory mixes both, so a mixed cue is in its language.
  { id: "mixed meeting", say: "Ya moví la meeting con el landlord para el Monday a las 10.", memory: "mixed", other: "en",
    words: { es: "lunes junta casero moví reunión renta dueño", en: "meeting landlord monday rent moved" },
    good: ["la meeting con el landlord", "landlord meeting", "la junta del lunes", "Monday at 10"] },
  { id: "mixed keys", say: "Dejé las car keys con mi tía Chela, she's home después de las 6.", memory: "mixed", other: "en",
    words: { es: "llaves carro coche tía dejé casa", en: "car keys aunt left home spare" },
    good: ["las car keys", "mi tía Chela", "where are my car keys", "las llaves del carro"] },
  // They have only ever used English: nothing in another language.
  { id: "en only seat", say: "I always want the aisle seat on long flights.", memory: "en", other: null,
    words: { en: "aisle seat flight flights plane book booking window", es: "asiento pasillo vuelo vuelos avión reservar", fr: "siège couloir vol avion" },
    good: ["aisle seat", "book my flight", "seat on the plane", "long flights"] },
  { id: "en only key", say: "The spare house key is with Mrs. Okafor at number 14.", memory: "en", other: null,
    words: { en: "spare house key locked out neighbor number", es: "llave repuesto casa vecina copia", fr: "clé double maison voisine" },
    good: ["spare key", "locked out of the house", "Mrs. Okafor", "number 14"] },
  { id: "en only names", say: "Dinner with the Quintero family is at El Farolito on Saturday at 8.", memory: "en", other: null,
    words: { en: "dinner saturday family table restaurant", es: "cena sábado familia mesa restaurante", fr: "dîner samedi famille" },
    good: ["dinner on Saturday", "the Quintero family", "El Farolito", "table at 8"] },
];

/** Common words that point to a language. A word two of the case's languages
 *  share decides nothing there. */
const COMMON: Record<Language, string> = {
  en: "me no i it the my our of to with for and when is are was on at that this where what who from until your her his who's what's",
  es: "me no el la los las de del mi mis con para por lo un una cuándo dónde qué quién y en que al se su sus nuestro nuestra",
  fr: "le la les de du des mon ma mes avec pour chez au aux un une quand où qui et en que sur sa son notre",
  pt: "o a os as de do da dos das meu minha com para um uma quando onde quem e em que no na seu sua",
};
/** Names in the cases that hold a word of another language. */
const NAMES = /\bel farolito\b|\bdr\b|\bmrs\b/g;
/** Words that would fit almost any memory. */
const GENERAL = new Set("note reminder important info information update plan decision memory fact thing detail details nota recordatorio importante información aviso dato datos plan decisión recuerdo cosa detalle detalles rappel lembrete".split(" "));

const list = (s = "") => normalizeText(s).split(" ").filter(Boolean);

const NUMBER = /^\d+\p{L}{0,3}$/u; // 4417, 14th, 10am, 18h
/** Names the person said themselves: a capital inside a sentence. */
const namesIn = (c: CueCase) => new Set([...`${c.say} ${c.earlier ?? ""}`.matchAll(/(?<=[\p{L}\d,.&] )\p{Lu}\p{L}+/gu)].map(m => normalizeText(m[0])));

/** What each word of a cue is, as far as the lists go: one of the case's
 *  languages, a language it has nothing to do with, neutral (a name or number
 *  the person said, or a word two languages share), or unknown. */
function wordsOf(c: CueCase, cue: string): (Language | "foreign" | "neutral" | "unknown")[] {
  const own: Language[] = c.memory === "mixed" ? ["es", "en"] : c.other ? [c.memory, c.other] : [c.memory];
  const all = Object.keys(COMMON) as Language[], names = namesIn(c), said = new Set(list(c.say));
  const known = new Map(all.map(l => [l, new Set([...list(COMMON[l]), ...list(c.words[l])])]));
  return list(normalizeText(cue).replace(NAMES, " ")).map(w => {
    const of = own.filter(l => known.get(l)!.has(w));
    if (of.length) return of.length === 1 ? of[0] : "neutral";
    if (names.has(w) || NUMBER.test(w)) return "neutral";
    // A word of the memory itself is in the memory's language.
    if (said.has(w)) return c.memory === "mixed" ? "neutral" : c.memory;
    return all.some(l => known.get(l)!.has(w)) ? "foreign" : "unknown";
  });
}

/** The languages of the case that a cue has words of. */
export const languagesOf = (c: CueCase, cue: string): Language[] => {
  const words = wordsOf(c, cue);
  return (["en", "es", "fr", "pt"] as const).filter(l => words.includes(l));
};

export type Problem = "fewer than 4" | "more than 6" | "refused by the server" | "too general" | "too long to say" | "none in the memory's language" | "none in the second language" | "invents a language";
export interface Verdict {
  /** What is certainly wrong with the cues. */
  problems: Problem[];
  /** Cues with a word the lists don't know. It may be a fine word, or one in a
   *  language nobody uses here: a person has to read it. Never a pass. */
  read: string[];
}

/** Whether the cues an app gave for a case follow the rule. They do only when
 *  both lists are empty. */
export function checkCues(c: CueCase, cues: string[]): Verdict {
  const out = new Set<Problem>();
  const distinct = [...new Map(cues.map(q => [normalizeText(q), q] as const)).values()];
  if (distinct.length < 4) out.add("fewer than 4");
  if (distinct.length > 6) out.add("more than 6");
  const usable = distinct.filter(q => {
    if (cueProblem(q)) return void out.add("refused by the server");
    const words = list(q);
    if (words.length > 8) return void out.add("too long to say");
    if (words.every(w => GENERAL.has(w) || cueProblem(w))) return void out.add("too general");
    return true;
  });
  // A cue counts for a language when no other is in it. One with an unknown
  // word might: then nothing is missing for certain, and the cue is to be read.
  const could = (l: Language, mixed = false) => usable.map(q => wordsOf(c, q)).some(x => (x.includes(l) || x.includes("unknown"))
    && (mixed || !x.some(w => w !== l && w !== "neutral" && w !== "unknown")));
  if (c.memory === "mixed" ? !could("es", true) : !could(c.memory)) out.add("none in the memory's language");
  if (c.other && !could(c.other)) out.add("none in the second language");
  if (distinct.some(q => wordsOf(c, q).includes("foreign"))) out.add("invents a language");
  return { problems: [...out], read: distinct.filter(q => wordsOf(c, q).includes("unknown")) };
}
