// The four gaps found with a test account (to-do b634c384): the Friends screen
// after a block, finding Unblock, the confirmation after deleting the account,
// and what "requests only by QR code or link" does to a request by username.
// Runs against a made-up backend (fake-app.ts): no server, database or real
// account; every account, username and friend here is invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, byTest, click, go, button, sleep, json, fakeSession } from "./fake-app.js";

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
  window.confirm = () => true;
});
after(async () => { await stopApp(); });

// ------------------------------------------------------------------ a made-up social backend
interface Social { friends: string[]; blocked: string[]; qrOnly: boolean; sent: string[]; failNextRead: boolean; holdBlock: Promise<void> | null }
let social: Social;
const friend = (u: string) => ({ username: u, previous_username: null, nickname: null, since: "2026-12-01T12:00:00Z" });
function socialApi(path: string, init: RequestInit & { method: string }): Response | Promise<Response> | undefined {
  const p = path.split("?")[0];
  const body = () => (typeof init.body === "string" ? JSON.parse(init.body) : {});
  if (p === "/profile" && init.method === "GET")
    return json({ username: "pat_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: social.qrOnly });
  if (p === "/profile" && init.method === "PATCH") {
    social.qrOnly = !!body().requests_qr_only;
    return json({ username: "pat_example", previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: social.qrOnly });
  }
  if (p === "/friends") {
    if (social.failNextRead) { social.failNextRead = false; return json({ error: "The server had a problem reading your friends." }, 500); }
    return json({ friends: social.friends.map(friend), incoming: [], outgoing: [], held: [] });
  }
  if (p === "/blocks" && init.method === "GET") return json({ blocked: social.blocked.map(u => ({ username: u, previous_username: null })) });
  if (p.startsWith("/blocks/") && init.method === "DELETE") {
    const u = decodeURIComponent(p.slice("/blocks/".length));
    social.blocked = social.blocked.filter(x => x !== u);
    return new Response(null, { status: 204 });
  }
  const m = /^\/friends\/([^/]+)\/block$/.exec(p);
  if (m && init.method === "POST") {
    const u = decodeURIComponent(m[1]);
    const done = () => { social.friends = social.friends.filter(x => x !== u); social.blocked = [u, ...social.blocked]; return new Response(null, { status: 204 }); };
    return social.holdBlock ? social.holdBlock.then(done) : done();
  }
  if (p === "/friends/requests" && init.method === "POST") { social.sent.push(body().username ?? body().email); return json({ sent: true }, 202); }
  if (p === "/invites") return json({ invites: [] });
  return undefined;
}
beforeEach(() => {
  social = { friends: ["robin_madeup", "kai_madeup"], blocked: [], qrOnly: false, sent: [], failNextRead: false, holdBlock: null };
  fake.api = socialApi;
});

const text = () => document.body.textContent ?? "";
const settle = async () => { await act(async () => { await sleep(60); }); };
async function open(path: string) { await go("/todos"); await settle(); await go(path); }
const friendNames = () => [...document.querySelectorAll('[data-testid="friend-name"]')].map(e => e.textContent);
const blockedNames = () => [...document.querySelectorAll('[data-testid="blocked-person"] .row-title')].map(e => e.textContent);
const blockButtonFor = (u: string) => [...document.querySelectorAll('[data-testid="friend"]')]
  .find(r => r.querySelector('[data-testid="friend-name"]')?.textContent === `@${u}`)?.querySelector('[data-testid="friend-block"]') as HTMLButtonElement | undefined;
async function setLang(l: "EN" | "ES") { await go("/profile"); await click(await until(`lang ${l}`, () => button(l))); await settle(); }

// ------------------------------------------------------------------ 1. the screen after a block
test("blocking a friend redraws the Friends screen at once and says so at the top", async () => {
  await open("/friends");
  await until("friends", () => friendNames().length === 2);
  assert.equal(byTest("friends-blocked-none") !== null, true, "the Blocked section is on screen even with nobody blocked");

  // While the block is on its way, every action button is off and the page says it's busy: never a screen that looks dead.
  let release!: () => void;
  social.holdBlock = new Promise<void>(r => { release = r; });
  await click(blockButtonFor("robin_madeup"));
  await until("busy", () => byTest("friends-page")?.getAttribute("aria-busy") === "true");
  assert.equal(blockButtonFor("kai_madeup")!.disabled, true, "other buttons wait while one action runs");
  release(); social.holdBlock = null;

  const note = await until("blocked note", () => byTest("social-blocked"));
  assert.equal(note.getAttribute("role"), "status");
  assert.match(note.textContent ?? "", /@robin_madeup is blocked\. You're no longer friends/);
  await until("lists redrawn", () => friendNames().length === 1);
  assert.deepEqual(friendNames(), ["@kai_madeup"], "the blocked friend left the list without a reload");
  assert.deepEqual(blockedNames(), ["@robin_madeup"], "and shows under Blocked");
  assert.equal(byTest("friends-blocked-none"), null);
  assert.equal(byTest("friends-page")?.getAttribute("aria-busy"), "false");
  assert.equal(blockButtonFor("kai_madeup")!.disabled, false);
  // The note sits at the top, before the lists, so it's what the screen scrolls to.
  const order = byTest("social-blocked")!.compareDocumentPosition(byTest("friends-list")!);
  assert.ok(order & 4, "the note comes before the friends list");
});

test("a block whose re-read fails still says it worked and offers Try again", async () => {
  await open("/friends");
  await until("friends", () => friendNames().length === 2);
  social.failNextRead = true;
  await click(blockButtonFor("robin_madeup"));
  await until("blocked note", () => byTest("social-blocked"));
  await until("error with retry", () => button("Try again"));
  assert.match(text(), /The server had a problem reading your friends\./);
  // The list on screen is from before the block: its buttons wait for Try again.
  assert.equal(blockButtonFor("robin_madeup")?.disabled, true);
  assert.equal(blockButtonFor("kai_madeup")?.disabled, true);
  assert.equal((byTest("social-undo-block") as HTMLButtonElement).disabled, false, "Unblock in the note still works");
  await click(button("Try again"));
  await until("redrawn", () => friendNames().length === 1 && blockedNames().length === 1);
  assert.equal(blockButtonFor("kai_madeup")?.disabled, false);
});

// ------------------------------------------------------------------ 2. Unblock is easy to find
test("Unblock is right in the block note, under Blocked, and one tap from the top of the screen", async () => {
  social.blocked = ["sam_madeup"];
  await open("/friends");
  const jump = await until("jump link", () => byTest("jump-blocked"));
  assert.equal(jump.textContent, "Blocked people (1)");
  assert.equal(document.getElementById("blocked")?.textContent, "Blocked (1)");
  const unblock = byTest("unblock") as HTMLButtonElement;
  assert.equal(unblock.textContent, "Unblock");
  assert.equal(unblock.getAttribute("aria-label"), "Unblock @sam_madeup");

  // Block someone, then undo it from the note itself.
  await click(blockButtonFor("robin_madeup"));
  const undo = await until("undo", () => byTest("social-undo-block"));
  assert.equal(undo.textContent, "Unblock @robin_madeup");
  await click(undo);
  const done = await until("unblocked note", () => byTest("social-unblocked"));
  assert.match(done.textContent ?? "", /@robin_madeup is unblocked\. They can send you a friend request again/);
  await until("lists", () => blockedNames().join() === "@sam_madeup");

  // And from the Blocked list.
  await click(byTest("unblock"));
  await until("nobody blocked", () => byTest("friends-blocked-none"));
  assert.equal(byTest("jump-blocked"), null);
});

test("the Profile screen blocks with the same note and lists blocked people with Unblock", async () => {
  await open("/profile");
  await until("profile friends", () => friendNames().length === 2);
  assert.ok(byTest("profile-blocked")?.querySelector('[data-testid="friends-blocked-none"]'), "Blocked is on Profile too");
  await click(blockButtonFor("kai_madeup"));
  await until("note", () => byTest("social-blocked"));
  await until("profile lists redrawn", () => friendNames().length === 1 && blockedNames().join() === "@kai_madeup");
  await click(byTest("profile-blocked")!.querySelector('[data-testid="unblock"]'));
  await until("unblocked", () => byTest("social-unblocked") && blockedNames().length === 0);
});

// ------------------------------------------------------------------ 4. requests only by QR code or link
test("QR/link-only says plainly that requests by username don't arrive and the sender isn't told", async () => {
  await open("/friends");
  const box = await until("setting", () => byTest("qr-only") as HTMLInputElement | null);
  assert.match(text(), /a request someone sends by typing your username or email never reaches you\. They aren't told/);
  assert.equal(byTest("qr-only-on"), null);
  await click(box);
  const on = await until("on notice", () => byTest("qr-only-on"));
  assert.match(on.textContent ?? "", /requests by username or email don't reach you, and the sender isn't told/);
  assert.equal(social.qrOnly, true);

  // The sender's side: the explanation is beside the box, and again after sending.
  assert.match(byTest("add-qr-only-hint")?.textContent ?? "", /Some people take friend requests only through their QR code or a link\. A request by username or email doesn't reach them, and you won't see an error/);
  const input = byTest("friend-add-input") as HTMLInputElement;
  assert.equal(input.getAttribute("aria-describedby"), "add-qr-only-hint");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "@lee_madeup");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => { (input.form as HTMLFormElement).requestSubmit(); });
  const sent = await until("sent note", () => byTest("friend-add-note"));
  assert.match(sent.textContent ?? "", /Sent\. If that person takes requests by username or email, yours is waiting for them now\./);
  assert.match(sent.textContent ?? "", /If yours doesn't show up for them, ask them for their code or a link\./);
  assert.deepEqual(social.sent, ["lee_madeup"]);
});

test("in Spanish: the QR/link-only explanation, the block note and Unblock", async () => {
  social.qrOnly = true;
  await setLang("ES");
  try {
    await open("/friends");
    await until("es", () => text().includes("Amigos"));
    assert.match(byTest("qr-only-on")?.textContent ?? "", /las solicitudes por nombre de usuario o correo no te llegan, y no se le avisa a quien las envía/);
    assert.match(text(), /una solicitud que alguien envíe escribiendo tu nombre de usuario o tu correo nunca te llega/);
    assert.match(byTest("add-qr-only-hint")?.textContent ?? "", /Una solicitud por nombre de usuario o correo no les llega, y no verás ningún error/);
    assert.match(byTest("friends-blocked-none")?.textContent ?? "", /No has bloqueado a nadie/);
    await click(blockButtonFor("robin_madeup"));
    const note = await until("nota", () => byTest("social-blocked"));
    assert.match(note.textContent ?? "", /Bloqueaste a @robin_madeup\. Ya no son amigos/);
    assert.equal(byTest("social-undo-block")?.textContent, "Desbloquear a @robin_madeup");
    assert.equal(document.getElementById("blocked")?.textContent, "Bloqueados (1)");
  } finally { await setLang("EN"); }
});

// ------------------------------------------------------------------ 3. account deleted (last: it signs the page out)
test("deleting the account ends on the sign-in screen saying the account is deleted", async () => {
  let deleted = false;
  fake.api = (path, init) => {
    if (path === "/account" && init.method === "DELETE") {
      assert.deepEqual(JSON.parse(String(init.body)), { confirm: "delete my brain" });
      deleted = true;
      return new Response(null, { status: 204 });
    }
    return socialApi(path, init);
  };
  await open("/privacy");
  const box = await until("confirm box", () => document.querySelector('[aria-label="Confirm delete"]') as HTMLInputElement | null);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(box, "delete my brain");
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(await until("delete button", () => { const b = button("Delete everything"); return b && !b.disabled ? b : null; }));
  const note = await until("deleted note", () => byTest("auth-waiting"));
  assert.equal(deleted, true);
  assert.equal(note.getAttribute("role"), "status");
  assert.match(note.textContent ?? "", /Your account is deleted\. Its memories, to-dos, projects, meetings, friends and connections are gone, and this browser is signed out\./);
  assert.ok(!/Your sign-in ended/.test(text()), "not the ordinary signed-out note");
  assert.equal(document.querySelector(".shell"), null, "the app itself is gone");

  // The same note in Spanish.
  await click(await until("ES", () => button("ES")));
  await until("es note", () => /Tu cuenta se eliminó\. Sus recuerdos, tareas, proyectos, reuniones, amigos y conexiones ya no están/.test(byTest("auth-waiting")?.textContent ?? ""));
  await click(button("EN"));
});
