// A restore asks for the password on its way, and that check can fail like any
// request. How often the restore then sends the step again was measured on main
// before the check's failures were put into words (84309d2), with this same
// file: a failure with no answer, or none that can be read, is worth another
// try; an answer, whatever it says, is not. The app's real reauthSignIn, api and
// restoreFile; only the two servers are made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fake, fakeSession, json, startApp, stopApp, OTHER_USER_ID, USER_ID } from "../e2e/fake-app.js";
import { restoreFile } from "../../web/src/restore.js";

const TRIES = 3;
const html = (status: number) => new Response("<!doctype html><h1>nginx</h1>", { status, headers: { "Content-Type": "text/html" } });
const offline = (): Response => { throw new TypeError("Failed to fetch"); };
/** Tries on main, and whether the restore ends with an error or stops for the password (null: a wrong one, or none). */
const PASSWORD: Record<string, [() => Response | Promise<Response>, number]> = {
  "no connection": [offline, 3],
  "called off half way": [() => { throw new DOMException("aborted", "AbortError"); }, 3],
  "unreadable, 200": [() => html(200), 3],
  "unreadable, 400": [() => html(400), 3],
  "unreadable, 403": [() => html(403), 3],
  "unreadable, 404": [() => html(404), 3],
  "unreadable, 429": [() => html(429), 3],
  "unreadable, 500": [() => html(500), 1],
  "unreadable, 502": [() => html(502), 1],
  "unreadable, 504": [() => html(504), 1],
  "unreadable, 520": [() => html(520), 1],
  "JSON, 400": [() => json({ error_code: "validation_failed", msg: "Unable to validate email address: invalid format" }, 400), 1],
  "JSON, 400, busy": [() => json({ error_code: "busy", msg: "Busy" }, 400), 3],
  "JSON, 403 with no reason": [() => json({ code: 403, details: { reason: "temporarily_unavailable" } }, 403), 1],
  "JSON, 422": [() => json({ error_code: "email_provider_disabled", msg: "Email logins are disabled" }, 422), 1],
  "JSON, 429": [() => json({ error_code: "over_request_rate_limit", msg: "Request rate limit reached" }, 429), 1],
  "JSON, 500": [() => json({ error_code: "unexpected_failure", msg: "Database error" }, 500), 1],
  "JSON, 503": [() => json({ msg: "Service unavailable" }, 503), 1],
  "an email that isn't confirmed": [() => json({ error_code: "email_not_confirmed", msg: "Email not confirmed" }, 400), 1],
  "another account's password": [() => json(fakeSession({ other: true })), 1],
};
/** The same for the step itself, once the password is right: the app's own server. */
const STEP: Record<string, [() => Response | Promise<Response>, number]> = {
  "no connection": [offline, 3],
  "no answer in time": [() => new Promise<Response>((_, no) => setTimeout(() => no(new DOMException("aborted", "AbortError")), 450)), 3],
  "busy": [() => json({ error: "the server is busy", code: "busy" }, 503), 3],
  "unreadable, 200": [() => html(200), 1],
  "unreadable, 403": [() => html(403), 1],
  "unreadable, 502": [() => html(502), 1],
  "JSON, 400": [() => json({ error: "no" }, 400), 1],
  "JSON, 413": [() => json({ error: "this upload is larger than 10 MB" }, 413), 1],
  "JSON, 429": [() => json({ error: "too_many_requests" }, 429), 1],
  "JSON, 500": [() => json({ error: "internal error" }, 500), 1],
};

let password: () => Response | Promise<Response> = offline, step = password, started = false;
async function ready() {
  if (started) return; started = true;
  fake.api = path => path.startsWith("/import/runs") ? step() : undefined;
  await startApp({ url: "https://brain.example.test/privacy", session: fakeSession() });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    return url.includes("/auth/v1/token?grant_type=password") ? password() : real(input, init);
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
}
after(async () => { if (started) await stopApp(); });

async function count(check: () => Response | Promise<Response>, then: () => Response | Promise<Response>) {
  await ready();
  let tries = 0;
  password = check; step = then;
  const { reauthSignIn, api } = fake.apiModule;
  const start = async () => {
    tries++;
    const fresh = await reauthSignIn("a-long-password-1", { userId: USER_ID, sessionId: "sid-1" });
    if (!fresh) throw Object.assign(new Error("wrong password"), { kind: "unconfirmed" });
    return api("/import/runs", { body: {}, headers: { "X-Reauth": fresh.token } });
  };
  const never = async () => { throw new Error("never reached"); };
  let error: any = null;
  try { await restoreFile(JSON.stringify({ memories: [{ summary: "Synthetic", cues: ["synthetic"] }] }), { start, piece: never, status: never } as any, { sleep: async () => {}, tries: TRIES }); }
  catch (e) { error = e; }
  return { tries, error };
}
assert.notEqual(USER_ID, OTHER_USER_ID);
const right = () => json(fakeSession({ sid: "sid-check" }));

test("the password check fails: as many tries as on main, for every kind of failure", async () => {
  const got: Record<string, number> = {}, want: Record<string, number> = {};
  for (const [how, [answer, tries]] of Object.entries(PASSWORD)) { want[how] = tries; const r = await count(answer, right); got[how] = r.tries; assert.ok(r.error, `${how}: it ends with an error`); }
  assert.deepEqual(got, want);
  const wrong = await count(() => json({ error_code: "invalid_credentials", msg: "Invalid login credentials" }, 400), right);
  assert.deepEqual([wrong.tries, wrong.error.kind], [1, "unconfirmed"], "a wrong password stops it, to be asked again");
});

test("the step fails after the right password: as many tries as on main", async () => {
  const got: Record<string, number> = {}, want: Record<string, number> = {};
  for (const [how, [answer, tries]] of Object.entries(STEP)) { want[how] = tries; got[how] = (await count(right, answer)).tries; }
  assert.deepEqual(got, want);
});
