// The proof the official MCP Registry reads before it lists a server under this
// domain. Every key here is made while the test runs; none is kept.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/app.js";
import { loadConfig, registryProof } from "../../src/config.js";
import { HashEmbedder } from "../../src/embeddings.js";
import { testConfig } from "./helpers.js";

const PATH = "/.well-known/mcp-registry-auth";
/** What the registry sends (its internal/api/handlers/v0/auth/http.go). */
const REGISTRY = { headers: { Accept: "text/plain", "User-Agent": "mcp-registry/1.0" }, redirect: "manual" as const };

const pair = () => generateKeyPairSync("ed25519");
/** The value the setting takes: the line between BEGIN and END. */
const setting = (k: KeyObject) => k.export({ type: "spki", format: "der" }).toString("base64");
const bare = (k: KeyObject) => k.export({ type: "spki", format: "der" }).subarray(-32);
const record = (k: KeyObject) => `v=MCPv1; k=ed25519; p=${bare(k).toString("base64")}\n`;

// The built web app is there, as on the live server, so its fallback page could answer.
const webDir = mkdtempSync(join(tmpdir(), "registry-proof-"));
writeFileSync(join(webDir, "index.html"), "<!doctype html><title>the web app</title>");
const noDb = new Proxy({}, { get() { throw new Error("database should not be used here"); } }) as any;
const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); rmSync(webDir, { recursive: true }); });

async function serve(raw: string | undefined): Promise<string> {
  const server = createApp({ cfg: testConfig({ webDir, registryProof: registryProof(raw) }), db: noDb, embedder: new HashEmbedder() }).listen(0);
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs fn and returns what it wrote to the log. */
function logged(fn: () => void): string {
  const real = console.error; const lines: string[] = [];
  console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  try { fn(); } finally { console.error = real; }
  return lines.join("\n");
}

test("the registry gets the public key as plain text, with a 200 and no redirect, and it checks a signature", async () => {
  const { publicKey, privateKey } = pair();
  const r = await fetch(`${await serve(setting(publicKey))}${PATH}`, REGISTRY);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("location"), null);
  assert.match(r.headers.get("content-type") ?? "", /^text\/plain\b/);
  assert.equal(r.headers.get("cache-control"), "no-store", "a key taken out must not live on in a cache");
  const body = await r.text();
  assert.equal(body, record(publicKey), "one line and nothing else");
  // As the registry does it: find the key in the text, then check the signed time with it.
  const p = /v=MCPv1;\s*k=([^;]+);\s*p=([A-Za-z0-9+/=]+)/.exec(body)!;
  assert.equal(p[1], "ed25519");
  const read = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(p[2], "base64").toString("base64url") } });
  const now = Buffer.from(new Date().toISOString());
  assert.ok(verify(null, now, read, sign(null, now, privateKey)));
  assert.ok(!verify(null, now, read, sign(null, now, pair().privateKey)), "another key can't speak for this one");
});

test("HEAD and a slash at the end get the same answer, and nothing can be sent there", async () => {
  const base = await serve(setting(pair().publicKey));
  const head = await fetch(`${base}${PATH}`, { ...REGISTRY, method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
  assert.equal((await fetch(`${base}${PATH}/`, REGISTRY)).status, 200, "answered, not redirected");
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await fetch(`${base}${PATH}`, { ...REGISTRY, method })).status, 404, method);
});

test("two keys give two lines while one replaces the other, and three give none", () => {
  const [a, b, c] = [pair().publicKey, pair().publicKey, pair().publicKey];
  assert.equal(registryProof(`${setting(a)} ${setting(b)}`), record(a) + record(b));
  assert.equal(registryProof(` ${setting(a)}\n`), record(a), "spaces around it don't matter");
  logged(() => assert.equal(registryProof([a, b, c].map(setting).join(" ")), undefined));
});

test("without a key the address is a 404 like any other, never the web app's page", async () => {
  for (const raw of [undefined, "", "  "]) {
    const base = await serve(raw);
    const [r, unknown] = await Promise.all([fetch(`${base}${PATH}`, REGISTRY), fetch(`${base}/.well-known/nothing-here`, REGISTRY)]);
    assert.deepEqual([r.status, unknown.status], [404, 404]);
    assert.doesNotMatch(await r.text(), /the web app/);
    assert.match(await (await fetch(`${base}/some/page`)).text(), /the web app/, "the fallback is on in this test");
  }
});

test("a private key, in any form, or a slip is never shown or logged, and the server still starts", async () => {
  const { publicKey, privateKey } = pair();
  const good = setting(publicKey);
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const seed = pkcs8.subarray(-32);
  const bad: Record<string, string> = {
    "private, the line between BEGIN and END": pkcs8.toString("base64"),
    "private, the whole file": privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    "private, its bare 32 bytes": seed.toString("base64"),
    "private, in hex as mcp-publisher takes it": seed.toString("hex"),
    "private and public bytes together": Buffer.concat([seed, bare(publicKey)]).toString("base64"),
    "private beside a good public key": `${good} ${seed.toString("base64")}`,
    "public, its bare 32 bytes": bare(publicKey).toString("base64"),
    "public, the whole record": record(publicKey).trim(),
    "public, another kind of key": setting(generateKeyPairSync("x25519").publicKey),
    "public, with the end missing": good.slice(0, -2),
    "public, with more after it": `${good}A`,
    "public, with the setting's name before it": `MCP_REGISTRY_PUBLIC_KEY=${good}`,
    "public, not real base64 at its end": `${good.slice(0, -2)}B=`,
    "words": "todo",
  };
  for (const [what, raw] of Object.entries(bad)) {
    let proof: string | undefined = "not run";
    const log = logged(() => { proof = registryProof(raw); });
    assert.equal(proof, undefined, what);
    assert.match(log, /MCP_REGISTRY_PUBLIC_KEY/, `${what}: the log says which setting`);
    for (const part of raw.split(/\s+/).filter((x) => x.length >= 8 && !/^-+|KEY-+$/.test(x))) assert.ok(!log.includes(part), `${what}: the log repeats the value`);
  }
  let base = "";
  const real = console.error; console.error = () => {};
  try { base = await serve(bad["private, its bare 32 bytes"]); } finally { console.error = real; }
  assert.equal((await fetch(`${base}${PATH}`, REGISTRY)).status, 404);
  assert.equal((await fetch(`${base}/.well-known/security.txt`)).status, 200, "the rest of the server is up");
});

test("the server reads the key from MCP_REGISTRY_PUBLIC_KEY, and a bad one doesn't stop it", () => {
  const { publicKey } = pair();
  const env = { SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s", EMBED_PROVIDER: "hash", NODE_ENV: "test", MCP_REGISTRY_PUBLIC_KEY: setting(publicKey) };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, env);
    assert.equal(loadConfig().registryProof, record(publicKey));
    process.env.MCP_REGISTRY_PUBLIC_KEY = "todo";
    logged(() => assert.equal(loadConfig().registryProof, undefined));
    delete process.env.MCP_REGISTRY_PUBLIC_KEY;
    assert.equal(logged(() => assert.equal(loadConfig().registryProof, undefined)), "", "unset is normal, so nothing is logged");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
