// What a connector directory checks before it lists a server: a title and
// honest hints on every tool, descriptions that say what a tool does instead of
// telling the app how to behave, a public page that lists the same tools, and
// nothing named that isn't offered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { INSTRUCTIONS, READ_ONLY_SHARE_TOOL_NAMES, READ_ONLY_TOOL_NAMES, SHARE_TOOL_NAMES, TOOL_NAMES, instructionsFor } from "../../src/mcp.js";
import { serverInfo } from "../../src/mcp-catalog.js";
import { guideMarkdown, guidePage } from "../../src/legal.js";

interface Tool { name: string; title?: string; description: string; inputSchema: any; annotations?: Record<string, unknown> }
/** What apps are really sent: mcp-surface.test.ts holds the server to this listing. */
const LISTS = JSON.parse(readFileSync("test/unit/fixtures/mcp-surface.json", "utf8")).tools as Record<"write_sharing_admin" | "write" | "read_only_sharing" | "read_only", Tool[]>;
const all = Object.entries(LISTS).flatMap(([list, tools]) => tools.map(t => ({ list, t })));
const NAMED = /\bbrain_[a-z_]+/g;

test("every tool has a title and all four hints, written out", () => {
  for (const { list, t } of all) {
    const at = `${list} ${t.name}`, a = t.annotations ?? {};
    assert.ok(t.title, at);
    assert.equal(a.title, t.title, at);
    for (const h of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) assert.equal(typeof a[h], "boolean", `${at} ${h}`);
    assert.ok(!(a.readOnlyHint && a.destructiveHint), `${at}: reads and destroys at once`);
    assert.ok(t.name.length <= 64, at);
  }
});

test("the tools that read, add and change are these, so a new or moved one is looked at", () => {
  const kind = (t: Tool) => t.annotations!.readOnlyHint ? "reads" : t.annotations!.destructiveHint ? "changes" : "adds";
  const by = (k: string) => LISTS.write_sharing_admin.filter(t => kind(t) === k).map(t => t.name).sort();
  assert.deepEqual(by("reads"), ["brain_admin_telemetry", "brain_friends_list", "brain_link_list", "brain_memory_cue_audit", "brain_project_list", "brain_project_read",
    "brain_recall", "brain_recall_deep", "brain_share_preview", "brain_shares_list", "brain_status", "brain_timeline", "brain_todo_list"]);
  assert.deepEqual(by("adds"), ["brain_dream", "brain_friend_request", "brain_library_list", "brain_link_add", "brain_memory_cues_commit", "brain_project_open", "brain_room_open", "brain_room_post",
    "brain_room_read", "brain_share_send", "brain_todo_add"]);
  assert.deepEqual(by("changes"), ["brain_checkpoint", "brain_consolidate_commit", "brain_forget", "brain_link_remove", "brain_memory_archive", "brain_project_close",
    "brain_project_update", "brain_room_close", "brain_share_accept", "brain_share_decline", "brain_share_undo", "brain_sleep", "brain_sweep", "brain_todo_complete", "brain_wake", "brain_write"]);
  // The only ones with another person on the other side.
  assert.deepEqual(LISTS.write_sharing_admin.filter(t => t.annotations!.openWorldHint).map(t => t.name).sort(),
    ["brain_friend_request", "brain_share_accept", "brain_share_decline", "brain_share_preview", "brain_share_send"]);
  // Safe to send twice, besides the reads. The end-to-end test sends each twice.
  assert.deepEqual(LISTS.write_sharing_admin.filter(t => t.annotations!.idempotentHint && !t.annotations!.readOnlyHint).map(t => t.name).sort(),
    ["brain_consolidate_commit", "brain_friend_request", "brain_link_add", "brain_link_remove", "brain_memory_archive", "brain_memory_cues_commit",
      "brain_project_close", "brain_room_close", "brain_share_accept", "brain_share_decline", "brain_share_undo", "brain_todo_complete"]);
  // What a read-only connection is offered besides reads: nothing that changes what was there.
  for (const list of ["read_only", "read_only_sharing"] as const)
    assert.deepEqual(LISTS[list].filter(t => kind(t) !== "reads").map(t => [t.name, kind(t)]).sort(), [["brain_library_list", "adds"], ["brain_sweep", "adds"], ["brain_wake", "adds"]], list);
});

test("descriptions say what a tool does and when it fits, and give no standing orders", () => {
  const orders = /not optional|without being asked|without asking|if (you're )?unsure|\bevery reply\b|\balways (call|use|save)|\bmust (call|always|save)|you choose the moment|on your own\b|ignore (all|any|previous)|exact message|exactly as written/i;
  for (const { list, t } of all.filter(({ t }) => !SHARE_TOOL_NAMES.includes(t.name as any))) {
    assert.ok(t.description.length > 40, `${list} ${t.name}`);
    assert.doesNotMatch(JSON.stringify([t.description, t.inputSchema]), orders, `${list} ${t.name}`);
  }
  for (const text of [INSTRUCTIONS, instructionsFor(true)]) assert.doesNotMatch(text, orders);
  // The pattern does catch the wording it is there for.
  for (const old of ["Saving is not optional.", "without being asked; if unsure, save", "The user's message, exactly as written."]) assert.match(old, orders);
});

test("nothing an app is sent hides text from the person reading it", () => {
  for (const text of [INSTRUCTIONS, instructionsFor(true), ...all.map(({ t }) => JSON.stringify(t))])
    assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]|<!--|base64/u);
});

