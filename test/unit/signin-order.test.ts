// Which sign-in came last, whatever order a window hears of the changes in. Every
// history of up to three changes, and every order in which the other windows'
// messages and the auth client's news of them can arrive, with an old sign-in said
// again at any point.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SignInOrder, type Who } from "../../web/src/signin-order.js";

const histories: Who[][] = [];
for (const a of [null, "B"]) { histories.push([a]); for (const b of [null, "B", "C"]) if (b !== a) { histories.push([a, b]); for (const c of [null, "C", "D"]) if (c !== b && !(c && c === a)) histories.push([a, b, c]); } }
function* orders<T>(xs: T[]): Generator<T[]> { if (!xs.length) { yield []; return; } for (let i = 0; i < xs.length; i++) for (const rest of orders([...xs.slice(0, i), ...xs.slice(i + 1)])) yield [xs[i], ...rest]; }

test("every order of messages and news ends on the last change", () => {
  let n = 0; const wrong: string[] = [];
  for (const h of histories) {
    const items = h.flatMap((key, i) => [{ told: { key, at: 1000 + i * 10 } }, { heard: key }] as ({ told?: { key: Who; at: number }; heard?: Who })[]);
    for (const o of orders(items)) for (let at = 0; at <= o.length; at++) for (const again of [undefined, "A", ...h.filter(k => k)]) {
      if (again === undefined && at) continue;
      const w = new SignInOrder("A"), all = again === undefined ? o : [...o.slice(0, at), { heard: again }, ...o.slice(at)];
      for (const x of all) if (x.told) w.told(x.told); else w.heard(x.heard!, false);
      n++; if (w.last() !== h.at(-1)) wrong.push(`${JSON.stringify(h)}: ${all.map(x => x.told ? `told ${x.told.key}` : `heard ${x.heard}`).join(", ")} gives ${w.last()}`);
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []); assert.ok(n > 50_000, `${n} orders`);
});

test("every order again, with one of the changes made in this window", () => {
  let n = 0; const wrong: string[] = [], real = Date.now;
  try {
    for (const h of histories) for (let own = 0; own < h.length; own++) {
      type Item = { i: number; told?: true; heard?: true; wrote?: true };
      const items: Item[] = h.flatMap((_, i): Item[] => i === own ? [{ i, wrote: true }, { i, heard: true }] : [{ i, told: true }, { i, heard: true }]);
      for (const o of orders(items)) {
        // What comes after this window's own change can't be heard of before it, and neither can its own news.
        const at = o.findIndex(x => x.wrote); if (o.some((x, j) => j < at && x.i >= own)) continue;
        const w = new SignInOrder("A");
        for (const x of o) { Date.now = () => 1000 + x.i * 10; if (x.wrote) w.wrote(h[x.i]); else if (x.told) w.told({ key: h[x.i], at: 1000 + x.i * 10 }); else w.heard(h[x.i], false); }
        n++; if (w.last() !== h.at(-1)) wrong.push(`${JSON.stringify(h)}, own ${own}: ${o.map(x => `${x.wrote ? "wrote" : x.told ? "told" : "heard"} ${h[x.i]}`).join(", ")} gives ${w.last()}`);
      }
    }
  } finally { Date.now = real; }
  assert.deepEqual(wrong.slice(0, 5), []); assert.ok(n > 500, `${n} orders`);
});

test("what this window writes comes after all it knows of, also when the clock was set back", () => {
  const w = new SignInOrder("A"); w.told({ key: "B", at: Date.now() + 60_000 });
  const mine = w.wrote("C"); assert.equal(w.last(), "C"); assert.ok(mine.at > Date.now() + 50_000);
  // Written elsewhere before that, and heard of now.
  w.told({ key: "D", at: mine.at - 5 }); w.heard("D", false); assert.equal(w.last(), "C");
  w.wrote(null); assert.equal(w.last(), null); w.heard(null, true); w.heard("C", false); assert.equal(w.last(), null);
});

test("two written in the same millisecond: every window takes the same one", () => {
  const one = new SignInOrder(null), two = new SignInOrder(null);
  one.told({ key: "A", at: 5 }); one.told({ key: "B", at: 5 }); two.told({ key: "B", at: 5 }); two.told({ key: "A", at: 5 });
  assert.equal(one.last(), two.last());
});

test("windows of an app from before this tell no time: the newest heard counts, and an old one said again doesn't", () => {
  const w = new SignInOrder("A"); w.heard(null, false); w.heard("A", false); assert.equal(w.last(), null);
  w.heard("B", false); w.heard("A", false); assert.equal(w.last(), "B");
  w.heard(null, false); assert.equal(w.last(), null);
  // Put back in the storage, and read there while nothing is waited for.
  w.heard("A", true); assert.equal(w.last(), "A");
  w.restart("B"); assert.equal(w.last(), "B");
});

test("a sign-out's news is counted once, whether its time comes before it, after it or not at all", () => {
  // Heard, then told; then a window that tells no time signs out.
  const w = new SignInOrder("A"); w.heard(null, false); w.told({ key: null, at: Date.now() - 5 }); w.heard("B", false); assert.equal(w.last(), "B"); w.heard(null, false); assert.equal(w.last(), null);
  // This window's own sign-out in between: the other one's news, heard late, is still its own and no newer.
  const x = new SignInOrder("A"); x.heard(null, false); x.wrote("B"); x.wrote(null); x.heard(null, false); x.told({ key: null, at: Date.now() + 5 }); x.heard("D", false); x.heard(null, false); assert.equal(x.last(), "D");
  // Said again, it is no later than it was.
  const y = new SignInOrder("A"), t = Date.now() - 1000; y.told({ key: null, at: t }); y.heard(null, false); y.heard(null, false); y.told({ key: "B", at: t + 10 }); assert.equal(y.last(), "B");
});
