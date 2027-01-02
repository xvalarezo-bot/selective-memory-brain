// Characterization test: pins the MCP surface an AI app sees, exactly as it is
// on main df675a6, so the brain.ts / mcp.ts split can prove it changed nothing.
// It checks, for four kinds of connection: the tools in the order apps list
// them, with title, description, input schema and annotations; the server's
// name, version and instructions; and the label each tool's call is counted
// under (the admin counters read those labels).
//
// If a later PR changes the surface on purpose, regenerate the fixture with
//   UPDATE_FIXTURES=1 npm test
// and review the fixture diff in that PR: it is the record of what changed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, INSTRUCTIONS, instructionsFor, SERVER_NAME, SERVER_VERSION } from "../../src/mcp.js";
import { BrainError } from "../../src/brain.js";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-surface.json");
const UPDATE = process.env.UPDATE_FIXTURES === "1";

const dreamConfig = { threshold: 0.6, duplicateThreshold: 0.9, maxScan: 500, maxNew: 10, maxPending: 50, minMemories: 5 };

/** Every method on every service refuses, so a call reaches its guard and is
 *  counted, and nothing else happens. */
const refusing = () => new Proxy({}, {
  get: (_t, p) => p === "then" ? undefined : async () => { throw new BrainError("stub refusal", 409); },
});

const CONFIGS = {
  write_sharing_admin: { canWrite: true, sharing: true, admin: true },
  write: { canWrite: true, sharing: false, admin: false },
  read_only_sharing: { canWrite: false, sharing: true, admin: false },
  read_only: { canWrite: false, sharing: false, admin: false },
} as const;

async function connect(cfg: { canWrite: boolean; sharing: boolean; admin: boolean }, recordCall?: (op: string) => void) {
  const server = createMcpServer({
    social: refusing() as any, shares: cfg.sharing ? refusing() as any : undefined, brain: refusing() as any,
    rooms: refusing() as any, todos: refusing() as any, projects: refusing() as any, links: refusing() as any, library: refusing() as any,
    dreams: refusing() as any, dreamConfig, defaultActor: "surface-test", canWrite: cfg.canWrite,
    ...(cfg.admin ? { adminTelemetry: async () => { throw new BrainError("stub refusal", 409); } } : {}),
    ...(recordCall ? { recordCall: (op: string) => recordCall(op) } : {}),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "surface", version: "1" });
  await client.connect(b);
  return client;
}

/** The smallest arguments a tool's input schema accepts, so the call gets past
 *  validation and into its handler. */
function sample(schema: any): unknown {
  if (!schema || typeof schema !== "object") return "x";
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (Array.isArray(schema.anyOf)) return sample(schema.anyOf[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const k of schema.required ?? []) out[k] = sample(schema.properties?.[k]);
      return out;
    }
    case "array": return Array.from({ length: Math.max(1, schema.minItems ?? 0) }, () => sample(schema.items));
    case "integer":
    case "number": return Math.max(schema.minimum ?? 1, Math.min(schema.maximum ?? 1, 1));
    case "boolean": return true;
    default: return "x".repeat(Math.max(1, schema.minLength ?? 1));
  }
}

async function surface() {
  const out: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(CONFIGS)) {
    const client = await connect(cfg);
    try {
      const { tools } = await client.listTools();
      out[name] = tools;
    } finally { await client.close(); }
  }
  return out;
}

/** The counter label each tool's call is recorded under ("none" when a call
 *  isn't counted), with every service refusing. */
async function labels() {
  let last: string[] = [];
  const client = await connect(CONFIGS.write_sharing_admin, op => last.push(op));
  try {
    const { tools } = await client.listTools();
    const out: Record<string, string> = {};
    for (const t of tools) {
      last = [];
      const r = await client.callTool({ name: t.name, arguments: sample(t.inputSchema) as Record<string, unknown> });
      assert.equal(r.isError, true, `${t.name} should reach its handler and be refused by the stub`);
      assert.ok(last.length <= 1, `${t.name} counted ${last.length} times`);
      out[t.name] = last[0] ?? "none";
    }
    return out;
  } finally { await client.close(); }
}