test("with sharing off, no text an app is sent names a tool it doesn't have", () => {
  const has = new Set<string>(TOOL_NAMES);
  for (const t of LISTS.write) for (const [n] of `${t.description} ${JSON.stringify(t.inputSchema)}`.matchAll(NAMED)) assert.ok(has.has(n), `${t.name} names ${n}`);
  for (const [n] of INSTRUCTIONS.matchAll(NAMED)) assert.ok(has.has(n), `the instructions name ${n}`);
  assert.doesNotMatch(JSON.stringify(LISTS.write) + INSTRUCTIONS, /shared memor|memory share/i);
  const sharing = new Set<string>([...TOOL_NAMES, ...SHARE_TOOL_NAMES]);
  for (const [n] of instructionsFor(true).matchAll(NAMED)) assert.ok(sharing.has(n), n);
  assert.match(instructionsFor(true), /brain_share_preview/);
});

test("the public guide lists exactly the tools on offer, with the access their hints give, in both languages", () => {
  const WORDS = { en: { reads: "Reads", chat: "Reads, and keeps track of the chat", adds: "Adds", changes: "Changes", asks: "Asks you first" }, es: { reads: "Lee", chat: "Lee, y lleva la cuenta del chat", adds: "Añade", changes: "Cambia", asks: "Te pide permiso antes" } };
  const chat = new Set(["brain_wake", "brain_sweep", "brain_room_read"]);
  for (const lang of ["en", "es"] as const) for (const sharing of [true, false]) {
    const rows = [...guideMarkdown("docs", lang, sharing).matchAll(/^\| `(brain_\w+)` \| ([^|]+) \| ([^|]+) \|$/gm)].map(m => [m[1], m[3]]);
    const offered = (sharing ? LISTS.write_sharing_admin : LISTS.write).filter(t => t.name !== "brain_admin_telemetry");
    const want = offered.map(t => [t.name, WORDS[lang][t.name === "brain_library_list" ? "asks" : chat.has(t.name) ? "chat" : t.annotations!.readOnlyHint ? "reads" : t.annotations!.destructiveHint ? "changes" : "adds"]]);
    assert.deepEqual(rows.sort(), want.sort(), `${lang}, sharing ${sharing}`);
    const html = guidePage("docs", lang, sharing);
    assert.equal(/brain_(friend|share)/.test(html), sharing, lang);
    assert.doesNotMatch(html, /<script|src=|\.md"/, lang);
    assert.ok(html.includes(`href="/legal/privacy?lang=${lang}"`) && html.includes(`href="/legal/support?lang=${lang}"`), lang);
    assert.ok(html.includes(`<a href="/docs?lang=${lang === "en" ? "es" : "en"}"`), lang);
  }
  // A read-only connection gets the ones that say they read, the one that asks first, and only those.
  const reads = [...guideMarkdown("docs", "en", true).matchAll(/^\| `(brain_\w+)` \| [^|]+ \| (?:Reads|Asks you first)/gm)].map(m => m[1]).sort();
  assert.deepEqual(reads, [...READ_ONLY_TOOL_NAMES, ...READ_ONLY_SHARE_TOOL_NAMES].sort());
});

test("the guide has the same parts in both languages, and at least three things to try", () => {
  const shape = (s: string) => s.split("\n").filter(l => /^(#{1,3} |- |\d+\. |\| )/.test(l)).map(l => /^(#+|-|\d+\.|\|)/.exec(l)![0]).join("");
  assert.equal(shape(guideMarkdown("docs", "en", true)), shape(guideMarkdown("docs", "es", true)));
  for (const [lang, title] of [["en", "## Things to try"], ["es", "## Cosas para probar"]] as const) {
    const md = guideMarkdown("docs", lang, false), part = md.slice(md.indexOf(title)).split("\n## ")[0];
    assert.ok((part.match(/^- \*\*.*".+"/gm) ?? []).length >= 3, lang);
  }
});

test("the server introduces itself with its name, its site and a 512 icon that exists", () => {
  const info = serverInfo("https://brain.example.com");
  assert.equal(info.title, "Selective Memory Brain");
  assert.equal(info.websiteUrl, "https://brain.example.com");
  assert.deepEqual(info.icons!.map(i => [i.src, i.sizes[0]]), [["https://brain.example.com/icon-512.png", "512x512"], ["https://brain.example.com/favicon.svg", "any"]]);
  for (const i of info.icons!) readFileSync(`web/public/${i.src.split("/").pop()}`);
  assert.ok(!("icons" in serverInfo()), "no address, no icons that lead nowhere");
});

test("the listing draft fits the form", () => {
  const md = readFileSync("docs/STORE-LISTING.md", "utf8");
  const field = (name: string) => new RegExp(`\\*\\*${name}\\*\\*[^\\n]*\\n\\n((?:>.*\\n)+)`).exec(md)![1].replace(/^> ?/gm, "").trim();
  for (const [name, most] of [["Server name", 100], ["One-liner", 200], ["Description", 2000]] as const) assert.ok(field(name).length > 10 && field(name).length <= most, `${name}: ${field(name).length}`);
  // What isn't on offer isn't advertised.
  assert.doesNotMatch(field("One-liner") + field("Description"), /friend|share a memor/i);
});
