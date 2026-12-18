// Batch E, copy and honesty: the Privacy page no longer says no other
// account can ever read a memory (a friend can read one once you approve
// sending it; it becomes theirs when they accept), the import note names what a file does not bring back, Delete
// account names everything it deletes, a past meeting's delete button says
// what it removes, and the Source filter lists each app once. English and
// Spanish. Runs against a made-up backend (fake-app.ts): all data is invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { fake, startApp, stopApp, until, click, go, button, sleep, json, fakeSession, fakeMe } from "./fake-app.js";

const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
let rooms: any[];
let calls: string[];
let confirmAsked: string[] = [];
let confirmAnswer = true;

function api(path: string, init: RequestInit & { method: string }): Response | undefined {
  const p = path.split("?")[0];
  if (p === "/me") return json(fakeMe());
  if (p === "/rooms" && init.method === "GET") return json({ rooms });
  if (p.startsWith("/rooms/") && init.method === "DELETE") {
    calls.push(`DELETE ${p}`);
    rooms = rooms.filter(r => `/rooms/${r.id}` !== p);
    return new Response(null, { status: 204 });
  }
  return undefined;
}

before(async () => {
  await startApp({ url: "https://brain.example.test/memories", session: fakeSession() });
  await until("the app", () => document.querySelector(".shell"));
  window.confirm = (q?: string) => { confirmAsked.push(String(q)); return confirmAnswer; };
});
after(async () => { await stopApp(); });
beforeEach(() => {
  rooms = [
    { id: id(1), topic: "Synthetic: pick a paint colour", state: "closed", opened_by: "chair", opened_at: "2026-12-01T10:00:00Z",
      closed_at: "2026-12-01T11:00:00Z", closed_by: "Claude", summary_memory_id: id(9) },
    { id: id(2), topic: "Synthetic: plan a picnic", state: "closed", opened_by: "chair", opened_at: "2026-12-02T10:00:00Z",
      closed_at: "2026-12-02T11:00:00Z", closed_by: "Claude", summary_memory_id: null },
  ];
  calls = []; confirmAsked = []; confirmAnswer = true;
  fake.api = api;
});

const settle = async () => { await act(async () => { await sleep(60); }); };
async function setLang(l: "EN" | "ES") { await click(button(l)); await settle(); }
async function open(path: string, ready: () => unknown) { await go("/memories"); await settle(); await go(path); await until(path, ready); await settle(); }
const text = () => document.querySelector("main")?.textContent ?? document.body.textContent ?? "";
const row = (topic: string) => [...document.querySelectorAll(".past-row")].find(e => e.textContent?.includes(topic)) as HTMLElement | undefined;

