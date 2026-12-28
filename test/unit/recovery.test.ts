// The mark that a sign-in is here only to choose a new password: which one it
// names, what ends it, and what other windows hear.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; }, clear: () => m.clear(), key: i => [...m.keys()][i] ?? null,
    getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); },
  };
}
const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b", K = "password-recovery";
const g = globalThis as any;
const hearing = new Set<(e: any) => void>();
g.window = { addEventListener: (_: string, f: any) => { hearing.add(f); }, removeEventListener: (_: string, f: any) => { hearing.delete(f); } };
/** Each call is a page of its own: what one knows, another doesn't. */
let n = 0; const page = (): Promise<typeof import("../../web/src/recovery.js")> => import(`../../web/src/recovery.js?page=${n++}`);
beforeEach(() => { g.localStorage = memoryStorage(); g.sessionStorage = memoryStorage(); hearing.clear(); });
// An open channel keeps a failed test from ending.
const open: (() => void)[] = [], ends = (f: () => void) => { open.push(f); return f; };
afterEach(() => { for (const f of open.splice(0)) f(); });
const settle = () => new Promise(r => setTimeout(r, 40));

test("every page of the browser reads the same mark, and it names one sign-in", async () => {
  const [one, two] = [await page(), await page()]; assert.equal(one.resetPending(), null);
  one.resetStarted(`${A}:s1`); assert.equal(two.resetPending(), `${A}:s1`);
  two.resetOver(`${A}:s2`); two.resetOver(`${B}:s1`); assert.equal(one.resetPending(), `${A}:s1`, "another sign-in's end is not its end");
  two.resetOver(`${A}:s1`); assert.equal(one.resetPending(), null); assert.equal(g.localStorage.length, 0);
});

test("saving ends it for all windows, and late news of the link starts nothing again", async () => {
  const [one, two, three] = [await page(), await page(), await page()]; let heard = 0;
  const stops = [two, three].map(p => ends(p.onResetElsewhere(() => { heard++; }))); one.resetStarted(`${A}:s1`); one.resetSaved(`${A}:s1`);
  assert.equal(g.localStorage.getItem(K), null, "at once, before any message"); await settle(); assert.equal(heard, 2);
  for (const p of [one, two, three]) { p.resetStarted(`${A}:s1`); assert.equal(p.resetPending(), null); }
  // One that another page marks late is over here too.
  g.localStorage.setItem(K, `${A}:s1`); assert.equal(two.resetPending(), null);
  stops.forEach(f => f()); assert.equal(hearing.size, 0);
});

test("the browser's word that the mark went or changed counts like the message", async () => {
  const p = await page(), heard: string[] = [], stop = ends(p.onResetElsewhere(k => { heard.push(k); }));
  for (const f of hearing) { f({ key: "other", oldValue: `${A}:s1`, newValue: null }); f({ key: K, oldValue: null, newValue: `${A}:s1` }); } assert.deepEqual(heard, [`${A}:s1`]);
  p.resetStarted(`${A}:s1`); assert.equal(p.resetPending(), `${A}:s1`);
  g.localStorage.setItem(K, `${A}:s2`); for (const f of hearing) f({ key: K, oldValue: `${A}:s1`, newValue: `${A}:s2` });
  assert.equal(p.resetPending(), `${A}:s2`); p.resetStarted(`${A}:s1`); assert.equal(p.resetPending(), `${A}:s2`, "the older link's late news"); stop();
});

test("a window of an app from before this names only the account, and other messages count for nothing", async () => {
  const p = await page(); let heard = 0; ends(p.onResetElsewhere(() => { heard++; })); p.resetStarted(`${A}:s1`);
  const c = new BroadcastChannel(K); ends(() => c.close()); for (const m of [null, "x", { type: "x", userId: A }, { type: "recovery-done" }, { type: "recovery-done", userId: B }, { type: "recovery-done", userId: B, key: `${A}:s1` }, { type: "recovery-done", userId: A.slice(0, 8) }]) c.postMessage(m);
  await settle(); assert.equal(heard, 0); assert.equal(p.resetPending(), `${A}:s1`);
  c.postMessage({ type: "recovery-done", userId: A }); await settle(); assert.equal(p.resetPending(), null); assert.equal(heard, 1);
});

test("the old mark of one tab goes on for the same account, and is dropped for any other", async () => {
  for (const [old, now, want] of [[A, `${A}:s1`, `${A}:s1`], [A, `${B}:s1`, null], [A, null, null], [A, undefined, null], ["1", `${A}:s1`, null], ["", `${A}:s1`, null]] as const) {
    g.localStorage.clear(); g.sessionStorage.setItem(K, old); const p = await page(); p.resetOnOpening(now);
    assert.equal(p.resetPending(), want); assert.equal(g.sessionStorage.getItem(K), null);
  }
});

test("a browser that keeps nothing: this page alone goes by it", async () => {
  const p = await page(); delete g.localStorage; Object.defineProperty(g, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
  try { p.resetStarted(`${A}:s1`); assert.equal(p.resetPending(), `${A}:s1`); p.resetSaved(`${A}:s1`); assert.equal(p.resetPending(), null); } finally { delete g.localStorage; }
});
