import { test } from "node:test";
import assert from "node:assert/strict";
import { checkClientName, nameSkeleton, reservedNameIn } from "../../src/names.js";

test("names fold case, accents and lookalike letters", () => {
  assert.equal(nameSkeleton("Claude"), "claude");
  assert.equal(nameSkeleton("\u0421laude"), "claude");
  assert.equal(nameSkeleton("Cl\u0430ude"), "claude");
  assert.equal(nameSkeleton("C1aude"), "claude");
  assert.equal(nameSkeleton("Cl\u00e1ude"), "claude");
  assert.equal(nameSkeleton("\uff23\uff4c\uff41\uff55\uff44\uff45"), "claude", "full-width letters");
  assert.equal(nameSkeleton("Chat-GPT  app"), "chat gpt app");
});

test("well-known AI names are spotted, also inside longer names", () => {
  assert.equal(reservedNameIn("Claude")?.name, "Claude");
  assert.equal(reservedNameIn("Claude Desktop")?.name, "Claude");
  assert.equal(reservedNameIn("\u0421laude")?.name, "Claude");
  assert.equal(reservedNameIn("Chat GPT")?.name, "ChatGPT");
  assert.equal(reservedNameIn("grok")?.name, "Grok");
  assert.equal(reservedNameIn("Cursor"), null);
  assert.equal(reservedNameIn("Claudette's notes"), null);
});

test("a well-known name is verified only when every address is that provider's", () => {
  assert.deepEqual(checkClientName("Claude", ["https://claude.ai/api/mcp/auth_callback"]).verified, true);
  assert.equal(checkClientName("Claude", ["https://claude.com/api/mcp/auth_callback"]).verified, true);
  assert.equal(checkClientName("ChatGPT", ["https://chatgpt.com/connector_platform_oauth_redirect"]).verified, true);
  const spoof = checkClientName("Claude", ["https://claude.ai.example.com/cb"]);
  assert.equal(spoof.reserved, "Claude");
  assert.equal(spoof.verified, false);
  assert.equal(checkClientName("Claude", ["https://claude.ai/cb", "https://example.com/cb"]).verified, false, "one foreign address is enough");
  assert.equal(checkClientName("Claude", ["http://localhost:3000/cb"]).verified, false);
  assert.equal(checkClientName("Muse", ["https://example.com/cb"]).verified, false);
  assert.deepEqual(checkClientName("Cursor", ["https://cursor.example.com/cb"]), { reserved: null, domains: [], verified: false });
});
