import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, READ_ONLY_TOOL_NAMES, TOOL_NAMES } from "../../src/mcp.js";

async function toolsFor(canWrite: boolean) {
  const server = createMcpServer({ brain: {} as any, rooms: {} as any, defaultActor: "test", canWrite });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "unit", version: "1" });
  await client.connect(b);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map(t => t.name).sort();
}

  const names = await toolsFor(true);
  assert.deepEqual(names, [...TOOL_NAMES].sort());
  assert.equal(names.length, 9);
});

test("a read-only connection gets no tools that change anything", async () => {
  assert.deepEqual(await toolsFor(false), [...READ_ONLY_TOOL_NAMES].sort());
});
