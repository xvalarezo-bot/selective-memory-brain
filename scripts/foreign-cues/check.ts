// The rules the guard on the built-in model has to keep (src/meaning-guard.ts),
// counted over many made-up messages and memories, by meaning alone:
//
//  1. A cue in another language wakes nothing extra: whatever wakes a memory
//     that has one also wakes it without that cue, unless the message has a word
//     of it or is a word both languages spell alike.
//  2. An English message still finds every English cue it found on main.
//
// "English" is what the author of a cue says it is, never what the guard thinks.
// Twice: on the messages the guard was worked out on, and on the held-out ones.
// calibrate-recall.ts prints it, and with --check CI fails if a rule doesn't hold.
import type { Embedder } from "../../src/embeddings.js";
import { sharesWord } from "../../src/meaning-guard.js";
import { normalizeText } from "../../src/text.js";
import { HELD_OUT, OFF_TOPIC as QUIET, SETS } from "../bilingual-cases.js";
import * as worked from "./cases.js";
import * as heldOut from "./held-out.js";

export interface RuleSet {
  name: string;
  /** Cues in English, the first the summary, and one in another language. */
  memories: { en: string[]; other: string }[];
  offTopic: Record<string, string[]>;
  /** Off topic too. */
  english: string[];
  pairs: [string, string][];
  /** Every cue in Spanish, with a message about it in each language. */
  spanish: { cues: string[]; en: string; es: string }[];
}
const first = <T>(m: Record<string, T>, skip: string) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== skip));

export const RULE_SETS: RuleSet[] = [
  { name: "worked out on",
    memories: Object.values(SETS).flat().map(p => ({ en: [p.en.summary, ...p.en.cues.slice(0, 3)], other: p.es.cues[0] })),
    offTopic: { ...first(worked.OFF_TOPIC_MORE, "en small talk"), "Spanish, earlier": [...QUIET.es, ...HELD_OUT.es], "Spanglish, earlier": HELD_OUT.sg, "others, earlier": HELD_OUT.other },
    english: [...worked.OFF_TOPIC_MORE["en small talk"], ...QUIET.en, ...HELD_OUT.en], pairs: worked.EN_PAIRS,
    spanish: Object.values(SETS).flat().map(p => ({ cues: [p.es.summary, ...p.es.cues], en: p.en.ask, es: p.es.ask })) },
  { name: "held out",
    memories: heldOut.MEMORIES.map(m => ({ en: [m.summary, ...m.cues], other: m.other })), offTopic: heldOut.OFF_TOPIC, english: [], pairs: heldOut.ENGLISH_PAIRS,
    spanish: heldOut.SPANISH_MEMORIES.map(m => ({ cues: [m.summary, ...m.cues], en: m.en, es: m.es })) },
];

/** Each rule: how often it was kept, and every time it wasn't. */
export interface Result { lines: string[]; broken: string[] }

