// A guard on what the built-in model (MiniLM) may wake by meaning.
//
// That model was trained on English. It finds almost any two texts in other
// languages alike, so an off-topic Spanish message comes out as close to a
// Spanish cue as the right message does, and no threshold tells them apart. So
// it is each cue that is judged, not the message:
//
//  - A cue in English counts as it always did, whatever the message is.
//  - A cue in another language counts by meaning only if the message has a
//    telling word of it.
//
// A cue is judged by its own vector. Texts in other languages lie on one side of
// a direction in that model's space, which is why they look alike, and English
// ones on the other. The direction was learned from about 2,100 short texts
// (scripts/foreign-cues). It is about how the model sees a cue: "hotel" is on
// the English side in any language, and "chorizo" on the other.
//
// Not touched: a cue said word for word, a deliberate search, and the larger
// model (OpenAI). scripts/eval/bilingual.ts and scripts/foreign-cues/check.ts
// measure it.

import { BYTES, SCALE } from "./foreign-direction.js";
import { STOPWORDS, normalizeText } from "./text.js";

const [direction, bias] = (() => {
  const w = Array.from(new Int8Array(new Uint8Array(Buffer.from(BYTES, "base64")).buffer), b => b * SCALE);
  return [w.slice(0, -1), w[w.length - 1]];
})();
const length = Math.hypot(...direction);
const dot = (a: number[], b: number[]) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/** Whether the built-in model sees a text, by its vector, as another language. */
export const seenAsForeign = (vec: number[]): boolean => dot(direction, vec) + bias >= 0;

/** How far a message is turned away from the side of the other languages, to
 *  find the cues in English behind the ones that aren't. */
const TURN = 0.6;
/** The same message turned that way, with the floor that lets no English cue go
 *  that is at or over `floor` with the message itself. */
export function turned(vec: number[], floor: number): { vec: number[]; floor: number } {
  const v = vec.map((x, i) => x - TURN * direction[i] / length), size = Math.hypot(...v);
  return { vec: v.map(x => x / size), floor: (floor + TURN * bias / length) / size };
}

const set = (words: string) => new Set(words.trim().split(/\s+/));

// Everyday words, which say nothing about what a text is about.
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

/** Latin letters only: in Japanese a mark makes another letter (が, か). */
const noMarks = (s: string) => s.normalize("NFC").replace(/\p{Script=Latin}/gu, c => c.normalize("NFD").replace(/\p{M}/gu, ""));
/** Accents gone, ñ kept: a typed n may stand for a saved ñ, never the reverse. */
const noAccents = (s: string) => s.normalize("NFC").split("ñ").map(noMarks).join("ñ");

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

/** A row of brain_match_cues, as far as it is judged here. */
export interface Match { memory_id: string; cue_text: string; exact: boolean; similarity: number | null; best_similarity: number | null; lexical: number; activation: number }
export interface Cue { memory_id: string; cue_text: string; auto: boolean; vec: number[] | null }

/** The score in brain_match_cues, before what it takes off for a different
 *  identifier: how close, raised by rare words in common and by a cue said word
 *  for word. */
function score(close: number, r: Match, message: string): number {
  const far = (1 - Math.max(0, Math.min(1, close))) * (1 - 0.5 * Number(r.lexical));
  if (!r.exact) return 1 - far;
  const words = (t: string) => normalizeText(t).split(" ").length;
  return 1 - (0.75 - 0.25 * Math.min(1, words(r.cue_text) / words(message))) * far;
}

/** The same match when its cue isn't in the message as it is spelled, and only
 *  a floor too low for that let it count as one word for word. */
export function asTyped<R extends Match>(message: string, r: R): R {
  if (!r.exact || ` ${normalizeText(message)} `.includes(` ${normalizeText(r.cue_text)} `)) return r;
  const close = Number(r.best_similarity ?? 0), as = { ...r, exact: false };
  return { ...as, activation: Number(r.activation) * score(close, as, message) / score(close, r, message) };
}

/** The matches as they are when only the cues that count do: without the
 *  memories that no such cue brings to the floor, the others scored on the
 *  closest one. A cue word for word always wakes its memory. */
export function counted<R extends Match>(message: string, vec: number[], floor: number, rows: R[], cues: Cue[], foreign: (vec: number[]) => boolean): R[] {
  const of = new Map<string, Cue[]>(rows.map(r => [r.memory_id, []]));
  for (const c of cues) of.get(c.memory_id)?.push(c);
  return rows.flatMap(r => {
    const own = of.get(r.memory_id)!, given = own.some(c => !c.auto);
    let best = -1, by = "";
    for (const c of own) {
      if (!c.vec) continue;
      const close = dot(vec, c.vec);
      // A summary in another language has no say when the memory was given cues.
      if (close > best && (!foreign(c.vec) || (!(c.auto && given) && sharesWord(message, [c.cue_text])))) [best, by] = [close, c.cue_text];
    }
    const was = Number(r.best_similarity ?? 0);
    if (Math.abs(best - was) < 1e-6) return [r];
    if (!r.exact && best < floor) return [];
    // Rounded, so that equal ones stay equal.
    const activation = Number((Number(r.activation) * score(best, r, message) / score(was, r, message)).toFixed(12));
    return [{ ...r, activation, best_similarity: Math.max(0, best), ...(r.exact ? {} : { similarity: best, cue_text: by }) }];
  }).sort((a, b) => b.activation - a.activation || (a.memory_id < b.memory_id ? -1 : 1));
}
