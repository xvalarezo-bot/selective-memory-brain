// The demo's brain: a small word matcher that runs in the page. It is not the
// real recall (which also matches by meaning) and calls no server and no AI.
import { WORDS, type DemoLang } from "./text.js";

/** The app names are text only: no logos, no copied screens. The chats are simulated. */
export const APPS = ["Claude", "ChatGPT", "Gemini", "Grok", "Muse", "Manus", "Copilot"] as const;
export type AppName = typeof APPS[number];
export interface Mem { id: string; text: string; cues: string[]; from: AppName }
export interface Hit { mem: Mem; cue: string }

const plain = (t: string) => t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f'\u2019]/g, "");
const words = (t: string) => plain(t).match(/[\p{L}\p{N}]+/gu) ?? [];
const stem = (w: string) => w.length > 5 && w.endsWith("ing") ? w.slice(0, -3) : w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;

export const hasWords = (t: string) => words(t).length > 0;
export const seeds = (lang: DemoLang): Mem[] => WORDS[lang].seeds.map(([id, from, text, cues]) => ({ id, from, text, cues }));

/** With one brain every app sees every memory; without it, only what it was told itself. */
export const visible = (mems: Mem[], app: AppName, same: boolean) => mems.filter(m => same || m.from === app);

/** The memories a message wakes: those with a cue whose every word is in it. */
export function wake(mems: Mem[], message: string): Hit[] {
  const have = new Set(words(message).map(stem));
  return mems.flatMap(mem => {
    const cue = mem.cues.find(c => { const w = words(c).map(stem); return w.length > 0 && w.every(x => have.has(x)); });
    return cue ? [{ mem, cue }] : [];
  });
}

/** Cues for a typed fact: its own telling words, and a few related ones. */
export function cuesFor(text: string, lang: DemoLang): string[] {
  const { stop, kin } = WORDS[lang], skip = new Set(words(stop));
  const own = words(text).filter(w => w.length > 2 && !skip.has(w) && !skip.has(stem(w))).slice(0, 5);
  const related = kin.find(([r]) => r.test(plain(text)))?.[1] ?? [];
  const all = [...new Set([...own, ...related])].slice(0, 8);
  return all.length ? all : words(text).slice(0, 3);
}

/** The words with their accents, which in Spanish can be all that tells a question from a fact, each ended by a space. */
const said = (t: string) => (t.toLowerCase().normalize("NFC").replace(/['\u2019]/g, "").match(/[\p{L}\p{N}]+/gu) ?? []).map(w => `${w} `).join("");

/** A question mark settles it. Without one, only an opening that is plainly a question or a request counts: a fact
 *  taken for a question is never saved, while a question taken for a fact can be asked again with its mark. */
export function isQuestion(t: string, lang: DemoLang): boolean {
  const { asks, orders } = WORDS[lang], text = said(t);
  if (/^[^\p{L}\p{N}]*\u00bf|\?[^\p{L}\p{N}]*$/u.test(t) || orders.test(text)) return true;
  return !/![^\p{L}\p{N}]*$/u.test(t) && asks.test(text); // "What a trip!" tells.
}

/** The scripted answer, only when exactly its memories woke; else what woke, read back. */
export function reply(message: string, hits: Hit[], lang: DemoLang): string {
  const t = WORDS[lang], script = t.questions.find(q => plain(q.ask) === plain(message.trim()));
  if (script && script.needs.length === hits.length && script.needs.every(id => hits.some(h => h.mem.id === id))) return script.knows;
  if (hits.length) return `${t.fits} ${hits.map(h => h.mem.text.replace(/([^.!?])$/, "$1.")).join(" ")}`;
  return script ? script.blank : t.unknown;
}
