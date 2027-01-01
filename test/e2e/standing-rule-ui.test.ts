// Standing rules in the web app: approving, writing, changing or restoring one
// asks for the password when the sign-in is a few minutes old, once for several
// in a row, and cancelling changes nothing. Driven in a simulated browser
// (happy-dom) against the real server and local Supabase; the server takes a
// sign-in as recent for 6 seconds only. Accounts and memories are made up.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, act } from "react";
import { acceptDisclaimer, admin, startServer, type Harness } from "./harness.js";
import { normalizeText } from "../../src/text.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

const nodeFetch = globalThis.fetch;
const STALE_AFTER_MS = 6000;
let h: Harness;
let root: { render(n: unknown): void; unmount(): void };
let appSupabase: any;
/** Every change the page sent about a memory: whether it carried X-Reauth, and the status. */
let sent: { path: string; reauth: boolean; status: number }[] = [];
/** Set to answer the page's next approval in place of the server. */
let answerOnce: (() => Response) | null = null;

before(async () => {
  h = await startServer({ reauthWindowMs: STALE_AFTER_MS });
  GlobalRegistrator.register({ url: `${h.base}/`, settings: { navigation: { disableMainFrameNavigation: true } } });
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" && input.startsWith("/") ? `${h.base}${input}` : input;
    if (answerOnce && typeof input === "string" && input.endsWith("/approve")) { const answer = answerOnce; answerOnce = null; return answer(); }
    const res = await nodeFetch(url, init);
    if (typeof input === "string" && /^\/api\/(memories|review)/.test(input) && (init?.method ?? (init?.body ? "POST" : "GET")) !== "GET")
      sent.push({ path: input.replace(/[0-9a-f-]{36}/, ":id"), reauth: new Headers(init.headers).has("X-Reauth"), status: res.status });
    return res;
  }) as typeof fetch;
  (window as any).fetch = globalThis.fetch;
  (globalThis as any).confirm = (window as any).confirm = () => true;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).__BRAIN_CONFIG__ = { supabaseUrl: h.cfg.supabaseUrl, supabaseAnonKey: h.cfg.supabaseAnonKey, publicUrl: h.base, disclaimerVersion: DISCLAIMER_VERSION };
  const appPath = "../../web/src/App.tsx";
  const { App } = await import(appPath);
  appSupabase = (await import("../../web/src/api.ts" as string)).supabase;
  const { createRoot } = await import("react-dom/client");
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!) as any;
  await act(async () => { root.render(createElement(App)); });
});
after(async () => {
  await act(async () => root.unmount());
  await sleep(500);   // leaving the page ends the kept sign-in, which takes a moment
  await appSupabase.auth.stopAutoRefresh();
  appSupabase.auth.broadcastChannel?.close();
  globalThis.fetch = nodeFetch;
  await GlobalRegistrator.unregister();
  await h.stop();
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n---\n${document.body.textContent?.slice(0, 1500)}`);
    await act(async () => { await sleep(50); });
  }
}
const text = () => document.body.textContent ?? "";
const prompt = () => document.querySelector('[data-testid="reauth"]');
function button(label: string): HTMLButtonElement | null {
  return [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label) as HTMLButtonElement ?? null;
}
async function click(label: string) {
  const b = await until(`button ${label}`, () => { const x = button(label); return x && !x.disabled ? x : null; });
  await act(async () => { b.click(); });
}
async function setValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function go(path: string) {
  await act(async () => { window.history.pushState({}, "", path); window.dispatchEvent(new window.PopStateEvent("popstate")); });
}

/** A made-up account with a password, the notice accepted and onboarding done. */
async function account() {
  const email = `reauth-ui-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`create user: ${error?.message}`);
  await acceptDisclaimer(data.user.id);
  const { error: sErr } = await admin().from("brain_settings").upsert({ owner_id: data.user.id, onboarded: true, review_writes: false });
  if (sErr) throw new Error(`settings: ${sErr.message}`);
  return { id: data.user.id, email, password };
}

/** Signs the app in as `a` (as the sign-in form would) and waits for the main screen. */
async function signInApp(a: { email: string; password: string }) {
  await act(async () => {
    const { error } = await appSupabase.auth.signInWithPassword({ email: a.email, password: a.password });
    if (error) throw error;
  });
  await go("/memories");
  await until(`signed in as ${a.email}`, () => text().includes(a.email) && text().includes("Memories"));
}

const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
async function untilGone(id: string) { await until(`${id} gone`, () => !byId(id)); }
const goStale = () => act(async () => { await sleep(STALE_AFTER_MS + 1000); });


