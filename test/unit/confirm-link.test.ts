// The tap-to-confirm link the confirmation and reset emails open: what the page
// accepts from the address, what a failure means, and that the templates and the
// deploy guide give the same two links.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { confirmProblem, isConfirmPath, readConfirmLink } from "../../web/src/confirm-link.js";

const HASH = "a".repeat(56);
const PKCE = `pkce_${"0123456789abcdef".repeat(3)}01234567`;
const at = (q: string) => `https://brain.example.com/auth/confirm${q}`;

test("the page's own path, also with the double slash a Site URL ending in / makes", () => {
  assert.equal(isConfirmPath("/auth/confirm"), true);
  assert.equal(isConfirmPath("/auth/confirm/"), true);
  assert.equal(isConfirmPath("//auth/confirm"), true);
  assert.equal(isConfirmPath("/auth/confirmed"), false);
  assert.equal(isConfirmPath("/auth"), false);
  assert.equal(isConfirmPath("/memories"), false);
});

test("a link with a token hash and a known type is read; anything else is refused", () => {
  assert.deepEqual(readConfirmLink(at(`?token_hash=${HASH}&type=email`)), { tokenHash: HASH, type: "email" });
  assert.deepEqual(readConfirmLink(at(`?token_hash=${PKCE}&type=recovery`)), { tokenHash: PKCE, type: "recovery" });
  assert.deepEqual(readConfirmLink(at(`?type=signup&token_hash=${HASH}`)), { tokenHash: HASH, type: "signup" });
  assert.equal(readConfirmLink(at(`?token_hash=${HASH}`)), null, "no type");
  assert.equal(readConfirmLink(at(`?type=email`)), null, "no token");
  assert.equal(readConfirmLink(at(`?token_hash=${HASH}&type=magiclink`)), null, "a type this page doesn't take");
  assert.equal(readConfirmLink(at(`?token_hash=${HASH}&type=email_change`)), null);
  assert.equal(readConfirmLink(at(`?token_hash=abc&type=email`)), null, "cut short");
  assert.equal(readConfirmLink(at(`?token_hash=${encodeURIComponent("<script>")}${HASH}&type=email`)), null);
  assert.equal(readConfirmLink("not a url"), null);
});

test("what a failed confirm means: used or expired, rate, network, other", () => {
  assert.equal(confirmProblem({ code: "otp_expired", status: 403 }), "expired");
  assert.equal(confirmProblem({ status: 403 }), "expired", "an older server with no code");
  assert.equal(confirmProblem({ code: "over_request_rate_limit", status: 429 }), "rate");
  assert.equal(confirmProblem({ status: 429 }), "rate");
  assert.equal(confirmProblem({ name: "AuthRetryableFetchError", status: 0 }), "network");
  assert.equal(confirmProblem({ code: "unexpected_failure", status: 500 }), "failed");
  assert.equal(confirmProblem(null), "failed");
});

test("the email templates and the deploy guide give the same two links, and they parse", () => {
  const confirmLink = "{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email";
  const resetLink = "{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery";
  assert.ok(readFileSync("supabase/templates/confirmation.html", "utf8").includes(`href="${confirmLink}"`));
  assert.ok(readFileSync("supabase/templates/recovery.html", "utf8").includes(`href="${resetLink}"`));
  const guide = readFileSync("docs/DEPLOY.md", "utf8");
  assert.ok(guide.includes(confirmLink) && guide.includes(resetLink));
  const config = readFileSync("supabase/config.jsonc", "utf8");
  assert.match(config, /"content_path": "\.\/supabase\/templates\/confirmation\.html"/);
  assert.match(config, /"content_path": "\.\/supabase\/templates\/recovery\.html"/);
  // As Supabase fills them in, the page reads them.
  const fill = (l: string) => l.replace("{{ .SiteURL }}", "https://brain.example.com").replace("{{ .TokenHash }}", PKCE);
  assert.deepEqual(readConfirmLink(fill(confirmLink)), { tokenHash: PKCE, type: "email" });
  assert.deepEqual(readConfirmLink(fill(resetLink)), { tokenHash: PKCE, type: "recovery" });
});

test("after a lost or late answer, both languages say the link may have been used, never that it wasn't", async () => {
  const { STRINGS } = await import("../../web/src/i18n.js");
  for (const lang of ["en", "es"] as const) {
    const c = STRINGS[lang].confirm;
    for (const m of [c.networkEmail, c.networkRecovery, c.timeoutEmail, c.timeoutRecovery]) {
      assert.match(m, lang === "en" ? /isn't clear/i : /no está claro/i);
      assert.doesNotMatch(m, lang === "en" ? /wasn't used/ : /no se usó/);
    }
  }
});
