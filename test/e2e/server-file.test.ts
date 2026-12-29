// The one file the container starts (dist/start/server.js, vite.server.config.ts),
// run as the container runs it: by plain node, in production mode, against the
// local database. The other tests run the server from src, so this is where a
// part left out of that file, or put together wrong, shows. Synthetic data only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcp, personalToken, signUp, web, type Harness } from "./harness.js";

let dir: string, server: ChildProcess, said = "", h: Harness;
before(async () => {
  // Alone in a folder with no packages near it: all it starts with is in the file.
  dir = mkdtempSync(join(tmpdir(), "server-file-"));
  copyFileSync("dist/start/server.js", join(dir, "server.mjs"));
  const s = createServer(); await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as AddressInfo; await new Promise(r => s.close(r));
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production", PORT: String(port), PUBLIC_URL: base, EMBED_PROVIDER: "hash" };
  for (const k of ["RECALL_EMBEDDER", "NODE_OPTIONS", "NODE_PATH", "WEB_DIR", "ADMIN_OWNER_ID"]) delete env[k];
  server = spawn(process.execPath, [join(dir, "server.mjs")], { env });
  await new Promise<void>((ok, no) => {
    const hear = (b: Buffer) => { said += b; if (/listening on/.test(said)) ok(); };
    server.stdout!.on("data", hear); server.stderr!.on("data", hear);
    server.once("exit", code => no(new Error(`the server stopped (${code}): ${said}`)));
  });
  h = { base, cfg: null as any, stop: async () => {} };
});
after(() => { server?.kill("SIGKILL"); if (dir) rmSync(dir, { recursive: true, force: true }); });

test("the container and npm start run that file", () => {
  assert.match(readFileSync("Dockerfile", "utf8"), /^CMD \["node", "dist\/start\/server\.js"\]$/m);
  assert.equal(JSON.parse(readFileSync("package.json", "utf8")).scripts.start, "node dist/start/server.js");
});

test("only the embedding library is left outside, and it isn't loaded at the start", () => {
  const code = readFileSync("dist/start/server.js", "utf8");
  const from = [...code.matchAll(/^import\b[^;]*?["']([^"']+)["'];?$/gm)].map(m => m[1]).filter(n => !n.startsWith("node:"));
  assert.deepEqual(from, []);
  assert.deepEqual([...code.matchAll(/\bawait import\("([^"]+)"\)/g)].map(m => m[1]), ["@huggingface/transformers"]);
});

test("it serves the web app, the legal pages, its health and the sign-in addresses", async () => {
  const get = async (p: string) => { const r = await fetch(h.base + p); return { status: r.status, text: await r.text() }; };
  const health = JSON.parse((await get("/health")).text);
  assert.deepEqual([health.ok, health.embeddings, health.recall_ready, health.legal_ready], [true, "hash", true, true]);
  assert.match((await get("/")).text, /<div id="root">/);
  assert.match((await get("/demo")).text, /<script type="module"[^>]* src="\/assets\/demo-[^"]+\.js"/);
  assert.match((await get("/legal/privacy?lang=es")).text, /<html lang="es"/);
  assert.equal(JSON.parse((await get("/.well-known/oauth-protected-resource")).text).resource, `${h.base}/mcp`);
  assert.equal((await get("/api/me")).status, 401);
});

test("an app wakes, saves, sweeps and recalls through it, and a stranger can't", async () => {
  const u = await signUp(), c = await mcp(h, (await personalToken(h, u)).token);
  try {
    const session = /session_id: (\S+)/.exec((await c.call("brain_wake")).text)![1];
    const wrote = await c.call("brain_write", { memories: [{ summary: "Synthetic: the kiln key is under the bench", cues: ["kiln key"] }] });
    assert.equal(wrote.isError, false, wrote.text);
    const swept = await c.call("brain_sweep", { message: "where is the kiln key", session_id: session });
    assert.match(swept.text, /^recalled:$[^]*Synthetic: the kiln key is under the bench \(semantic; cue "kiln key", exact cue\)/m);
    assert.match((await c.call("brain_sweep", { message: "where is the kiln key", session_id: session })).text, /\(nothing woke\)/);
    assert.match((await c.call("brain_recall", { query: "kiln key" })).text, /the kiln key is under the bench/);
  } finally { await c.close(); }
  assert.equal((await web(h, u, "/memories")).body.total, 1);
  const r = await fetch(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer smb_pat_nobody" }, body: "{}" });
  assert.equal(r.status, 401);
});

test("it stops cleanly when the host asks", async () => {
  const ended = new Promise(r => { server.removeAllListeners("exit"); server.once("exit", (code, signal) => r([code, signal])); });
  server.kill("SIGTERM");
  assert.deepEqual(await ended, [0, null]);
});
