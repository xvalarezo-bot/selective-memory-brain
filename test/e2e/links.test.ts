// Memory links against the real server and local Supabase: the three tools
// across two apps, idempotent adds, account isolation and row-level security,
// pause, read-only connections, review, deleting and archiving memories,
// sleep and consolidation, the include_linked recall flag, the caps, and
// export and import. All data is synthetic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { idsIn, mcp, personalToken, signUp, startServer, web, type Harness, type User } from "./harness.js";

let h: Harness;
let admin: ReturnType<typeof createClient>;
before(async () => {
  h = await startServer();
  admin = createClient(h.cfg.supabaseUrl, h.cfg.supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });
});
after(async () => { await h.stop(); });

const WEEK = 7 * 864e5;
type App = Awaited<ReturnType<typeof mcp>>;
async function app(u: User, name = "Claude", scope: "read" | "write" = "write", on = h) {
  return mcp(on, (await personalToken(on, u, scope, name)).token);
}
/** Save memories with one made-up cue word each, so a message wakes exactly the one it names. */
async function remember(c: App, words: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < words.length; i += 25) {
    const r = await c.call("brain_write", { memories: words.slice(i, i + 25).map(w => ({ summary: `Synthetic: note about ${w}`, cues: [w] })) });
    assert.equal(r.isError, false, r.text);
    ids.push(...idsIn(r.text));
  }
  assert.equal(ids.length, words.length);
  return ids;
}
async function link(c: App, from: string, to: string, type: string, note?: string) {
  const r = await c.call("brain_link_add", { from, to, type, ...(note ? { note } : {}) });
  assert.equal(r.isError, false, r.text);
  return /link \[([0-9a-f-]{36})\]/.exec(r.text)![1];
}
async function linkRows(u: User): Promise<any[]> {
  const { data, error } = await admin.from("memory_links").select("*").eq("owner_id", u.id).order("created_at").order("id");
  assert.ifError(error);
  return data ?? [];
}
async function memRow(id: string): Promise<any> {
  const { data, error } = await admin.from("memories").select("id, status, strength, fire_count, last_fired_at").eq("id", id).single();
  assert.ifError(error);
  return data;
}
const neighborsPart = (text: string) => {
  const i = text.indexOf("linked neighbors");
  return i < 0 ? "" : text.slice(i, text.indexOf("Use brain_recall", i) >= 0 ? text.indexOf("Use brain_recall", i) : undefined);
};

test("one app links two memories, another lists the link from either end, and removing it twice is harmless", async () => {
  const u = await signUp();
  const claude = await app(u, "Claude");
  const chatgpt = await app(u, "ChatGPT");
  const [storm, leak] = await remember(claude, ["quorvex", "blandrift"]);

  const added = await claude.call("brain_link_add", { from: storm, to: leak, type: "caused", note: "Synthetic: the storm loosened a tile" });
  assert.equal(added.isError, false, added.text);
  assert.match(added.text, new RegExp(`^linked: link \\[.*\\] \\[${storm}\\] caused \\[${leak}\\] \\(note: Synthetic: the storm loosened a tile\\)$`));
  const linkId = /link \[([0-9a-f-]{36})\]/.exec(added.text)![1];

  const fromLeak = (await chatgpt.call("brain_link_list", { id: leak })).text;
  assert.match(fromLeak, new RegExp(`- link \\[${linkId}\\] caused: \\[${storm}\\] "Synthetic: note about quorvex" caused this; note: Synthetic: the storm loosened a tile; added by Claude`));
  const fromStorm = (await chatgpt.call("brain_link_list", { id: storm })).text;
  assert.match(fromStorm, new RegExp(`this caused \\[${leak}\\] "Synthetic: note about blandrift"`));

  // contradicts reads the same both ways: one row, whichever end it was added from.
  const c1 = await link(chatgpt, leak, storm, "contradicts");
  const c2 = await link(claude, storm, leak, "contradicts");
  assert.equal(c1, c2, "the same link, not a second one");
  const rows = await linkRows(u);
  assert.equal(rows.length, 2);
  const contra = rows.find(r => r.type === "contradicts");
  assert.ok(contra.from_id < contra.to_id, "stored once, smaller id first");
  assert.equal(contra.created_by, "ChatGPT");
  assert.equal(rows.find(r => r.type === "caused").created_by, "Claude");
  assert.match((await claude.call("brain_link_list", { id: storm })).text, new RegExp(`this contradicts \\[${leak}\\]`));
  assert.match((await claude.call("brain_link_list", { id: leak })).text, new RegExp(`this contradicts \\[${storm}\\]`));

  const r1 = await chatgpt.call("brain_link_remove", { id: linkId });
  assert.equal(r1.isError, false);
  assert.equal(r1.text, `removed link [${linkId}]`);
  const r2 = await claude.call("brain_link_remove", { id: linkId });
  assert.equal(r2.isError, false, "removing again is harmless");
  assert.match(r2.text, /already removed, or never existed; nothing changed/);
  assert.deepEqual((await linkRows(u)).map(r => r.type), ["contradicts"]);
  assert.equal((await memRow(storm)).status, "active", "the memories stay as they were");
  await claude.close(); await chatgpt.close();
});

