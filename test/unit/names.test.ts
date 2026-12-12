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

test("compound names written in camelCase still claim the well-known name", () => {
  assert.equal(reservedNameIn("ClaudeAI")?.name, "Claude");
  assert.equal(reservedNameIn("GeminiAI")?.name, "Gemini");
  assert.equal(reservedNameIn("MyChatGPTHelper")?.name, "ChatGPT");
  assert.equal(reservedNameIn("AIClaude")?.name, "Claude");
  assert.equal(reservedNameIn("Chat GPT Helper")?.name, "ChatGPT");
  assert.equal(reservedNameIn("Cl\u0430udeAI")?.name, "Claude", "lookalike letter inside a camelCase name");
  assert.equal(reservedNameIn("NotesHelper"), null);
  assert.equal(reservedNameIn("Claudette"), null);
});

test("Gemini is verified only on gemini.google.com, not the rest of google.com", () => {
  assert.equal(reservedNameIn("Gemini")?.name, "Gemini");
  assert.equal(reservedNameIn("Google Gemini")?.name, "Gemini");
  assert.equal(checkClientName("Gemini", ["https://gemini.google.com/mcp/oauth/callback"]).verified, true);
  assert.equal(checkClientName("Gemini", ["https://script.google.com/macros/s/x/exec"]).verified, false, "anyone can publish on script.google.com");
  assert.equal(checkClientName("Gemini", ["https://sites.google.com/view/x"]).verified, false);
  assert.equal(checkClientName("Gemini", ["https://google.com/cb"]).verified, false);
  assert.equal(checkClientName("Gemini", ["https://gemini.google.com.example.com/cb"]).verified, false);
  assert.equal(checkClientName("GeminiAI", ["https://example.com/cb"]).verified, false);
  assert.deepEqual(checkClientName("Gemini", ["https://gemini.google.com/cb"]).domains, ["gemini.google.com"]);
});
