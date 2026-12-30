// A guard on what the built-in model (MiniLM) may wake by meaning.
//
// That model was trained on English. It finds almost any two Spanish texts
// alike, and the same goes for other languages: an off-topic message comes out
// as close to a memory's cue as the right message does, so no threshold tells
// them apart. A shared word still does. So on that model a message that isn't
// in English wakes a memory by meaning only if it also has a word of one of
// the cues the memory was given.
//
// Not touched: English messages, a cue said word for word, a deliberate search,
// and the larger model (OpenAI). scripts/eval/bilingual.ts measures it.

import { STOPWORDS, normalizeText } from "./text.js";

const set = (words: string) => new Set(words.trim().split(/\s+/));

// Everyday words that point to one side. A word English shares with another
// language ("a", "me", "no", "son", "die", "on", "come") is on neither list.
const ENGLISH = set(`
the an is are was were be been i im ive id ill my mine your his her its our their it she they we you this that these those
what whats who whom which when where why how does did dont doesnt didnt can could should would will wont cant have has had having not isnt
and or but if then than because with without from for of to into at by about out up down off over again still just only also there here
any some all more most much many make makes give get got let lets tell write need want please thanks thank ok go going`);
const OTHER = set(`
el la los las lo un una unos unas del al de y e o u que en con sin por para pero porque como cuando donde cual cuales quien cuanto cuanta cuantos
mi mis tu tus su sus se les nos yo ya muy esta este esto estos estas ese esa eso es era fue hay he tengo tiene quiero necesito puedo
dame dime hazme hazlo haz gracias hola oye otra otro vez algo todo todos todavia tambien ayer hoy manana
os um uma uns umas da das na nas em com sem eu voce voces ele ela isso isto meu minha seu sua nao sim qual quais quando onde quem obrigado obrigada oi muito tem foi ficou
les des au aux et ou est sont dans sur avec sans pour mais je il elle nous vous ils ce cet cette ces mon mes ta tes ses pas qui quoi quel quelle quels quelles merci bonjour oui moi
il gli di che sono questo questa dove quando perche mio mia grazie ciao
der das den dem ein eine einen und oder aber ist sind nicht mit ohne fur von zu ich sie wir ihr mein meine dein wie wo wann warum wer danke hallo nein auch noch`);
/** "Las Vegas", "El Paso": part of a name, not a word of Spanish. */
const NAME_PART = /\b(?:El|La|Los|Las|San|Santa|De|Del|Di|Da|Van|Von)(?=\s+\p{Lu})/gu;
const NOT_LATIN = /(?!\p{Script=Latin})\p{L}/gu;

/** Latin letters only: in Japanese a mark makes another letter (が, か). */
const noMarks = (s: string) => s.normalize("NFC").replace(/\p{Script=Latin}/gu, c => c.normalize("NFD").replace(/\p{M}/gu, ""));
/** Accents gone, ñ kept: a typed n may stand for a saved ñ, never the reverse. */
const noAccents = (s: string) => s.normalize("NFC").split("ñ").map(noMarks).join("ñ");

/** Whether a message reads as another language, or as a mix with English. */
export function notEnglish(message: string): boolean {
  const text = message.replace(NAME_PART, " ");
  if ((text.match(NOT_LATIN)?.length ?? 0) * 3 > (text.match(/\p{L}/gu)?.length ?? 0)) return true;
  if (/[¿¡]/.test(text)) return true;
  const words = noMarks(normalizeText(text.replace(/['’]/g, ""))).split(" ");
  const english = words.filter(w => ENGLISH.has(w)).length, other = words.filter(w => OTHER.has(w)).length;
  // No everyday word of either side: an accent decides ("clase de natación" has one, "swim class" none).
  return other > english || (!english && noMarks(text) !== text.normalize("NFC"));
}

/** Japanese and Chinese put no spaces between words, and two signs are a word. */
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]{2,}$/u;

/** The words that say what a text is about: no everyday words, nothing under
 *  three letters. "PR 9" and "QX-20" count as one word each, as in the matcher. */
function telling(text: string): string[] {
  const norm = noAccents(normalizeText(text));
  return [...norm.split(" ").filter(w => (w.length > 2 || /\d\d/.test(w) || UNSPACED.test(w)) && ![STOPWORDS, ENGLISH, OTHER].some(s => s.has(noMarks(w)))),
    ...[...norm.matchAll(/(?<!\p{L})(\p{L}+) ?(\d+)(?!\d)/gu)].map(m => m[1] + m[2])];
}

/** Whether a message has a telling word of one of these cues. */
export function sharesWord(message: string, cues: string[]): boolean {
  const said = new Set(telling(message)), whole = normalizeText(message);
  return cues.some(c => telling(c).some(w => said.has(w) || said.has(noMarks(w)) || (UNSPACED.test(w) && whole.includes(w))));
}