async function seed(owner: string, over: Record<string, unknown> = {}) {
  const summary = `Synthetic rule ${randomUUID().slice(0, 8)}`;
  const { data, error } = await admin().from("memories").insert({ owner_id: owner, summary, summary_norm: normalizeText(summary),
    type: "procedural", status: "staged", salience: 0.9, actor: "Claude", owner_approved: false, ...over }).select("id, summary").single();
  assert.ifError(error);
  assert.ifError((await admin().from("memory_cues").insert({ owner_id: owner, memory_id: data!.id, cue_text: "synthetic", cue_norm: "synthetic", kind: "semantic" })).error);
  return data!;
}
const row = async (id: string) => (await admin().from("memories").select("summary, status, owner_approved").eq("id", id).single()).data!;
async function confirmPassword(password: string) {
  await setValue(await until("password box", () => byId("reauth-password") as HTMLInputElement), password);
  await click("Confirm");
  await untilGone("reauth");
}
const picks = () => document.querySelectorAll('[data-testid="review-pick"]').length;
const drawer = () => document.querySelector('form.drawer[role="dialog"]');
/** Opens a memory from the list and its editor. */
async function openEditor(summary: string) {
  await until("the memory", () => document.querySelector(`[data-testid="memory-list"]`)?.textContent?.includes(summary));
  if (!byId("memory-reader")?.textContent?.includes(summary)) await act(async () => { ([...document.querySelectorAll('[data-testid="memory-list"] button')].find(b => b.textContent!.includes(summary)) as HTMLElement).click(); });
  await until("the reader", () => byId("memory-reader")?.textContent?.includes(summary));
  await click("Edit");
  await until("the editor", () => drawer());
}
async function press(key: string) { await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); }); }

test("Review asks for the password before a rule is approved, and only once for several in a row", async () => {
  const a = await account();
  const rules = [await seed(a.id), await seed(a.id), await seed(a.id)];
  await signInApp(a);
  await goStale();
  await go("/review");
  await until("the waiting rules", () => picks() === 3);
  sent = [];
  await click("Approve");
  await until("password prompt", () => prompt());
  assert.equal(document.activeElement, byId("reauth-password"), "ready to type in");
  assert.match(prompt()!.textContent!, /approving a standing rule/);
  await click("Cancel");
  await untilGone("reauth");
  for (const r of rules) assert.equal((await row(r.id)).status, "staged", "cancelling approves nothing");
  assert.equal(picks(), 3, "and nothing leaves the list");
  await click("Approve");
  await confirmPassword(a.password);
  await until("one approved", () => picks() === 2);
  await click("Approve");
  await until("another approved", () => picks() === 1);
  assert.equal(prompt(), null, "not asked again");
  assert.deepEqual(sent.map(s => [s.reauth, s.status]), [[false, 403], [false, 403], [true, 200], [true, 200]]);
  await goStale();
  await click("Approve");
  await until("asked again once that sign-in is old too", () => prompt());
  await confirmPassword(a.password);
  await until("nothing waiting", () => picks() === 0);
  for (const r of rules) assert.deepEqual([(await row(r.id)).status, (await row(r.id)).owner_approved], ["active", true]);
});

test("approving a selection with a rule in it asks first; cancelling keeps it all waiting", async () => {
  const a = await account();
  const rule = await seed(a.id), note = await seed(a.id, { type: "semantic" });
  await signInApp(a);
  await goStale();
  await go("/review");
  await until("the waiting memories", () => picks() === 2);
  await click("Bulk actions");
  for (const box of await until("the boxes", () => { const b = [...document.querySelectorAll<HTMLInputElement>(".batch-check input")]; return b.length === 2 && b; })) await act(async () => { box.click(); });
  await click("Approve selected (2)");
  await until("password prompt", () => prompt());
  assert.equal(prompt()!.closest("[inert]"), null, "the box can be used while the list can't");
  await click("Cancel");
  await untilGone("reauth");
  assert.deepEqual([(await row(rule.id)).status, (await row(note.id)).status], ["staged", "staged"]);
  await click("Approve selected (2)");
  await confirmPassword(a.password);
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await row(rule.id)).status, (await row(note.id)).status], ["active", "active"]);
});

test("the editor asks over itself; Esc or Cancel there keeps what was typed", async () => {
  const a = await account();
  const r = await seed(a.id, { status: "active" });
  await signInApp(a);
  await goStale();
  await go("/privacy"); await go("/memories");
  await click("List");
  await openEditor(r.summary);
  await click("Approve as a standing rule");
  await until("password prompt over the editor", () => prompt()?.closest(".overlay"));
  assert.equal(drawer()!.contains(prompt()), false, "a form of its own");
  await press("Escape");
  await untilGone("reauth");
  assert.ok(drawer(), "Esc closed the password box, not the editor");
  assert.equal((await row(r.id)).owner_approved, false);
  await click("Approve as a standing rule");
  await confirmPassword(a.password);
  await until("a rule now", () => byId("rule-state")?.textContent === "Approved by you as a standing rule");
  // A change to its text, in the same sitting, isn't asked about again.
  const input = drawer()!.querySelector("input")!;
  await setValue(input, "Synthetic rule in other words");
  await click("Save");
  await until("saved", () => !drawer());
  assert.equal((await row(r.id)).summary, "Synthetic rule in other words");
  await goStale();
  await openEditor("Synthetic rule in other words");
  await setValue(drawer()!.querySelector("input")!, "Synthetic rule changed later");
  await click("Save");
  await until("password prompt", () => prompt());
  await act(async () => { (prompt()!.querySelector('button[type="button"]:not([aria-pressed])') as HTMLButtonElement).click(); });
  await untilGone("reauth");
  assert.equal(drawer()!.querySelector("input")!.value, "Synthetic rule changed later", "still there to save");
  assert.equal((await row(r.id)).summary, "Synthetic rule in other words");
  // Taking the rule back is never asked about.
  await click("Stop using as a standing rule");
  await until("not a rule", () => byId("rule-state")?.textContent?.startsWith("Not approved"));
  assert.equal(prompt(), null);
});

