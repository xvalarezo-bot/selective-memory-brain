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
  assert.deepEqual(checkClientName("Cursor", ["https://cursor.example.com/cb"]), { reserved: null, domains: [], verified: false, callbackPinned: false });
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

test("Muse is verified only on its exact callback at agent.meta.ai", () => {
  const cb = "https://agent.meta.ai/api/hatch/oauth/callback";
  const real = checkClientName("Muse", [cb]);
  assert.equal(real.reserved, "Muse");
  assert.equal(real.verified, true, "the callback every stored Muse registration uses");
  assert.deepEqual(real.domains, ["agent.meta.ai"]);
  assert.equal(checkClientName("Muse", [cb, cb]).verified, true);
  assert.equal(checkClientName("Muse", ["https://AGENT.META.AI/api/hatch/oauth/callback"]).verified, true, "host case doesn't matter");
  assert.equal(checkClientName("Muse", ["https://agent.meta.ai:443/api/hatch/oauth/callback"]).verified, true, "default port written out");
  const warns = [
    "https://muse.ai/api/hatch/oauth/callback",
    "https://meta.ai/api/hatch/oauth/callback",
    "https://www.meta.ai/api/hatch/oauth/callback",
    "https://x.agent.meta.ai/api/hatch/oauth/callback",
    "https://agent.meta.ai.example.com/api/hatch/oauth/callback",
    "https://agent-meta.ai/api/hatch/oauth/callback",
    "https://agent.meta.al/api/hatch/oauth/callback",
    "https://\u0430gent.meta.ai/api/hatch/oauth/callback",
    "http://agent.meta.ai/api/hatch/oauth/callback",
    "https://agent.meta.ai:8443/api/hatch/oauth/callback",
    "https://agent.meta.ai/api/hatch/oauth/callback2",
    "https://agent.meta.ai/api/hatch/oauth/callback/x",
    "https://agent.meta.ai/api/other/callback",
    "https://agent.meta.ai/",
    "https://agent.meta.ai/api/hatch/oauth/callback?next=https://example.com",
    "https://agent.meta.ai/api/hatch/oauth/callback#x",
    "https://someone@agent.meta.ai/api/hatch/oauth/callback",
  ];
  for (const u of warns) {
    const c = checkClientName("Muse", [u]);
    assert.equal(c.reserved, "Muse", u);
    assert.equal(c.verified, false, u);
  }
  assert.equal(checkClientName("Muse", [cb, "https://example.com/cb"]).verified, false, "one foreign address is enough");
  assert.equal(checkClientName("Muse", []).verified, false);
  assert.equal(checkClientName("Mu\u0455e", ["https://example.com/cb"]).verified, false, "lookalike name from elsewhere");
  assert.equal(checkClientName("Mu\u0455e", [cb]).reserved, "Muse");
  assert.equal(checkClientName("Claude", [cb]).verified, false, "Muse's callback doesn't verify another name");
});

test("only Muse is checked against a pinned callback, so only its warning speaks of the callback", () => {
  const wrongPath = checkClientName("Muse", ["https://agent.meta.ai/api/other/callback"]);
  assert.equal(wrongPath.verified, false);
  assert.equal(wrongPath.callbackPinned, true, "a wrong path on agent.meta.ai fails the callback, not the domain");
  assert.equal(checkClientName("Muse", ["https://example.com/cb"]).callbackPinned, true);
  assert.equal(checkClientName("Muse", ["https://agent.meta.ai/api/hatch/oauth/callback"]).callbackPinned, true);
  for (const name of ["Claude", "ChatGPT", "Gemini", "Grok"])
    assert.equal(checkClientName(name, ["https://example.com/cb"]).callbackPinned, false, name);
  assert.equal(checkClientName("Manus", ["https://example.com/cb"]).callbackPinned, false);
});

test("Claude, ChatGPT and Grok are unchanged, and Manus is not a reserved name", () => {
  assert.equal(checkClientName("Claude", ["https://claude.ai/api/mcp/auth_callback"]).verified, true);
  assert.equal(checkClientName("Claude", ["https://anthropic.com/cb"]).verified, true);
  assert.equal(checkClientName("Claude", ["https://agent.meta.ai/api/hatch/oauth/callback"]).verified, false);
  assert.deepEqual(checkClientName("Claude", ["https://claude.ai/cb"]).domains, ["claude.ai", "claude.com", "anthropic.com"]);
  assert.equal(checkClientName("ChatGPT", ["https://chatgpt.com/connector_platform_oauth_redirect"]).verified, true);
  assert.equal(checkClientName("ChatGPT", ["https://platform.openai.com/cb"]).verified, true, "subdomains still count for ChatGPT");
  assert.equal(checkClientName("ChatGPT", ["https://chatgpt.com.example.com/cb"]).verified, false);
  assert.equal(checkClientName("Grok", ["https://grok.com/cb"]).verified, true);
  assert.equal(checkClientName("Grok", ["https://x.ai/cb"]).verified, true);
  assert.equal(checkClientName("Grok", ["https://grok.com.example.com/cb"]).verified, false);
  assert.equal(reservedNameIn("Manus"), null);
  assert.deepEqual(checkClientName("Manus", ["https://manus.im/cb"]), { reserved: null, domains: [], verified: false, callbackPinned: false });
  assert.deepEqual(checkClientName("Manus", ["https://agent.meta.ai/api/hatch/oauth/callback"]), { reserved: null, domains: [], verified: false, callbackPinned: false });
});
