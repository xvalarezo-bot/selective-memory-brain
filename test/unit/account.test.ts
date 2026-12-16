// Signing up, signing in and getting back in: what Supabase's answers mean,
// and the mistyped-address check. Synthetic addresses only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NEW_PASSWORD_MIN, authKind, hidesAccount, noAnswer, returnUrl, signUpOutcome, suggestEmail } from "../../web/src/account.js";

test("auth errors are read by their code, not their English words", () => {
  assert.equal(authKind({ code: "invalid_credentials", message: "x" }), "invalid");
  assert.equal(authKind({ code: "email_not_confirmed" }), "unconfirmed");
  assert.equal(authKind({ code: "user_already_exists" }), "exists");
  assert.equal(authKind({ code: "email_exists" }), "exists");
  assert.equal(authKind({ code: "otp_disabled", message: "Signups not allowed for otp" }), "no-account");
  assert.equal(authKind({ code: "over_email_send_rate_limit" }), "rate");
  assert.equal(authKind({ status: 429 }), "rate");
  assert.equal(authKind({ code: "weak_password" }), "weak");
  assert.equal(authKind({ code: "same_password" }), "same");
  assert.equal(authKind({ code: "reauthentication_needed" }), "reauth");
  // An older server with no code: its fixed message still counts.
  assert.equal(authKind({ message: "Invalid login credentials" }), "invalid");
  assert.equal(authKind({ message: "Signups not allowed for otp" }), "no-account");
  assert.equal(authKind({ code: "unexpected_failure", message: "boom" }), "other");
  assert.equal(authKind(null), "other");
});

test("a sign-up for an address that already has an account is never read as 'check your email'", () => {
  // Confirmations on, address already confirmed: Supabase answers 200 with no identities and sends nothing.
  assert.equal(signUpOutcome({ user: { identities: [] }, session: null }), "exists");
  // A new address: a real identity, no session until the link is opened.
  assert.equal(signUpOutcome({ user: { identities: [{ provider: "email" }] }, session: null }), "confirm");
  // Confirmations off: signed in at once.
  assert.equal(signUpOutcome({ user: { identities: [{ provider: "email" }] }, session: {} }), "signed-in");
  // An answer without the identities list stays the honest default.
  assert.equal(signUpOutcome({ user: {}, session: null }), "confirm");
});

test("a slip in a well-known provider's name or in .com is caught, and only the domain changes", () => {
  assert.equal(suggestEmail("sam@gmial.com"), "sam@gmail.com");
  assert.equal(suggestEmail("sam@gmail.con"), "sam@gmail.com");
  assert.equal(suggestEmail("sam@gmail.co"), "sam@gmail.com");
  assert.equal(suggestEmail("sam@hotmial.com"), "sam@hotmail.com");
  assert.equal(suggestEmail("sam@outlok.com"), "sam@outlook.com");
  assert.equal(suggestEmail("sam@yaho.com"), "sam@yahoo.com");
  assert.equal(suggestEmail("Sam.Lee@iclod.com"), "Sam.Lee@icloud.com", "the part before the @ is left exactly as typed");
  assert.equal(suggestEmail("sam@example.con"), "sam@example.com", ".con is no ending at all");
});

test("real addresses are left alone, country endings included", () => {
  for (const ok of ["sam@gmail.com", "sam@yahoo.es", "sam@hotmail.es", "sam@yahoo.ca", "sam@hotmail.fr", "sam@gmx.de",
    "sam@example.com", "sam@example.co", "sam@ne.com", "sam@aol.co.uk", "sam@proton.me", "not-an-email", "@gmial.com", "sam@"]) {
    assert.equal(suggestEmail(ok), null, ok);
  }
});

test("new passwords need at least 8 characters", () => {
  assert.equal(NEW_PASSWORD_MIN, 8);
});

test("an email link returns to the same page, without anything an earlier link left in the address", () => {
  assert.equal(returnUrl("https://brain.example/connect?client_id=abc&code=old&sb_flow_id=f#x"), "https://brain.example/connect?client_id=abc");
  assert.equal(returnUrl("https://brain.example/profile?error=a&error_code=otp_expired"), "https://brain.example/profile");
  assert.equal(returnUrl("https://brain.example/"), "https://brain.example/");
});

test("a sign-in link or reset hides a missing account and a cooldown alike, and nothing else", () => {
  assert.equal(hidesAccount({ code: "otp_disabled" }), true);
  assert.equal(hidesAccount({ code: "over_email_send_rate_limit", status: 429, message: "For security purposes, you can only request this after 37 seconds." }), true);
  assert.equal(hidesAccount({ status: 429 }), true);
  // A server error while sending can only happen where there was an email to send.
  assert.equal(hidesAccount({ code: "unexpected_failure", status: 500 }), true);
  assert.equal(hidesAccount({ name: "AuthRetryableFetchError", status: 503, message: "Service Unavailable" }), true);
  assert.equal(hidesAccount({ name: "AuthUnknownError", message: "Unexpected token < in JSON" }), true);
  assert.equal(hidesAccount({ code: "validation_failed", status: 400 }), true);
  assert.equal(hidesAccount(null), true);
  // Only a request that never reached the server is told apart.
  assert.equal(hidesAccount({ name: "AuthRetryableFetchError", status: 0, message: "fetch failed" }), false);
  assert.equal(noAnswer({ name: "AuthRetryableFetchError", status: 0 }), true);
  assert.equal(noAnswer({ name: "AuthApiError", status: 0 }), false);
  assert.equal(noAnswer({ status: 500 }), false);
});
