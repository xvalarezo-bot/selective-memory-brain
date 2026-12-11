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

test("Spanish has every landing page string English has, with real text", () => {
  const { en, es } = STRINGS;
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort());
  assert.equal(es.scenes.length, en.scenes.length);
  for (const [k, v] of Object.entries(es)) if (typeof v === "string") assert.notEqual(v, (en as any)[k], `${k} is translated`);
});
