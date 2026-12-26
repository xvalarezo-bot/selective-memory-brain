import { test } from "node:test";
import assert from "node:assert/strict";
import { pickLang, STRINGS } from "../../web/src/i18n.js";

test("a saved language wins, otherwise the browser's, with English as the fallback", () => {
  assert.equal(pickLang("es", "en-US"), "es");
  assert.equal(pickLang("en", "es-EC"), "en");
  assert.equal(pickLang(null, "es-419"), "es");
  assert.equal(pickLang(null, "fr-FR"), "en");
  assert.equal(pickLang("de", undefined), "en", "an unknown saved value is ignored");
});

// Sample arguments for the strings that are functions, so their output can be compared.
const SAMPLE: unknown[] = [3, 7, 2];
const call = (f: (...a: any[]) => unknown, path: string) => {
  if (path === "ago") return f(new Date(Date.now() - 2 * 3600_000).toISOString());
  if (/waitingOn|inRoom|rooms\.invited$/.test(path)) return f(["Claude", "Grok"]);
  if (/count$/.test(path) && path.startsWith("memories")) return f(3, "active");
  if (/tokenMeta/.test(path)) return f("a", "b", null);
  if (/closedNote/.test(path)) return f("x", null);
  if (/ready$/.test(path) && path.startsWith("rooms")) return f(true);
  if (/byMeaning|matches|openedBy|readUpTo|meta|appMeta|stats|partial|imported|count/.test(path)) return f("cue", ...SAMPLE);
  return f("cue");
};

function walk(en: any, es: any, path: string, out: string[]) {
  if (typeof en === "function") {
    assert.equal(typeof es, "function", `${path} is a function in Spanish too`);
    const a = String(call(en, path)), b = String(call(es, path));
    if (a === b) out.push(`${path} gives the same text in both: ${a}`);
    return;
  }
  if (typeof en === "string") {
    assert.equal(typeof es, "string", `${path} is text in Spanish too`);
    if (en === es) out.push(`${path} is not translated: ${en}`);
    return;
  }
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort(), `${path || "top"} has the same keys`);
  for (const k of Object.keys(en)) walk(en[k], es[k], path ? `${path}.${k}` : k, out);
}

test("Spanish has every string English has, each one really translated", () => {
  const same: string[] = [];
  walk(STRINGS.en, STRINGS.es, "", same);
  assert.deepEqual(same, ["legal.cookies is not translated: Cookies"], "the word is the same in both languages");
});

test("both languages say how long ago in their own words", () => {
  const hour = new Date(Date.now() - 3600_000).toISOString();
  assert.equal(STRINGS.en.ago(hour), "1 h ago");
  assert.equal(STRINGS.es.ago(hour), "hace 1 h");
  assert.equal(STRINGS.es.ago(null), "nunca");
});

test("the counts the app shows read naturally in both languages", () => {
  assert.equal(STRINGS.en.memories.count(1, "active"), "1 active memory");
  assert.equal(STRINGS.es.memories.count(1, "active"), "1 recuerdo activo");
  assert.equal(STRINGS.es.memories.count(4, "archived"), "4 recuerdos archivados");
  assert.equal(STRINGS.es.graph.woke(1).startsWith("Despertó 1 recuerdo"), true);
  assert.equal(STRINGS.es.graph.woke(3).startsWith("Despertaron 3 recuerdos"), true);
});

test("the instructions to paste into an app name the same tools in both languages", () => {
  for (const tool of ["brain_wake", "brain_sweep", "brain_write", "session_id"]) {
    assert.ok(STRINGS.en.connect.instruction.includes(tool));
    assert.ok(STRINGS.es.connect.instruction.includes(tool), `Spanish instruction names ${tool}`);
  }
});
