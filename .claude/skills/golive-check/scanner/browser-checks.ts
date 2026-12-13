// [SCAN] checks in a real, headless Chrome with a fresh profile each time.
// Requests to outside origins are recorded and then blocked before they leave,
// so a tracker on the page never receives anything from the scan.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";
import { CDN_HOSTS, TRACKER_COOKIES, TRACKER_HOSTS } from "./lists.js";
import { cspOrigins, namedIn } from "./http-checks.js";
import { isLoopbackOrigin } from "./net.js";
import { SCREEN_NAMES, screenShows, type Draft, type Lang, type Screen, type ScreenSeen } from "./disclaimer.js";
import type { Result } from "./types.js";

const CANDIDATES = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean) as string[];
export const findChrome = () => CANDIDATES.find(p => existsSync(p));

export interface BrowserOptions {
  target: string;
  chromePath: string;
  /** Outside origins the app needs (its backend). Requests to them go through; all other outside requests are blocked after being recorded. */
  allowOrigins?: string[];
  /** Privacy notice text, to see whether contacted origins are named. */
  notice: string | null;
  /** The beta disclaimer drafts: the wording each screen must show (items 4.1, 4.3, 4.7). */
  disclaimer?: Draft | null;
  /** Signs a page in as a synthetic account (account mode only). Must work whatever the browser language. */
  signIn?: (page: Page) => Promise<void>;
  /** A fresh address of the MCP app-connection consent screen for a synthetic app (account mode only). */
  consentUrl?: () => Promise<string>;
  /** Extra signed-in paths to scan for accessibility (default: links in the app's nav, up to 6). */
  signedInPaths?: string[];
}

const ACCEPT = /^\s*(accept( all)?( cookies)?|i agree|agree|allow( all)?( cookies)?|ok,? got it|got it|aceptar( todo| todas)?|acepto|permitir( todo| todas)?)\s*$/i;
const REJECT = /^\s*(reject( all)?( cookies)?|decline( all)?|deny|refuse|necessary only|only necessary|essential only|use necessary cookies only|rechazar( todo| todas)?|solo (las )?necesarias|denegar)\s*$/i;
const PRIVACY_LINK = /privacy|privacidad/i;
const TERMS_LINK = /terms|términos|terminos|condiciones/i;

interface Req { url: string; origin: string; host: string; type: string; phase: string }

const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return ""; } };
const originOf = (u: string) => { try { return new URL(u).origin; } catch { return ""; } };
const isTracker = (host: string) => TRACKER_HOSTS.some(t => host === t || host.endsWith("." + t));
const isCdn = (host: string) => CDN_HOSTS.some(t => host === t || host.endsWith("." + t));

export async function browserChecks(o: BrowserOptions): Promise<Record<string, Result>> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: o.chromePath, headless: true });
  try { return await run(browser, o); } finally { await browser.close(); }
}