test("a new rule and a restored one ask first too; leaving the editor drops the question", async () => {
  const a = await account();
  const r = await seed(a.id, { status: "archived", owner_approved: true });
  await signInApp(a);
  await goStale();
  await go("/privacy"); await go("/memories");
  await click("New memory");
  await until("the editor", () => drawer());
  await setValue(drawer()!.querySelector("input")!, "Synthetic rule by hand");
  const cue = drawer()!.querySelectorAll("input")[1];
  await setValue(cue, "synthetic");
  await act(async () => { cue.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  const kind = drawer()!.querySelector("select")!;
  await act(async () => { kind.value = "procedural"; kind.dispatchEvent(new window.Event("change", { bubbles: true })); });
  await click("Save");
  await until("password prompt", () => prompt());
  // A click beside the editor closes it, and the question with it.
  await act(async () => { (document.querySelector(".overlay") as HTMLElement).click(); });
  await until("closed", () => !drawer() && !prompt());
  const mine = async () => (await admin().from("memories").select("id").eq("owner_id", a.id).eq("status", "active")).data!.length;
  assert.equal(await mine(), 0, "nothing was saved");

  await click("List");
  await act(async () => { ([...document.querySelectorAll(".tabs button")].find(b => b.textContent!.startsWith("Archived")) as HTMLElement).click(); });
  await click("Restore");
  await until("password prompt on the page", () => prompt());
  assert.equal((await row(r.id)).status, "archived");
  await confirmPassword(a.password);
  await until("restored", () => byId("memory-list")?.textContent?.includes(r.summary) !== true);
  assert.equal((await row(r.id)).status, "active");
});

const changedNote = () => byId("memory-changed")?.textContent ?? "";
const edited = async (id: string, body: string) => { assert.ifError((await admin().from("memories").update({ body }).eq("id", id)).error); };

test("Review shows a memory that changed meanwhile, approves nothing, and approves it once it was read", async () => {
  const a = await account();
  const r = await seed(a.id, { body: "Synthetic: as it was" }), rule = await seed(a.id, { status: "active", owner_approved: true, body: "Synthetic: the rule now" });
  await signInApp(a);
  await go("/review");
  await until("the waiting rule", () => picks() === 1);
  await edited(r.id, "Synthetic: changed meanwhile");
  await click("Approve");
  await until("the note", () => /This memory changed while you were deciding, so nothing was approved, rejected or saved\..*Synthetic: changed meanwhile/.test(changedNote()));
  assert.equal(byId("memory-changed")!.getAttribute("role"), "alert");
  assert.match(byId("review-item")!.textContent!, /Synthetic: changed meanwhile/, "the item itself is up to date too");
  assert.equal((await row(r.id)).status, "staged");
  // The one it matches changed: that one is shown, and this one keeps waiting.
  answerOnce = () => Response.json({ error: "that memory changed a moment ago; reload and try again", code: "memory_changed", memory_id: rule.id }, { status: 409 });
  await click("Approve");
  await until("the other one", () => /The memory this one matches or replaces changed.*Synthetic: the rule now/.test(changedNote()));
  assert.equal(picks(), 1);
  await click("Approve");
  await until("nothing waiting", () => picks() === 0);
  assert.equal(byId("memory-changed"), null);
  assert.equal((await row(r.id)).status, "active");
});

test("a selection with a memory that changed is refused, says which, in Spanish too", async () => {
  const a = await account();
  const one = await seed(a.id, { type: "semantic" }), two = await seed(a.id, { type: "semantic" });
  await signInApp(a);
  await click("ES");
  try {
    await go("/review");
    await until("the waiting memories", () => picks() === 2);
    await click("Acciones en grupo");
    for (const box of await until("the boxes", () => { const b = [...document.querySelectorAll<HTMLInputElement>(".batch-check input")]; return b.length === 2 && b; })) await act(async () => { box.click(); });
    await edited(two.id, "Sintético: cambiado");
    await click("Aprobar selección (2)");
    await until("the note", () => /no se aprobó ni se rechazó nada de la selección.*Sintético: cambiado/.test(changedNote()));
    assert.deepEqual([(await row(one.id)).status, (await row(two.id)).status], ["staged", "staged"]);
  } finally { await click("EN"); }
});

test("the editor shows the newer text beside what was typed, for saving or taking it", async () => {
  const a = await account();
  const r = await seed(a.id, { status: "active", body: "Synthetic: as it was" });
  await signInApp(a);
  await go("/privacy"); await go("/memories");
  await click("List");
  await openEditor(r.summary);
  const details = () => drawer()!.querySelector("textarea")!;
  await edited(r.id, "Synthetic: from another tab");
  await click("Approve as a standing rule");
  await until("the note", () => changedNote().includes("Synthetic: from another tab"));
  assert.equal((await row(r.id)).owner_approved, false, "unseen words aren't approved");
  assert.equal(details().value, "Synthetic: as it was", "the form is left alone");
  await click("Use this text instead");
  assert.equal(details().value, "Synthetic: from another tab");
  await edited(r.id, "Synthetic: changed once more");
  await setValue(drawer()!.querySelector("input")!, "Synthetic rule, my words");
  await click("Save");
  await until("the note again", () => changedNote().includes("Synthetic: changed once more"));
  assert.equal((await row(r.id)).summary, r.summary, "nothing was saved");
  assert.equal(drawer()!.querySelector("input")!.value, "Synthetic rule, my words");
  await click("Save");
  await until("saved", () => !drawer());
  assert.equal((await row(r.id)).summary, "Synthetic rule, my words");
});

// The four findings on the first version of this change, each made on the real
// screens while something else changes the memory at the database.
const cues = async (id: string) => (await admin().from("memory_cues").select("cue_text").eq("memory_id", id).eq("auto", false)).data!.map(c => c.cue_text).sort();
const addCue = async (owner: string, id: string, cue: string) => {
  assert.ifError((await admin().from("memory_cues").insert({ owner_id: owner, memory_id: id, cue_text: cue, cue_norm: cue, kind: "semantic" })).error);
};
const full = async (id: string) => (await admin().from("memories").select("summary, body, status, archive_reason, superseded_by").eq("id", id).maybeSingle()).data as any;
const setMemory = async (id: string, fields: Record<string, unknown>) => { assert.ifError((await admin().from("memories").update(fields).eq("id", id)).error); };
const plain = { type: "semantic", status: "active", owner_approved: true };

test("a merge source restored while Review is open isn't merged away again unseen", async () => {
  const a = await account();
  const one = await seed(a.id, { ...plain, status: "archived", archive_reason: "FORGOTTEN", archived_at: new Date().toISOString() }), two = await seed(a.id, plain);
  const merge = await seed(a.id, { type: "semantic", staged_supersedes: [one.id, two.id], staged_reason: "MERGED" });
  await signInApp(a);
  await go("/review");
  await until("the merge", () => picks() === 1);
  await setMemory(one.id, { status: "active", archive_reason: null, archived_at: null });
  await click("Approve");
  await until("the restored one", () => changedNote().includes(one.summary));
  assert.deepEqual([(await full(one.id)).status, (await full(two.id)).status, (await full(merge.id)).status], ["active", "active", "staged"]);
  await click("Approve");
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await full(one.id)).archive_reason, (await full(two.id)).archive_reason, (await full(merge.id)).status], ["MERGED", "MERGED", "active"]);
});

