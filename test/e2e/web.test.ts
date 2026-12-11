import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { startServer, type Harness } from "./harness.js";

const webDir = path.resolve("dist/web");
let h: Harness;
before(async () => { h = await startServer({ webDir }); });
after(async () => { await h.stop(); });

test("the built web app is served, with deep links falling back to it", { skip: !existsSync(path.join(webDir, "index.html")) && "run npm run build first" }, async () => {
  for (const p of ["/", "/memories", "/connect?client_id=x", "/welcome"]) {
    const r = await fetch(`${h.base}${p}`);
    assert.equal(r.status, 200, p);
    const html = await r.text();
    assert.match(html, /<div id="root">/);
    assert.match(html, /\/config\.js/);
  }
  const js = await (await fetch(`${h.base}/config.js`)).text();
  assert.match(js, new RegExp(h.cfg.supabaseAnonKey.slice(0, 20)));
  assert.doesNotMatch(js, new RegExp(h.cfg.supabaseServiceKey.slice(-20)), "the service key never reaches the browser");
  assert.equal((await fetch(`${h.base}/api/nope`)).status, 401);
  assert.equal((await fetch(`${h.base}/mcp`)).status, 405);
});