async function run(browser: Browser, o: BrowserOptions): Promise<Record<string, Result>> {
  const target = new URL(o.target).origin;
  const allow = new Set((o.allowOrigins ?? []).map(originOf));
  const reqs: Req[] = [];
  let phase = "before consent";

  const fresh = async (opts: { locale?: string; gpc?: boolean } = {}) => {
    const ctx = await browser.newContext({
      locale: opts.locale ?? "en-US", serviceWorkers: "block",
      extraHTTPHeaders: { "Accept-Language": opts.locale ?? "en-US", ...(opts.gpc ? { "Sec-GPC": "1" } : {}) },
    });
    if (opts.gpc) await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true }));
    await ctx.route("**/*", route => {
      const r = route.request();
      const origin = originOf(r.url());
      if (origin === target || allow.has(origin) || !/^https?:/.test(r.url())) return route.continue();
      return route.abort("blockedbyclient");
    });
    return ctx;
  };
  const record = (ctx: BrowserContext, into: Req[], label: () => string) =>
    ctx.on("request", (r: Request) => { if (/^https?:/.test(r.url())) into.push({ url: r.url(), origin: originOf(r.url()), host: hostOf(r.url()), type: r.resourceType(), phase: label() }); });
  const settle = async (p: Page) => { await p.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {}); await p.waitForTimeout(1500); };

  const out: Record<string, Result> = {};
  const storageSeen: Stored[] = [];

  // ---- Fresh English visit, no clicks.
  const ctx = await fresh();
  record(ctx, reqs, () => phase);
  const page = await ctx.newPage();
  const resp = await page.goto(o.target, { waitUntil: "domcontentloaded" });
  await settle(page);
  const csp = resp?.headers()["content-security-policy"] ?? "";
  const pre = reqs.filter(r => r.phase === "before consent");
  const outsidePre = pre.filter(r => r.origin !== target);

  // 2.1
  const trackersPre = outsidePre.filter(r => isTracker(r.host));
  const otherPre = outsidePre.filter(r => !isTracker(r.host) && !isCdn(r.host));
  const unexpected = otherPre.filter(r => !allow.has(r.origin));
  out["2.1"] = trackersPre.length
    ? { status: "fail", summary: `${trackersPre.length} tracker requests before any consent.`, evidence: uniq(trackersPre.map(r => `${r.type} ${short(r.url)}`)), fix: "Load these only after the visitor opts in, or remove them." }
    : unexpected.length
      ? { status: "warn", summary: "No known trackers, but other outside requests happen before consent.", evidence: uniq(unexpected.map(r => `${r.type} ${short(r.url)}`)), fix: "Confirm each is strictly necessary for the service; otherwise wait for consent." }
      : { status: "pass", summary: "No tracker or unexpected outside request before consent.", evidence: [`${pre.length} requests on the first visit`, ...uniq(otherPre.map(r => `allowed backend: ${r.origin}`))] };

  // 2.2
  const cookies = await ctx.cookies();
  const storage = await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) })).catch(() => ({ local: [] as string[], session: [] as string[] }));
  const targetHost = new URL(o.target).hostname;
  const badCookies = cookies.filter(c => TRACKER_COOKIES.test(c.name) || !(targetHost === c.domain.replace(/^\./, "") || targetHost.endsWith(c.domain.replace(/^\./, ""))));
  const badStorage = [...storage.local, ...storage.session].filter(k => TRACKER_COOKIES.test(k));
  out["2.2"] = badCookies.length || badStorage.length
    ? { status: "fail", summary: "Tracking cookies or storage are set before consent.", evidence: [...badCookies.map(c => `cookie ${c.name} on ${c.domain}`), ...badStorage.map(k => `storage key ${k}`)], fix: "Set them only after opt-in." }
    : { status: "pass", summary: "Nothing tracking is stored before consent.", evidence: [`cookies: ${cookies.map(c => c.name).join(", ") || "none"}`, `localStorage: ${storage.local.join(", ") || "none"}`, `sessionStorage: ${storage.session.join(", ") || "none"}`] };

  // 1.6 / 4.1 / 6.6: what the sign-in page shows
  const links = await page.$$eval("a[href]", as => as.map(a => ({ text: (a.textContent ?? "").trim(), href: (a as HTMLAnchorElement).href }))).catch(() => [] as { text: string; href: string }[]);
  const text = await page.evaluate(() => document.body.innerText).catch(() => "");
  const privacyLink = links.find(l => PRIVACY_LINK.test(l.text) || /\/privacy|\/privacidad/i.test(l.href));
  const termsLink = links.find(l => TERMS_LINK.test(l.text) || /\/terms|\/terminos|\/tos\b/i.test(l.href));
  const legalPages: { kind: string; url: string; ok: boolean; why: string; text: string }[] = [];
  for (const [kind, l, re] of [["privacy", privacyLink, PRIVACY_LINK], ["terms", termsLink, TERMS_LINK]] as const) {
    if (!l) continue;
    const p = await ctx.newPage();
    const r = await p.goto(l.href, { waitUntil: "domcontentloaded" }).catch(() => null);
    await settle(p);
    const headings = await p.$$eval("h1, h2", hs => hs.map(h => h.textContent ?? "")).catch(() => [] as string[]);
    const body = await p.evaluate(() => document.body.innerText).catch(() => "");
    const ok = (r?.status() ?? 0) < 400 && headings.some(h => re.test(h)) && body.length > 300;
    legalPages.push({ kind, url: l.href, ok, why: `status ${r?.status() ?? "none"}, headings: ${headings.slice(0, 3).join(" | ") || "none"}, ${body.length} characters`, text: body });
    await p.close();
  }
  const missingLegal = [!privacyLink && "no privacy link", !termsLink && "no terms link", ...legalPages.filter(x => !x.ok).map(x => `${x.kind} link ${short(x.url)} doesn't open a ${x.kind} page signed out (${x.why})`)].filter(Boolean) as string[];
  out["1.6"] = missingLegal.length
    ? { status: "fail", summary: "The sign-in page doesn't link to a readable privacy policy and terms.", evidence: [...missingLegal, ...legalPages.filter(x => x.ok).map(x => `ok: ${x.kind} ${short(x.url)}`)], fix: "Publish both as public pages (drafts for the lawyer are in drafts/legal-drafts.md) and link them from the sign-in page and the disclaimer." }
    : { status: "pass", summary: "Privacy policy and terms are linked and open signed out.", evidence: legalPages.map(x => `${x.kind}: ${short(x.url)} (${x.why})`) };

  const signinSeen: Partial<Record<Lang, ScreenSeen>> = { en: { url: page.url(), text, links } };
  const contactText = [text, ...legalPages.map(x => x.text)].join("\n");
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(contactText)?.[0];
  const mailto = links.find(l => l.href.startsWith("mailto:"));
  out["6.6"] = email || mailto
    ? { status: "pass", summary: "A public page gives a way to contact whoever runs the service.", evidence: [email ? `address shown: ${email}` : `mailto link: ${mailto!.href}`, "the operator's legal name should be on the same page: checked by the lawyer with 6.2-6.5"] }
    : { status: "fail", summary: "No public page says who runs the service or how to reach them.", evidence: [`looked at the sign-in page${legalPages.length ? " and its legal pages" : ""}`], fix: "Name the operator and give a contact address in the privacy notice and terms (the owner chooses the address)." };

  // 5.1 axe on public pages, English
  const axeSrc = loadAxe();
  const pub: string[] = [];
  const pubViolations: string[] = [];
  pub.push(`${o.target} (en)`);
  pubViolations.push(...(await axe(page, axeSrc)).map(v => `${o.target} (en): ${v}`));
  for (const lp of legalPages.filter(x => x.ok)) {
    const p = await ctx.newPage();
    await p.goto(lp.url, { waitUntil: "domcontentloaded" }); await settle(p);
    pub.push(`${lp.url} (en)`);
    pubViolations.push(...(await axe(p, axeSrc)).map(v => `${short(lp.url)} (en): ${v}`));
    await p.close();
  }
  const enText = text;
  storageSeen.push(...await storageOn(ctx, page, "first visit"));
  await ctx.close();

  // ---- 12.3 and 5.1 in Spanish (fresh profile, Spanish browser)
  const esCtx = await fresh({ locale: "es-ES" });
  record(esCtx, reqs, () => "spanish visit");
  const esPage = await esCtx.newPage();
  await esPage.goto(o.target, { waitUntil: "domcontentloaded" }); await settle(esPage);
  const lang = await esPage.evaluate(() => document.documentElement.lang).catch(() => "");
  const esText = await esPage.evaluate(() => document.body.innerText).catch(() => "");
  signinSeen.es = { url: esPage.url(), text: esText, links: await linksOn(esPage) };
  storageSeen.push(...await storageOn(esCtx, esPage, "Spanish visit"));
  pub.push(`${o.target} (es)`);
  pubViolations.push(...(await axe(esPage, axeSrc)).map(v => `${o.target} (es): ${v}`));
  await esCtx.close();
  out["12.3"] = /^es\b/i.test(lang) && esText.trim() !== enText.trim()
    ? { status: "pass", summary: "With a Spanish browser the page switches to Spanish.", evidence: [`lang="${lang}"`, `first line: ${firstLine(esText)}`] }
    : { status: "fail", summary: "With a Spanish browser the page doesn't switch fully to Spanish.", evidence: [`lang="${lang || "(none)"}"`, `first line: ${firstLine(esText)}`], fix: "Pick Spanish from the browser language and set <html lang=\"es\">." };
  out["5.1"] = pubViolations.length
    ? { status: "fail", summary: `${pubViolations.length} WCAG 2.1 A/AA problems on public pages.`, evidence: pubViolations.slice(0, 40), fix: "Fix each rule axe names; its help link is in the evidence." }
    : { status: "pass", summary: `No axe WCAG 2.1 A/AA violations on ${pub.length} public page views.`, evidence: pub };

  out["4.1"] = disclaimerResult("signin", signinSeen, o.disclaimer);

  // ---- 2.3 GPC
  const gpcReqs: Req[] = [];
  const gpcCtx = await fresh({ gpc: true });
  record(gpcCtx, gpcReqs, () => "gpc");
  const gpcPage = await gpcCtx.newPage();
  await gpcPage.goto(o.target, { waitUntil: "domcontentloaded" }); await settle(gpcPage);
  const gpcAccept = await findButton(gpcPage, ACCEPT);
  if (gpcAccept) { await gpcAccept.click().catch(() => {}); await settle(gpcPage); }
  await gpcCtx.close();
  const gpcTrackers = gpcReqs.filter(r => isTracker(r.host));
  out["2.3"] = gpcTrackers.length
    ? { status: "fail", summary: `With Global Privacy Control on, ${gpcTrackers.length} tracker requests still happen.`, evidence: uniq(gpcTrackers.map(r => short(r.url))), fix: "Read navigator.globalPrivacyControl / the Sec-GPC header and skip sale/share trackers when it is on, even after a click on Accept." }
    : { status: "pass", summary: `With Global Privacy Control on, no tracker loads${gpcAccept ? ", even after Accept" : ""}.`, evidence: [`${gpcReqs.length} requests seen with GPC on`] };

  // ---- 2.4 banner
  const bReqs: Req[] = [];
  const bCtx = await fresh();
  record(bCtx, bReqs, () => "banner");
  const bPage = await bCtx.newPage();
  await bPage.goto(o.target, { waitUntil: "domcontentloaded" }); await settle(bPage);
  const accept = await findButton(bPage, ACCEPT);
  const reject = await findButton(bPage, REJECT);
  const anyTrackers = reqs.concat(gpcReqs).some(r => isTracker(r.host));
  if (!accept && !reject) {
    out["2.4"] = anyTrackers
      ? { status: "fail", summary: "Trackers load but there's no consent banner at all.", evidence: ["no Accept or Reject button on the first visit"], fix: "Remove the trackers, or ask first with Accept and Reject side by side." }
      : { status: "pass", summary: "No consent banner, and nothing on the page needs one.", evidence: ["no Accept/Reject buttons; no tracker requests on any visit"] };
  } else if (accept && !reject) {
    out["2.4"] = { status: "fail", summary: "The banner has Accept but no Reject on the same layer.", evidence: [`accept: "${(await accept.innerText()).trim()}"`, "no visible reject/decline button beside it"], fix: "Put Reject next to Accept, same size and style, on the first layer." };
  } else {
    const [a, rj] = [await accept!.boundingBox(), await reject!.boundingBox()];
    const ratio = a && rj ? (rj.width * rj.height) / (a.width * a.height) : 0;
    const before = bReqs.length;
    await reject!.click().catch(() => {});
    await settle(bPage);
    const after = bReqs.slice(before).filter(r => isTracker(r.host));
    out["2.4"] = after.length
      ? { status: "fail", summary: "Trackers still load after Reject.", evidence: uniq(after.map(r => short(r.url))) }
      : ratio < 0.5
        ? { status: "warn", summary: "Reject works, but it is much smaller than Accept.", evidence: [`Reject is ${Math.round(ratio * 100)}% of Accept's size`], fix: "Give Reject the same size and weight as Accept." }
        : { status: "pass", summary: "Reject sits beside Accept, is as easy to press, and stops trackers.", evidence: [`Reject is ${Math.round(ratio * 100)}% of Accept's size`] };
  }
  await bCtx.close();

  // ---- 3.1 / 3.4 across every visit
  const all = [...reqs, ...gpcReqs, ...bReqs];
  const cdn = all.filter(r => isCdn(r.host) || (r.type === "font" && r.origin !== target));
  out["3.1"] = cdn.length
    ? { status: "fail", summary: "Fonts or scripts are fetched from a CDN.", evidence: uniq(cdn.map(r => `${r.type} ${short(r.url)}`)), fix: "Serve them from this site (item 3.2 shows where they are in the code)." }
    : { status: "pass", summary: "Every font and script comes from this site.", evidence: [`${all.length} requests over ${4} fresh visits`] };
  const outside = uniq(all.filter(r => r.origin !== target).map(r => r.origin));
  const allowedByCsp = cspOrigins(csp);
  const notInCsp = outside.filter(x => !allowedByCsp.some(c => c === x || (c.startsWith("*.") && hostOf(x).endsWith(c.slice(1))) || hostOf(c.includes("://") ? c : `https://${c}`) === hostOf(x)));
  const notNamed = outside.filter(x => !isLoopbackOrigin(x) && !(o.notice && namedIn(x, o.notice)));
  out["3.4"] = notInCsp.length || notNamed.length
    ? { status: "fail", summary: "Pages contact outside origins that the CSP or the privacy notice leaves out.", evidence: [...notInCsp.map(x => `not in CSP: ${x}`), ...notNamed.map(x => `not in privacy notice: ${x}`)], fix: "Remove the request, or allow it in the CSP and name the service in the privacy notice." }
    : { status: outside.length ? "pass" : "info", summary: outside.length ? `All ${outside.length} outside origins contacted are in the CSP and the notice.` : "Pages contact no outside origins.", evidence: outside.length ? outside : [`${all.length} requests over 4 fresh visits, all to ${target}`] };

  // ---- Signed in (account mode): 4.3, 4.7, 5.2, in English and then Spanish
  if (o.signIn) {
    const mainSeen: Partial<Record<Lang, ScreenSeen>> = {};
    const consentSeen: Partial<Record<Lang, ScreenSeen>> = {};
    for (const lang of ["en", "es"] as const) {
      const sCtx = await fresh({ locale: lang === "es" ? "es-ES" : "en-US" });
      const sPage = await sCtx.newPage();
      try {
        await o.signIn(sPage);
      } catch (e) {
        // A sign-in the scanner couldn't drive says nothing about the app: report it as not run.
        const why = { status: "not_run" as const, summary: `The scanner couldn't sign the synthetic account in through the web app (${lang}).`, evidence: [String((e as Error).message).split("\n")[0].slice(0, 200), `stopped at ${sPage.url()}`] };
        for (const id of ["4.3", "4.7", "5.2"]) out[id] ??= why;
        await sCtx.close();
        break;
      }
      await settle(sPage);
      mainSeen[lang] = { url: sPage.url(), text: await sPage.evaluate(() => document.body.innerText).catch(() => ""), links: await linksOn(sPage) };
      storageSeen.push(...await storageOn(sCtx, sPage, `signed in (${lang})`));
      if (lang === "en") {
        const navPaths = o.signedInPaths ?? uniq(await sPage.$$eval("nav a[href^='/']", as => as.map(a => (a as HTMLAnchorElement).pathname)).catch(() => [] as string[])).slice(0, 6);
        const views = [sPage.url()];
        const v2: string[] = (await axe(sPage, axeSrc)).map(v => `${new URL(sPage.url()).pathname}: ${v}`);
        for (const p of navPaths) {
          await sPage.goto(new URL(p, o.target).href, { waitUntil: "domcontentloaded" }); await settle(sPage);
          views.push(p);
          v2.push(...(await axe(sPage, axeSrc)).map(v => `${p}: ${v}`));
        }
        out["5.2"] = v2.length
          ? { status: "fail", summary: `${v2.length} WCAG 2.1 A/AA problems on signed-in screens.`, evidence: v2.slice(0, 40), fix: "Fix each rule axe names; its help link is in the evidence." }
          : { status: "pass", summary: `No axe WCAG 2.1 A/AA violations on ${views.length} signed-in screens.`, evidence: views };
      }
      if (o.consentUrl) {
        const url = await o.consentUrl();
        await sPage.goto(url, { waitUntil: "domcontentloaded" }); await settle(sPage);
        consentSeen[lang] = { url: sPage.url().replace(/([?&](code_challenge|state)=)[^&]+/g, "$1…"), text: await sPage.evaluate(() => document.body.innerText).catch(() => ""), links: await linksOn(sPage) };
      }
      await sCtx.close();
    }
    if (mainSeen.en) out["4.3"] ??= disclaimerResult("main", mainSeen, o.disclaimer);
    if (mainSeen.en) out["4.7"] ??= o.consentUrl
      ? disclaimerResult("mcp_consent", consentSeen, o.disclaimer)
      : { status: "not_run", summary: "No consent screen address: needs a synthetic account (--account local).", evidence: [] };
  }

  // ---- 2.7 cookies and browser storage the app sets, against the privacy notice
  const kinds = new Map<string, string[]>();
  for (const x of storageSeen) { const k = `${x.kind} ${x.name}`; kinds.set(k, uniq([...(kinds.get(k) ?? []), x.where])); }
  const unlisted = [...kinds.keys()].filter(k => !(o.notice && listedIn(k.slice(k.indexOf(" ") + 1), o.notice)));
  out["2.7"] = !kinds.size
    ? { status: "pass", summary: "The app sets no cookies or browser storage on any visit the scan made.", evidence: [`looked after ${o.signIn ? "signed-out and signed-in visits" : "signed-out visits"} in English and Spanish`] }
    : !o.notice
      ? { status: "fail", summary: "The app stores things in the browser, and there's no privacy notice to list them.", evidence: [...kinds].map(([k, w]) => `${k} (${w.join(", ")})`), fix: "List each cookie and storage key, what it's for and how long it lasts, in the privacy notice." }
      : unlisted.length
        ? { status: "fail", summary: `${unlisted.length} of ${kinds.size} cookies or storage keys aren't listed in the privacy notice.`, evidence: [...unlisted.map(k => `not listed: ${k} (${kinds.get(k)!.join(", ")})`), ...[...kinds.keys()].filter(k => !unlisted.includes(k)).map(k => `listed: ${k}`)], fix: "List each one in the privacy notice: its name, what it's for and how long it lasts (a name with a project id may be written with <project> in its place)." }
        : { status: "pass", summary: `All ${kinds.size} cookies and storage keys the app sets are listed in the privacy notice.`, evidence: [...kinds].map(([k, w]) => `${k} (${w.join(", ")})`) };
  return out;
}

