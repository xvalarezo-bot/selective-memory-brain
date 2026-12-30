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

/** A row of brain_match_cues, as far as it is judged here. `again` is one that
 *  only came up when it was asked again, turned or without a vector. */
export interface Match { memory_id: string; cue_text: string; exact: boolean; similarity: number | null; best_similarity: number | null; lexical: number; activation: number; again?: boolean }
export interface Cue { memory_id: string; cue_text: string; auto: boolean; vec: number[] | null }

const count = (norm: string) => norm.split(" ").length;
/** The score in brain_match_cues, before what it takes off for a different
 *  identifier: how close, raised by rare words in common and by a cue of so
 *  many words said word for word. */
function score(close: number, lexical: number, exact: number, message: string): number {
  const far = (1 - Math.max(0, Math.min(1, close))) * (1 - 0.5 * lexical);
  return exact ? 1 - (0.75 - 0.25 * Math.min(1, exact / count(normalizeText(message)))) * far : 1 - far;
}
/** brain_stay_behind, for a cue spelled another way than one that is there as typed. */
const behind = (own: number, ahead: number) => Math.min(own, 0.85 * ahead - 0.06 - 0.01 * (1 - own));
const within = (norm: string, cue: string) => ` ${norm} `.includes(` ${cue} `);
/** Accents gone, ñ as n: what two spellings of a word have in common. */
const sound = (norm: string) => noMarks(norm);

/** The matches as they are when only the cues that count do: without the
 *  memories that no such cue brings to the floor, the others scored on the
 *  closest one. A cue word for word always wakes its memory, and one spelled
 *  as typed keeps the score the matcher gives it, so that the memories the
 *  matcher keeps behind it for another spelling stay there: theirs only fall. */
export function counted<R extends Match>(message: string, vec: number[], floor: number, rows: R[], cues: Cue[], foreign: (vec: number[]) => boolean): R[] {
  const norm = normalizeText(message), words = norm.split(" "), sounds = sound(norm), of = new Map<string, Cue[]>(rows.map(r => [r.memory_id, []]));
  for (const c of cues) of.get(c.memory_id)?.push(c);
  const judged = rows.map(r => {
    const own = of.get(r.memory_id)!.map(c => ({ ...c, norm: normalizeText(c.cue_text), close: c.vec ? dot(vec, c.vec) : -1 })), given = own.some(c => !c.auto);
    // A summary in another language has no say when the memory was given cues.
    const say = own.filter(c => c.vec && (!foreign(c.vec) || (!(c.auto && given) && sharesWord(message, [c.cue_text]))));
    const by = say.reduce((a, c) => c.close > a.close ? c : a, { close: -1, cue_text: "" }), was = Number(r.best_similarity ?? 0);
    const exact = own.filter(c => c.norm && within(norm, c.norm)), other = own.filter(c => c.norm && !exact.includes(c) && within(sounds, sound(c.norm)));
    return { r, own, by, was, typed: exact.length ? Math.max(...exact.map(c => count(c.norm))) : 0, exact, other, first: Math.max(0, ...own.map(c => c.close)) };
  });
  const place = (r: R, activation: number) => ({ ...r, activation: Number(activation.toFixed(12)) }); // Rounded, so that equal ones stay equal.
  // What the matcher takes off for another identifier. A score it held behind
  // another one doesn't show that, so then only a message with no number is safe.
  const fit = (r: R, whole: number) => { const part = Number(r.activation) / whole; return Math.abs(part - 1) < 1e-6 ? 1 : Math.abs(part - 0.8) < 1e-6 || /\d/.test(norm) ? 0.8 : 1; };
  const typed = judged.filter(x => x.typed).map(x => ({ ...x, r: x.r.again
    ? { ...place(x.r, score(x.first, Number(x.r.lexical), x.typed, message) * fit(x.r, score(x.was, Number(x.r.lexical), x.typed, message))), best_similarity: x.first, similarity: x.own.find(c => c.cue_text === x.r.cue_text)?.close ?? null } : x.r }));
  const lowest = Math.min(...typed.map(x => x.r.activation));
  const rest = judged.filter(x => !x.typed).flatMap(({ r, own, by, was, other }) => {
    const lexical = Number(r.lexical), spelled = r.exact ? count(normalizeText(r.cue_text)) : 0;
    if (!r.again) {
      if (by.close > was - 1e-6) return [r]; // Never raised, not even by rounding.
      if (!r.exact && by.close < floor) return [];
      return [{ ...place(r, Number(r.activation) * score(by.close, lexical, spelled, message) / score(was, lexical, spelled, message)), best_similarity: Math.max(0, by.close), ...(r.exact ? {} : { similarity: by.close, cue_text: by.cue_text }) }];
    }
    // Asked again, the floor was lower: a cue spelled another way has to be
    // close enough by itself to count as one word for word.
    const exact = r.exact && other.some(c => c.close >= floor) ? spelled : 0;
    if (!exact && by.close < floor) return [];
    const off = fit(r, score(was, lexical, spelled, message));
    let activation = score(by.close, lexical, exact, message) * off;
    // As in the matcher: nothing gained by ignoring accents goes ahead of a cue as typed,
    const loose = own.some(c => c.norm.split(" ").some(w => !words.includes(w) && within(sounds, sound(w))));
    if (loose && typed.length) activation = Math.max(by.close >= floor ? score(by.close, 0, 0, message) * off : 0, behind(activation, lowest));
    // and a cue that is there in another spelling stays behind the one that has the word as typed.
    const respelled = new Set(other.flatMap(c => { const l = c.norm.split(" "), not = l.filter(w => !words.includes(w)); return (not.length ? not : l).map(sound); }));
    for (const t of typed) if (t.exact.some(c => c.norm.split(" ").some(w => respelled.has(sound(w))))) activation = behind(activation, t.r.activation);
    return [{ ...place(r, activation), exact: !!exact, best_similarity: Math.max(0, by.close), ...(exact ? {} : { similarity: by.close, cue_text: by.cue_text }) }];
  });
  return [...typed.map(x => x.r), ...rest].sort((a, b) => b.activation - a.activation || (a.memory_id < b.memory_id ? -1 : 1));
}
