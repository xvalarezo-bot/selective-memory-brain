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
import { CUE_CASES, checkCues, unplaced, type Problem } from "../cue-cases.js";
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

/** One line of counts per wording and rule, then every cue set that broke it. */
export function score(answers: { name: string; answer: Answer }[]): string[] {
  const out: string[] = [], detail: string[] = [];
  for (const name of new Set(answers.map(a => a.name))) {
    const runs = answers.filter(a => a.name === name), seen = new Map<Problem, number>();
    let ok = 0, two = 0, needTwo = 0, english = 0, needEnglish = 0;
    for (const { answer } of runs) CUE_CASES.forEach((c, i) => {
      const cues = answer[i + 1], bad = checkCues(c, cues), left = unplaced(c, cues);
      if (!bad.length) ok++;
      if (c.other) { needTwo++; if (!bad.some(b => b.startsWith("none in"))) two++; } else { needEnglish++; if (!bad.includes("invents a language")) english++; }
      for (const b of bad) seen.set(b, (seen.get(b) ?? 0) + 1);
      if (bad.length) detail.push(`${name}  ${c.id}: ${bad.join(", ")}  [${cues.join(" | ")}]${left.length ? `  couldn't place: ${left.join(" | ")}` : ""}`);
    });
    out.push(`${name}: ${runs.length} answer${runs.length === 1 ? "" : "s"}; follows every rule ${ok}/${runs.length * CUE_CASES.length}; both languages where two are due ${two}/${needTwo}; stays in English for English only ${english}/${needEnglish}`,
      ...[...seen].map(([b, n]) => `    ${b}: ${n}`));
  }
  return [...out, ...(detail.length ? ["", "read these: the checker knows only its own word lists", ...detail] : [])];
}

function main() {
  const [what, ...rest] = process.argv.slice(2);
  if (what === "prompt" && (rest[0] === "old" || rest[0] === "new")) return console.log(promptFor(rest[0]));
  if (what !== "score" || !rest.length || !rest.every(r => /^[^=]+=.+/.test(r))) throw new Error("usage: cue-apps.ts prompt old|new | score <name>=<file> ...");
  console.log(score(rest.map(r => { const k = r.indexOf("="); return { name: r.slice(0, k), answer: parseAnswer(readFileSync(r.slice(k + 1), "utf8")) }; })).join("\n"));
}

if (process.argv[1]?.endsWith("cue-apps.ts")) try { main(); } catch (err) { console.error(err instanceof Error ? err.message : err); process.exit(1); }
