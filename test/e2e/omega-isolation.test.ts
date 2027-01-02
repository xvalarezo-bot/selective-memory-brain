// Omega: isolation between accounts. Two accounts that will become friends
// (Ana and Ben) and an unrelated third (Cal), with synthetic memories each.
// Whatever Omega adds, no account may read another's memories through any
// door: the web API, MCP, search, recall, sweep, export, or the database's
// own REST API with a signed-in user's or the public key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mcp, personalToken, signUp, startServer, web, withUsername, type Harness, type User } from "./harness.js";

let h: Harness; let ana: User; let ben: User; let cal: User; let anaName: string; let benName: string;
const SECRET = { ana: "zebrafinch lighthouse plan", ben: "quokka harbour recipe", cal: "narwhal orchard ledger" };

before(async () => {
  h = await startServer({ sharing: true });
  [ana, ben, cal] = await Promise.all([signUp(), signUp(), signUp()]);
  [anaName, benName] = await Promise.all([withUsername(h, ana), withUsername(h, ben), withUsername(h, cal)]);
  for (const [u, words] of [[ana, SECRET.ana], [ben, SECRET.ben], [cal, SECRET.cal]] as const) {
    const r = await web(h, u, "/memories", { body: { summary: `Synthetic note about ${words}`, cues: [words] } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
});
after(async () => { await h.stop(); });

const others = (u: User) => Object.entries(SECRET).filter(([k]) => k !== (u === ana ? "ana" : u === ben ? "ben" : "cal")).map(([, v]) => v);

test("the web API shows each account only its own memories", async () => {
  for (const u of [ana, ben, cal]) {
    const all = JSON.stringify([
      (await web(h, u, "/memories")).body,
      ...await Promise.all(others(u).map(async w => (await web(h, u, `/search?q=${encodeURIComponent(w)}`)).body)),
      ...await Promise.all(others(u).map(async w => (await web(h, u, "/sweep", { body: { message: w } })).body)),
      (await web(h, u, "/export")).body,
    ]);
    for (const w of others(u)) assert.ok(!all.includes(w), `${w} never reaches another account`);
  }
});

test("MCP shows each account only its own memories", async () => {
  for (const u of [ana, ben, cal]) {
    const c = await mcp(h, (await personalToken(h, u)).token);
    const session = /session_id: (\S+)/.exec((await c.call("brain_wake", {})).text)![1];
    for (const w of others(u)) {
      assert.match((await c.call("brain_sweep", { message: w, session_id: session })).text, /nothing woke/);
      assert.doesNotMatch((await c.call("brain_recall", { query: w })).text, new RegExp(w));
    }
    await c.close();
  }
});

test("a profile shows only the caller's own username, never an email or an id", async () => {
  const p = await web(h, ana, "/profile");
  assert.deepEqual(Object.keys(p.body).sort(), ["can_rename_at", "previous_until", "previous_username", "requests_qr_only", "username"]);
  assert.ok(!JSON.stringify(p.body).includes(ana.email));
});

/** Calls the database's REST API directly, as anon or as a signed-in user. */
async function rest(key: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { apikey: process.env.SUPABASE_ANON_KEY!, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const OMEGA_TABLES = ["profiles", "username_holds", "friendships", "blocks", "friend_requests", "friend_sent", "social_attempts", "friend_invites", "memory_shares", "memory_provenance", "friend_holds", "library_requests"];
const OMEGA_RPCS: [string, Record<string, unknown>][] = [
  ["friend_hold_create", { p_owner: "00000000-0000-0000-0000-000000000000", p_target: "abc", p_asked_by: "x", p_cap: 1 }],
  ["library_ask", { p_owner: "00000000-0000-0000-0000-000000000000", p_grant: "00000000-0000-0000-0000-000000000000", p_asked_by: "x", p_daily: 1 }],
  ["library_approve", { p_owner: "00000000-0000-0000-0000-000000000000", p_request: "00000000-0000-0000-0000-000000000000", p_page_size: 1, p_minutes: 1 }],
  ["library_page", { p_owner: "00000000-0000-0000-0000-000000000000", p_grant: "00000000-0000-0000-0000-000000000000", p_token: "00000000-0000-0000-0000-000000000000", p_request: "00000000-0000-0000-0000-000000000000", p_page: 1 }],
  ["share_send", { p_sender: "00000000-0000-0000-0000-000000000000", p_recipient: "00000000-0000-0000-0000-000000000000", p_memory: "00000000-0000-0000-0000-000000000000", p_status: "pending", p_sent_by: "x", p_daily: 1, p_pending_cap: 1 }],
  ["share_release", { p_sender: "00000000-0000-0000-0000-000000000000", p_share: "00000000-0000-0000-0000-000000000000" }],
  ["share_accept", { p_owner: "00000000-0000-0000-0000-000000000000", p_share: "00000000-0000-0000-0000-000000000000", p_actor: "x", p_stage: false, p_announce: false, p_summary: "x", p_summary_norm: "x", p_body: null, p_salience: 0.5, p_cues: [], p_max: 0 }],
  ["share_decline", { p_owner: "00000000-0000-0000-0000-000000000000", p_share: "00000000-0000-0000-0000-000000000000", p_actor: "x" }],
  ["share_cancel", { p_sender: "00000000-0000-0000-0000-000000000000", p_share: "00000000-0000-0000-0000-000000000000" }],
  ["share_undo", { p_owner: "00000000-0000-0000-0000-000000000000", p_share: "00000000-0000-0000-0000-000000000000" }],
  ["social_close_pair", { p_a: "00000000-0000-0000-0000-000000000000", p_b: "00000000-0000-0000-0000-000000000000" }],
  ["friend_invite_create", { p_owner: "00000000-0000-0000-0000-000000000000", p_kind: "link", p_token_hash: "0".repeat(64), p_minutes: 1, p_daily: 1 }],
  ["friend_invite_live", { p_token_hash: "0".repeat(64) }],
  ["friend_invite_peek", { p_user: "00000000-0000-0000-0000-000000000000", p_token_hash: "0".repeat(64), p_daily: 1 }],
  ["friend_invite_redeem", { p_user: "00000000-0000-0000-0000-000000000000", p_token_hash: "0".repeat(64), p_daily: 1, p_pending_cap: 1 }],
  ["username_set", { p_owner: "00000000-0000-0000-0000-000000000000", p_username: "abcdef" }],
  ["username_owner", { p_username: "abcdef" }],
  ["social_account_by_email", { p_email: "someone@example.com" }],
  ["friend_request_send", { p_sender: "00000000-0000-0000-0000-000000000000", p_via: "username", p_target: "abcdef", p_daily: 0, p_pending_cap: 0 }],
  ["friend_request_accept", { p_owner: "00000000-0000-0000-0000-000000000000", p_request: "00000000-0000-0000-0000-000000000000" }],
  ["friend_block", { p_owner: "00000000-0000-0000-0000-000000000000", p_target: "00000000-0000-0000-0000-000000000001" }],
  ["friend_remove", { p_owner: "00000000-0000-0000-0000-000000000000", p_friend: "00000000-0000-0000-0000-000000000001" }],
];

test("Omega's tables and functions are closed to the public key and to signed-in users", async () => {
  for (const [who, key] of [["anon", process.env.SUPABASE_ANON_KEY!], ["a signed-in user", cal.jwt]] as const) {
    for (const t of OMEGA_TABLES) {
      const r = await rest(key, `${t}?select=*`);
      assert.ok(r.status === 401 || r.status === 403, `${who} can't read ${t} (got ${r.status} ${JSON.stringify(r.body)})`);
      const w = await rest(key, t, { body: {} });
      assert.ok(w.status === 401 || w.status === 403, `${who} can't write ${t} (got ${w.status})`);
    }
    for (const [fn, args] of OMEGA_RPCS) {
      const r = await rest(key, `rpc/${fn}`, { body: args });
      assert.ok(r.status === 401 || r.status === 403 || r.status === 404, `${who} can't call ${fn} (got ${r.status} ${JSON.stringify(r.body)})`);
    }
  }
});

test("friends with a share waiting, and after it is accepted, still read nothing else of each other's", async () => {
  // Ana and Ben become friends. Ana keeps one memory to herself and shares another.
  assert.equal((await web(h, ana, "/friends/requests", { body: { username: benName } })).status, 202);
  const req = (await web(h, ben, "/friends")).body.incoming[0];
  assert.equal((await web(h, ben, `/friends/requests/${req.id}/accept`, { body: {} })).status, 200);
  const KEPT = "pangolin teacup sonnet", SENT = "axolotl lantern cipher";
  await web(h, ana, "/memories", { body: { summary: `Synthetic note about ${KEPT}`, cues: [KEPT] } });
  const sent = await web(h, ana, "/memories", { body: { summary: `Synthetic note about ${SENT}`, cues: [SENT] } });
  const s = await web(h, ana, "/shares", { body: { friend: benName, memory_id: sent.body.id } });
  assert.equal(s.status, 201, JSON.stringify(s.body));

  /** Everything an account can read about memories, by web and by MCP. */
  const everything = async (u: User, words: string[]) => {
    const c = await mcp(h, (await personalToken(h, u)).token);
    const wake = (await c.call("brain_wake", {})).text;
    const session = /session_id: (\S+)/.exec(wake)![1];
    const out = [
      wake,
      (await c.call("brain_shares_list")).text,
      (await c.call("brain_friends_list")).text,
      ...await Promise.all(words.map(async w => (await c.call("brain_sweep", { message: w, session_id: session })).text)),
      ...await Promise.all(words.map(async w => (await c.call("brain_recall", { query: w })).text)),
    ];
    await c.close();
    for (const path of ["/memories", "/memories?status=staged", "/memories?status=archived", "/dreams", "/shares", "/friends", "/export", "/me"])
      out.push(JSON.stringify((await web(h, u, path)).body));
    for (const w of words) {
      out.push(JSON.stringify((await web(h, u, `/search?q=${encodeURIComponent(w)}`)).body));
      out.push(JSON.stringify((await web(h, u, "/sweep", { body: { message: w } })).body));
    }
    return out.join("\n");
  };

  // Before Ben accepts, the waiting share shows him who and what kind, never its words.
  let ben1 = await everything(ben, [KEPT, SENT, SECRET.ana, SECRET.cal]);
  for (const w of [KEPT, SENT, SECRET.ana, SECRET.cal]) assert.ok(!ben1.includes(w), `Ben can't read "${w}" before accepting`);
  // Cal, unrelated, can't see, preview or accept it.
  const sid = s.body.id as string;
  assert.ok([403, 404].includes((await web(h, cal, `/shares/${sid}/preview`)).status));
  assert.ok([403, 404].includes((await web(h, cal, `/shares/${sid}/accept`, { body: {} })).status));
  const cal1 = await everything(cal, [KEPT, SENT, SECRET.ana, SECRET.ben]);
  for (const w of [KEPT, SENT, SECRET.ana, SECRET.ben]) assert.ok(!cal1.includes(w), `Cal never reads "${w}"`);

  // Once Ben accepts, the one shared memory is his copy; nothing else of Ana's comes with it.
  assert.equal((await web(h, ben, `/shares/${sid}/accept`, { body: {} })).status, 200);
  ben1 = await everything(ben, [KEPT, SENT, SECRET.ana]);
  assert.ok(ben1.includes(SENT), "Ben has his copy");
  for (const w of [KEPT, SECRET.ana]) assert.ok(!ben1.includes(w), `Ben still can't read "${w}"`);
  const ana1 = await everything(ana, [SECRET.ben, SECRET.cal]);
  for (const w of [SECRET.ben, SECRET.cal]) assert.ok(!ana1.includes(w), `Ana can't read "${w}"`);
  const cal2 = await everything(cal, [KEPT, SENT, SECRET.ana, SECRET.ben]);
  for (const w of [KEPT, SENT, SECRET.ana, SECRET.ben]) assert.ok(!cal2.includes(w), `Cal still never reads "${w}"`);
});