export async function checkRules(embedder: Embedder, floor: number, s: RuleSet): Promise<Result> {
  const english = [...new Set([...s.english, ...s.pairs.map(p => p[0])])], offTopic = Object.values(s.offTopic).flat();
  const texts = [...new Set([...english, ...offTopic, ...s.memories.flatMap(m => [...m.en, m.other]), ...s.pairs.map(p => p[1]), ...s.spanish.flatMap(m => [...m.cues, m.en, m.es])])];
  const vec = new Map<string, number[]>();
  for (let k = 0; k < texts.length; k += 64) (await embedder.embedMany(texts.slice(k, k + 64))).forEach((v, i) => vec.set(texts[k + i], v));
  const reaches = (message: string, cue: string) => { const a = vec.get(message)!, b = vec.get(cue)!; let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d >= floor; };
  const foreign = new Set(texts.filter(t => embedder.foreign?.(vec.get(t)!)));
  /** The first cue is the summary, which has no say when it is in another language. */
  const wakes = (message: string, cues: string[], guard: boolean) => cues.some((c, i) => reaches(message, c) && (!guard || !foreign.has(c) || (i > 0 && sharesWord(message, [c]))));
  const said = (message: string, cue: string) => sharesWord(message, [cue]) || ` ${normalizeText(message)} `.includes(` ${normalizeText(cue)} `);
  const lines: string[] = [], broken: string[] = [];

  // Rule 1.
  const extra: string[] = [];
  const row = (name: string, messages: string[]) => {
    const woke = (f: (m: string, x: RuleSet["memories"][number]) => boolean) => messages.filter(m => s.memories.some(x => f(m, x))).length;
    const more = messages.flatMap(m => s.memories.filter(x => wakes(m, [...x.en, x.other], true) && !wakes(m, x.en, false) && !said(m, x.other)).map(x => `${m} ~ ${x.other}`));
    extra.push(...more);
    lines.push(`  ${name}: English cues only, as on main ${woke((m, x) => wakes(m, x.en, false))}, with the other cue ${woke((m, x) => wakes(m, [...x.en, x.other], false))}, guarded ${woke((m, x) => wakes(m, [...x.en, x.other], true))} of ${messages.length}`);
  };
  lines.push("messages that woke one of the English memories");
  for (const [name, list] of Object.entries(s.offTopic)) row(name, list);
  row("English", english);
  const messages = offTopic.length + english.length;
  lines.push(`rule 1: ${extra.length} extra wakes in ${messages} messages x ${s.memories.length} memories${extra.length ? `: ${extra.join("; ")}` : ""}`);
  if (extra.length > messages / 100) broken.push(`${s.name}: ${extra.length} extra wakes, more than 1 in 100 messages`);

  // Rule 2.
  const near = s.pairs.filter(([m, c]) => reaches(m, c)), gone = near.filter(([, c]) => foreign.has(c)).filter(([m, c]) => !sharesWord(m, [c]));
  lines.push(`rule 2: ${near.length - gone.length} of ${near.length} English pairs that match on main still do (${s.pairs.length} written)${gone.length ? `; lost: ${gone.map(p => p.join(" ~ ")).join("; ")}` : ""}`);
  const cues = [...new Set([...s.memories.flatMap(m => m.en), ...s.pairs.map(p => p[1])])];
  const all = english.flatMap(m => cues.filter(c => reaches(m, c)).map(c => [m, c])), lost = all.filter(([m, c]) => foreign.has(c) && !sharesWord(m, [c]));
  lines.push(`  any English message on any English cue: ${all.length - lost.length} of ${all.length}${lost.length ? `; lost: ${lost.map(p => p.join(" ~ ")).join("; ")}` : ""}`);
  lines.push(`  English cues judged another language: ${cues.filter(c => foreign.has(c)).length} of ${cues.length}${cues.some(c => foreign.has(c)) ? `: ${cues.filter(c => foreign.has(c)).join(", ")}` : ""}`);
  const others = s.memories.map(m => m.other).concat(s.spanish.flatMap(m => m.cues));
  lines.push(`  cues in another language judged English: ${others.filter(c => !foreign.has(c)).length} of ${others.length}${others.some(c => !foreign.has(c)) ? `: ${others.filter(c => !foreign.has(c)).join(", ")}` : ""}`);
  if (gone.length) broken.push(`${s.name}: ${gone.length} English pairs lost`);
  if (lost.length > all.length / 50) broken.push(`${s.name}: ${lost.length} of ${all.length} English matches lost, more than 1 in 50`);

  // What it costs someone whose cues are all in Spanish.
  const own = (guard: boolean, ask: "en" | "es") => s.spanish.filter(m => wakes(m[ask], m.cues, guard)).length;
  const quiet = (guard: boolean, list: string[]) => list.filter(q => s.spanish.some(m => wakes(q, m.cues, guard))).length;
  lines.push(`memories with Spanish cues only, main -> guarded`,
    `  its own question in Spanish reaches it: ${own(false, "es")} -> ${own(true, "es")} of ${s.spanish.length}; in English: ${own(false, "en")} -> ${own(true, "en")}`,
    `  off topic, woke something: ${quiet(false, offTopic)} -> ${quiet(true, offTopic)} of ${offTopic.length}; in English: ${quiet(false, english)} -> ${quiet(true, english)} of ${english.length}`);
  return { lines: [`== the guard's rules, on the messages it was ${s.name}`.replace("was held out", "never saw"), ...lines], broken };
}