test("adding the same link again returns it, even when apps retry at once; bad links are refused", async () => {
  const u = await signUp();
  const c = await app(u);
  const [a, b] = await remember(c, ["thrennick", "polvarine"]);
  const results = await Promise.all([1, 2, 3, 4].map(() => c.call("brain_link_add", { from: a, to: b, type: "supports", note: "Synthetic: once" })));
  assert.ok(results.every(r => !r.isError), results.map(r => r.text).join("\n"));
  assert.equal(results.filter(r => /^linked:/.test(r.text)).length, 1, "exactly one add creates it");
  assert.equal(results.filter(r => /^already linked, nothing changed/.test(r.text)).length, 3);
  assert.equal(new Set(results.map(r => /link \[([0-9a-f-]{36})\]/.exec(r.text)![1])).size, 1, "every retry returns the same link");
  const again = await c.call("brain_link_add", { from: b, to: a, type: "supports", note: "Synthetic: a different note" });
  assert.match(again.text, /^already linked, nothing changed/);
  assert.equal((await linkRows(u)).length, 1);
  assert.equal((await linkRows(u))[0].note, "Synthetic: once", "an existing link is not edited");
  // A different type between the same two memories is a different link.
  await link(c, a, b, "caused");
  assert.equal((await linkRows(u)).length, 2);

  const self = await c.call("brain_link_add", { from: a, to: a, type: "related" });
  assert.equal(self.isError, true);
  assert.match(self.text, /can't be linked to itself/);
  const bogus = await c.call("brain_link_add", { from: a, to: "00000000-0000-4000-8000-000000000000", type: "related" });
  assert.equal(bogus.isError, true);
  assert.match(bogus.text, /no memory with that id/);
  const badType = await c.call("brain_link_add", { from: a, to: b, type: "loves" }).catch((e: Error) => ({ isError: true, text: e.message }));
  assert.equal(badType.isError, true);
  const longNote = await c.call("brain_link_add", { from: a, to: b, type: "related", note: "x".repeat(301) }).catch((e: Error) => ({ isError: true, text: e.message }));
  assert.equal(longNote.isError, true);
  assert.equal((await web(h, u, "/links", { body: { from: a, to: b, type: "related", note: "x".repeat(301) } })).status, 400);
  assert.equal((await linkRows(u)).length, 2);
  await c.close();
});

test("another account's memories and links can't be linked, listed or removed, by apps, the web app or the database API", async () => {
  const alice = await signUp();
  const bob = await signUp();
  const a = await app(alice);
  const b = await app(bob);
  const [a1, a2] = await remember(a, ["wexmoral", "dunspeckle"]);
  const [b1] = await remember(b, ["corvantile"]);
  const aliceLink = await link(a, a1, a2, "part_of");

  for (const [from, to] of [[a1, a2], [b1, a1], [a1, b1]]) {
    const r = await b.call("brain_link_add", { from, to, type: "related" });
    assert.equal(r.isError, true, `${from} ${to}`);
    assert.match(r.text, /no memory with that id/);
  }
  const list = await b.call("brain_link_list", { id: a1 });
  assert.equal(list.isError, true);
  assert.match(list.text, /no memory with that id/);
  assert.doesNotMatch(list.text, /wexmoral/);
  const rm = await b.call("brain_link_remove", { id: aliceLink });
  assert.match(rm.text, /nothing changed/);
  assert.equal((await web(h, bob, `/memories/${a1}/links`)).status, 404);
  assert.equal((await web(h, bob, "/links", { body: { from: a1, to: b1, type: "related" } })).status, 404);
  assert.equal((await web(h, bob, `/links/${aliceLink}`, { method: "DELETE" })).status, 404);
  assert.equal((await web(h, bob, `/links/${aliceLink}/approve`, { method: "POST" })).status, 404);
  assert.equal((await web(h, bob, `/links/${aliceLink}/reject`, { method: "POST" })).status, 404);
  assert.deepEqual((await web(h, bob, "/links/among", { body: { ids: [a1, a2] } })).body.links, []);
  assert.equal((await linkRows(alice)).length, 1, "Alice's link is still there");
  assert.equal((await linkRows(bob)).length, 0);

  // The database itself refuses a link between two accounts' memories.
  const cross = await (admin.from("memory_links") as any).insert({ owner_id: alice.id, from_id: a1, to_id: b1, type: "caused", created_by: "x" }).select("id");
  assert.ok(cross.error, "a cross-account link must be refused by the database");

  const as = (u: User) => createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey,
    { global: { headers: { Authorization: `Bearer ${u.jwt}` } }, auth: { persistSession: false } });
  assert.deepEqual((await as(bob).from("memory_links").select("id").eq("id", aliceLink)).data, [], "row-level security hides it from Bob");
  assert.equal((await as(alice).from("memory_links").select("id").eq("id", aliceLink)).data?.length, 1, "the owner can read her own");
  const anon = createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } });
  const anonRead = await anon.from("memory_links").select("id");
  assert.ok(anonRead.error || anonRead.data?.length === 0, "anonymous callers see none");
  const ins = await (as(alice).from("memory_links") as any).insert({ owner_id: alice.id, from_id: a2, to_id: a1, type: "caused", created_by: "x" }).select("id");
  assert.ok(ins.error || !ins.data?.length, "direct insert must be refused");
  const del = await as(alice).from("memory_links").delete().eq("id", aliceLink).select("id");
  assert.ok(del.error || !del.data?.length, "direct delete must be refused");
  const rpc = await as(alice).rpc("memory_link_add", {
    p_owner: alice.id, p_from: a2, p_to: a1, p_type: "caused", p_note: null, p_actor: "x", p_staged: false, p_max_per_memory: 0, p_max_per_account: 0,
  });
  assert.ok(rpc.error, "only the server may call the add function");
  assert.equal((await linkRows(alice)).length, 1);
  await a.close(); await b.close();
});