test("an update shows the details it replaces, as they are now, and only when there are any to lose", async () => {
  const a = await account();
  const old = await seed(a.id, { ...plain, body: "Synthetic: Tuesday at 3" }), same = await seed(a.id, { ...plain, body: "Synthetic: every May" }), bare = await seed(a.id, { ...plain, body: "Synthetic: on the left" });
  const waits = (m: { summary: string }, body: string | null) => seed(a.id, { type: "semantic", summary: m.summary, summary_norm: normalizeText(m.summary), body });
  const update = await waits(old, "Synthetic: moved to Monday at 4"), again = await waits(same, "Synthetic: every May"), without = await waits(bare, null);
  await signInApp(a);
  await go("/review");
  await until("the updates", () => picks() === 3);
  const note = () => document.querySelector('[data-testid="review-update"]')?.textContent ?? "";
  const pick = async (m: { summary: string }) => {
    const b = await until("its row", () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="review-pick"]')].find(x => x.textContent?.includes(m.summary)));
    await act(async () => { b.click(); });
  };
  for (const m of [again, without]) { await pick(m); await until("the memory", () => document.querySelector("#proposed-title")?.textContent === m.summary); assert.equal(note(), ""); }
  await pick(update);
  await until("the old details", () => note() === "You already have this memory. Approving replaces these details with the ones above:Synthetic: Tuesday at 3");
  // Edited elsewhere meanwhile: refused, and the details shown are the new ones.
  await setMemory(old.id, { body: "Synthetic: Wednesday at 5" });
  await click("Approve");
  await until("the edit", () => changedNote().includes("Wednesday at 5") && note().includes("Wednesday at 5"));
  assert.equal((await full(old.id)).body, "Synthetic: Wednesday at 5");
  await click("Approve");
  await until("two left", () => picks() === 2);
  assert.deepEqual([(await full(old.id)).body, await full(update.id)], ["Synthetic: moved to Monday at 4", null]);
});

