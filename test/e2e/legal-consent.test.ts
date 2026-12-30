// The record of who accepted the Terms and the Privacy Policy, on a real
// database and a real server. Synthetic accounts only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import { admin, freshSignIn, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { MIN_AGE, PAGE_OUTDATED, PRIVACY_VERSION, TERMS_VERSION } from "../../src/legal-consent.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const DB = process.env.LOCAL_DB_URL!;
const sql = (q: string) => execFileSync("psql", [DB, "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", q], { encoding: "utf8" }).trim();
const rows = async (u: User) => (await admin().from("legal_acceptances").select("*").eq("owner_id", u.id)).data ?? [];
const body = (u: User, over: Record<string, unknown> = {}) =>
  ({ account: u.id, terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE, screen: "signup", lang: "en", ...over });
const accept = (u: User, over: Record<string, unknown> = {}) => web(h, u, "/legal/accept", { body: body(u, over) });
/** A new account made straight at the auth server, as a request sent without the form makes one; the beta notice accepted. */
async function boxless(): Promise<User> {
  const u = await signUp({ disclaimer: "none", legal: "none" });
  const { error } = await admin().from("disclaimer_acceptances").insert({ owner_id: u.id, version: "2026-12-13", screen: "main", lang: "en" });
  assert.equal(error, null);
  return u;
}

test("a sign-up without the boxes can do nothing but accept, export and delete", async () => {
  const u = await boxless();
  assert.deepEqual((await web(h, u, "/me")).body.legal, { blocked: true, ask: true, terms: TERMS_VERSION, privacy: PRIVACY_VERSION });
  for (const [path, init] of [["/memories", {}], ["/tokens", { body: { name: "x", scope: "read" } }], ["/settings", { method: "PATCH", body: { onboarded: true } }], ["/sweep", { body: { message: "hi" } }]] as const) {
    const r = await web(h, u, path, init as any);
    assert.deepEqual([r.status, r.body.code], [403, "legal_required"], path);
  }
  // Approving an app is refused too; saying no to one is not held up by this.
  const yes = await web(h, u, "/oauth/decision", { body: { approve: true, accept: "2026-12-13", lang: "en", client_id: "x" } });
  assert.deepEqual([yes.status, yes.body.code], [403, "legal_required"]);
  assert.notEqual((await web(h, u, "/oauth/decision", { body: { approve: false, client_id: "x" } })).body.code, "legal_required");
  assert.equal((await web(h, u, "/export")).status, 200);
  assert.equal((await rows(u)).length, 0);

  assert.equal((await accept(u)).status, 201);
  assert.deepEqual((await web(h, u, "/me")).body.legal, { blocked: false, ask: false, terms: TERMS_VERSION, privacy: PRIVACY_VERSION });
  assert.equal((await web(h, u, "/memories")).status, 200, "it counts at once");
});

test("only both current versions, the age shown and the right account are recorded, with the server's time and address", async () => {
  const u = await boxless(); const other = await boxless();
  for (const [over, status] of [
    [{ terms: undefined }, 400], [{ privacy: undefined }, 400], [{ terms: "2026-12-13" }, 400], [{ privacy: "2020-01-01" }, 400],
    [{ min_age: undefined }, 400], [{ min_age: undefined, age_ok: true }, 400], [{ min_age: 13 }, 400], [{ min_age: "18" }, 400], [{ screen: "main" }, 400], [{ lang: "fr" }, 400],
    [{ account: undefined }, 400], [{ account: other.id }, 409],
  ] as const) assert.equal((await accept(u, over)).status, status, JSON.stringify(over));
  assert.equal((await web(h, null, "/legal/accept", { body: body(u) })).status, 401);
  assert.deepEqual([await rows(u), await rows(other)], [[], []], "nothing refused was recorded");

  const from = Date.now();
  // What the page says about time or address is not used.
  assert.equal((await accept(u, { accepted_at: "2001-01-01", ip: "203.0.113.9", lang: "es" })).status, 201);
  const [r, ...more] = await rows(u);
  assert.equal(more.length, 0);
  assert.deepEqual({ ...r, id: 0, accepted_at: 0 }, { id: 0, owner_id: u.id, terms_version: TERMS_VERSION, privacy_version: PRIVACY_VERSION,
    age_confirmed: true, screen: "signup", lang: "es", ip: r.ip, accepted_at: 0 });
  assert.match(String(r.ip), /^(127\.0\.0\.1|::1)$/);
  assert.ok(Math.abs(Date.parse(r.accepted_at) - from) < 60_000);
});

