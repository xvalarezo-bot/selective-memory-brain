// A cue typed and not yet added with Enter belongs to the memory being saved.
// Leaving the box adds it as a chip, which moves everything below it down: done
// as the box is left, that took Save away from under the finger, so the first
// press did nothing at all. Real Chrome, because only a real layout moves.
// Every screen with a cue box is pressed once, with a finger and with a mouse.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { normalizeText } from "../../src/text.js";
import { admin, signUp, startServer, web, type Harness, type User } from "./harness.js";

const chromePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => p && existsSync(p));
if (!chromePath && process.env.CI) throw new Error("Chrome was not found on the CI runner; set CHROME_PATH");
const skip = chromePath ? false : "Chrome is not installed here (set CHROME_PATH to run this test)";

let h: Harness;
let browser: Browser;
before(async () => {
  if (skip) return;
  h = await startServer();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
}, { timeout: 60_000 });
after(async () => { await browser?.close(); await h?.stop(); });

const settings = async (u: User, onboarded: boolean) => {
  const { error } = await admin().from("brain_settings").upsert({ owner_id: u.id, onboarded, review_writes: false });
  if (error) throw new Error(`settings: ${error.message}`);
};
async function signedIn(u: User, device: "finger" | "mouse"): Promise<{ ctx: BrowserContext; p: Page }> {
  const ctx = await browser.newContext(device === "finger" ? { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  p.on("dialog", d => void d.accept());   // "Close this project?"
  // The sign-in's own writes may land while a test is under way: with a finger they always do.
  if (device === "finger") await p.route("**/api/disclaimer/accept", async r => { await new Promise(go => setTimeout(go, 1_200)); await r.continue().catch(() => {}); });
  await p.goto(`${h.base}/`);
  await p.getByLabel("Email").first().fill(u.email);
  await p.getByLabel("Password").first().fill(u.password!);
  await p.getByTestId("beta-accept").check();
  await p.locator('form button[type="submit"]').first().click();
  await p.waitForURL(/\/(memories|welcome)$/, { timeout: 15_000 });
  return { ctx, p };
}
const ok = <T>(r: { status: number; body: T }) => { if (r.status >= 300) throw new Error(JSON.stringify(r.body)); return r.body; };
/** The cues saved with it. What closes a meeting or a project puts that one's name before the summary. */
const cuesOf = async (u: User, summary: string) => {
  const { data, error } = await admin().from("memories").select("id, status, cues:memory_cues(cue_text, auto)").eq("owner_id", u.id).like("summary", `%${summary}`);
  if (error) throw new Error(error.message);
  return (data ?? []).flatMap(m => (m.cues as { cue_text: string; auto: boolean }[]).filter(c => !c.auto).map(c => c.cue_text)).sort();
};

/** A memory an app saved, waiting in Review with one cue. */
async function waiting(u: User, summary: string, cue: string) {
  const { data, error } = await admin().from("memories").insert({ owner_id: u.id, type: "semantic", status: "staged", summary, summary_norm: normalizeText(summary), salience: 0.5, actor: "Claude" }).select("id").single();
  if (error) throw new Error(error.message);
  const added = await admin().from("memory_cues").insert({ owner_id: u.id, memory_id: data.id, cue_text: cue, cue_norm: cue, kind: "semantic" });
  if (added.error) throw new Error(added.error.message);
}

/** Each screen: the request that saves (`sends`), and `open`, which gets to its cue box, with everything but the last cue filled in, and says what must be saved after one press. */
const isSave = (s: Screen, q: { method(): string; url(): string }) => s.sends.test(`${q.method()} ${new URL(q.url()).pathname}`);
interface Screen { name: string; onboarded?: false; max?: number; sends: RegExp; open: (p: Page, u: User) => Promise<{ save: string; summary: string; had: string[] }> }
const SCREENS: Screen[] = [
  { name: "a new memory", sends: /^POST \/api\/memories$/, open: async p => {
    await p.getByRole("button", { name: "New memory" }).first().click();
    await p.getByLabel("Summary", { exact: true }).fill("Synthetic: the kite is in the attic");
    return { save: "Save", summary: "Synthetic: the kite is in the attic", had: [] };
  } },
  { name: "a new memory whose chips already fill the row", sends: /^POST \/api\/memories$/, open: async p => {
    await p.getByRole("button", { name: "New memory" }).first().click();
    await p.getByLabel("Summary", { exact: true }).fill("Synthetic: the canoe is at the lake house");
    const had = ["canoe paddle and vest", "lake house garage door", "where the boats are kept", "summer things in storage"];
    for (const c of had) { await p.getByLabel("New cue").fill(c); await p.getByLabel("New cue").press("Enter"); }
    return { save: "Save", summary: "Synthetic: the canoe is at the lake house", had };
  } },
  { name: "the first memory of the welcome", sends: /^POST \/api\/memories$/, onboarded: false, open: async p => {
    await p.getByTestId("tour-skip").click();
    await p.locator("form input[required]").first().fill("Synthetic: the tent has a blue bag");
    return { save: "Save it", summary: "Synthetic: the tent has a blue bag", had: [] };
  } },
  { name: "an edit in Review", sends: /^PATCH \/api\/memories\/[^/]+$/, open: async (p, u) => {
    await waiting(u, "Synthetic: the ladder is lent out", "ladder");
    await p.goto(`${h.base}/review`);
    await p.getByRole("button", { name: "Edit", exact: true }).first().click();
    // Every cue taken off first, so Save has only the box to go by.
    await p.getByRole("button", { name: "Remove cue ladder" }).click();
    return { save: "Save", summary: "Synthetic: the ladder is lent out", had: [] };
  } },
  { name: "a memory with too few cues in Brain status", sends: /^POST \/api\/memories\/[^/]+\/cues$/, max: 6, open: async (p, u) => {
    ok(await web(h, u, "/memories", { body: { summary: "Synthetic: the drill needs a new bit", cues: ["power drill"], type: "semantic" } }));
    await p.goto(`${h.base}/status`);
    await p.getByTestId("audit-row").first().waitFor({ timeout: 10_000 });
    return { save: "Save cues", summary: "Synthetic: the drill needs a new bit", had: ["power drill"] };
  } },
  { name: "closing a project", sends: /^POST \/api\/projects\/[^/]+\/close$/, open: async (p, u) => {
    const id = ok(await web<any>(h, u, "/projects", { body: { title: "Synthetic: paint the shed", goal: "Synthetic: a green shed" } })).id;
    await p.goto(`${h.base}/projects/${id}`);
    await p.getByLabel(/outcome/i).first().fill("Synthetic: the shed is green now");
    return { save: "Close project", summary: "Synthetic: the shed is green now", had: [] };
  } },
  { name: "closing a meeting", sends: /^POST \/api\/rooms\/[^/]+\/close$/, open: async (p, u) => {
    ok(await web(h, u, "/rooms", { body: { topic: "Synthetic: plan a picnic" } }));
    await p.goto(`${h.base}/rooms`);
    await p.getByRole("button", { name: /^Close and save/ }).first().click();
    await p.locator("form textarea").first().fill("Synthetic: picnic on Saturday by the pond");
    return { save: "Save and close", summary: "Synthetic: picnic on Saturday by the pond", had: ["Synthetic: plan a picnic"] };
  } },
];

for (const device of ["finger", "mouse"] as const) for (const s of SCREENS) {
  test(`${s.name}: one press on the button, with a ${device}, saves the cue still in the box`, { skip, timeout: 60_000 }, async () => {
    const u = await signUp();
    await settings(u, s.onboarded ?? true);
    const { ctx, p } = await signedIn(u, device);
    try {
      const { save, summary, had } = await s.open(p, u);
      const cue = "the blue umbrella stand";
      const box = p.getByLabel("New cue").first();
      await box.click();
      await box.pressSequentially(cue);
      // The press itself, at the button's middle, once: no retry, and no waiting for the button to be ready.
      const button = p.getByRole("button", { name: save, exact: true }).first();
      await button.scrollIntoViewIfNeeded();
      const at = (await button.boundingBox())!;
      assert.equal(await button.isEnabled(), true, "the button can be pressed with only the box filled in");
      if (device === "finger") await p.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
      else { await p.mouse.move(at.x + at.width / 2, at.y + at.height / 2); await p.mouse.down(); await p.waitForTimeout(60); await p.mouse.up(); }
      const want = [...had, cue].sort();
      let got: string[] = [];
      for (let i = 0; i < 30 && got.join() !== want.join(); i++) { await new Promise(r => setTimeout(r, 100)); got = await cuesOf(u, summary); }
      assert.deepEqual(got, want);
    } finally { await ctx.close(); }
  });
}

// A box holds 12 cues, or 6 in Brain status. One below the limit, one more cue is
// saved; at the limit it stays in the box and the screen says why, and once a chip
// is taken off, the cue in the box takes its place.
const LIMITED = SCREENS.filter(s => s.name !== "a new memory whose chips already fill the row");
const LIMIT = {
  en: (n: number) => `You can add at most ${n} cues here. Remove one to add this one.`,
  es: (n: number) => `Aquí puedes agregar como máximo ${n} pistas. Quita una para agregar esta.`,
};
const chipsOf = async (p: Page) => (await p.locator(".cues-editor .chip").allTextContents()).map(c => c.trim());
/** Adds chips until the box holds `n`, whatever the screen started it with. */
async function fillTo(p: Page, n: number) {
  const box = p.getByLabel("New cue").first();
  for (let i = (await chipsOf(p)).length; i < n; i++) { await box.fill(`synthetic cue ${i + 1}`); await box.press("Enter"); }
  assert.equal((await chipsOf(p)).length, n);
}
async function savedCues(u: User, summary: string, want: string[]) {
  let got: string[] = [];
  for (let i = 0; i < 30 && got.join() !== want.join(); i++) { await new Promise(r => setTimeout(r, 100)); got = await cuesOf(u, summary); }
  assert.deepEqual(got, want);
}
type Way = "a mouse" | "a finger" | "Enter" | "Tab";
for (const s of LIMITED) for (const way of ["a mouse", "a finger", "Enter", "Tab"] as const satisfies readonly Way[]) {
  const max = s.max ?? 12;
  test(`${s.name}: at ${max - 1} cues and at ${max}, with ${way}: one more is saved, or stays in the box with the limit said, and takes a removed cue's place`, { skip, timeout: 90_000 }, async () => {
    const key = way === "Enter" || way === "Tab";
    const start = async () => {
      const u = await signUp();
      await settings(u, s.onboarded ?? true);
      const { ctx, p } = await signedIn(u, way === "a finger" ? "finger" : "mouse");
      const at = await s.open(p, u);
      const box = p.getByLabel("New cue").first(), save = p.getByRole("button", { name: at.save, exact: true }).first();
      let writes = 0;
      p.on("request", q => { if (isSave(s, q)) writes++; });
      const press = async (l: ReturnType<Page["locator"]>) => {
        await l.scrollIntoViewIfNeeded();
        const b = (await l.boundingBox())!, x = b.x + b.width / 2, y = b.y + b.height / 2;
        if (way === "a finger") await p.touchscreen.tap(x, y);
        else { await p.mouse.move(x, y); await p.mouse.down(); await p.waitForTimeout(40); await p.mouse.up(); }
      };
      const type = async (cue: string) => { await box.click(); await box.pressSequentially(cue); };
      /** What tries to add the cue in the box: the key, or one press on the button that saves. */
      const go = async () => { if (key) await box.press(way); else await press(save); };
      // Brain status adds to the cues a memory has; the others save what the box holds.
      const held = await chipsOf(p), had = at.had.filter(c => !held.includes(c));
      return { u, ctx, p, box, save, press, type, go, summary: at.summary, had, writes: () => writes };
    };

    // One below the limit: there is room for it.
    {
      const { u, ctx, p, press, save, type, go, summary, had } = await start();
      try {
        await fillTo(p, max - 1);
        const want = [...had, ...await chipsOf(p), "the last one"].sort();
        await type("the last one"); await go();
        if (key) {
          assert.deepEqual([(await chipsOf(p)).length, await p.getByTestId("cue-limit").count()], [max, 0]);
          await press(save);
        }
        await savedCues(u, summary, want);
      } finally { await ctx.close(); }
    }

    // At the limit.
    const { u, ctx, p, box, press, save, type, go, summary, had, writes } = await start();
    try {
      await fillTo(p, max);
      const before = await chipsOf(p);
      const refused = async (how: string) => {
        await p.waitForTimeout(150);
        assert.deepEqual([await chipsOf(p), await box.inputValue(), writes()], [before, "one too many", 0], `${how}: it stays in the box and nothing is sent`);
        assert.equal(await p.getByTestId("cue-limit").textContent(), LIMIT.en(max), how);
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `${how}: the page keeps its width`);
      };
      await type("one too many"); await go(); await refused("tried once");
      await press(save); await refused("Save pressed with it still there");
      const off = before[1];
      await press(p.getByRole("button", { name: `Remove cue ${off}`, exact: true }));
      await p.waitForTimeout(150);
      assert.equal(await p.getByTestId("cue-limit").count(), 0, "there is room now");
      await press(save);
      await savedCues(u, summary, [...had, ...before.filter(c => c !== off), "one too many"].sort());
    } finally { await ctx.close(); }
  });
}

// What is saved was read when the button was pressed, and then the box goes away.
// So while a save is under way the box takes nothing that would go with it.
for (const s of LIMITED) test(`${s.name}: while it is being saved the cues can't be changed, and after a failed save they can`, { skip, timeout: 60_000 }, async () => {
  const u = await signUp();
  await settings(u, s.onboarded ?? true);
  const { ctx, p } = await signedIn(u, "mouse");
  try {
    const { save, summary, had } = await s.open(p, u);
    const start = await chipsOf(p), others = had.filter(c => !start.includes(c));
    const box = p.getByLabel("New cue").first(), button = p.getByRole("button", { name: save, exact: true }).first();
    const remove = (c: string) => p.getByRole("button", { name: `Remove cue ${c}`, exact: true });
    for (const c of ["first cue here", "second cue here"]) { await box.fill(c); await box.press("Enter"); }
    let arrived!: () => void, go!: () => void, fails = true, sent = 0;
    let here = new Promise<void>(r => { arrived = r; }), on = new Promise<void>(r => { go = r; });
    await p.route("**/api/**", async route => {
      if (!isSave(s, route.request())) return route.fallback();
      sent++; arrived(); await on;
      if (fails) await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal error"}' }); else await route.continue();
    });
    const locked = async (cues: string[]) => {
      await here;
      assert.equal(await remove(cues[0]).isDisabled(), true, "a chip stays");
      await box.focus(); await p.keyboard.type("typed too late"); await p.keyboard.press("Enter");
      assert.deepEqual([await chipsOf(p), await box.inputValue()], [cues, ""], "nothing goes in");
      // The same for the rest of the form: a word typed now would go with it.
      assert.deepEqual(await box.evaluate(el => [...el.closest("form")!.querySelectorAll("input, textarea, select")].filter(f => !f.matches(":disabled, [readonly]")).map(f => f.outerHTML.slice(0, 80))), [], "every box is locked");
    };
    await button.click();
    await locked([...start, "first cue here", "second cue here"]);
    go();
    await p.locator(".error").first().waitFor();
    // It failed: everything is still there, and can be changed again.
    [here, on] = [new Promise<void>(r => { arrived = r; }), new Promise<void>(r => { go = r; })]; fails = false;
    await remove("first cue here").click();
    await box.fill("third cue here");
    await button.click();
    await locked([...start, "second cue here", "third cue here"]);
    go();
    await savedCues(u, summary, [...others, ...start, "second cue here", "third cue here"].sort());
    assert.equal(sent, 2);
  } finally { await ctx.close(); }
});

test("the limit in Spanish, a cue already there, and a box emptied by hand", { skip, timeout: 60_000 }, async () => {
  for (const s of LIMITED.filter(s => s.max || s.name === "closing a project")) {
    const u = await signUp(), max = s.max ?? 12;
    await settings(u, true);
    const { ctx, p } = await signedIn(u, "mouse");
    try {
      await s.open(p, u);
      await fillTo(p, max);
      const box = p.locator(".cues-editor input").first(), limit = p.getByTestId("cue-limit");
      await box.fill("SYNTHETIC CUE 2"); await box.press("Enter");
      assert.deepEqual([await box.inputValue(), await limit.count()], ["", 0], "a cue it already holds needs no room");
      await box.fill("una de más"); await box.press("Enter");
      assert.equal(await limit.textContent(), LIMIT.en(max));
      await p.getByRole("button", { name: "ES", exact: true }).first().click();
      assert.equal(await limit.textContent(), LIMIT.es(max));
      await box.fill("");
      assert.equal(await limit.count(), 0, "nothing left to add, nothing to say");
    } finally { await ctx.close(); }
  }
});

test("what else happens to a cue still in the box: Tab, a press that slides off, words picked with the mouse, a chip taken off, a cancelled edit", { skip, timeout: 60_000 }, async () => {
  const u = await signUp();
  await settings(u, true);
  const { ctx, p } = await signedIn(u, "mouse");
  const chips = async () => (await p.locator(".cues-editor .chip").allTextContents()).map(c => c.trim());
  const box = p.getByLabel("New cue").first();
  const middle = async (l: ReturnType<Page["locator"]>) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const; };
  const type = async (cue: string) => { await box.click(); await box.pressSequentially(cue); };
  let writes = 0;
  p.on("request", r => { if (r.method() !== "GET" && /\/api\/memories/.test(r.url())) writes++; });
  try {
    await p.getByRole("button", { name: "New memory" }).first().click();
    await p.getByLabel("Summary", { exact: true }).fill("Synthetic: the rake is by the gate");
    await type("garden rake"); await box.press("Tab");
    assert.deepEqual(await chips(), ["garden rake"], "Tab adds it");

    // Pressed on Save and let go elsewhere: nothing is saved, and the cue becomes a chip.
    await type("by the gate");
    await p.mouse.move(...await middle(p.getByRole("button", { name: "Save", exact: true }))); await p.mouse.down();
    await p.mouse.move(...await middle(p.getByLabel("Summary", { exact: true }))); await p.mouse.up();
    await p.waitForTimeout(150);
    assert.deepEqual(await chips(), ["garden rake", "by the gate"], "a press that slid off adds it once");

    // Picking the words in the box with the mouse, let go outside it, leaves them being typed.
    await type("half a cue");
    const [x, y] = await middle(box);
    await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x - 40, y + 60, { steps: 4 }); await p.mouse.up();
    await p.waitForTimeout(150);
    assert.deepEqual([await box.inputValue(), (await chips()).length], ["half a cue", 2], "still being typed");

    // Taking a chip off keeps the cue being typed: neither press nor cue is lost.
    await p.getByRole("button", { name: "Remove cue garden rake" }).click();
    await p.waitForTimeout(150);
    assert.deepEqual([await chips(), await box.inputValue()], [["by the gate", "half a cue"], ""]);
    assert.equal(writes, 0, "none of this saved anything");
  } finally { await ctx.close(); }

  // In Review, a cue left in the box of an edit that was cancelled is not counted by the next edit.
  const v = await signUp();
  await settings(v, true);
  const again = await signedIn(v, "mouse");
  try {
    await waiting(v, "Synthetic: the wheelbarrow squeaks", "wheelbarrow");
    await again.p.goto(`${h.base}/review`);
    const edit = again.p.getByRole("button", { name: "Edit", exact: true }).first(), save = again.p.getByRole("button", { name: "Save", exact: true });
    await edit.click();
    await again.p.getByLabel("New cue").click(); await again.p.keyboard.type("squeaks");
    assert.equal(await save.isEnabled(), true);
    await again.p.getByLabel("New cue").evaluate(el => (el.closest("form")!.querySelector(".btn.ghost") as HTMLButtonElement).click());
    await edit.click();
    await again.p.getByRole("button", { name: "Remove cue wheelbarrow" }).click();
    assert.equal(await save.isEnabled(), false, "no cue at all: nothing to save");
  } finally { await again.ctx.close(); }
});