async function findButton(p: Page, re: RegExp) {
  for (const b of await p.$$("button, [role=button], a, input[type=button], input[type=submit]")) {
    const t = (await b.evaluate(e => (e as HTMLInputElement).value || e.textContent || "").catch(() => "")).trim();
    if (re.test(t) && await b.isVisible().catch(() => false)) return b;
  }
  return null;
}

let axeCache: string | undefined;
function loadAxe(): string {
  if (!axeCache) axeCache = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
  return axeCache;
}

/** axe-core's WCAG 2.1 A and AA rules. Injected over the DevTools protocol, so the page's CSP doesn't block it. */
async function axe(p: Page, src: string): Promise<string[]> {
  await p.evaluate(src);
  const v = await p.evaluate(async () => {
    const r = await (window as any).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] });
    return r.violations.map((x: any) => ({ id: x.id, impact: x.impact, help: x.help, url: x.helpUrl, n: x.nodes.length, first: x.nodes[0]?.target?.join(" ") }));
  }) as { id: string; impact: string; help: string; url: string; n: number; first: string }[];
  return v.map(x => `${x.id} (${x.impact}, ${x.n} element${x.n === 1 ? "" : "s"}, e.g. ${x.first}): ${x.help} ${x.url}`);
}

interface Stored { kind: "cookie" | "localStorage" | "sessionStorage"; name: string; where: string }

