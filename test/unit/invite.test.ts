import { test } from "node:test";
import assert from "node:assert/strict";

// A stand-in for the browser: an address bar and this device's storage.
function fakeBrowser(href: string) {
  const url = new URL(href);
  const items = new Map<string, string>();
  const g = globalThis as any;
  g.window = {
    location: url,
    history: { state: null, replaceState: (_s: unknown, _t: string, to: string) => { const next = new URL(to, url); url.hash = next.hash; url.search = next.search; } },
    localStorage: { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => items.set(k, v), removeItem: (k: string) => items.delete(k) },
  };
  return { url, items };
}
const code = "x".repeat(43);

test("a friend's code leaves the address at once and waits on this device", async () => {
  const { url, items } = fakeBrowser(`https://brain.example/add#i=${code}`);
  const { captureInvite, pendingInvite, clearInvite } = await import("../../web/src/invite.js");
  captureInvite(url as unknown as Location);
  assert.equal(url.hash, "", "the code is out of the address before anything else runs");
  assert.equal(pendingInvite(), code);
  clearInvite();
  assert.equal(pendingInvite(), null);
  assert.equal(items.size, 0);
});

test("only /add takes a code, only a well-formed one, and not for ever", async () => {
  const { captureInvite, pendingInvite } = await import("../../web/src/invite.js");
  let b = fakeBrowser(`https://brain.example/memories#i=${code}`);
  captureInvite(b.url as unknown as Location);
  assert.equal(pendingInvite(), null);
  assert.equal(b.url.hash, `#i=${code}`, "other pages leave the address alone");

  b = fakeBrowser("https://brain.example/add#i=<script>");
  captureInvite(b.url as unknown as Location);
  assert.equal(pendingInvite(), null);
  assert.equal(b.url.hash, "", "a bad code still leaves the address");

  b = fakeBrowser("https://brain.example/add");
  b.items.set("pending-invite", JSON.stringify({ code, until: Date.now() - 1 }));
  assert.equal(pendingInvite(), null, "an old code is dropped");
  assert.equal(b.items.size, 0);
});
