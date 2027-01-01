// A protected step asks for the password on its way, and the auth server can
// refuse or fail to check it. That is not the step's own answer: a 409 there
// says nothing about a memory that changed. So the error keeps what the auth
// library made of it, as it always was, and only its words are the app's.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { byTest, button, click, fake, fakeSession, json, mount, sleep, startApp, stopApp, unmount, until, STORAGE_KEY, USER_ID } from "../e2e/fake-app.js";

const html = (status: number) => new Response("<!doctype html><h1>nginx</h1>", { status, headers: { "Content-Type": "text/html" } });
const answers: Record<string, [() => Response, { name: string; status: number | undefined; code: string | undefined }]> = {
  "no connection": [() => { throw new TypeError("Failed to fetch"); }, { name: "AuthRetryableFetchError", status: 0, code: undefined }],
  "unreadable, 403": [() => html(403), { name: "AuthUnknownError", status: undefined, code: undefined }],
  "unreadable, 502": [() => html(502), { name: "AuthRetryableFetchError", status: 502, code: undefined }],
  "400, busy": [() => json({ error_code: "busy", msg: "Busy" }, 400), { name: "AuthApiError", status: 400, code: "busy" }],
  "403, no reason": [() => json({ code: 403, details: { reason: "temporarily_unavailable" } }, 403), { name: "AuthApiError", status: 403, code: undefined }],
  "404": [() => json({ error_code: "user_not_found", msg: "User not found" }, 404), { name: "AuthApiError", status: 404, code: "user_not_found" }],
  "409": [() => json({ error_code: "conflict", msg: "Synthetic conflict here" }, 409), { name: "AuthApiError", status: 409, code: "conflict" }],
  "429": [() => json({ error_code: "over_request_rate_limit", msg: "Request rate limit reached" }, 429), { name: "AuthApiError", status: 429, code: "over_request_rate_limit" }],
};
const RAW = /failed to fetch|nginx|temporarily_unavailable|[{}<>]/i;

let password: () => Response = answers["409"][0], step: (init: RequestInit) => Response = () => json({ count: 1 }), started = false;
const RULE = { id: "11111111-1111-4111-8111-111111111111", type: "procedural", status: "staged", summary: "Synthetic: always say please", body: null, salience: 0.8, version: 1,
  actor: "An app", owner_approved: false, created_at: "2026-12-30T10:00:00Z", updated_at: "2026-12-30T10:00:00Z", cues: [], strength: 1, fire_count: 0, valence: 0, evidence_count: 1, staged_supersedes: [], staged_reason: null, claim_kind: null, archive_reason: null, superseded_by: null };
fake.api = (path, init) => {
  const p = path.split("?")[0];
  if (p === "/memories" && path.includes("status=staged")) return json({ memories: [RULE] });
  if (p === "/todos/staged") return json({ todos: [] });
  if (p === "/projects/staged") return json({ projects: [], changes: [] });
  if (p === "/dreams") return json({ dreams: [] });
  if (p === "/links/staged") return json({ links: [] });
  if (p === "/memories/review-duplicates") return json({ duplicates: [], individual: [] });
  if (p === "/review/bulk") return step(init);
  return undefined;
};
async function open(at: string, lang: "en" | "es" = "en") {
  const ready = () => { localStorage.clear(); localStorage.setItem("lang", lang); localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession())); window.confirm = () => true; };
  if (!started) {
    started = true;
    await startApp({ url: `https://brain.example.test${at}`, before: ready });
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => String(input?.url ?? input).includes("/auth/v1/token?grant_type=password") ? password() : real(input, init)) as typeof fetch;
    (window as any).fetch = globalThis.fetch;
  } else { await unmount(); ready(); window.history.replaceState(null, "", at); await mount(); }
  await act(async () => { await sleep(40); });
}
after(async () => { if (started) await stopApp(); });
const fill = async (el: Element, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }) as any);
});

test("the error of a failed password check is the auth library's own, in the app's words", async () => {
  await open("/review");
  const { reauthSignIn, ApiError } = fake.apiModule;
  for (const [how, [answer, want]] of Object.entries(answers)) {
    password = answer;
    const e: any = await reauthSignIn("a-long-password-1", { userId: USER_ID, sessionId: "sid-1" }).then(() => null, (x: unknown) => x);
    assert.deepEqual({ name: e.name, status: e.status, code: e.code, kind: e.kind, api: e instanceof ApiError }, { ...want, kind: undefined, api: false }, how);
    assert.doesNotMatch(e.message, RAW, how);
    assert.ok(e.message.length > 10, how);
  }
});

const SAYS = {
  en: { failed: /Could not confirm this decision/, conflict: /Nothing changed\. Check for stale items/ },
  es: { failed: /No se pudo confirmar la decisión/, conflict: /No hubo cambios\. Comprueba/ },
};
for (const lang of ["en", "es"] as const) test(`Review, several at once (${lang}): a failed password check is never told as a conflict about the memories`, async () => {
  const approve = async () => {
    await open("/review", lang);
    await click(await until("several at once", () => button(/^(Bulk actions|Acciones en grupo)$/)));
    await click(await until("the box", () => document.querySelector(".batch-check input")));
    await click(document.querySelector(".batch-tools .btn.primary"));
  };
  for (const how of ["404", "409", "429", "unreadable, 403", "no connection"]) {
    password = answers[how][0];
    step = init => new Headers(init.headers).has("X-Reauth") ? json({ count: 1 }) : json({ error: "Confirm it's you", code: "reauth_required" }, 403);
    await approve();
    const box = await until("the password prompt", () => byTest("reauth"));
    await fill(box.querySelector("input")!, "a-long-password-1");
    await click(byTest("reauth-confirm"));
    const said = (await until("the error", () => document.querySelector(".error"))).textContent!;
    assert.match(said, SAYS[lang].failed, how);
  }
  // The step's own 409 still is one.
  step = () => json({ error: "one of these changed" }, 409);
  await approve();
  assert.match((await until("the error", () => document.querySelector(".error"))).textContent!, SAYS[lang].conflict);
});
