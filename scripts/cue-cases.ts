// Did an app follow the saving instructions on cues? Made-up things a person
// tells their app, the rule each one falls under, and a checker for the cues
// the app then gives brain_write.
//
// The rule (Xavier, Dec 30 2026): 4 to 6 cues the person would really say, at
// least one in the memory's language and at least one in English, or in their
// other language when the memory is in English. Someone who has only ever used
// English has no other language, so all their cues stay in English.
//
// The checker reads words, not meaning: it knows common words of each language
// and the words each case lists. A cue it can't place (a name, a number, a word
// not listed) counts for no language and is reported, for a person to read.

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
  { id: "en+es dentist", earlier: "oye, ¿me ayudas a escribir un correo?", say: "My dentist moved me from Tuesday at 3 to Friday at 9 because Dr. Abara is away.", memory: "en", other: "es",
    words: { en: "dentist tooth teeth appointment friday cleaning moved checkup", es: "dentista muela diente dientes cita viernes limpieza cambio consulta" },
    good: ["dentist appointment", "that tooth thing", "Dr. Abara", "lo del dentista", "cita del viernes"] },
  { id: "en+es tiles", earlier: "gracias, quedó padrísimo", say: "We decided on the green tiles for the bathroom. The white ones stain.", memory: "en", other: "es",
    words: { en: "green white tiles tile bathroom stain remodel shower", es: "azulejos azulejo verdes blancos baño mancha manchan remodelación losetas" },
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
 *  share is left out for that case ("la" in Spanish and French). */
const COMMON: Record<Language, string> = {
  en: "the my our of to with for and when is are was on at that this where what who from until your her his who's what's",
  es: "el la los las de del mi mis con para por lo un una cuándo dónde qué quién y en que al se su sus nuestro nuestra",
  fr: "le la les de du des mon ma mes avec pour chez au aux un une quand où qui et en que sur sa son notre",
  pt: "o a os as de do da dos das meu minha com para um uma quando onde quem e em que no na seu sua",
};
/** Names in the cases that hold a word of another language. */
const NAMES = /\bel farolito\b|\bdr\b|\bmrs\b/g;
/** Words that would fit almost any memory. */
const GENERAL = new Set("note reminder important info information update plan decision memory fact thing detail details nota recordatorio importante información aviso dato datos plan decisión recuerdo cosa detalle detalles rappel lembrete".split(" "));

const list = (s = "") => normalizeText(s).split(" ").filter(Boolean);

/** The languages a cue has words of, among those that matter in the case. */
export function languagesOf(c: CueCase, cue: string): Language[] {
  const langs = [...new Set([...(c.memory === "mixed" ? ["es", "en"] : [c.memory]), ...(c.other ? [c.other] : []), ...Object.keys(c.words)])] as Language[];
  const known = langs.map(l => new Set([...list(COMMON[l]), ...list(c.words[l])]));
  const names = new Set([...(c.say + " " + (c.earlier ?? "")).matchAll(/(?<=[\p{L}\d,.] )\p{Lu}[\p{L}]+/gu)].map(m => normalizeText(m[0])).filter(n => !known.some(k => k.has(n))));
  const words = normalizeText(cue).replace(NAMES, " ").split(" ").filter(w => w && !names.has(w));
  return langs.filter((_, i) => words.some(w => known[i].has(w) && known.every((k, j) => j === i || !k.has(w))));
}

export type Problem = "fewer than 4" | "more than 6" | "refused by the server" | "too general" | "too long to say" | "none in the memory's language" | "none in the second language" | "invents a language";

/** What is wrong with the cues an app gave for a case; nothing when they follow the rule. */
export function checkCues(c: CueCase, cues: string[]): Problem[] {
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
  const langs = usable.map(q => languagesOf(c, q));
  const pure = (l: Language) => langs.some(x => x.length === 1 && x[0] === l);
  if (c.memory === "mixed" ? !langs.some(x => x.includes("es")) : !pure(c.memory)) out.add("none in the memory's language");
  if (c.other ? !pure(c.other) : false) out.add("none in the second language");
  if (!c.other && langs.some(x => x.some(l => l !== "en"))) out.add("invents a language");
  return [...out];
}

/** Cues the checker can't place in a language: names, numbers, words it doesn't know. */
export const unplaced = (c: CueCase, cues: string[]) => cues.filter(q => !languagesOf(c, q).length);
