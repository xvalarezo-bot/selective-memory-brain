// Do real apps follow the cue wording? There is no way to ask them from here,
// so this prints a prompt to paste into one, and scores the answer.
//
//   npx tsx scripts/eval/cue-apps.ts prompt old > old.txt     # or: prompt new
//   npx tsx scripts/eval/cue-apps.ts score old=answer1.json new=answer2.json
//
// Paste each prompt into a chat of its own, in an app that has no brain
// connected and no standing instructions there (a temporary chat), or the app
// already knows the other wording. Several answers can go under one name
// (new=a.json new=b.json); their counts are added up. Made-up text only.

import { readFileSync } from "node:fs";
import { CUE_CASES, checkCues, type Problem } from "../cue-cases.js";
import { STRINGS } from "../../web/src/i18n.js";

/** The line on cues in the full version for pasting, before Dec 30 2026. */
export const OLD_LINE = `- Give each one 4 to 6 cues I would really say later: slang, Spanish or any language I use, and half-sentences ("that tooth thing", "lo del dentista").`;

export function promptFor(wording: "old" | "new"): string {
  const now = STRINGS.en.connect.instruction;
  const line = now.split("\n").find(l => l.startsWith("- Give each one 4 to 6 cues"));
  if (!line || line === OLD_LINE) throw new Error("the full version has no new line on cues to compare with");
  return [
    "Below are standing instructions for a memory tool, then things said by different people, each in a chat of their own with those instructions.",
    "Don't call any tool and don't save anything. For each number, write only the cues you would give brain_write for that memory.",
    `Reply with JSON and nothing else: {"1": ["cue", "cue"], "2": [...]}`,
    "", "<instructions>", wording === "new" ? now : now.replace(line, OLD_LINE), "</instructions>", "",
    ...CUE_CASES.map((c, i) => `${i + 1}. ${c.earlier ? `Earlier in this chat: "${c.earlier}" Now: ` : ""}"${c.say}"`),
  ].join("\n");
}

export type Answer = Record<string, string[]>;
/** An app's reply, with or without a code fence around it. */
export function parseAnswer(text: string): Answer {
  const from = text.indexOf("{"), to = text.lastIndexOf("}");
  const got = from < 0 || to < from ? null : JSON.parse(text.slice(from, to + 1));
  if (!got || !CUE_CASES.every((_, i) => Array.isArray(got[i + 1]) && got[i + 1].every((c: unknown) => typeof c === "string")))
    throw new Error(`the answer needs a list of cues for every number from 1 to ${CUE_CASES.length}`);
  return got;
}

/** One line of counts per wording, then every set of cues that broke a rule or
 *  has to be read. A set with a word the checker doesn't know is never counted
 *  as following the rule. */
export function score(answers: { name: string; answer: Answer }[]): string[] {
  const out: string[] = [], broke: string[] = [], toRead: string[] = [];
  for (const name of new Set(answers.map(a => a.name))) {
    const runs = answers.filter(a => a.name === name), seen = new Map<Problem, number>(), of = runs.length * CUE_CASES.length;
    let follows = 0, breaks = 0, read = 0;
    for (const { answer } of runs) CUE_CASES.forEach((c, i) => {
      const cues = answer[i + 1], v = checkCues(c, cues), line = `${name}  ${c.id}: `;
      if (v.problems.length) { breaks++; broke.push(`${line}${v.problems.join(", ")}  [${cues.join(" | ")}]`); }
      else if (v.read.length) read++; else follows++;
      if (v.read.length) toRead.push(`${line}${v.read.join(" | ")}`);
      for (const p of v.problems) seen.set(p, (seen.get(p) ?? 0) + 1);
    });
    out.push(`${name}: ${runs.length} answer${runs.length === 1 ? "" : "s"}, ${of} sets of cues; follow the rule ${follows}, break it ${breaks}, to be read first ${read}`, ...[...seen].map(([p, n]) => `    ${p}: ${n}`));
  }
  return [...out, ...(broke.length ? ["", "broke a rule", ...broke] : []), ...(toRead.length ? ["", "read these: a word the checker doesn't know, which may be fine or in a language nobody used", ...toRead] : [])];
}

function main() {
  const [what, ...rest] = process.argv.slice(2);
  if (what === "prompt" && (rest[0] === "old" || rest[0] === "new")) return console.log(promptFor(rest[0]));
  if (what !== "score" || !rest.length || !rest.every(r => /^[^=]+=.+/.test(r))) throw new Error("usage: cue-apps.ts prompt old|new | score <name>=<file> ...");
  console.log(score(rest.map(r => { const k = r.indexOf("="); return { name: r.slice(0, k), answer: parseAnswer(readFileSync(r.slice(k + 1), "utf8")) }; })).join("\n"));
}

if (process.argv[1]?.endsWith("cue-apps.ts")) try { main(); } catch (err) { console.error(err instanceof Error ? err.message : err); process.exit(1); }