test("Review says what approving leaves, a rule or not, and that is when the password is asked for", async () => {
  // Every kind over every kind, with details there or not; beside one the owner approved, one they didn't, and none.
  const KINDS = ["semantic", "episodic", "procedural"] as const, a = await account(), wrong: string[] = [];
  const cases = KINDS.flatMap(type => [{ type, there: null, approved: false, body: null }, ...KINDS.flatMap(there => [true, false].flatMap(approved => ["Synthetic: old", null].map(body => ({ type, there, approved, body }))))])
    .map(c => ({ ...c, mine: "Synthetic: new" })).concat({ type: "semantic", there: "semantic", approved: true, body: "Synthetic: old", mine: " \n " } as any);
  const note = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";
  await signInApp(a);
  const rows = [];
  for (const c of cases) {
    const m = await seed(a.id, { type: c.type, body: c.mine });
    const other = c.there && await seed(a.id, { type: c.there, status: "active", owner_approved: c.approved, body: c.body, summary: m.summary, summary_norm: normalizeText(m.summary) });
    rows.push({ ...c, m, other });
  }
  // All on one page, and what it says about each.
  const said = new Map<string, string[]>();
  await go("/review");
  await until("them all", () => picks() === cases.length);
  for (const { m } of rows) {
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[data-testid="review-pick"]')].find(x => x.textContent?.includes(m.summary))!.click(); });
    await until("the memory", () => document.querySelector("#proposed-title")?.textContent === m.summary);
    said.set(m.id, [note("review-rule-note"), note("review-kind-note"), note("review-update")]);
  }
  await goStale();
  for (const { m, other, type, there, approved, body, mine } of rows) {
    const more = await (await nodeFetch(`${h.base}/api/memories/review-duplicates`, { headers: { Authorization: `Bearer ${(await appSupabase.auth.getSession()).data.session.access_token}` } })).json();
    const { version } = (await admin().from("memories").select("version").eq("id", m.id).single()).data!;
    const press = (headers = {}) => nodeFetch(`${h.base}/api/memories/${m.id}/approve`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: token, ...headers },
      body: JSON.stringify({ replace: !!other && !approved, seen: [{ id: m.id, version, status: "staged" }, ...(more.touches[m.id] ?? [])] }) });
    const token = `Bearer ${(await appSupabase.auth.getSession()).data.session.access_token}`, first = await press(), asked = first.status === 403;
    if (asked) assert.equal((await press({ "X-Reauth": await freshToken(a) })).status, 200); else assert.equal(first.status, 200, JSON.stringify(await first.json()));
    const { data: left } = await admin().from("memories").select("type").eq("owner_id", a.id).eq("summary", m.summary).eq("status", "active").single();
    const [rule, kind, old] = said.get(m.id)!, folded = !!other && approved, is = left!.type as keyof typeof TYPES;
    const want = is === "procedural" ? [folded ? "You already have this as a standing rule." : "This is a rule.", ""] : ["", folded && is !== type ? `You already have this memory as "${TYPES[is]}".` : ""];
    if (is !== (folded ? there : type) || asked !== (is === "procedural") || !rule.startsWith(want[0]) || !kind.startsWith(want[1]) || !!rule !== !!want[0] || !!kind !== !!want[1] || !!old !== (folded && !!body && !!mine.trim()))
      wrong.push(`${type} over ${approved ? "an approved" : "an app's"} ${there} ${body ? "with" : "without"} details: is ${is}, password ${asked}, "${rule}" "${kind}" "${old}"`);
  }
  assert.deepEqual(wrong, []);
});
const TYPES = { semantic: "Fact or preference", episodic: "Something that happened", procedural: "Standing rule" };
/** A sign-in of this moment, as the page sends it for a protected step. */
async function freshToken(a: { email: string; password: string }) {
  const { createClient } = await import("@supabase/supabase-js");
  const { data } = await createClient(h.cfg.supabaseUrl, h.cfg.supabaseAnonKey, { auth: { persistSession: false } }).auth.signInWithPassword({ email: a.email, password: a.password });
  return data.session!.access_token;
}

test("the kind it will be is the one on screen: changed in another tab, the approval is refused and the note follows", async () => {
  const a = await account();
  const live = await seed(a.id, { ...plain, body: null }), m = await seed(a.id, { type: "semantic", summary: live.summary, summary_norm: normalizeText(live.summary), body: "Synthetic: new" });
  await signInApp(a);
  await go("/review");
  await until("it", () => document.querySelector("#proposed-title")?.textContent === m.summary);
  assert.equal(byId("review-rule-note"), null);
  await setMemory(live.id, { type: "procedural", salience: 0.9 });
  await click("Approve");
  await until("the note", () => byId("review-rule-note")?.textContent?.startsWith("You already have this as a standing rule."));
  assert.deepEqual([(await full(live.id)).body, (await full(m.id)).status], [null, "staged"]);
  // And its own words edited before it is approved: the note stays true.
  await click("Edit");
  await until("the form", () => document.querySelector('form[aria-label="Edit"] input'));
  await click("Save");
  await until("back", () => byId("review-rule-note") && !document.querySelector('form[aria-label="Edit"]'));
  await click("ES");
  try { await until("in Spanish", () => byId("review-rule-note")?.textContent?.startsWith("Ya tienes esto como regla permanente.")); } finally { await click("EN"); }
});