test("two windows at once, or the same one again, keep the first record", async () => {
  const u = await boxless();
  // One session holds the first accept open while the server sends a second.
  const hold = spawn("psql", [DB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { stdio: ["pipe", "pipe", "inherit"] });
  hold.stdin.write(`begin; select public.legal_accept('${u.id}', '${TERMS_VERSION}', '${PRIVACY_VERSION}', true, 'gate', 'en', '198.51.100.7'); select 'held';\n`);
  await new Promise<void>(ok => { let s = ""; hold.stdout.on("data", d => { s += d; if (s.includes("held")) ok(); }); });
  const second = accept(u, { screen: "signup", lang: "es" });
  await new Promise(ok => setTimeout(ok, 300));
  hold.stdin.end("commit;\n");
  await new Promise(ok => hold.on("close", ok));
  assert.equal((await second).status, 201);
  await Promise.all([accept(u), accept(u), accept(u)]);
  assert.deepEqual((await rows(u)).map(r => [r.screen, r.lang, r.ip]), [["gate", "en", "198.51.100.7"]]);
});

test("an account from before the boxes is asked but never blocked, and a newer version blocks nobody", async () => {
  const old = await boxless();
  sql(`update auth.users set created_at = '2026-12-26 21:32:59+00' where id = '${old.id}'`);
  const me = (await web(h, old, "/me")).body.legal;
  assert.deepEqual([me.blocked, me.ask], [false, true]);
  assert.equal((await web(h, old, "/memories")).status, 200);
  sql(`update auth.users set created_at = '2026-12-26 21:33:00+00' where id = '${old.id}'`);
  assert.equal((await web(h, old, "/me")).body.legal.blocked, true, "the first moment that counts as new");

  // Accepted an earlier wording: asked again, not shut out.
  const u = await boxless();
  sql(`select public.legal_accept('${u.id}', '2026-12-01', '2026-12-01', true, 'signup', 'en', null)`);
  const later = (await web(h, u, "/me")).body.legal;
  assert.deepEqual([later.blocked, later.ask], [false, true]);
  assert.equal((await web(h, u, "/memories")).status, 200);
});

test("an account that accepted when the age was 13 keeps working with its record untouched; accepting again adds a second one", async () => {
  // The two versions that said 13, recorded as they were on Dec 28 2026.
  const u = await boxless();
  sql(`select public.legal_accept('${u.id}', '2026-12-26', '2026-12-28', true, 'signup', 'es', '198.51.100.7')`);
  sql(`update public.legal_acceptances set accepted_at = '2026-12-28 12:00:00+00' where owner_id = '${u.id}'`);
  const before = await rows(u);
  assert.equal(before.length, 1);

  assert.deepEqual((await web(h, u, "/me")).body.legal, { blocked: false, ask: true, terms: TERMS_VERSION, privacy: PRIVACY_VERSION });
  assert.equal((await web(h, u, "/memories")).status, 200);
  assert.equal((await web(h, u, "/sweep", { body: { message: "hi" } })).status, 200);
  assert.equal((await web(h, u, "/tokens", { body: { name: "x", scope: "read" } })).body.code === "legal_required", false);
  assert.deepEqual(await rows(u), before, "using the app writes nothing about it");
  for (const old of [{ terms: "2026-12-26" }, { privacy: "2026-12-28" }, { terms: "2026-12-26", privacy: "2026-12-28" }])
    assert.equal((await accept(u, { ...old, screen: "notice" })).status, 400, `the old wording can't be accepted any more: ${JSON.stringify(old)}`);
  assert.deepEqual(await rows(u), before);

  assert.equal((await accept(u, { screen: "notice" })).status, 201);
  const now = await rows(u);
  assert.deepEqual(now.filter(r => r.terms_version === "2026-12-26"), before, "the old record is as it was");
  assert.deepEqual(now.filter(r => r.terms_version !== "2026-12-26").map(r => [r.terms_version, r.privacy_version, r.age_confirmed, r.screen]), [[TERMS_VERSION, PRIVACY_VERSION, true, "notice"]]);
  assert.equal((await web(h, u, "/me")).body.legal.ask, false, "and it isn't asked again");
});

test("a page from before the age was 18 records nothing on any screen, the account stays held or asked, and the reloaded page goes on", async () => {
  // What main's page sent (d0e458d): no age by name. Its accept screen sent the versions the server gave it, its form and note those of its own opening.
  const old = { min_age: undefined, age_ok: true };
  for (const lang of ["en", "es"]) for (const [screen, versions] of [["gate", {}], ["signup", {}], ["notice", {}], ["signup", { terms: "2026-12-26", privacy: "2026-12-28" }], ["notice", { terms: "2026-12-26", privacy: "2026-12-28" }]] as const) {
    const u = await boxless(), what = `${screen} ${lang} ${JSON.stringify(versions)}`;
    if (screen === "notice") sql(`select public.legal_accept('${u.id}', '2026-12-26', '2026-12-28', true, 'signup', 'en', null)`);
    const had = await rows(u);
    for (let twice = 0; twice < 2; twice++) {
      const r = await accept(u, { ...old, ...versions, screen, lang });
      assert.deepEqual([r.status, r.body.error], [400, PAGE_OUTDATED], what);
    }
    assert.deepEqual(await rows(u), had, `${what}: nothing recorded`);
    assert.deepEqual((await web(h, u, "/me")).body.legal, { blocked: screen !== "notice", ask: true, terms: TERMS_VERSION, privacy: PRIVACY_VERSION }, what);
    assert.equal((await web(h, u, "/memories")).status, screen === "notice" ? 200 : 403, what);
    assert.equal((await accept(u, { screen, lang })).status, 201, `${what}, reloaded`);
    assert.deepEqual((await rows(u)).length, had.length + 1, what);
    assert.equal((await web(h, u, "/memories")).status, 200, what);
  }
});

test("the record is in the owner's export only, no browser key reads or writes it, and it goes with the account", async () => {
  const u = await boxless(); const other = await signUp();
  await accept(u);
  const mine = (await web(h, u, "/export")).body.legal_acceptances;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].owner_id, undefined);
  assert.equal((await web(h, other, "/export")).body.legal_acceptances.length, 1, "only its own");
  const browser = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${u.jwt}` } } });
  assert.ok((await browser.from("legal_acceptances").select("id")).error, "not readable with a browser key");
  assert.ok((await browser.from("legal_acceptances").insert({ owner_id: u.id, terms_version: "x", privacy_version: "x", age_confirmed: true, screen: "gate", lang: "en" })).error);
  assert.ok((await browser.rpc("legal_accept", { p_owner: other.id, p_terms: "x", p_privacy: "x", p_age: true, p_screen: "gate", p_lang: "en", p_ip: null })).error);
  // The server's own key can't write past the function either: the age box is not optional.
  assert.ok((await admin().rpc("legal_accept", { p_owner: u.id, p_terms: "x", p_privacy: "x", p_age: false, p_screen: "gate", p_lang: "en", p_ip: null })).error);

  const gone = await web(h, u, "/account", { method: "DELETE", body: { confirm: "delete my brain" }, headers: { "X-Reauth": await freshSignIn(u) } } as any);
  assert.ok(gone.status < 300, `deleted: ${gone.status}`);
  assert.equal(sql(`select count(*) from public.legal_acceptances where owner_id = '${u.id}'`), "0");
});

test("nobody is let through unasked while the record can't be read", async () => {
  const u = await signUp();
  // The REST layer learns of the change a moment later.
  const settles = async (want: number) => {
    let got = 0;
    for (let i = 0; i < 40 && got !== want; i++) { if (i) await new Promise(ok => setTimeout(ok, 250)); got = (await web(h, u, "/memories")).status; }
    return got;
  };
  sql("alter function public.legal_status(uuid, text, text) rename to legal_status_away");
  try {
    assert.equal(await settles(500), 500);
    assert.equal((await (await fetch(`${h.base}/health`)).json() as any).ok, true);
  } finally { sql("alter function public.legal_status_away(uuid, text, text) rename to legal_status"); }
  assert.equal(await settles(200), 200);
});

test("wake suggests a sleep only when the last one was over a day ago, and never sleeps by itself", async () => {
  const { Brain } = await import("../../src/brain.js");
  const { createEmbedder } = await import("../../src/embeddings.js");
  const u = await signUp();
  const brain = new Brain(admin(), u.id, createEmbedder("hash"), { semanticThreshold: 0.4, sweepLimit: 5, maxMemories: 0 } as any);
  const at = (hours: number) => new Date(Date.now() + hours * 3600_000);
  const line = async (hours: number, readOnly = false) => /^sleep: .*/m.exec(Brain.formatWake(await brain.wake("Claude", at(hours), { readOnly }), null))?.[0] ?? null;
  assert.equal(await line(0), null, "an empty new brain");
  await brain.write("Claude", [{ summary: "The locker code list is kept in the blue folder", cues: ["blue folder"] }]);
  assert.equal(await line(1), null, "a brain under a day old");
  assert.match(await line(25) ?? "", /^sleep: has never run\. .*only after they say yes/);
  assert.equal(await line(26, true), null, "a read-only app can't run one");
  await brain.sleep("Claude", at(26));
  assert.equal(await line(49), null, "23 hours after a sleep");
  assert.match(await line(51) ?? "", /^sleep: last ran 25 hours ago\. .*only after they say yes/);
  assert.equal(sql(`select count(*) from public.sleep_cycles where owner_id = '${u.id}'`), "1", "waking never slept");
});
