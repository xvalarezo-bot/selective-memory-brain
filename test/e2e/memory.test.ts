import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";
import { TOOL_NAMES, READ_ONLY_TOOL_NAMES } from "../../src/mcp.js";

let h: Harness; let alice: User; let bob: User;
before(async () => { h = await startServer(); [alice, bob] = await Promise.all([signUp(), signUp()]); });
after(async () => { await h.stop(); });

test("an AI app connects over MCP and sees exactly the brain tools", async () => {
  const { token } = await personalToken(h, alice);
  const c = await mcp(h, token);
  const { tools } = await c.client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), [...TOOL_NAMES].sort());
  await c.close();
});

test("wake, write, sweep by cue, dedupe, recall, forget", async () => {
  const { token } = await personalToken(h, alice);
  const c = await mcp(h, token);

  const wake = await c.call("brain_wake", { actor: "Claude" });
  assert.match(wake.text, /last session: none/);
  const session = /session_id: (\S+)/.exec(wake.text)![1];

  const w = await c.call("brain_write", { actor: "Claude", memories: [
    { summary: "Favourite beach snack is salt water taffy", cues: ["salt water taffy", "beach snacks"], salience: 0.6 },
    { summary: "Always answer in short paragraphs", type: "procedural", cues: ["writing style"], salience: 0.9 },
  ] });
  assert.equal(w.isError, false, w.text);
  const [taffyId, ruleId] = idsIn(w.text);

  const hit = await c.call("brain_sweep", { message: "Any ideas for beach snacks this weekend?", session_id: session });
  assert.match(hit.text, /salt water taffy/);
  assert.match(hit.text, /exact cue/);

  const again = await c.call("brain_sweep", { message: "More beach snacks please", session_id: session });
  assert.match(again.text, /\(nothing woke\)/, "a memory wakes once per session");

  const unrelated = await c.call("brain_sweep", { message: "Remind me how to file my quarterly taxes", session_id: session });
  assert.match(unrelated.text, /\(nothing woke\)/, "nothing loads unless cued");

  const otherSession = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
  const fuzzy = await c.call("brain_sweep", { message: "I could go for some salt-water TAFFY", session_id: otherSession });
  assert.match(fuzzy.text, /salt water taffy/, "punctuation and case don't matter");

  const wake2 = await c.call("brain_wake", { actor: "Claude" });
  assert.doesNotMatch(wake2.text, /Always answer in short paragraphs/, "an app's rule is not a standing rule until the owner approves it");
  assert.match(wake2.text, /last session: .* ago/);
  assert.equal((await web(h, alice, `/memories/${ruleId}/standing-rule`, { body: { approved: true } })).body.owner_approved, true);
  const wake3 = await c.call("brain_wake", { actor: "Claude" });
  assert.match(wake3.text, /standing rules \(approved by the owner\):\n<<<memory data[^\n]*\n- \[[0-9a-f-]+\] Always answer in short paragraphs/);

  const full = await c.call("brain_recall", { id: taffyId });
  assert.match(full.text, /Favourite beach snack/);
  assert.match(full.text, /recalled 2/i);
  const search = await c.call("brain_recall", { query: "taffy" });
  assert.match(search.text, new RegExp(taffyId));

  const merged = await c.call("brain_write", { memories: [{ summary: "favourite beach snack is Salt Water Taffy!", cues: ["candy"] }] });
  assert.match(merged.text, /^merged/);

  assert.match((await c.call("brain_forget", { id: taffyId })).text, /archived/);
  const gone = await c.call("brain_sweep", { message: "salt water taffy" });
  assert.match(gone.text, /\(nothing woke\)/);
  await c.close();
});

test("recall works by meaning, not only exact words", async () => {
  const u = await signUp();
  const c = await mcp(h, (await personalToken(h, u)).token);
  await c.call("brain_write", { memories: [{ summary: "Allergic to peanuts, avoid peanut sauces", cues: ["peanut allergy"] }] });
  // No cue phrase appears word for word here, so only the meaning path can match.
  // (The tests use the offline "hash" embedder; real deploys use MiniLM, which matches looser paraphrases.)
  const r = await c.call("brain_sweep", { message: "allergic to peanuts here, is the sauce safe?" });
  assert.match(r.text, /Allergic to peanuts/);
  assert.match(r.text, /semantic/);
  await c.close();
});