async function linksOn(p: Page) {
  return p.$$eval("a[href]", as => as.map(a => ({ text: (a.textContent ?? "").trim(), href: (a as HTMLAnchorElement).href }))).catch(() => [] as { text: string; href: string }[]);
}

async function storageOn(ctx: BrowserContext, p: Page, where: string): Promise<Stored[]> {
  const st = await p.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) })).catch(() => ({ local: [] as string[], session: [] as string[] }));
  return [
    ...(await ctx.cookies()).map(c => ({ kind: "cookie" as const, name: c.name, where })),
    ...st.local.map(name => ({ kind: "localStorage" as const, name, where })),
    ...st.session.map(name => ({ kind: "sessionStorage" as const, name, where })),
  ];
}

/** Is a cookie or storage name written in the notice? Parts that vary by project (numbers, ids) may be written as a placeholder. */
export function listedIn(name: string, notice: string): boolean {
  const parts = name.split(/([-_.:])/);
  const variable = (p: string) => /^\d+$/.test(p) || /^[0-9a-f]{8,}$/i.test(p) || /^[a-z0-9]{16,}$/i.test(p);
  const re = parts.map(p => /^[-_.:]$/.test(p) ? p.replace(/[.]/g, "\\.") : variable(p) ? "\\S*?" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(`(^|[^\\w-])${re}($|[^\\w-])`, "i").test(notice);
}

function disclaimerResult(screen: Screen, seen: Partial<Record<Lang, ScreenSeen>>, d: Draft | null | undefined): Result {
  const name = SCREEN_NAMES[screen];
  if (!d) return { status: "fail", summary: `No disclaimer drafts to check the ${name} against.`, evidence: ["no drafts/beta-disclaimer.json"], fix: "Restore the drafts." };
  const ev: string[] = [];
  let ok = true;
  for (const lang of ["en", "es"] as const) {
    const s = seen[lang];
    if (!s) { ok = false; ev.push(`${lang}: the scan didn't reach the ${name}`); continue; }
    const r = screenShows(s, d.screens[screen]?.[lang], lang);
    ok &&= r.ok; ev.push(...r.evidence);
  }
  return ok
    ? { status: "pass", summary: `The ${name} shows the drafted beta disclaimer with privacy and terms links, in English and Spanish.`, evidence: ev }
    : { status: "fail", summary: `The ${name} doesn't show the drafted beta disclaimer with both links in both languages.`, evidence: ev, fix: `Add the ${screen} disclaimer from drafts/beta-disclaimer.json once XV and the lawyer approve it (4.6), in a separate PR.` };
}

const uniq = <T>(xs: T[]) => [...new Set(xs)];
const short = (u: string) => u.length > 120 ? u.slice(0, 117) + "…" : u;
const firstLine = (t: string) => (t.split("\n").map(s => s.trim()).find(Boolean) ?? "(empty)").slice(0, 120);
