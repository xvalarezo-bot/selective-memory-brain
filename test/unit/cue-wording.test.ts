import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { INSTRUCTIONS } from "../../src/mcp-catalog.js";
import { KEEP_OUT, memoryShape } from "../../src/mcp-fields.js";
import { STRINGS } from "../../web/src/i18n.js";
import { CUE_CASES } from "../../scripts/cue-cases.js";
import { OLD_LINE, parseAnswer, promptFor, score } from "../../scripts/eval/cue-apps.js";
import { LANDS, WORDS_GO, placed, toolWords, wordInputs } from "./helpers.js";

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

interface Tool { name: string; description: string; inputSchema: any }

test("every tool whose words can end up in a memory says to keep passwords and codes out, and no other does", () => {
  // The listing mcp-surface.test.ts holds the server to.
  const { tools } = JSON.parse(readFileSync("test/unit/fixtures/mcp-surface.json", "utf8")) as { tools: Record<string, Tool[]> };
  assert.deepEqual(toolWords(Object.values(tools).flat()), placed(...Object.keys(WORDS_GO)), "say in WORDS_GO where a new input's words go");
  const saving = [...new Set(placed(LANDS).map(p => p.split(" ")[0]))];
  for (const [list, ts] of Object.entries(tools)) {
    const says = ts.filter(t => t.description.includes(KEEP_OUT)).map(t => t.name).sort();
    assert.deepEqual(says, list.startsWith("write") ? saving : [], list);
  }
  for (const word of ["passwords", "sign-in codes", "card numbers", "anything the user asks you to keep out"])
    for (const [name, text] of [["the tools", KEEP_OUT], ["the server's instructions", INSTRUCTIONS]]) assert.ok(text.includes(word), `${name}: ${word}`);
  // And no tool is registered that the listing never shows.
  const src = readdirSync("src").filter(f => f.endsWith(".ts")).map(f => readFileSync(`src/${f}`, "utf8")).join("\n");
  const named = [...src.matchAll(/\bregisterTool\("(\w+)"/g)].map(m => m[1]);
  assert.equal(named.length, src.split("registerTool(").length - 1, "a tool registered under a name that isn't written out");
  assert.deepEqual(named.sort(), [...new Set(Object.values(tools).flat().map(t => t.name))].sort());
});

test("no shape of input hides words: each is found, or refused until someone says what it lets in", async () => {
  const tree: z.ZodType = z.object({ note: z.string(), get kids() { return z.array(tree); } });
  const x = "x";
  // What the server really sends for each, read back through the same library: [the input, where words are found or why it's refused].
  const SHAPES: [string, z.ZodType, string[] | RegExp][] = [
    ["text", z.string(), [x]],
    ["text that may be null", z.string().nullable().optional(), [x]],
    ["text or a number", z.union([z.string(), z.number()]), [x]],
    ["text or a list of text", z.union([z.string(), z.array(z.string())]), [x, "x[]"]],
    ["one of two objects", z.discriminatedUnion("k", [z.object({ k: z.literal("a"), note: z.string() }), z.object({ k: z.literal("b") })]), ["x.note"]],
    ["an object or null", z.object({ note: z.string() }).nullable(), ["x.note"]],
    ["two objects at once", z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() })), ["x.a", "x.b"]],
    ["two rules for one text", z.intersection(z.string(), z.string().min(2)), [x]],
    ["objects in lists in objects", z.object({ a: z.array(z.object({ b: z.array(z.string().nullable()) })) }), ["x.a[].b[]"]],
    ["a list of fixed length", z.tuple([z.string(), z.number()]), ["x[0]"]],
    ["the same, and more text after", z.tuple([z.number()]).rest(z.string()), ["x[]"]],
    ["fields the app names", z.record(z.string(), z.number()), ["x{name}"]],
    ["fields from a list of names", z.record(z.enum(["a", "b"]), z.string()), ["x{}"]],
    ["an object that takes more", z.looseObject({ a: z.number() }), ["x{name}", "x{}"]],
    ["an object with other text fields", z.object({ a: z.number() }).catchall(z.string()), ["x{name}", "x{}"]],
    ["anything", z.any(), [x]],
    ["anything, described", z.unknown().describe("a note"), [x]],
    ["a list of anything", z.array(z.any()), ["x[]"]],
    ["an email address", z.email(), [x]],
    ["a uuid", z.uuid(), [x]],
    ["a time", z.iso.datetime(), [x]],
    ["text with a pattern", z.string().startsWith("a").includes("b"), [x]],
    ["text with a default", z.string().default("none"), [x]],
    ["text turned into a number", z.string().transform(s => s.length), [x]],
    ["a file", z.file(), [x]],
    // Nothing of the app's own fits in these.
    ["a choice", z.enum(["a", "b"]), []],
    ["a choice or null", z.enum(["a", "b"]).nullable(), []],
    ["one value", z.literal("a"), []],
    ["some values", z.literal(["a", 1]), []],
    ["numbers, yes or no, and null", z.object({ a: z.number().int(), b: z.boolean(), c: z.null(), d: z.union([z.number(), z.boolean()]) }).strict(), []],
    // Refused, so the test fails until the shape is known.
    ["an object inside itself", tree, /x: unknown in a schema: \$ref|unknown in a schema: definitions/],
    ["any JSON", z.json(), /unknown in a schema: /],
    ["a shape with a name", z.string().meta({ id: "Named" }), /unknown in a schema: /],
    ["fields named by a pattern", z.looseRecord(z.string().regex(/^x/), z.string()), /unknown in a schema: patternProperties/],
    ["never", z.never(), /unknown in a schema: not/],
    ["a map", z.map(z.string(), z.string()), /cannot be represented/],
    ["a set", z.set(z.string()), /cannot be represented/],
    ["a date", z.date(), /cannot be represented/],
    ["a check of our own", z.custom<string>(() => true), /cannot be represented/],
  ];
  const listing = async (inputSchema: any) => {
    const server = new McpServer({ name: "shapes", version: "1" });
    server.registerTool("jot", { description: "Save a note.", inputSchema }, async () => ({ content: [] }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "shapes", version: "1" });
    await client.connect(b);
    try { return toolWords((await client.listTools()).tools); } finally { await client.close(); }
  };
  for (const [name, shape, want] of SHAPES) {
    if (want instanceof RegExp) await assert.rejects(listing({ x: shape }), want, name);
    else assert.deepEqual(await listing({ x: shape }), want.map(p => `jot ${p}`).sort(), name);
  }
  // The whole input as a union: the library lists it as a tool that takes nothing.
  await assert.rejects(listing(z.union([z.object({ a: z.string() }), z.object({ b: z.string() })])), /jot: the listing shows no inputs/);
  // Shapes this library doesn't send today.
  for (const [schema, want] of [[{ type: "array" }, ["[]"]], [{ type: "array", items: [{ type: "number" }] }, ["[]"]], [{ type: "object", additionalProperties: true }, ["{name}", "{}"]],
    [{ type: ["array", "null"], items: { type: "string" } }, ["[]"]], [true, [""]], [false, []]] as const) assert.deepEqual(wordInputs(schema), want, JSON.stringify(schema));
  for (const schema of [{ type: "array", prefixItems: [{ type: "string" }] }, { type: "text" }, { $defs: {}, type: "object" }, { if: {}, type: "number" }, { type: "number", items: { type: "string" } },
    { anyOf: [{ type: "null" }], properties: { a: { type: "string" } } }, { type: "object", propertyNames: { type: "string" } }, null, "string"]) assert.throws(() => wordInputs(schema), /Say in wordInputs/, JSON.stringify(schema));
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