test("while paused, links are hidden from apps and can't be added or removed; the owner still sees them", async () => {
  const u = await signUp();
  const c = await app(u);
  const [a, b] = await remember(c, ["mirrowind", "sablekeep"]);
  const l = await link(c, a, b, "related");
  await web(h, u, "/settings", { method: "PATCH", body: { paused: true } });

  for (const [tool, args] of [
    ["brain_link_add", { from: b, to: a, type: "caused" }],
    ["brain_link_list", { id: a }],
    ["brain_link_remove", { id: l }],
  ] as const) {
    const r = await c.call(tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /paused/);
    assert.doesNotMatch(r.text, /sablekeep/);
  }
  const s = await c.call("brain_sweep", { message: "mirrowind", include_linked: true });
  assert.doesNotMatch(s.text, /sablekeep|linked neighbors/);
  const owner = await web(h, u, `/memories/${a}/links`);
  assert.equal(owner.status, 200);
  assert.equal(owner.body.links.length, 1, "the owner still sees links in the web app");
  assert.equal((await web(h, u, "/links", { body: { from: b, to: a, type: "caused" } })).status, 423);
  assert.equal((await web(h, u, `/links/${l}`, { method: "DELETE" })).status, 423);
  assert.equal((await linkRows(u)).length, 1);

  await web(h, u, "/settings", { method: "PATCH", body: { paused: false } });
  assert.equal((await c.call("brain_link_remove", { id: l })).isError, false);
  await c.close();
});