test("memories are private to their owner", async () => {
  const a = await mcp(h, (await personalToken(h, alice)).token);
  const saved = await a.call("brain_write", { memories: [{ summary: "Secret project codename is Bluebird", cues: ["bluebird"] }] });
  const [id] = idsIn(saved.text);
  await a.close();

  const b = await mcp(h, (await personalToken(h, bob)).token);
  assert.match((await b.call("brain_sweep", { message: "tell me about bluebird" })).text, /\(nothing woke\)/);
  assert.equal((await b.call("brain_recall", { id })).isError, true);
  assert.match((await b.call("brain_recall", { query: "bluebird" })).text, /no memories matched/);
  assert.equal((await b.call("brain_forget", { id })).isError, true);
  await b.close();
  assert.equal((await web(h, bob, `/memories/${id}`)).status, 404);
  assert.equal((await web(h, bob, `/memories/${id}`, { method: "DELETE" })).status, 404);

  // Straight to the database API: row-level security hides other people's rows,
  // and anonymous callers see nothing at all.
  const asBob = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${bob.jwt}` } }, auth: { persistSession: false } });
  const { data: bobRows } = await asBob.from("memories").select("id").eq("id", id);
  assert.deepEqual(bobRows, []);
  const { data: tokRows, error: tokErr } = await asBob.from("access_tokens").select("id");
  assert.ok(tokErr || tokRows?.length === 0);
  const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
  const { data: anonRows, error: anonErr } = await anon.from("memories").select("id");
  assert.ok(anonErr || anonRows?.length === 0);
  const { error: rpcErr } = await anon.rpc("brain_touch_memories", { p_owner: alice.id, p_ids: [id] });
  assert.ok(rpcErr, "anon may not call the service functions");
  const asAlice = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${alice.jwt}` } }, auth: { persistSession: false } });
  const { data: aliceRows } = await asAlice.from("memories").select("id").eq("id", id);
  assert.equal(aliceRows?.length, 1);

  // Owners can read their rows directly but can't change them that way: every
  // change goes through the server, which enforces pause, limits and cue rules.
  const ins = await asAlice.from("memories").insert({ owner_id: alice.id, summary: "sneaky", actor: "x" }).select("id");
  assert.ok(ins.error || !ins.data?.length, "direct insert must be refused");
  const upd = await asAlice.from("memories").update({ summary: "changed" }).eq("id", id).select("id");
  assert.ok(upd.error || !upd.data?.length, "direct update must be refused");
  const del = await asAlice.from("memory_cues").delete().eq("memory_id", id).select("id");
  assert.ok(del.error || !del.data?.length, "direct cue delete must be refused");
  const setPause = await asAlice.from("brain_settings").upsert({ owner_id: alice.id, paused: true }).select("owner_id");
  assert.ok(setPause.error || !setPause.data?.length, "direct settings write must be refused");
  const { data: stillThere } = await asAlice.from("memories").select("summary").eq("id", id).single();
  assert.equal(stillThere?.summary, "Secret project codename is Bluebird");
  const anonSettings = await anon.from("brain_settings").select("owner_id");
  assert.ok(anonSettings.error || anonSettings.data?.length === 0);
});

