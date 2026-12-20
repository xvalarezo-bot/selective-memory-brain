// The test fetch wrapper waits for a response's body, not only its headers:
// a page's code after a slow download must still run while its window is there.
// Synthetic responses only; nothing is sent over the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { trackedFetch } from "./in-flight.js";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tick = () => sleep(10);

/** A response whose headers arrive after `headersMs` and whose body after `bodyMs` more. */
function slow(headersMs: number, bodyMs: number, text = '{"ok":true}'): typeof fetch {
  return (async () => {
    await sleep(headersMs);
    const body = new ReadableStream<Uint8Array>({
      async start(c) { await sleep(bodyMs); c.enqueue(new TextEncoder().encode(text)); c.close(); },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

for (const [name, headersMs, bodyMs] of [["a normal response", 0, 0], ["headers delayed 600 ms", 600, 0], ["body delayed 600 ms", 0, 600]] as const) {
  test(`in-flight tracking: ${name} stays in flight until its body has arrived, and the page still reads it`, async () => {
    const t = trackedFetch(slow(headersMs, bodyMs));
    const started = Date.now();
    let pageRead: unknown;
    // Like the page: read the body, then do something with it.
    const page = t.fetch("https://brain.example.test/api/memories").then(r => r.json()).then(j => { pageRead = j; });
    await t.idle(tick);
    assert.ok(Date.now() - started >= headersMs + bodyMs - 20, `idle came back after ${Date.now() - started}ms`);
    assert.equal(t.inFlight.size, 0);
    await page;
    assert.deepEqual(pageRead, { ok: true }, "the page's own body is untouched");
  });
}

test("in-flight tracking: a request that fails is not kept in flight", async () => {
  const t = trackedFetch((async () => { throw new TypeError("Synthetic: network down"); }) as unknown as typeof fetch);
  await assert.rejects(t.fetch("https://brain.example.test/api/me"));
  await t.idle(tick);
  assert.equal(t.inFlight.size, 0);
});

test("in-flight tracking: a request the page sends during cleanup's last wait is still waited for", async () => {
  const t = trackedFetch(slow(0, 100));
  let ticks = 0;
  let page: Promise<unknown> | undefined;
  // The page sends a read in the middle of the second, last quiet wait.
  await t.idle(async () => {
    if (++ticks === 2) page = t.fetch("https://brain.example.test/api/memories").then(r => r.json());
    await tick();
  });
  const stillDownloading = t.inFlight.size;
  assert.deepEqual(await page, { ok: true }, "the page still reads its own body");
  assert.equal(stillDownloading, 0, "idle came back while that read was still downloading");
  assert.ok(ticks > 2, "the late read started the quiet count again");
});