for (const lang of ["EN", "ES"] as const) {
  const w = lang === "EN"
    ? { oldLead: "No other account can read it", friend: "friend", skipsTitle: "Importing does not bring back:",
        lead: "A friend can read a memory once you approve sending it. It becomes part of their brain when they accept it.",
        oldAccept: "reaches a friend only when you approve sending it and they accept",
        exportTitle: "The export leaves out:", exportSkips: ["Your friends", "The people you blocked", "The order you put your to-dos in"],
        skips: ["Archived memories", "Cues the app made by itself", "To-dos", "Projects", "Meeting rooms", "Account settings", "Your username"],
        deleteNames: ["to-dos", "projects", "meetings", "friends", "connections"], kept: "stay in their brain",
        del: "Delete meeting", stays: "Its summary stays in your memories", none: "It has no saved summary" }
    : { oldLead: "Ninguna otra cuenta puede leerlo", friend: "amigo", skipsTitle: "Al importar no vuelven:",
        lead: "Un amigo puede leer un recuerdo en cuanto apruebas enviárselo. Pasa a formar parte de su cerebro cuando lo acepta.",
        oldAccept: "llega a un amigo solo cuando apruebas enviarlo y lo acepta",
        exportTitle: "La exportación no incluye:", exportSkips: ["Tus amigos", "Las personas que bloqueaste", "El orden en que pusiste tus tareas"],
        skips: ["Los recuerdos archivados", "Las pistas que la app creó sola", "Las tareas", "Los proyectos", "Las salas de reunión", "Los ajustes de la cuenta", "Tu nombre de usuario"],
        deleteNames: ["tareas", "proyectos", "reuniones", "amigos", "conexiones"], kept: "se quedan en su cerebro",
        del: "Eliminar reunión", stays: "Su resumen se queda en tus recuerdos", none: "No tiene resumen guardado" };

  test(`${lang}: Privacy says friends can get a memory you send, lists what import skips, and Delete names everything`, async () => {
    await setLang(lang);
    await open("/privacy", () => document.querySelector('[data-testid="import-skips"]'));
    const page = text();
    assert.ok(!page.includes(w.oldLead), "the old 'no other account' promise is gone");
    assert.ok(page.includes(w.friend), "the lead mentions friends");
    // Review finding 4: a friend can read a sent memory before accepting it.
    assert.ok(page.includes(w.lead), "the lead says a friend can read it once you approve the send");
    assert.ok(!page.includes(w.oldAccept), "the old 'only after they accept' wording is gone");
    // Review finding 5: what the export itself leaves out.
    const out = document.querySelector('[data-testid="export-skips"]')!;
    assert.ok(out.textContent!.includes(w.exportTitle));
    assert.deepEqual([...out.querySelectorAll("li")].map(li => li.textContent), w.exportSkips);
    const skips = document.querySelector('[data-testid="import-skips"]')!;
    assert.ok(skips.textContent!.includes(w.skipsTitle));
    const items = [...skips.querySelectorAll("li")].map(li => li.textContent!);
    for (const s of w.skips) assert.ok(items.some(i => i.startsWith(s)), `import note names: ${s}`);
    for (const n of w.deleteNames) assert.ok(page.includes(n), `delete text names: ${n}`);
    assert.ok(page.includes(w.kept), "delete text says accepted shares stay with the friend");
    await setLang("EN");
  });

  test(`${lang}: a past meeting's Delete says what goes and what stays, with and without a summary`, async () => {
    await setLang(lang);
    await open("/rooms", () => row("paint colour"));
    await click(document.querySelector(".past summary"));
    confirmAnswer = false;
    await click(button(w.del, row("paint colour")!));
    await click(button(w.del, row("picnic")!));
    assert.equal(confirmAsked.length, 2);
    assert.ok(confirmAsked[0].includes("paint colour") && confirmAsked[0].includes(w.stays), confirmAsked[0]);
    assert.ok(confirmAsked[1].includes("picnic") && confirmAsked[1].includes(w.none), confirmAsked[1]);
    assert.deepEqual(calls, [], "No sends nothing");
    confirmAnswer = true;
    await click(button(w.del, row("picnic")!));
    await until("gone", () => !row("picnic"));
    assert.deepEqual(calls, [`DELETE /rooms/${id(2)}`]);
    await setLang("EN");
  });
}

test("the Source filter lists each app once: 'web' and 'web app' are You, and case or spacing doesn't split an app", async () => {
  const { sources, sourceKey } = await import("../../web/src/ui.tsx" as string);
  assert.equal(sourceKey("web"), "you");
  assert.equal(sourceKey("web app"), "you");
  assert.equal(sourceKey("Claude"), sourceKey(" claude "));
  assert.equal(sourceKey("Chat  GPT"), sourceKey("chat gpt"));
  // Review finding 6: spacing and case never make a second "You".
  for (const a of [" WEB ", "web  app", "Web App", "\tweb\n"]) assert.equal(sourceKey(a), "you", JSON.stringify(a));
  assert.deepEqual(sources(["web", " WEB ", "web  app"], "You").map(([, l]: [string, string]) => l), ["You"]);
  const got = sources(["Claude", "web", "claude", "web app", "Grok", " Grok "], "You");
  assert.deepEqual(got.map(([, label]: [string, string]) => label), ["You", "Claude", "Grok"]);
});