test("tokens: bad ones are refused, read-only ones can't write, revoked ones stop working", async () => {
  const noToken = await fetch(`${h.base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(noToken.status, 401);
  assert.match(noToken.headers.get("www-authenticate") ?? "", /resource_metadata=/);
  const fake = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: "Bearer smb_pat_nope", "Content-Type": "application/json" }, body: "{}" });
  assert.equal(fake.status, 401);

  const ro = await personalToken(h, alice, "read", "Reader");
  const c = await mcp(h, ro.token);
  const names = (await c.client.listTools()).tools.map(t => t.name).sort();
  assert.deepEqual(names, [...READ_ONLY_TOOL_NAMES].sort());
  const denied = await c.call("brain_write", { memories: [{ summary: "x", cues: ["x"] }] });
  assert.equal(denied.isError, true);
  assert.equal((await web(h, alice, "/search?q=x")).body.hits.filter((x: any) => x.summary === "x").length, 0);
  await c.close();

  // ?token= works for apps that can't set headers, but only with a token that
  // lasts 30 days or less: full URLs end up in server logs.
  const inUrl = (tok: string, param = "token") => fetch(`${h.base}/mcp?${param}=${tok}`, { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  const month = await personalToken(h, alice, "read", "Month", 30);
  assert.equal((await inUrl(month.token)).status, 200, "a 30-day token works in the URL");
  assert.equal((await inUrl(month.token, "key")).status, 200, "also as ?key=");
  for (const days of [90, 365, 0]) {
    const long = days === 90 ? ro : await personalToken(h, alice, "read", `Long ${days}`, days);
    const refused = await inUrl(long.token);
    assert.equal(refused.status, 401, `a ${days || "never"}-day token is refused in the URL`);
    assert.match((await refused.json()).error.message, /Authorization header, not in the address/);
    assert.equal((await inUrl(long.token, "key")).status, 401);
    const viaHeader = await mcp(h, long.token);
    assert.ok((await viaHeader.client.listTools()).tools.length > 0, "the header always works");
    await viaHeader.close();
  }
  const forever = await personalToken(h, alice, "read", "Forever", 0);
  assert.equal(forever.expires_at, null);
  assert.equal((await web(h, alice, "/tokens", { body: { name: "bad", expires_in_days: 7 } })).status, 400);

  assert.equal((await web(h, alice, `/tokens/${ro.id}`, { method: "DELETE" })).status, 204);
  const after = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${ro.token}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(after.status, 401);
  const list = await web(h, alice, "/tokens");
  assert.ok(!list.body.personal.some((t: any) => t.id === ro.id));
  assert.ok(!JSON.stringify(list.body).includes("smb_pat_"), "token values are never listed");
});

async function sessionCount(u: User) {
  const admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false } });
  const { count, error } = await admin.from("brain_sessions").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.ifError(error);
  return count ?? 0;
}

test("pausing stops recall, saving and the meeting room until resumed", async () => {
  const u = await signUp();
  const c = await mcp(h, (await personalToken(h, u)).token);
  const [dogId] = idsIn((await c.call("brain_write", { memories: [{ summary: "Dog is called Biscuit", cues: ["my dog"] }] })).text);
  const opened = await c.call("brain_room_open", { topic: "Holiday plans" });
  const roomId = /room ([0-9a-f-]{36})/.exec(opened.text)![1];
  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { paused: true } })).body.paused, true);

  const sweep = await c.call("brain_sweep", { message: "walking my dog" });
  assert.match(sweep.text, /paused/);
  assert.doesNotMatch(sweep.text, /Biscuit|meeting room|Holiday/);
  const sessionsBefore = await sessionCount(u);
  const wake = await c.call("brain_wake");
  assert.match(wake.text, /PAUSED/);
  assert.doesNotMatch(wake.text, /meeting room|Holiday/);
  // Nothing about the memory leaks while paused: no count, no last session, no session recorded.
  assert.doesNotMatch(wake.text, /memories:|last session|session_id/);
  assert.equal(await sessionCount(u), sessionsBefore);
  for (const [tool, args] of [
    ["brain_write", { memories: [{ summary: "x", cues: ["y"] }] }],
    ["brain_recall", { id: dogId }],
    ["brain_recall", { query: "dog" }],
    ["brain_forget", { id: dogId }],
    ["brain_room_open", { topic: "Another" }],
    ["brain_room_read", { room_id: roomId }],
    ["brain_room_post", { room_id: roomId, content: "My turn\nInput\nhi\nReady: yes\nHandoff: none" }],
    ["brain_room_close", { room_id: roomId, summary: "done", cues: ["holiday"] }],
  ] as const) {
    const r = await c.call(tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, `${tool} must be refused while paused`);
    assert.match(r.text, /paused/);
    assert.doesNotMatch(r.text, /Biscuit/);
  }
  // Nothing changed while paused, and the owner can still see everything in the web app.
  assert.equal((await web(h, u, `/memories/${dogId}`)).body.status, "active");
  assert.equal((await web(h, u, `/rooms/${roomId}`)).body.turns.length, 0);

  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
  assert.match((await c.call("brain_sweep", { message: "walking my dog" })).text, /Biscuit/);
  assert.equal((await c.call("brain_recall", { id: dogId })).isError, false);
  assert.equal((await c.call("brain_room_read", { room_id: roomId })).isError, false);
  await c.close();
});

test("a read-only app doesn't use up reminders, strengthen memories or mark itself present in a room", async () => {
  const u = await signUp();
  const w = await mcp(h, (await personalToken(h, u)).token);
  const [id] = idsIn((await w.call("brain_write", { memories: [
    { summary: "Renew the passport", cues: ["passport"], remind_at: new Date(Date.now() - 60_000).toISOString() },
  ] })).text);
  const opened = await w.call("brain_room_open", { topic: "Read-only check" });
  const roomId = /room ([0-9a-f-]{36})/.exec(opened.text)![1];
  const before = (await web(h, u, `/memories/${id}`)).body;

  const r = await mcp(h, (await personalToken(h, u, "read", "Reader")).token);
  const wake = await r.call("brain_wake");
  assert.match(wake.text, /reminders due:\n<<<memory data[^\n]*\n- \[.*\] Renew the passport/);
  const sid = /session_id: (\S+)/.exec(wake.text)![1];
  assert.doesNotMatch((await r.call("brain_sweep", { message: "hello", session_id: sid })).text, /Renew/, "not repeated in the same chat");
  assert.match((await r.call("brain_sweep", { message: "my passport", session_id: sid })).text, /\(nothing woke\)|Renew/);
  assert.equal((await r.call("brain_room_read", { room_id: roomId })).isError, false);
  await r.close();

  const after = (await web(h, u, `/memories/${id}`)).body;
  assert.equal(after.fire_count, before.fire_count, "read-only recall doesn't strengthen");
  assert.equal(after.strength, before.strength);
  const room = (await web(h, u, `/rooms/${roomId}`)).body;
  assert.ok(!room.presence.some((p: any) => p.actor === "Reader"), "read-only reader leaves no presence");
  // The writing app still gets the reminder, because the reader didn't use it up.
  assert.match((await w.call("brain_wake")).text, /Renew the passport/);
  await w.close();
});

test("an app can't pose as the chair or as another app", async () => {
  const u = await signUp();
  const c = await mcp(h, (await personalToken(h, u, "write", "ChatGPT")).token);
  const opened = await c.call("brain_room_open", { topic: "Names", actor: "chair" });
  const roomId = /room ([0-9a-f-]{36})/.exec(opened.text)![1];
  assert.match(opened.text, /opened by "ChatGPT"/);
  await c.call("brain_room_post", { room_id: roomId, actor: "Claude", content: "My turn\nInput\nhi\nReady: yes\nHandoff: none" });
  const read = await c.call("brain_room_read", { room_id: roomId });
  assert.match(read.text, /#1 Claude \(via ChatGPT\) \[TURN\]/);
  const [mid] = idsIn((await c.call("brain_write", { actor: "Owner", memories: [{ summary: "Name test", cues: ["name test"] }] })).text);
  assert.equal((await web(h, u, `/memories/${mid}`)).body.actor, "ChatGPT");
  await c.close();
});

test("a reminder surfaces once after its time", async () => {
  const u = await signUp();
  const c = await mcp(h, (await personalToken(h, u)).token);
  const w = await c.call("brain_write", { memories: [{ summary: "Call the dentist to move the cleaning", cues: ["dentist"], remind_at: new Date(Date.now() - 60_000).toISOString() }] });
  assert.equal(w.isError, false, w.text);
  const first = await c.call("brain_wake");
  assert.match(first.text, /reminders due:\n<<<memory data[^\n]*\n- \[.*\] Call the dentist/);
  assert.doesNotMatch((await c.call("brain_wake")).text, /reminders due/);
  await c.close();
});

test("the web API lists, edits, archives, searches, previews recall, imports, exports and deletes", async () => {
  const u = await signUp();
  const me = await web(h, u, "/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.settings.onboarded, false);
  assert.equal(me.body.mcp_url, `${h.base}/mcp`);

  const created = await web(h, u, "/memories", { body: { summary: "Prefers aisle seats on long flights", cues: ["aisle seat", "long flight"] } });
  assert.equal(created.status, 201);
  const id = created.body.id;
  assert.equal(created.body.memory.actor, "web");
  assert.ok(created.body.memory.cues.some((c: any) => c.auto), "the summary is also a cue by meaning");

  const edited = await web(h, u, `/memories/${id}`, { method: "PATCH", body: { summary: "Prefers window seats on long flights", cues: ["window seat"] } });
  assert.equal(edited.status, 200);
  const preview = await web(h, u, "/sweep", { body: { message: "booking a window seat for Tokyo" } });
  assert.equal(preview.body.hits[0].id, id);
  const stillFresh = await web(h, u, `/memories/${id}`);
  assert.equal(stillFresh.body.fire_count, 0, "a preview does not count as a recall");
  assert.equal((await web(h, u, "/search?q=window")).body.hits[0].id, id);

  await web(h, u, `/memories/${id}`, { method: "PATCH", body: { status: "archived" } });
  assert.equal((await web(h, u, "/memories?status=archived")).body.memories.length, 1);
  assert.equal((await web(h, u, "/memories")).body.memories.length, 0);
  await web(h, u, `/memories/${id}`, { method: "PATCH", body: { status: "active" } });

  const exported = await web(h, u, "/export");
  assert.equal(exported.body.format, "selective-memory-brain/v2");
  assert.equal(exported.body.memories.length, 1);

  const v = await signUp();
  const imported = await web(h, v, "/import", { body: exported.body });
  assert.deepEqual(imported.body, { imported: 1, merged: 0, skipped: 0, links: 0, links_skipped: 0, dream_rejections: 0 });
  assert.equal((await web(h, v, "/sweep", { body: { message: "window seat please" } })).body.hits.length, 1);

  assert.equal((await web(h, u, "/settings", { method: "PATCH", body: { onboarded: true } })).body.onboarded, true);
  assert.equal((await web(h, u, `/memories/${id}`, { method: "DELETE" })).status, 204);
  assert.equal((await web(h, u, `/memories/${id}`)).status, 404);
  assert.equal((await web(h, u, "/memories", { body: { summary: "no cues" } })).status, 400);
  assert.equal((await web(h, null, "/me")).status, 401);
});

test("deleting the account removes everything it owned", async () => {
  const u = await signUp();
  const { token } = await personalToken(h, u);
  await web(h, u, "/memories", { body: { summary: "Temporary fact", cues: ["temp"] } });
  assert.equal((await web(h, u, "/account", { method: "DELETE", body: {} })).status, 400, "needs the confirm phrase");
  assert.equal((await web(h, u, "/account", { method: "DELETE", body: { confirm: "delete my brain" } })).status, 204);
  const admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false } });
  const { count } = await admin.from("memories").select("id", { count: "exact", head: true }).eq("owner_id", u.id);
  assert.equal(count, 0);
  const r = await fetch(`${h.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
});

test("the plan limit hook caps memories per account", async () => {
  const capped = await startServer({ maxMemories: 2 });
  try {
    const u = await signUp();
    const c = await mcp(capped, (await personalToken(capped, u)).token);
    await c.call("brain_write", { memories: [{ summary: "note one", cues: ["a1"] }, { summary: "note two", cues: ["a2"] }] });
    const third = await c.call("brain_write", { memories: [{ summary: "note three", cues: ["a3"] }] });
    assert.equal(third.isError, true);
    assert.match(third.text, /at most 2 active memories/);
    await c.close();
  } finally { await capped.stop(); }
});

test("export and the meeting room read past the 1000-row limit of one database request", async () => {
  const u = await signUp();
  const admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false } });
  const rows = Array.from({ length: 1205 }, (_, i) => ({ owner_id: u.id, summary: `Bulk memory ${i}`, summary_norm: `bulk memory ${i}`, actor: "e2e" }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await admin.from("memories").insert(rows.slice(i, i + 500));
    assert.equal(error, null);
  }
  const exp = await web(h, u, "/export");
  assert.equal(exp.status, 200);
  assert.equal(exp.body.memories.length, 1205);
  assert.equal(exp.body.count, 1205);

  const c = await mcp(h, (await personalToken(h, u)).token);
  const roomId = /room ([0-9a-f-]{36})/.exec((await c.call("brain_room_open", { topic: "Long room" })).text)![1];
  const turns = Array.from({ length: 1100 }, (_, i) => ({
    room_id: roomId, owner_id: u.id, seq: i + 1, actor: i === 1099 ? "Gemini" : "Claude", post_type: "TURN",
    content: `My turn\nInput\npoint ${i}\nReady: no\nHandoff: none`, ready: false, handoff: "none",
  }));
  turns[1098].ready = true; // Claude's latest TURN says ready
  for (let i = 0; i < turns.length; i += 500) {
    const { error } = await admin.from("room_turns").insert(turns.slice(i, i + 500));
    assert.equal(error, null);
  }
  const view = await web(h, u, `/rooms/${roomId}`);
  assert.equal(view.body.turns.length, 1100);
  assert.equal(view.body.consensus.detail, "waiting on Gemini", "consensus sees the turns past row 1000");
  const read = await c.call("brain_room_read", { room_id: roomId });
  assert.match(read.text, /#1100 Gemini/);
  await c.close();
});

test("a short phrase shared by many memories doesn't crowd out the one a long message is about", async () => {
  const carol = await signUp();
  const { token } = await personalToken(h, carol);
  const c = await mcp(h, token);
  const crowd = [
    "Booked the team dinner at the harbour restaurant",
    "Renewed the office printer lease for two years",
    "Painted the spare bedroom a pale green colour",
    "Moved the weekly standup from Monday to Tuesday",
    "Ordered winter tyres for the delivery van",
    "Swapped the kitchen kettle for a quieter model",
  ];
  const w = await c.call("brain_write", { actor: "Claude", memories: [
    ...crowd.map(summary => ({ summary, cues: ["project falcon", summary.toLowerCase().split(" ").slice(1, 4).join(" ")] })),
    { summary: "Safety board approved the falcon launch checklist after the second inspection",
      cues: ["safety board approved launch checklist", "second inspection of the launch checklist"] },
  ] });
  assert.equal(w.isError, false, w.text);
  const ids = idsIn(w.text);
  assert.equal(ids.length, 7, "seven separate memories");
  const target = ids[6];

  // The message holds the shared two-word cue, so all six crowd memories match
  // it word for word; before, those exact hits filled all five places.
  const asked = await c.call("brain_sweep", {
    message: "For project falcon, did the safety board approve the launch checklist after the second inspection?",
  });
  assert.ok(asked.text.includes(target), `the checklist memory wakes: ${asked.text}`);

  // A message that is exactly a cue still wakes every memory that carries it.
  const exact = await c.call("brain_sweep", { message: "project falcon" });
  assert.equal(ids.slice(0, 6).filter(id => exact.text.includes(id)).length, 5, "five of the six, the sweep limit");
  await c.close();
});

test("a long chat keeps finding later matches once the top ones were shown, with no repeats", async () => {
  const dana = await signUp();
  const { token } = await personalToken(h, dana);
  const c = await mcp(h, token);
  const tags = ["amber", "birch", "cobalt", "dune", "ember", "fjord", "garnet", "harbor", "indigo", "juniper",
    "kestrel", "lagoon", "marble", "nectar", "orchid", "pewter", "quartz", "russet", "saffron", "tundra"];
  const w = await c.call("brain_write", { actor: "Claude", memories:
    tags.map(t => ({ summary: `Heron survey crate labelled ${t} went to shelf ${t}`, cues: ["project heron", `${t} crate`] })) });
  assert.equal(w.isError, false, w.text);
  const all = new Set(idsIn(w.text));
  assert.equal(all.size, 20, "twenty matching memories, more than the matcher's old window of fifteen");

  const session = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
  const other = /session_id: (\S+)/.exec((await c.call("brain_wake", { actor: "Claude" })).text)![1];
  const seen = new Set<string>();
  for (let round = 1; round <= 4; round++) {
    const r = await c.call("brain_sweep", { message: "project heron", session_id: session });
    const got = idsIn(r.text).filter(id => all.has(id));
    assert.equal(got.length, 5, `round ${round} surfaces five unseen matches: ${r.text}`);
    for (const id of got) { assert.ok(!seen.has(id), `round ${round} repeats ${id}`); seen.add(id); }
  }
  assert.equal(seen.size, 20, "every match surfaced once in this chat, the last five after the top fifteen were seen");
  assert.match((await c.call("brain_sweep", { message: "project heron", session_id: session })).text, /\(nothing woke\)/);

  // Another chat is unaffected by what this one saw.
  const fresh = await c.call("brain_sweep", { message: "project heron", session_id: other });
  assert.equal(idsIn(fresh.text).filter(id => all.has(id)).length, 5, "another chat starts from the top");
  await c.close();
});