test("approving a correction takes the one it corrects out of Review, and says how many it replaces", async () => {
  const a = await account();
  const first = await seed(a.id, { type: "semantic" }), fix = await seed(a.id, { type: "semantic", staged_supersedes: [first.id], staged_reason: "SUPERSEDED" });
  await signInApp(a);
  await go("/review");
  await until("both", () => picks() === 2);
  const row = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="review-pick"]')].find(x => x.textContent?.includes(fix.summary))!;
  assert.match(row.textContent!, /Replaces 1 memory once approved/);
  await act(async () => { row.click(); });
  await until("the correction", () => document.querySelector("#proposed-title")?.textContent === fix.summary);
  await click("Approve");
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await full(first.id)).status, (await full(first.id)).superseded_by, (await full(fix.id)).status], ["archived", fix.id, "active"]);
});

test("Review counts only what approving replaces, once one in the line was rejected", async () => {
  const a = await account();
  const one = await seed(a.id, plain), two = await seed(a.id, { type: "semantic", staged_supersedes: [one.id], staged_reason: "SUPERSEDED" });
  const three = await seed(a.id, { type: "semantic", staged_supersedes: [two.id], staged_reason: "SUPERSEDED" });
  await signInApp(a);
  await go("/review");
  const row = (m: { summary: string }) => until("its row", () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="review-pick"]')].find(x => x.textContent?.includes(m.summary)));
  assert.match((await row(three)).textContent!, /Replaces 2 memories once approved/);
  await act(async () => { (await row(two)).click(); });
  await until("the one between", () => document.querySelector("#proposed-title")?.textContent === two.summary);
  await click("Reject");
  await until("one waiting", () => picks() === 1 && /Replaces 1 memory once approved/.test(document.querySelector('[data-testid="review-pick"]')!.textContent!));
  await click("Approve");
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await full(one.id)).status, (await full(three.id)).status], ["archived", "active"]);
});

test("a summary that another memory has is refused with the reason, in Spanish too, and what was typed stays", async () => {
  const a = await account();
  const taken = await seed(a.id, { type: "semantic" }), it = await seed(a.id, { type: "semantic" }), live = await seed(a.id, plain);
  const input = () => (document.querySelector<HTMLInputElement>('form[aria-label="Edit"] input, form[aria-label="Editar"] input') ?? drawer()?.querySelector("input"))!;
  await signInApp(a);
  await go("/review");
  await until("both", () => picks() === 2);
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[data-testid="review-pick"]')].find(x => x.textContent?.includes(it.summary))!.click(); });
  await until("the memory", () => document.querySelector("#proposed-title")?.textContent === it.summary);
  await click("Edit");
  await until("the form", () => input()?.value === it.summary);
  await setValue(input(), taken.summary);
  await click("Save");
  await until("the reason", () => text().toLowerCase().includes(`another memory already has this summary: "${taken.summary}". one of the two waits for review`.toLowerCase()));
  assert.deepEqual([input().value, (await full(it.id)).summary], [taken.summary, it.summary]);
  await setValue(input(), "Synthetic: my own words");
  await click("Save");
  await until("saved", () => !input() && text().includes("Synthetic: my own words"));
  await click("ES");
  try {
    await go("/memories");
    await click("Lista");
    await until("the memory", () => document.querySelector('[data-testid="memory-list"]')?.textContent?.includes(live.summary));
    if (!byId("memory-reader")?.textContent?.includes(live.summary)) await act(async () => { ([...document.querySelectorAll('[data-testid="memory-list"] button')].find(b => b.textContent!.includes(live.summary)) as HTMLElement).click(); });
    await click("Editar");
    await until("the editor", () => drawer());
    await setValue(input(), taken.summary);
    await click("Guardar");
    await until("the reason", () => text().includes(`Otro recuerdo ya tiene este resumen: "${taken.summary}". Uno de los dos espera en Revisar: escribe un resumen distinto, o aprueba o rechaza primero el que espera.`));
    assert.deepEqual([input().value, (await full(live.id)).summary], [taken.summary, live.summary]);
  } finally { await click("EN"); }
});

test("a merge whose source was deleted meanwhile says so once, and can then be approved", async () => {
  const a = await account();
  const one = await seed(a.id, plain), two = await seed(a.id, plain);
  const merge = await seed(a.id, { type: "semantic", staged_supersedes: [one.id, two.id], staged_reason: "MERGED" });
  await signInApp(a);
  await go("/review");
  await until("the merge", () => picks() === 1);
  assert.ifError((await admin().from("memories").delete().eq("id", one.id)).error);
  await click("Approve");
  await until("what happened", () => text().includes("that memory changed a moment ago"));
  assert.deepEqual([(await full(two.id)).status, (await full(merge.id)).status], ["active", "staged"]);
  await click("Approve");
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await full(two.id)).archive_reason, (await full(merge.id)).status], ["MERGED", "active"]);
});

