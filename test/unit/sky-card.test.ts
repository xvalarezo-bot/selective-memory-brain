import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CARD, onCard, SITE } from "../../web/src/skyCard.js";
import { STRINGS } from "../../web/src/i18n.js";

test("the share card is 1080 by 1350, and no star stands under its words", () => {
  assert.deepEqual([CARD.w * CARD.scale, CARD.h * CARD.scale], [1080, 1350]);
  for (const u of [0, .5, 1]) for (const v of [0, .5, 1]) {
    const at = onCard(u, v);
    assert.ok(at.x >= 10 && at.x <= CARD.w - 10 && at.y >= 10 && at.y <= CARD.h - CARD.foot, `${u}, ${v}: ${at.x}, ${at.y}`);
  }
});

test("the count on the card says how many stars there are, and of how many when some are left out", () => {
  const en = STRINGS.en.graph.share.count, es = STRINGS.es.graph.share.count;
  assert.deepEqual([en(1, 1), en(3, 3), en(1136, 1136), en(200, 1136)], ["1 memory", "3 memories", "1,136 memories", "200 of 1,136 memories"]);
  assert.deepEqual([es(1, 1), es(3, 3), es(200, 1136)], ["1 recuerdo", "3 recuerdos", "200 de 1136 recuerdos"]);
  assert.equal(SITE, "selectivememorybrain.com");
});

test("what paints the card never sees a memory: no id, text, cue or link, and no request", () => {
  const source = readFileSync("web/src/skyCard.ts", "utf8").replace(/^\s*(\/\/|\/?\*).*$/gm, "");
  assert.doesNotMatch(source, /summary|cue|\bid\b|Memory\b|\bapi\b|fetch/);
  assert.equal(source.match(/fillText/g)?.length, 2, "the count and the address");
});
