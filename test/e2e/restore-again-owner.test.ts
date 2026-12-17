// Xavier's round 5 review of PR 59: Restore again keeps the file it shows, so
// after another account signs in it must not send that file anywhere.
// Synthetic UI only.
import { test } from "node:test"
import assert from "node:assert/strict"
import { act } from "react"
import { fake, startApp, stopApp, until, fakeSession, json, STORAGE_KEY, USER_ID, whoSent, sleep } from "./fake-app.js"

test("Restore again sends nothing once another account has signed in", async () => {
  const sent: { sub?: string; path: string }[] = []
  fake.api = (path, init) => {
    if (!path.startsWith("/import/runs")) return undefined
    sent.push({ sub: whoSent(new Headers(init.headers).get("Authorization"))?.sub, path })
    // The file was restored in full before: the start says so.
    return json({ id: "first", status: "done", done: [0], pieces: 1, totals: { imported: 3, merged: 0, skipped: 0 } })
  }
  await startApp({ url: "https://brain.example.test/privacy", session: fakeSession() })
  try {
    const input = await until("file input", () => document.querySelector<HTMLInputElement>("input[type=file]"))
    const file = new window.File([JSON.stringify({ memories: [{ summary: "Garden schedule", cues: ["garden planning"] }] })], "garden.json", { type: "application/json" })
    Object.defineProperty(input, "files", { configurable: true, value: [file] })
    await act(async () => { input.dispatchEvent(new window.Event("change", { bubbles: true })) })
    const again = await until("Restore again", () => [...document.querySelectorAll("button")].find(b => b.textContent === "Restore again"))
    assert.ok(sent.length > 0 && sent.every(s => s.sub === USER_ID))
    const before = sent.length
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession({ other: true })))
    await act(async () => { again.dispatchEvent(new window.MouseEvent("click", { bubbles: true })) })
    await act(async () => { await sleep(300) })
    assert.deepEqual(sent.slice(before), [], "the file must not be sent under the other sign-in")
    assert.ok(![...document.querySelectorAll("button")].some(b => b.textContent === "Restore again"), "the old file is dropped")
    assert.match(document.body.textContent ?? "", /restored to the account signed in before/)
  } finally { await stopApp() }
})