async function current() {
  const client = await connect(CONFIGS.write);
  let server: unknown, instructions: string | undefined;
  try {
    server = client.getServerVersion();
    instructions = client.getInstructions();
  } finally { await client.close(); }
  const shared = await connect(CONFIGS.write_sharing_admin);
  let withSharing: string | undefined;
  try { withSharing = shared.getInstructions(); } finally { await shared.close(); }
  return {
    server, constants: { SERVER_NAME, SERVER_VERSION },
    instructions_sha256: createHash("sha256").update(instructions ?? "").digest("hex"),
    instructions_match_export: instructions === INSTRUCTIONS && withSharing === instructionsFor(true),
    instructions_sharing_sha256: createHash("sha256").update(withSharing ?? "").digest("hex"),
    tools: await surface(),
    labels: await labels(),
  };
}

test("the MCP surface (tool order, text, schemas, annotations, instructions, counter labels) is unchanged", async () => {
  // Through JSON, as an app receives it: fields the SDK leaves undefined drop out.
  const now = JSON.parse(JSON.stringify(await current()));
  if (UPDATE) {
    mkdirSync(dirname(FIXTURE), { recursive: true });
    writeFileSync(FIXTURE, JSON.stringify(now, null, 2) + "\n");
    return;
  }
  const saved = JSON.parse(readFileSync(FIXTURE, "utf8"));
  assert.deepEqual(now, saved);
});

test("the counter labels that the admin counters and the turn-on checklist rely on stay as they are", async () => {
  const l = await labels();
  assert.equal(l.brain_sweep, "sweep");
  assert.equal(l.brain_recall, "recall");
  assert.equal(l.brain_recall_deep, "recall");
  assert.equal(l.brain_write, "write");
  assert.equal(l.brain_checkpoint, "write");
  // A telemetry report never counts its own read.
  assert.equal(l.brain_admin_telemetry, "none");
  for (const [name, label] of Object.entries(l))
    if (!["brain_sweep", "brain_recall", "brain_recall_deep", "brain_write", "brain_checkpoint", "brain_admin_telemetry"].includes(name))
      assert.equal(label, "other", name);
});

test("admin telemetry is offered only when the app passes it, and to no other connection", async () => {
  for (const [name, cfg] of Object.entries(CONFIGS)) {
    const client = await connect(cfg);
    try {
      const has = (await client.listTools()).tools.some(t => t.name === "brain_admin_telemetry");
      assert.equal(has, cfg.admin, name);
    } finally { await client.close(); }
  }
});

test("admin telemetry doesn't depend on sharing or on write access", async () => {
  for (const cfg of [{ canWrite: true, sharing: false, admin: true }, { canWrite: false, sharing: false, admin: true }, { canWrite: false, sharing: true, admin: true }]) {
    const client = await connect(cfg);
    try {
      const has = (await client.listTools()).tools.some(t => t.name === "brain_admin_telemetry");
      assert.equal(has, true, JSON.stringify(cfg));
    } finally { await client.close(); }
  }
});

test("app sends and accepts stay behind an explicit user_confirmed: true", async () => {
  const client = await connect(CONFIGS.write_sharing_admin);
  try {
    const { tools } = await client.listTools();
    for (const n of ["brain_friend_request", "brain_share_send", "brain_share_accept", "brain_share_decline", "brain_share_undo"]) {
      const t = tools.find(x => x.name === n);
      assert.ok(t, n);
      const field = (t!.inputSchema as any).properties?.user_confirmed;
      assert.equal(field?.const, true, `${n}: user_confirmed must be the literal true`);
      assert.ok(((t!.inputSchema as any).required ?? []).includes("user_confirmed"), `${n}: user_confirmed must be required`);
    }
  } finally { await client.close(); }
});