test("a read-only connection can list links but not add or remove them", async () => {
  const u = await signUp();
  const w = await app(u);
  const [a, b] = await remember(w, ["glimmerhaw", "tessbrook"]);
  const l = await link(w, a, b, "supports");
  const ro = await app(u, "Reader", "read");
  const names = (await ro.client.listTools()).tools.map(t => t.name);
  assert.ok(names.includes("brain_link_list"));
  for (const n of ["brain_link_add", "brain_link_remove"]) assert.ok(!names.includes(n), `${n} isn't offered`);
  assert.match((await ro.call("brain_link_list", { id: a })).text, /this supports .*tessbrook/);
  for (const [tool, args] of [["brain_link_add", { from: b, to: a, type: "caused" }], ["brain_link_remove", { id: l }]] as const) {
    const r = await ro.call(tool, args as Record<string, unknown>).catch((e: Error) => ({ isError: true, text: e.message }));
    assert.equal(r.isError, true, `${tool} must be refused`);
  }
  assert.equal((await linkRows(u)).length, 1);
  // A read-only sweep brings neighbors but strengthens nothing.
  const before = await memRow(b);
  assert.match(neighborsPart((await ro.call("brain_sweep", { message: "glimmerhaw", include_linked: true })).text), /tessbrook/);
  assert.equal((await memRow(b)).fire_count, before.fire_count);
  await w.close(); await ro.close();
});

