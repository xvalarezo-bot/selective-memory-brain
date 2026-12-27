// The logo stands at the head of each page, once, and the landing page's own words and picture stay without it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { STORAGE_KEY, fake, fakeMe, fakeSession, json, startApp, stopApp, until } from "../e2e/fake-app.js";

fake.api = path => path === "/me" ? json(fakeMe()) : undefined;
after(stopApp);
const logos = () => [...document.querySelectorAll("svg.logo")];

test("the sign-in page has the logo in its header only; signed in, it heads the sidebar and the phone's top bar", async () => {
  await startApp({ url: "https://brain.example.test/", session: null });
  await until("the sign-in form", () => document.querySelector(".auth-card form"));
  assert.equal(logos().length, 1);
  assert.ok(logos()[0].closest(".landing-top"));
  assert.equal(document.querySelectorAll(".landing-copy svg, .landing-copy img, .memory-graph svg.logo").length, 0, "the hero stays clean");
  // Another window signs in: it writes the browser's storage, and says so.
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fakeSession()));
  await act(async () => { await fake.apiModule.supabase.auth._notifyAllSubscribers("SIGNED_IN", fakeSession(), false); });
  await until("the app", () => document.querySelector(".topbar"));
  assert.deepEqual(logos().map(l => !!l.closest(".sidebar") || !!l.closest(".topbar-brand")), [true, true]);
  // The link's name says what it shows, then where it goes.
  const link = document.querySelector(".topbar-brand")!;
  assert.deepEqual([...link.querySelectorAll(".sr-only")].map(x => x.textContent), ["Selective Memory Brain", "Memories"]);
  // Spoken from text: a label here would answer to "Memory" before the field of that name does.
  assert.ok(logos().every(l => l.getAttribute("aria-hidden") === "true" && !l.hasAttribute("aria-label") && l.parentElement!.textContent === "Selective Memory Brain"));
  assert.equal(document.querySelectorAll(".logo-wake").length, 0, "the old mark is gone");
});
