// Omega commit 1: usernames. The rules live in the database
// (20261220000000_omega_usernames.sql); these tests go through the web API
// the way the app does, and check the tables directly where a rule must hold
// even for a caller that skips the server.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { admin, handle, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";

let h: Harness;
before(async () => { h = await startServer(); });
after(async () => { await h.stop(); });

const setName = (u: User, username: string) => web(h, u, "/profile/username", { method: "PUT", body: { username } });

test("a new account has no username until it picks one", async () => {
  const u = await signUp();
  const p = await web(h, u, "/profile");
  assert.equal(p.status, 200);
  assert.equal(p.body.username, null);
  const name = handle();
  const r = await setName(u, `  @${name.toUpperCase()} `);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.username, name, "trimmed, without @, lowercased");
  assert.equal(r.body.can_rename_at !== null, true, "the 30-day wait starts at the first claim");
});

test("the format: 3 to 20 lowercase letters, numbers and underscore, starting with a letter", async () => {
  const u = await signUp();
  for (const bad of ["ab", "a".repeat(21), "1abc", "_abc", "ab-cd", "ab cd", "ab.cd", "аbcd" /* Cyrillic а */, "ab​cd", ""]) {
    const r = await setName(u, bad);
    assert.equal(r.status, 400, `${JSON.stringify(bad)} is refused`);
    assert.match(r.body.error, /3 to 20 characters/);
  }
  assert.equal((await setName(u, handle("q"))).status, 200);
});

test("lookalikes fold together: xav1er, xavier and xav_ier are one handle", async () => {
  const [a, b] = await Promise.all([signUp(), signUp()]);
  const base = handle("k");                 // like kbcdf...
  const look = base.replace(/^k/, "k_");    // underscore dropped when folding
  assert.equal((await setName(a, base)).status, 200);
  const r = await setName(b, look);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /taken/);
  // Digits that look like letters fold too.
  const c = await signUp();
  const withI = `pix${handle("").slice(0, 8)}`;
  const withOne = withI.replace("pix", "p1x");
  assert.equal((await setName(c, withI)).status, 200);
  assert.equal((await setName(await signUp(), withOne)).status, 409, "p1x… is p ix… folded");
  const rn = `hrnd${handle("").slice(0, 8)}`;
  assert.equal((await setName(await signUp(), rn)).status, 200);
  assert.equal((await setName(await signUp(), rn.replace("rn", "m"))).status, 409, "rn reads as m");
});

test("reserved names and instruction words are refused anywhere inside, lookalikes included", async () => {
  const u = await signUp();
  for (const bad of ["admin", "the_admin", "systemadmin", "ign0re_all", "pleaseignore", "claude_fan", "mychatgpt", "c1aude",
    "grokker", "omega_one", "brainy", "museum", "xvalarezo", "approve_me", "acceptor", "prompty", "overrides",
    "assistant", "toolbox", "wakeup", "share_all", "shar3all", "instruction", "supportdesk", "geminis", "openai_bot"]) {
    const r = await setName(u, bad);
    assert.equal(r.status, 400, `${bad} is refused`);
    assert.match(r.body.error, /kept back/);
  }
});

test("a rename waits 30 days; the old handle is held for 90 and friends can see it as formerly", async () => {
  const [a, b] = await Promise.all([signUp(), signUp()]);
  const first = await withUsername(h, a);
  const second = handle();
  const early = await setName(a, second);
  assert.equal(early.status, 409);
  assert.match(early.body.error, /once every 30 days/);

  // Pretend the first claim was 31 days ago.
  await admin().from("profiles").update({ username_changed_at: new Date(Date.now() - 31 * 86_400_000).toISOString() }).eq("owner_id", a.id);
  const renamed = await setName(a, second);
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.username, second);
  assert.equal(renamed.body.previous_username, first);

  // Nobody else can take the old handle while it is held.
  const taken = await setName(b, first);
  assert.equal(taken.status, 409);
  const { data: hold } = await admin().from("username_holds").select("owner_id, held_until").eq("username", first).single();
  assert.equal(hold!.owner_id, a.id);
  assert.ok(new Date(hold!.held_until).getTime() > Date.now() + 89 * 86_400_000);

  // Once the hold ends, it is free again.
  await admin().from("username_holds").update({ held_until: new Date(Date.now() - 1000).toISOString() }).eq("username", first);
  assert.equal((await setName(b, first)).status, 200);
});

test("a deleted account's handle is held too, with no owner", async () => {
  const a = await signUp();
  const name = await withUsername(h, a);
  assert.equal((await web(h, a, "/account", { method: "DELETE", body: { confirm: "delete my brain" } })).status, 204);
  const { data: hold } = await admin().from("username_holds").select("owner_id").eq("username", name).single();
  assert.equal(hold!.owner_id, null);
  assert.equal((await setName(await signUp(), name)).status, 409, "nobody can take a deleted friend's handle to pose as them");
});

test("two accounts can't race to claim lookalikes", async () => {
  const [a, b] = await Promise.all([signUp(), signUp()]);
  const name = handle("r");
  const [x, y] = await Promise.all([setName(a, name), setName(b, name.replace(/^r/, "r_"))]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
});