test("cues added elsewhere are never written over by an editor opened before", async () => {
  const a = await account();
  const r = await seed(a.id, { ...plain, body: "Synthetic: details" });
  await signInApp(a);
  await go("/privacy"); await go("/memories");
  await click("List");
  await openEditor(r.summary);
  await addCue(a.id, r.id, "pistachio");
  await setValue(drawer()!.querySelector("input")!, "Synthetic: my words");
  await click("Save");
  await until("the note, with the new cue", () => changedNote().includes("pistachio"));
  assert.deepEqual([(await full(r.id)).summary, await cues(r.id)], [r.summary, ["pistachio", "synthetic"]]);
  await click("Use this text instead");
  await setValue(drawer()!.querySelector("input")!, "Synthetic: my words");
  await click("Save");
  await until("saved", () => !drawer());
  assert.deepEqual([(await full(r.id)).summary, await cues(r.id)], ["Synthetic: my words", ["pistachio", "synthetic"]]);
});

for (const [name, label, status] of [["approved", "Approve selected (2)", "active"], ["rejected", "Reject selected (2)", undefined]] as const) test(`a selection with a cue changed meanwhile isn't ${name} unseen`, async () => {
  const a = await account();
  const one = await seed(a.id, { type: "semantic" }), two = await seed(a.id, { type: "semantic" });
  await signInApp(a);
  await go("/review");
  const select = async () => {
    await click("Bulk actions");
    for (const box of await until("the boxes", () => { const b = [...document.querySelectorAll<HTMLInputElement>(".batch-check input")]; return b.length === 2 && b; })) await act(async () => { box.click(); });
  };
  await until("the waiting memories", () => picks() === 2);
  await select();
  await addCue(a.id, two.id, "pistachio");
  await click(label);
  await until("the note", () => changedNote().includes(two.summary) && changedNote().includes("pistachio"));
  assert.deepEqual([(await full(one.id))?.status, (await full(two.id))?.status], ["staged", "staged"]);
  for (const box of [...document.querySelectorAll<HTMLInputElement>(".batch-check input")]) await act(async () => { box.click(); });
  await click(label);
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await full(one.id))?.status, (await full(two.id))?.status], [status, status]);
});

test("an edit of a memory that was merged meanwhile says so, and goes on in the merged one", async () => {
  const a = await account();
  const r = await seed(a.id, { ...plain, body: "Synthetic: source" }), merged = await seed(a.id, { ...plain, body: "Synthetic: the merged one" });
  await signInApp(a);
  await go("/privacy"); await go("/memories");
  await click("List");
  await openEditor(r.summary);
  await setMemory(r.id, { status: "archived", archive_reason: "MERGED", superseded_by: merged.id, archived_at: new Date().toISOString() });
  await setValue(drawer()!.querySelector("input")!, "Synthetic: lost words");
  await click("Save");
  await until("the note", () => /merged into or replaced by another one.*Synthetic: the merged one/.test(changedNote()));
  assert.deepEqual([(await full(r.id)).summary, (await full(merged.id)).summary], [r.summary, merged.summary]);
  assert.equal(drawer()!.querySelector("input")!.value, "Synthetic: lost words", "what was typed is still there");
  await click("Save");
  await until("the note again", () => /merged into or replaced by/.test(changedNote()));
  assert.equal((await full(r.id)).summary, r.summary, "asking twice doesn't push it through");
  await click("Edit this one instead");
  await setValue(drawer()!.querySelector("input")!, "Synthetic: found words");
  await click("Save");
  await until("saved", () => !drawer());
  assert.deepEqual([(await full(r.id)).summary, (await full(merged.id)).summary], [r.summary, "Synthetic: found words"]);
});

test("Replace leaves the one beside it alone when that was edited after it was shown", async () => {
  const a = await account();
  const old = await seed(a.id, { type: "semantic", status: "active", body: "Synthetic: as shown" });
  const next = await seed(a.id, { type: "semantic", summary: old.summary, summary_norm: normalizeText(old.summary), body: "Synthetic: the new one" });
  await signInApp(a);
  await go("/review");
  await until("both beside each other", () => byId("review-duplicate")?.textContent?.includes("Synthetic: as shown"));
  await edited(old.id, "Synthetic: edited since");
  await act(async () => { (byId("review-replace") as HTMLButtonElement).click(); });
  await until("the note", () => changedNote().includes("Synthetic: edited since"));
  assert.deepEqual([(await full(old.id)).status, (await full(next.id)).status], ["active", "staged"]);
  assert.match(byId("review-duplicate")!.textContent!, /Synthetic: edited since/);
  await act(async () => { (byId("review-replace") as HTMLButtonElement).click(); });
  await until("nothing waiting", () => picks() === 0);
  assert.deepEqual([(await full(old.id)).superseded_by, (await full(next.id)).status], [next.id, "active"]);
});