test("with review on, a link an app adds waits for the owner; the owner's own never waits; a link whose memory was deleted can't be approved", async () => {
  const u = await signUp();
  const c = await app(u);
  const [a, b, x] = await remember(c, ["ombrelith", "fennispar", "kastrowel"]);
  await web(h, u, "/settings", { method: "PATCH", body: { review_writes: true } });

  const staged = await c.call("brain_link_add", { from: a, to: b, type: "caused", note: "Synthetic: waits" });
  assert.equal(staged.isError, false, staged.text);
  assert.match(staged.text, /^staged for review: link \[.*\][\s\S]*not on the graph or in recall until they approve it/);
  const sid = /link \[([0-9a-f-]{36})\]/.exec(staged.text)![1];
  assert.match((await c.call("brain_link_add", { from: a, to: b, type: "caused" })).text, /^already waiting for review/);
  const listed = (await c.call("brain_link_list", { id: a })).text;
  assert.match(listed, /\(no links\)/, "apps don't see it yet");
  assert.match(listed, /1 link added by apps waits for the owner's review/);
  assert.doesNotMatch((await c.call("brain_sweep", { message: "ombrelith", include_linked: true })).text, /fennispar/);
  assert.deepEqual((await web(h, u, "/links/among", { body: { ids: [a, b] } })).body.links, [], "not on the graph");
  assert.equal((await web(h, u, "/me")).body.link_staged_count, 1);
  const inbox = (await web(h, u, "/links/staged")).body.links;
  assert.deepEqual(inbox.map((l: any) => [l.id, l.type, l.from_summary, l.to_summary, l.created_by]),
    [[sid, "caused", "Synthetic: note about ombrelith", "Synthetic: note about fennispar", "Claude"]]);
  assert.equal((await web(h, u, `/memories/${a}/links`)).body.links[0].status, "staged", "the owner sees it waiting");

  // The owner's own links never wait.
  const own = await web(h, u, "/links", { body: { from: b, to: x, type: "related" } });
  assert.equal(own.status, 201);
  assert.equal(own.body.link.status, "active");

  const ok = await web(h, u, `/links/${sid}/approve`, { method: "POST" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "active");
  assert.match((await c.call("brain_link_list", { id: a })).text, /this caused .*fennispar/);
  assert.match(neighborsPart((await c.call("brain_sweep", { message: "ombrelith", include_linked: true })).text), /fennispar/);
  assert.equal((await web(h, u, `/links/${sid}/approve`, { method: "POST" })).status, 404, "approving twice");

  // Staged, then its memory is deleted before the owner gets to it.
  const s2 = /link \[([0-9a-f-]{36})\]/.exec((await c.call("brain_link_add", { from: x, to: a, type: "part_of" })).text)![1];
  assert.equal((await web(h, u, `/memories/${x}`, { method: "DELETE" })).status, 204);
  const late = await web(h, u, `/links/${s2}/approve`, { method: "POST" });
  assert.equal(late.status, 404);
  assert.match(late.body.error, /no link waiting for review with that id \(if one of its memories was deleted, the link was removed with it\)/);
  assert.equal((await web(h, u, `/links/${s2}/reject`, { method: "POST" })).status, 404);

  // Rejecting deletes it.
  const s3 = /link \[([0-9a-f-]{36})\]/.exec((await c.call("brain_link_add", { from: b, to: a, type: "supports" })).text)![1];
  assert.equal((await web(h, u, `/links/${s3}/reject`, { method: "POST" })).status, 204);
  assert.deepEqual((await linkRows(u)).map(r => [r.type, r.status]), [["caused", "active"]]);
  // An app adding a link that was waiting is not an approval.
  const s4 = /link \[([0-9a-f-]{36})\]/.exec((await c.call("brain_link_add", { from: a, to: b, type: "related" })).text)![1];
  assert.equal((await linkRows(u)).find(r => r.id === s4).status, "staged");
  // The owner adding it in the web app lets it in.
  const mine = await web(h, u, "/links", { body: { from: b, to: a, type: "related" } });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.link.id, s4);
  assert.equal(mine.body.link.status, "active");
  await c.close();
});

test("deleting a memory deletes its links; archiving keeps them, marked, and restoring brings the web back", async () => {
  const u = await signUp();
  const c = await app(u);
  const [hub, arch, gone] = await remember(c, ["peltrisk", "vonnamere", "halcyrith"]);
  await link(c, hub, arch, "related");
  await link(c, gone, hub, "caused");
  assert.equal((await web(h, u, `/memories/${gone}`, { method: "DELETE" })).status, 204);
  assert.deepEqual((await linkRows(u)).map(r => r.type), ["related"], "the deleted memory's link went with it");

  assert.equal((await c.call("brain_forget", { id: arch })).isError, false);
  assert.equal((await linkRows(u)).length, 1, "archiving keeps the link");
  const listed = (await c.call("brain_link_list", { id: hub })).text;
  assert.match(listed, /this is related to \[.*\] "Synthetic: note about vonnamere" \(the linked memory is archived\)/);
  assert.doesNotMatch(neighborsPart((await c.call("brain_sweep", { message: "peltrisk", include_linked: true })).text), /vonnamere/,
    "an archived memory doesn't come back through a link");
  await web(h, u, `/memories/${arch}`, { method: "PATCH", body: { status: "active" } });
  assert.doesNotMatch((await c.call("brain_link_list", { id: hub })).text, /archived/);
  assert.match(neighborsPart((await c.call("brain_sweep", { message: "peltrisk", include_linked: true })).text), /vonnamere/);
  await c.close();
});

test("sleep, decay and consolidation never touch links", async () => {
  const u = await signUp();
  const c = await app(u);
  const [a, b, d, e] = await remember(c, ["rostrevel", "ambleward", "ninkastle", "orrowfen"]);
  await link(c, a, b, "caused", "Synthetic: kept");
  await link(c, d, e, "contradicts");
  await link(c, a, d, "part_of");
  const before = await linkRows(u);
  const old = new Date(Date.now() - 20 * WEEK).toISOString();
  await (admin.from("memories") as any).update({ created_at: old, last_fired_at: old }).eq("owner_id", u.id);

  await c.call("brain_sleep");
  await (admin.from("brain_maintenance") as any).update({ last_decay_at: new Date(Date.now() - 8 * WEEK).toISOString() }).eq("owner_id", u.id);
  const strengthBefore = (await memRow(a)).strength;
  const sleep = await c.call("brain_sleep");
  const cycle = /sleep cycle (\S+)/.exec(sleep.text)![1];
  assert.ok((await memRow(a)).strength < strengthBefore, "decay ran on the memories");
  const merge = await c.call("brain_consolidate_commit", {
    cycle_id: cycle, merges: [{ ids: [d, e], summary: "Synthetic: ninkastle and orrowfen are one thing", cues: ["ninkastle", "orrowfen"] }],
  });
  assert.equal(merge.isError, false, merge.text);
  assert.equal((await memRow(d)).status, "archived", "the merge archived its sources");
  assert.deepEqual(await linkRows(u), before, "every link is exactly as it was");
  await c.close();
});

test("sweep and recall bring linked neighbors only when asked: one hop, marked, bounded, and only those strengthen", async () => {
  const u = await signUp();
  const c = await app(u);
  const words = ["zantharel", "quillomer", "brevistone", "drummaquel", "felloweth", "gristavane", "huvelmark", "ivorlunde",
    "jastrevel", "kolmerith", "lunnaveer", "mossenhall", "nethercomb", "opaldrine", "pellumar", "rhoswenna", "tarrowick"];
  const ids = await remember(c, words);
  const [root, n1, n2, n3, n4, n5, far] = ids;
  for (const n of [n1, n2, n3, n4, n5]) await link(c, root, n, "caused");
  await link(c, n1, far, "related");

  const fires = async () => Promise.all(ids.map(async id => (await memRow(id)).fire_count));
  const before = await fires();
  const plain = await c.call("brain_sweep", { message: "zantharel" });
  assert.doesNotMatch(plain.text, /linked neighbors|quillomer|brevistone/, "without the flag, only what cues wake");
  assert.match(plain.text, /zantharel/);
  assert.equal((await c.call("brain_link_list", { id: root })).isError, false);
  const afterPlain = await fires();
  assert.equal(afterPlain[0], before[0] + 1, "the woken memory strengthens");
  assert.deepEqual(afterPlain.slice(1), before.slice(1), "listing links and a plain sweep strengthen no neighbor");

  const fresh = /session_id: (\S+)/.exec((await c.call("brain_wake")).text)![1];
  const text = (await c.call("brain_sweep", { message: "zantharel", session_id: fresh, include_linked: true })).text;
  const recalled = text.slice(0, text.indexOf("linked neighbors"));
  assert.match(recalled, /zantharel/);
  assert.doesNotMatch(recalled, /quillomer/, "a neighbor is never listed as if a cue woke it");
  const part = neighborsPart(text);
  assert.match(part, /^linked neighbors \(one hop: brought by a link to a memory above, not woken by a cue\):/);
  const shown = idsIn(part).filter(id => id !== root);
  assert.equal(shown.length, 3, "at most three per woken memory");
  assert.deepEqual(shown, [n1, n2, n3], "oldest links first");
  assert.match(part, new RegExp(`\\[${n1}\\] Synthetic: note about quillomer \\(semantic; link: \\[${root}\\] caused this\\)`));
  assert.doesNotMatch(part, /tarrowick/, "one hop only");
  const afterFlag = await fires();
  for (const id of [n1, n2, n3]) assert.equal(afterFlag[ids.indexOf(id)], afterPlain[ids.indexOf(id)] + 1, "a returned neighbor strengthens");
  for (const id of [n4, n5, far]) assert.equal(afterFlag[ids.indexOf(id)], afterPlain[ids.indexOf(id)], "one not returned doesn't");
  // In the same chat a neighbor already returned isn't returned again.
  const again = (await c.call("brain_sweep", { message: "zantharel quillomer", session_id: fresh, include_linked: true })).text;
  assert.doesNotMatch(neighborsPart(again), new RegExp(n2));

  // Bounded in all: five woken memories with three neighbors each bring ten.
  const [s1, s2, s3, s4, s5] = ids.slice(7, 12);
  const extra = await remember(c, Array.from({ length: 15 }, (_, i) => `wyndralic${String.fromCharCode(97 + i)}x`));
  const sources = [s1, s2, s3, s4, s5];
  for (let i = 0; i < 5; i++) for (let k = 0; k < 3; k++) await link(c, sources[i], extra[i * 3 + k], "supports");
  const many = (await c.call("brain_sweep", { message: "ivorlunde jastrevel kolmerith lunnaveer mossenhall", include_linked: true })).text;
  assert.equal(idsIn(neighborsPart(many)).filter(id => extra.includes(id)).length, 10, "at most ten in all");

  // Recall by id and by search, with the flag, strengthens nothing.
  const pre = await fires();
  const byId = (await c.call("brain_recall", { id: root, include_linked: true })).text;
  assert.equal(idsIn(neighborsPart(byId)).filter(id => id !== root).length, 5, "recalling one memory brings up to ten of its neighbors");
  assert.doesNotMatch((await c.call("brain_recall", { id: root })).text, /linked neighbors/);
  const bySearch = (await c.call("brain_recall", { query: "zantharel", include_linked: true })).text;
  assert.match(neighborsPart(bySearch), /quillomer/);
  assert.deepEqual(await fires(), pre, "recall on purpose strengthens nothing, neighbors included");
  await c.close();
});

test("each memory and each account has a cap on links", async () => {
  const capped = await startServer({ maxLinks: 3 });
  try {
    const u = await signUp();
    const c = await app(u, "Claude", "write", capped);
    const [a, b, d, e] = await remember(c, ["pomberlay", "cressivon", "deltharin", "everwold"]);
    await link(c, a, b, "related"); await link(c, a, d, "related"); await link(c, a, e, "related");
    const over = await c.call("brain_link_add", { from: b, to: d, type: "related" });
    assert.equal(over.isError, true);
    assert.match(over.text, /this brain holds at most 3 links; remove some first/);
    assert.match((await c.call("brain_link_add", { from: a, to: b, type: "related" })).text, /^already linked/, "an existing link is still returned at the cap");
    await c.close();
  } finally { await capped.stop(); }

  const u = await signUp();
  const c = await app(u);
  const ids = await remember(c, Array.from({ length: 52 }, (_, i) => `capmoorel${i}z`));
  const [hub, ...rest] = ids;
  for (let i = 0; i < 50; i++) {
    const r = await web(h, u, "/links", { body: { from: hub, to: rest[i], type: "caused" } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const over = await c.call("brain_link_add", { from: rest[50], to: hub, type: "caused" });
  assert.equal(over.isError, true);
  assert.match(over.text, /a memory holds at most 50 links; remove some first/);
  const listed = (await c.call("brain_link_list", { id: hub })).text;
  assert.equal((listed.match(/^- link /gm) ?? []).length, 50);
  await c.close();
});

test("the owner's export includes links; import restores those between the memories it brings back, under their new ids", async () => {
  const u = await signUp();
  const c = await app(u);
  const [a, b, d] = await remember(c, ["sorrowmere", "tindlecrest", "umberfold"]);
  await link(c, a, b, "caused", "Synthetic: carried over");
  await link(c, b, d, "contradicts");
  await c.call("brain_forget", { id: d });
  const exp = await web(h, u, "/export");
  assert.equal(exp.status, 200);
  assert.equal(exp.body.memory_links.length, 2);
  assert.ok(exp.body.memory_links.every((l: any) => l.from_id && l.to_id && l.type && l.created_by));

  const other = await signUp();
  const imp = await web(h, other, "/import", { body: exp.body });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.equal(imp.body.imported, 2, "the archived memory is not imported");
  assert.equal(imp.body.links, 1);
  assert.equal(imp.body.links_skipped, 1, "its link is skipped");
  const rows = await linkRows(other);
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].from_id, a, "the link uses the new memories' ids");
  const { data: ends } = await admin.from("memories").select("id, summary").in("id", [rows[0].from_id, rows[0].to_id]);
  const byId = new Map((ends ?? []).map((m: any) => [m.id, m.summary]));
  assert.equal(byId.get(rows[0].from_id), "Synthetic: note about sorrowmere");
  assert.equal(byId.get(rows[0].to_id), "Synthetic: note about tindlecrest");
  assert.deepEqual([rows[0].type, rows[0].note, rows[0].status, rows[0].created_by], ["caused", "Synthetic: carried over", "active", "import"]);
  // Importing the same file again adds nothing.
  const again = await web(h, other, "/import", { body: exp.body });
  assert.equal(again.body.links, 0);
  assert.equal((await linkRows(other)).length, 1);
  await c.close();
});

test("the graph gets the active links among the memories it shows", async () => {
  const u = await signUp();
  const c = await app(u);
  const [a, b, d] = await remember(c, ["velmorrow", "wrenthistle", "yarrowmoor"]);
  await link(c, a, b, "contradicts");
  await link(c, b, d, "caused");
  const among = (await web(h, u, "/links/among", { body: { ids: [a, b] } })).body.links;
  assert.deepEqual(among.map((l: any) => l.type), ["contradicts"], "only links with both ends shown");
  assert.equal((await web(h, u, "/links/among", { body: { ids: [a, b, d] } })).body.links.length, 2);
  await c.close();
});
