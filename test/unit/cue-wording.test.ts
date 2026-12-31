import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { INSTRUCTIONS } from "../../src/mcp-catalog.js";
import { KEEP_OUT, memoryShape } from "../../src/mcp-fields.js";
import { STRINGS } from "../../web/src/i18n.js";
import { CUE_CASES } from "../../scripts/cue-cases.js";
import { OLD_LINE, parseAnswer, promptFor, score } from "../../scripts/eval/cue-apps.js";

// Every copy of the saving instructions tells an app the same rule on cues.
// Whether apps then follow it is measured with scripts/eval/cue-apps.ts.

const RULE = {
  "4 to 6": /\b4 (to|a) 6\b/,
  "what they'd say": /(user|I)('d| would) really say|yo diría/,
  "the memory's language": /at least one (cue )?in the memory's (own )?language|al menos una (pista )?en el idioma del recuerdo/i,
  "and one in English": /memory's (own )?language,? and (at least )?one in English|idioma del recuerdo y (al menos )?una en inglés/,
  "the other language for an English memory": /or in (the user's|my) other language when the memory is in English|Memory in English: one in my other language|en mi otro idioma cuando el recuerdo está en inglés|\(si ya es inglés, en mi otro idioma\)/,
  "nothing invented for English only": /all in English if they have only ever used English|only ever used English, keep them all in English|my other language, if I use one|If I have only ever used English, I like them all in English|Si solo he usado inglés, (déjalas|me gustan) todas en inglés/,
};
const missing = (text: string) => Object.entries(RULE).filter(([, re]) => !re.test(text)).map(([k]) => k);
/** The one sentence run on cues, so a word elsewhere can't stand in for it. */
const part = (text: string, from: RegExp, to: string) => { const i = text.search(from); assert.ok(i >= 0, String(from)); return text.slice(i, text.indexOf(to, i)); };

const { en, es } = { en: STRINGS.en.connect, es: STRINGS.es.connect };
const COPIES: Record<string, string> = {
  "server instructions": part(INSTRUCTIONS, /Give each memory/, " Never save passwords"),
  "brain_write and brain_checkpoint": part(memoryShape.shape.cues.description!, /4 to 6/, " A cue made only"),
  "full version": part(en.instruction, /- Give each one/, "\n"),
  "short version": part(en.instructionShort, /4 to 6 cues/, " Never passwords"),
  "full version, Spanish": part(es.instruction, /- Dale a cada uno/, "\n"),
  "Gemini version": part(en.instructionGemini, /I like 4 to 6 cues/, "\n"),
  "Gemini version, Spanish": part(es.instructionGemini, /Me gustan de 4 a 6/, "\n"),
};

test("every copy of the instructions carries the whole rule", () => {
  for (const [name, text] of Object.entries(COPIES)) assert.deepEqual(missing(text), [], name);
  // Whoever pastes the Spanish short version uses Spanish, so it has no line for English only.
  assert.deepEqual(missing(part(es.instructionShort, /4 a 6 pistas/, " Nunca contraseñas")), ["nothing invented for English only"]);
});

test("the wording before it is seen as missing the rule", () => {
  assert.deepEqual(missing(OLD_LINE), Object.keys(RULE).slice(2));
  assert.deepEqual(missing("4 a 6 pistas que yo diría, al menos una en el idioma del recuerdo"), Object.keys(RULE).slice(3));
});

/** Every input of every tool that takes an app's own words (not an id, a number
 *  or a choice from a list), and where they go. A new one has to be added here;
 *  test/e2e/keep-out.test.ts sends words through the tools and looks. */
const LANDS = "a memory";
const WORDS_GO: Record<string, Record<string, string>> = {
  [LANDS]: {
    brain_write: "memories[].summary memories[].body memories[].cues[]", brain_checkpoint: "memories[].summary memories[].body memories[].cues[]",
    brain_consolidate_commit: "merges[].summary merges[].body merges[].cues[]", brain_memory_cues_commit: "updates[].cues[]",
    brain_project_open: "title goal", brain_project_update: "text", brain_project_close: "outcome cues[]", // the board goes into the closing memory
    brain_room_open: "topic", brain_room_close: "summary body cues[]", // the topic heads the closing memory
  },
  "deleted when the room closes": { brain_room_post: "content prompt" },
  "the to-do list": { brain_todo_add: "text" },
  "the link": { brain_link_add: "note" },
  "looked up": { brain_sweep: "message", brain_recall: "query", brain_memory_archive: "summary_prefix superseded_by_summary_prefix" },
  "a person's name": { brain_friend_request: "username", brain_share_send: "friend" },
  "a time": { brain_write: "memories[].remind_at memories[].remind_until", brain_checkpoint: "memories[].remind_at memories[].remind_until", brain_timeline: "around", brain_todo_add: "due" },
};
interface Tool { name: string; description: string; inputSchema: any }
const IDS = /(^|[._])ids?(\[\])?$|\.supersedes\[\]$|^(from|to)$/;
/** Where a schema takes free words. The app's name (actor) is on every tool. */
const words = (s: any, at = ""): string[] =>
  s.type === "object" ? Object.entries(s.properties ?? {}).flatMap(([k, v]) => words(v, at ? `${at}.${k}` : k))
  : s.type === "array" ? words(s.items, `${at}[]`)
  : s.type === "string" && !s.enum && at !== "actor" && !IDS.test(at) ? [at] : [];

test("every tool whose words can end up in a memory says to keep passwords and codes out, and no other does", () => {
  // The listing mcp-surface.test.ts holds the server to.
  const { tools } = JSON.parse(readFileSync("test/unit/fixtures/mcp-surface.json", "utf8")) as { tools: Record<string, Tool[]> };
  const listed = Object.values(WORDS_GO).flatMap(g => Object.entries(g).flatMap(([t, paths]) => paths.split(" ").map(p => `${t} ${p}`)));
  const real = tools.write_sharing_admin.flatMap(t => words(t.inputSchema).map(p => `${t.name} ${p}`));
  assert.deepEqual(real.sort(), listed.sort(), "say in WORDS_GO where a new input's words go");
  for (const [list, ts] of Object.entries(tools)) {
    const says = ts.filter(t => t.description.includes(KEEP_OUT)).map(t => t.name).sort();
    assert.deepEqual(says, list.startsWith("write") ? Object.keys(WORDS_GO[LANDS]).sort() : [], list);
  }
  for (const word of ["passwords", "sign-in codes", "card numbers", "anything the user asks you to keep out"])
    for (const [name, text] of [["the tools", KEEP_OUT], ["the server's instructions", INSTRUCTIONS]]) assert.ok(text.includes(word), `${name}: ${word}`);
});

test("the old wording is gone from the server, the app and the docs", () => {
  for (const f of ["src/mcp-catalog.ts", "src/mcp-fields.ts", "web/src/i18n.ts", "docs/CONNECT.md", "test/unit/fixtures/mcp-surface.json", "README.md", "docs/ARCHITECTURE.md"])
    assert.doesNotMatch(readFileSync(f, "utf8"), /slang, Spanish|jerga, inglés|Spanish or any/, f);
  for (const f of ["README.md", "docs/ARCHITECTURE.md"]) assert.match(readFileSync(f, "utf8"), /in two languages/, f);
});

test("the rule comes early enough for an app that cuts long instructions at 2,000 characters", () => {
  assert.ok(INSTRUCTIONS.indexOf("keep them all in English.") < 2000);
});

test("the two prompts to paste differ in the line on cues and nothing else", () => {
  const [a, b] = [promptFor("old").split("\n"), promptFor("new").split("\n")];
  assert.equal(a.length, b.length);
  const differ = a.flatMap((l, i) => l === b[i] ? [] : [[l, b[i]]]);
  assert.deepEqual(differ, [[OLD_LINE, COPIES["full version"]]]);
  for (const c of CUE_CASES) assert.ok(a.some(l => l.endsWith(`"${c.say}"`)), c.id);
});

test("an answer is read with a fence or without, and refused when a number is missing", () => {
  const good = Object.fromEntries(CUE_CASES.map((c, i) => [i + 1, c.good]));
  assert.deepEqual(parseAnswer("Here:\n```json\n" + JSON.stringify(good) + "\n```"), Object.fromEntries(Object.entries(good)));
  const { 14: _, ...short } = good;
  assert.throws(() => parseAnswer(JSON.stringify(short)), /every number from 1 to 14/);
  assert.throws(() => parseAnswer("I can't do that"), /every number/);
});

test("scores: sets that follow the rule, break it, or have to be read", () => {
  const good = Object.fromEntries(CUE_CASES.map((c, i) => [i + 1, c.good]));
  const mixed = { ...good, 5: ["clase de natación", "los jueves", "la alberca", "mi hija"], 12: ["aisle seat", "book my flight", "the plane", "asiento de pasillo"], 13: ["spare key", "the house", "number 14", "Ersatzschlüssel"] };
  assert.deepEqual(score([{ name: "new", answer: good }, { name: "old", answer: mixed }, { name: "old", answer: good }]), [
    "new: 1 answer, 14 sets of cues; follow the rule 14, break it 0, to be read first 0",
    "old: 2 answers, 28 sets of cues; follow the rule 25, break it 2, to be read first 1",
    "    none in the second language: 1", "    invents a language: 1",
    "", "broke a rule",
    "old  es+en swimming: none in the second language  [clase de natación | los jueves | la alberca | mi hija]",
    "old  en only seat: invents a language  [aisle seat | book my flight | the plane | asiento de pasillo]",
    "", "read these: a word the checker doesn't know, which may be fine or in a language nobody used",
    "old  en only key: Ersatzschlüssel",
  ]);
});