test("rejecting, archiving, restoring and deleting are about the version on screen too", async () => {
  const a = await account();
  const waiting = await seed(a.id, { type: "semantic" });
  const r = await seed(a.id, { ...plain, body: "Synthetic: as it was" });
  await signInApp(a);
  await go("/review");
  await until("the waiting one", () => picks() === 1);
  await edited(waiting.id, "Synthetic: worth keeping");
  await click("Reject");
  await until("the note", () => changedNote().includes("Synthetic: worth keeping"));
  assert.equal((await full(waiting.id)).status, "staged");
  const menu = async (label: string) => { await act(async () => { document.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click(); }); await click(label); };
  await go("/privacy"); await go(`/memories?m=${r.id}`);
  let n = 0;
  for (const [label, to] of [["Archive", "archived"], ["Restore", "active"], ["Delete", null]] as const) {
    const was = (await full(r.id)).status, body = `Synthetic: edit ${++n}`;
    await until("the memory", () => byId("memory-reader")?.textContent?.includes(n > 1 ? `Synthetic: edit ${n - 1}` : "Synthetic: as it was"));
    await edited(r.id, body);
    await menu(label);
    await until(`the note before ${label}`, () => changedNote().includes(body));
    assert.deepEqual([(await full(r.id)).status, (await full(r.id)).body], [was, body]);
    await until("the memory as it is now", () => byId("memory-reader")?.textContent?.includes(body));
    await menu(label);
    await until(label, () => !byId("memory-changed"));
    for (let i = 0; i < 40 && ((await full(r.id))?.status ?? null) !== to; i++) await act(async () => { await sleep(50); });
    assert.equal((await full(r.id))?.status ?? null, to, label);
  }
});

for (const [saw, now, shows] of [["archived", "active", "Active"], ["active", "archived", "Archived"]] as const) test(`Delete on a memory open as ${saw} deletes nothing once it is ${now} elsewhere, and says so`, async () => {
  const a = await account();
  const as = (status: string) => ({ status, archive_reason: status === "archived" ? "FORGOTTEN" : null, archived_at: status === "archived" ? new Date().toISOString() : null });
  const r = await seed(a.id, { ...plain, ...as(saw), body: "Synthetic: to keep" });
  await signInApp(a);
  await go("/privacy"); await go(`/memories?m=${r.id}`);
  const open = () => until("the memory", () => byId("memory-reader")?.textContent?.includes("Synthetic: to keep"));
  const menu = async () => { await act(async () => { document.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click(); }); return byId("menu-pop")!.textContent!; };
  await open();
  assert.match(await menu(), saw === "archived" ? /Restore/ : /Archive/);
  await setMemory(r.id, as(now));
  await click("Delete");
  await until("the note", () => changedNote().includes("Synthetic: to keep"));
  assert.match(changedNote(), new RegExp(shows), "says what it is now");
  assert.equal((await full(r.id))?.status, now);
  await open();
  assert.match(await menu(), now === "archived" ? /Restore/ : /Archive/, "the page is up to date too");
  await click("Delete");
  for (let i = 0; i < 40 && await full(r.id); i++) await act(async () => { await sleep(50); });
  assert.equal(await full(r.id), null, "decided again, it is deleted");
});

test("an archived rule brought back elsewhere while its editor is open shows that it is live before the edit is saved", async () => {
  const a = await account();
  const r = await seed(a.id, { status: "archived", archive_reason: "FORGOTTEN", archived_at: new Date().toISOString(), owner_approved: true });
  await signInApp(a);
  await go("/privacy"); await go(`/memories?m=${r.id}`);
  await until("the memory", () => byId("memory-reader")?.textContent?.includes(r.summary));
  await click("Edit");
  await until("the editor", () => drawer());
  await setMemory(r.id, { status: "active", archive_reason: null, archived_at: null });
  await setValue(drawer()!.querySelector("input")!, "Synthetic: for a sleeping rule");
  await click("Save");
  await until("the note", () => /Active now/.test(changedNote()));
  assert.equal((await full(r.id)).summary, r.summary);
  await click("Save");
  await until("saved", () => !drawer());
  assert.equal((await full(r.id)).summary, "Synthetic: for a sleeping rule", "decided again, knowing it is live");
});

test("a new memory that would replace details already here shows them first", async () => {
  const a = await account();
  const r = await seed(a.id, { ...plain, body: "Synthetic: details to keep" });
  await signInApp(a);
  await go("/privacy"); await go("/memories");
  await click("New memory");
  const fill = async () => {
    await setValue(drawer()!.querySelector("input")!, r.summary);
    const area = drawer()!.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Synthetic: other details");
      area.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const box = drawer()!.querySelectorAll<HTMLInputElement>("input")[1];
    await setValue(box, "cashew");
    await act(async () => { box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  };
  await fill();
  await click("Save");
  await until("the note", () => /You already have a memory with this summary.*Synthetic: details to keep/.test(changedNote()));
  assert.equal((await full(r.id)).body, "Synthetic: details to keep");
  await click("Save");
  await until("saved", () => !drawer());
  assert.equal((await full(r.id)).body, "Synthetic: other details");
});
