// [CODE] checks: read the repository only. Nothing here runs the app or sends anything anywhere.
import path from "node:path";
import { Repo, appSource, docsFile, notScanner, webSource, where, type Hit } from "./files.js";
import {
  AFFILIATE, BILLING_PACKAGES, CDN_HOSTS, CLAIM_WORDS, CONSENT_CODE, CONSENT_PACKAGES, DO_NOT_SELL_LINK, JWT, MAIL_PACKAGES,
  MARKETING_MAIL_PACKAGES, NOT_SOLD, NOTICE_TOPICS, OTHER_PRODUCTS, OVERLAY_HOSTS, OVERLAY_PACKAGES, SECRET_PATTERNS, SMS_PACKAGES,
  TRACKER_HOSTS, TRACKER_PACKAGES, TRACKER_SNIPPETS,
} from "./lists.js";
import { compareStrings, readStrings } from "./strings.js";
import { CONCEPTS, draftProblems, parseDraft, type Draft } from "./disclaimer.js";
import type { Result } from "./types.js";

export interface RepoOptions {
  /** Privacy notice files, first one found wins. */
  privacyDocs?: string[];
  /** The module that exports STRINGS = { en, es }. */
  i18nModule?: string;
  /** The beta disclaimer drafts (JSON). */
  disclaimerFile?: string;
}

export const DISCLAIMER_FILE = ".claude/skills/golive-check/drafts/beta-disclaimer.json";

const DEFAULTS: Required<RepoOptions> = {
  privacyDocs: ["docs/PRIVACY.md", "PRIVACY.md", "docs/privacy.md"],
  i18nModule: "web/src/i18n.ts",
  disclaimerFile: DISCLAIMER_FILE,
};

const cap = <T>(xs: T[], n = 25) => xs.length > n ? [...xs.slice(0, n).map(String), `… and ${xs.length - n} more`] : xs.map(String);
const hits = (hs: Hit[], n = 25) => cap(hs.map(where), n);

function deps(repo: Repo): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of repo.files.filter(f => /(^|\/)package\.json$/.test(f) && notScanner(f) && !f.includes("node_modules"))) {
    try {
      const pkg = JSON.parse(repo.read(f));
      for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"])
        for (const name of Object.keys(pkg[k] ?? {})) out.set(name, f);
    } catch { /* not JSON: ignore */ }
  }
  return out;
}

export function privacyDoc(repo: Repo, opts: RepoOptions = {}): string | null {
  return (opts.privacyDocs ?? DEFAULTS.privacyDocs).find(p => repo.has(p)) ?? null;
}

export async function repoChecks(root: string, opts: RepoOptions = {}): Promise<Record<string, Result>> {
  const o = { ...DEFAULTS, ...opts };
  const repo = new Repo(root);
  const pkgs = deps(repo);
  const privacy = privacyDoc(repo, o);
  const privacyText = privacy ? repo.read(privacy) : "";
  const r: Record<string, Result> = {};

  // 1.1 data inventory
  if (!privacy) r["1.1"] = { status: "fail", summary: "No privacy notice found.", evidence: [`looked for ${o.privacyDocs.join(", ")}`], fix: "Write a privacy notice that lists what is stored, why, and for how long. A draft outline is in drafts/legal-drafts.md." };
  else {
    const h = privacyText.split("\n").map((t, i) => ({ t, i })).filter(x => /^#+ .*(what (is|we) (store|collect)|data we (collect|store|keep))/i.test(x.t));
    r["1.1"] = h.length
      ? { status: "pass", summary: `${privacy} has a section on what is stored.`, evidence: h.map(x => `${privacy}:${x.i + 1}: ${x.t.trim()}`) }
      : { status: "fail", summary: `${privacy} has no section saying what personal data is stored.`, evidence: [privacy], fix: "Add a 'What is stored' section to the privacy notice." };
  }

  // 1.7 what the privacy notice covers
  if (!privacy) r["1.7"] = { status: "fail", summary: "No privacy notice to read.", evidence: [`looked for ${o.privacyDocs.join(", ")}`], fix: "Write the privacy notice (outline in drafts/legal-drafts.md)." };
  else {
    const esDoc = privacy.replace(/\.md$/i, ".es.md");
    const docs: [string, "en" | "es"][] = [[privacy, "en"], ...(repo.has(esDoc) ? [[esDoc, "es"] as [string, "es"]] : [])];
    const gaps: string[] = [], found: string[] = [];
    for (const [doc, lang] of docs) {
      const text = repo.read(doc);
      for (const t of NOTICE_TOPICS) {
        const line = text.split("\n").findIndex(l => t[lang].test(l));
        if (line < 0) gaps.push(`${doc}: doesn't say ${t.name}`);
        else found.push(`${doc}:${line + 1}: ${t.name}`);
      }
    }
    r["1.7"] = gaps.length
      ? { status: "fail", summary: `The privacy notice leaves out ${gaps.length} required topic${gaps.length === 1 ? "" : "s"}.`, evidence: [...gaps, ...found.map(x => `covered: ${x}`)], fix: "Add each missing topic in plain words, in both languages; the lawyer settles the wording (items 1.2, 1.3, 11.5). Outline in drafts/legal-drafts.md." }
      : { status: "pass", summary: `The privacy notice covers every required topic${docs.length > 1 ? " in English and Spanish" : ""}.`, evidence: found };
  }

  // 1.4 incident plan
  const plan = repo.grep(/\b(incident response|breach (notification|response|plan)|data breach|security incident)\b/i, docsFile);
  r["1.4"] = plan.length
    ? { status: "pass", summary: "The docs describe what to do after a breach.", evidence: hits(plan, 5) }
    : { status: "fail", summary: "No breach or incident response plan in the docs.", evidence: ["searched every Markdown file outside .claude/ for incident/breach response wording"], fix: "Add docs/INCIDENT-RESPONSE.md: who decides, how to contain, who to tell and by when. An outline is in drafts/legal-drafts.md for the lawyer to fill in (item 1.5)." };

  // 2.5 tracking SDKs
  const trackerPkgs = TRACKER_PACKAGES.filter(p => pkgs.has(p)).map(p => `${pkgs.get(p)}: ${p}`);
  const trackerCode = repo.grep(TRACKER_SNIPPETS, appSource).concat(repo.grep(new RegExp(TRACKER_HOSTS.map(esc).join("|")), webSource));
  r["2.5"] = trackerPkgs.length || trackerCode.length
    ? { status: "fail", summary: "Tracking or analytics code is in the app.", evidence: [...trackerPkgs, ...hits(trackerCode)], fix: "Remove it, or load it only after opt-in consent and honor GPC (items 2.1-2.4)." }
    : { status: "pass", summary: "No analytics, ads, session-replay or error-tracking package or snippet found.", evidence: [`checked ${pkgs.size} declared packages against ${TRACKER_PACKAGES.length} known tracking packages`, `searched src/ and web/ for tracking calls and ${TRACKER_HOSTS.length} tracker hosts`] };

  // 2.6 not sold or shared (CCPA)
  const tracks = trackerPkgs.length > 0 || trackerCode.length > 0;
  const notSold = privacy ? privacyText.split("\n").map((t, i) => ({ t, i })).filter(x => NOT_SOLD.test(x.t)) : [];
  const dnsLink = repo.grep(DO_NOT_SELL_LINK, webSource);
  r["2.6"] = dnsLink.length
    ? { status: "pass", summary: "The app offers a Do Not Sell or Share link.", evidence: hits(dnsLink, 5) }
    : notSold.length && !tracks
      ? { status: "pass", summary: "The privacy notice says personal data isn't sold or shared, and no tracking code was found that would make that untrue.", evidence: notSold.map(x => `${privacy}:${x.i + 1}: ${x.t.trim().slice(0, 160)}`) }
      : { status: "fail", summary: tracks ? "Tracking code is present, so a Do Not Sell or Share link is needed, and there is none." : "The privacy notice doesn't say whether personal data is sold or shared.", evidence: [...(notSold.length ? notSold.map(x => `${privacy}:${x.i + 1}: ${x.t.trim().slice(0, 160)}`) : [privacy ? `${privacy}: no statement about selling or sharing` : "no privacy notice"]), tracks ? "tracking code found (see 2.5)" : "no tracking code found (see 2.5)", "no Do Not Sell or Share link in web/"], fix: tracks ? "Remove the trackers (2.5), or add a Do Not Sell or Share link that turns them off and honor GPC (2.3)." : "Add one plain sentence in both languages: personal data is never sold or shared for advertising. The lawyer confirms it (1.3)." };

  // 2.8 consent: granular, recorded, withdrawable, wherever it is asked
  const consentPkgs = CONSENT_PACKAGES.filter(p => pkgs.has(p)).map(p => `${pkgs.get(p)}: ${p}`);
  const consentCode = repo.grep(CONSENT_CODE, appSource);
  if (!tracks && !consentPkgs.length && !consentCode.length) r["2.8"] = { status: "info", summary: "No trackers and no consent banner, so there is no consent to record or withdraw.", evidence: ["2.5 found no tracking code", `no consent package (${CONSENT_PACKAGES.length} checked) or banner code in src/ or web/`] };
  else {
    const consentFiles = new Set(consentCode.map(h => h.file));
    const granular = repo.grep(/\b(analytics|marketing|advertising|statistics|preferences|functional)\b/i, f => consentFiles.has(f));
    const record = repo.grep(/\bconsents?(_log|_records?|_events?)?\b.*\b(create table|insert|upsert)\b|\b(create table|insert into)\b[^;\n]*\bconsents?\b/i, f => /^supabase\/migrations\//.test(f) || /^src\//.test(f));
    const withdraw = repo.grep(/(withdraw|change|manage|update)[^.\n]{0,30}\b(consent|cookies?)\b|cookie (settings|preferences)|preferencias de cookies|retirar (el )?consentimiento/i, webSource);
    const gaps = [!granular.length && "no separate choices per purpose (analytics, marketing …) in the consent code", !record.length && "no record of who consented to what and when", !withdraw.length && "no way to change or withdraw consent later"].filter(Boolean) as string[];
    r["2.8"] = gaps.length
      ? { status: "fail", summary: `Consent is asked or needed, but ${gaps.length} of 3 parts are missing.`, evidence: [...gaps, ...consentPkgs, ...hits(consentCode, 5), tracks ? "tracking code found (see 2.5)" : "no tracking code"], fix: "Remove the trackers, or ask per purpose, store each choice with a time and version, and add a link that reopens the choices." }
      : { status: "pass", summary: "Consent is per purpose, recorded and can be withdrawn.", evidence: [...hits(granular, 2), ...hits(record, 2), ...hits(withdraw, 2)] };
  }

  // 3.2 CDN addresses in web source
  const cdn = repo.grep(new RegExp(CDN_HOSTS.map(esc).join("|")), webSource);
  r["3.2"] = cdn.length
    ? { status: "fail", summary: "The web source loads fonts or scripts from a CDN.", evidence: hits(cdn), fix: "Download the files, serve them from this site, and keep their licenses beside them." }
    : { status: "pass", summary: "No font or script CDN address in the web source.", evidence: [`searched web/, index.html and CSS for ${CDN_HOSTS.length} CDN hosts`] };

  // 3.5 font licenses
  const fonts = repo.files.filter(f => /\.(woff2?|ttf|otf)$/i.test(f) && notScanner(f));
  const unlicensed = fonts.filter(f => !repo.files.some(g => path.posix.dirname(g) === path.posix.dirname(f) && /(^|\/)(OFL|LICEN[CS]E)[^/]*$/i.test(g)));
  r["3.5"] = !fonts.length
    ? { status: "info", summary: "No font files in the repo.", evidence: ["looked for .woff, .woff2, .ttf and .otf files"] }
    : unlicensed.length
      ? { status: "fail", summary: "Some font files have no license file beside them.", evidence: unlicensed, fix: "Add the font's license (OFL.txt for Open Font License fonts) in the same folder." }
      : { status: "pass", summary: `All ${fonts.length} font files have a license beside them.`, evidence: fonts };

  // 4.4 training use
  const train = privacy ? privacyText.split("\n").map((t, i) => ({ t, i })).filter(x => /\btrain(s|ed|ing)?\b/i.test(x.t)) : [];
  r["4.4"] = train.length
    ? { status: "pass", summary: "The privacy notice speaks to training use.", evidence: train.map(x => `${privacy}:${x.i + 1}: ${x.t.trim().slice(0, 160)}`) }
    : { status: "fail", summary: "The privacy notice doesn't say whether memories are used to train AI models.", evidence: [privacy ? `${privacy}: no mention of training` : "no privacy notice"], fix: "Add one plain sentence in both languages; a draft is in drafts/legal-drafts.md (training use). The lawyer confirms it (item 4.5)." };

  // 5.4 accessibility statement
  const a11y = repo.files.filter(f => notScanner(f) && /(^|\/)ACCESSIBILITY[^/]*\.md$/i.test(f)).map(f => `${f}: accessibility statement file`)
    .concat(hits(repo.grep(/accessibility statement|declaración de accesibilidad/i, f => /^web\/src\//.test(f) || docsFile(f)), 5));
  r["5.4"] = a11y.length
    ? { status: "pass", summary: "An accessibility statement exists.", evidence: a11y }
    : { status: "fail", summary: "No accessibility statement.", evidence: ["looked for ACCESSIBILITY*.md and an accessibility statement in web/src/ and the docs"], fix: "Publish a short statement in both languages: the standard aimed at (WCAG 2.1 AA), known gaps, and how to report a barrier." };

  // 5.5 overlays
  const overlayPkgs = OVERLAY_PACKAGES.filter(p => pkgs.has(p)).map(p => `${pkgs.get(p)}: ${p}`);
  const overlayCode = repo.grep(new RegExp(OVERLAY_HOSTS.map(esc).join("|")), webSource);
  r["5.5"] = overlayPkgs.length || overlayCode.length
    ? { status: "fail", summary: "An accessibility overlay widget is in the app.", evidence: [...overlayPkgs, ...hits(overlayCode)], fix: "Remove it and fix the pages themselves (5.1-5.3); an overlay doesn't make a site meet WCAG, and claims that it does are deceptive." }
    : { status: "pass", summary: "No accessibility overlay widget.", evidence: [`checked ${OVERLAY_PACKAGES.length} packages and ${OVERLAY_HOSTS.length} overlay hosts in web/`] };

  // 6.1 billing
  const billPkgs = BILLING_PACKAGES.filter(p => pkgs.has(p)).map(p => `${pkgs.get(p)}: ${p}`);
  const billCode = repo.grep(/\b(checkout\.sessions|subscriptions\.create|createSubscription|paymentIntent|price_[A-Za-z0-9]{8,})\b/, appSource);
  r["6.1"] = billPkgs.length || billCode.length
    ? { status: "warn", summary: "Billing code found, so items 6.2-6.5 apply.", evidence: [...billPkgs, ...hits(billCode)], fix: "Have the lawyer go through 6.2-6.5 before charging anyone." }
    : { status: "info", summary: "No billing or subscription code found. Items 6.2-6.5 matter once you charge.", evidence: [`checked ${BILLING_PACKAGES.length} payment packages and billing calls in src/ and web/`] };

  // 6.7 cancel path and renewal terms, once there is billing
  if (!billPkgs.length && !billCode.length) r["6.7"] = { status: "info", summary: "No billing code, so there's no cancel path or renewal notice to check yet.", evidence: ["6.1 found no billing code; this check runs once it does"] };
  else {
    const cancel = repo.grep(/cancel[_ ]?subscription|subscriptions\.(cancel|del)\b|cancel_at_period_end|billingPortal|billing_portal/i, appSource);
    const renewEn = repo.grep(/auto-?renew|renews (automatically|every|each)|cancel (any ?time|online)/i, webSource);
    const renewEs = repo.grep(/se renueva|renovación automática|cancela(r)? (cuando quieras|en cualquier momento|en línea)/i, webSource);
    const gaps = [!cancel.length && "no cancel path in the code", !renewEn.length && "no renewal and cancel terms on screen in English", !renewEs.length && "no renewal and cancel terms on screen in Spanish"].filter(Boolean) as string[];
    r["6.7"] = gaps.length
      ? { status: "fail", summary: `Billing is in the code, but ${gaps.length} parts of a lawful subscription are missing.`, evidence: [...gaps, ...billPkgs, ...hits(billCode, 3)], fix: "Before charging anyone: an online cancel as easy as sign-up, and the price, renewal period and how to cancel shown before payment, in both languages (6.2-6.4)." }
      : { status: "pass", summary: "Billing comes with a cancel path and renewal terms in both languages.", evidence: [...hits(cancel, 2), ...hits(renewEn, 2), ...hits(renewEs, 2)] };
  }

  // 7.1 mail
  const mailPkgs = MAIL_PACKAGES.filter(p => pkgs.has(p));
  const marketing = MARKETING_MAIL_PACKAGES.filter(p => pkgs.has(p));
  const supaConfig = repo.has("supabase/config.toml") ? repo.read("supabase/config.toml") : "";
  r["7.1"] = marketing.length
    ? { status: "warn", summary: "A marketing-mail package is present, so CAN-SPAM applies to what it sends.", evidence: marketing.map(p => `${pkgs.get(p)}: ${p}`), fix: "Every marketing mail needs a working unsubscribe and a postal address (item 7.6)." }
    : { status: "info", summary: mailPkgs.length ? "The app sends its own mail; no marketing-mail package found." : "The app sends no mail itself; sign-in mail comes from Supabase Auth.", evidence: [...mailPkgs.map(p => `${pkgs.get(p)}: ${p}`), supaConfig ? "supabase/config.toml: auth mail settings present" : "no supabase/config.toml"] };

  // 7.7 unsubscribe and postal address in marketing mail
  if (!marketing.length) r["7.7"] = { status: "info", summary: "No marketing-mail package, so there are no marketing templates to check yet.", evidence: [`checked ${MARKETING_MAIL_PACKAGES.length} marketing-mail packages; this check runs once one is added`] };
  else {
    const tmpl = (f: string) => notScanner(f) && /(^|\/)(emails?|mail|templates)\//i.test(f);
    const unsub = repo.grep(/unsubscribe|darse de baja|cancelar (la )?suscripci[oó]n/i, tmpl);
    const postal = repo.grep(/postal address|\bP\.?\s?O\.? Box\b|\{\{\s*(postal_address|address)\s*\}\}|\{POSTAL_ADDRESS\}|\b\d{1,5} [A-Z][a-z]+ (Street|St|Avenue|Ave|Road|Rd|Blvd|Suite)\b/i, tmpl);
    const gaps = [!unsub.length && "no unsubscribe link in any mail template", !postal.length && "no postal address in any mail template"].filter(Boolean) as string[];
    r["7.7"] = gaps.length
      ? { status: "fail", summary: "Marketing mail is possible, but its templates lack what CAN-SPAM requires.", evidence: [...gaps, ...marketing.map(p => `${pkgs.get(p)}: ${p}`), "looked in emails/, mail/ and templates/ folders"], fix: "Every marketing mail needs a working unsubscribe link (honored within 10 business days) and a valid postal address." }
      : { status: "pass", summary: "Mail templates carry an unsubscribe link and a postal address.", evidence: [...hits(unsub, 2), ...hits(postal, 2)] };
  }

  // 7.5 SMS
  const sms = SMS_PACKAGES.filter(p => pkgs.has(p));
  r["7.5"] = sms.length
    ? { status: "warn", summary: "SMS or calling code found, so TCPA applies.", evidence: sms.map(p => `${pkgs.get(p)}: ${p}`), fix: "Get prior express written consent before any marketing text (item 7.6)." }
    : { status: "info", summary: "No SMS or calling code found.", evidence: [`checked ${SMS_PACKAGES.length} SMS packages`] };

  // 8.1 minimum age
  const ageEn = repo.grep(/\b(at least|minimum age|must be|over|older than)\b[^.]{0,40}\b(13|16|18)\b|\b(13|16|18)\+? (years old|or older)\b/i, f => appSource(f) || docsFile(f));
  const ageEs = repo.grep(/\b(al menos|mínimo|edad mínima|mayor de|tener)\b[^.]{0,40}\b(13|16|18)\b|\b(13|16|18) años\b/i, f => appSource(f) || docsFile(f));
  r["8.1"] = ageEn.length && ageEs.length
    ? { status: "pass", summary: "A minimum age is stated in English and Spanish.", evidence: hits([...ageEn, ...ageEs], 6) }
    : { status: "fail", summary: `No minimum age stated${ageEn.length ? " in Spanish" : ageEs.length ? " in English" : " in either language"}.`, evidence: [...hits([...ageEn, ...ageEs], 6), "searched src/, web/ and the docs for a stated minimum age (13, 16 or 18) in English and Spanish"], fix: "State the minimum age at sign-up and in the terms (draft in drafts/legal-drafts.md, age). The lawyer picks the age (item 8.2)." };

  // 9.1 affiliate
  const aff = repo.grep(AFFILIATE, f => appSource(f) || docsFile(f));
  r["9.1"] = aff.length
    ? { status: "fail", summary: "Affiliate-style links found.", evidence: hits(aff), fix: "Disclose the paid relationship next to each link, or remove the tracking parameter." }
    : { status: "pass", summary: "No affiliate links or parameters found.", evidence: ["searched src/, web/ and the docs"] };

  // 9.2 claims: evidence for a person, never a verdict
  const claims = repo.grep(CLAIM_WORDS, f => /^web\/src\/(i18n\.ts|pages\/|.*\.tsx$)/.test(f) || /^(README|PRODUCT)\.md$|^docs\/PRIVACY/.test(f));
  r["9.2"] = { status: "review", summary: `${claims.length} lines make absolute promises; a person checks each is true as built.`, evidence: claims.length ? hits(claims, 40) : ["searched web/src/, README.md, PRODUCT.md and docs/PRIVACY* for absolute words (private, never, secure, nadie, nunca, seguro …)"] };

  // 9.3 non-affiliation
  const named = OTHER_PRODUCTS.filter(n => repo.grep(new RegExp(`\\b${n}\\b`), f => /^web\/src\//.test(f)).length);
  const notEn = repo.grep(/not (affiliated|endorsed)|none of these apps made it or endorse|independent project|no affiliation/i, f => /^web\/src\//.test(f) || docsFile(f));
  const notEs = repo.grep(/no (está|están) afiliad|ningun[ao] de estas apps|proyecto independiente|no lo respalda|sin afiliación/i, f => /^web\/src\//.test(f) || docsFile(f));
  r["9.3"] = !named.length
    ? { status: "pass", summary: "The app doesn't name other companies' products.", evidence: [`looked in web/src/ for ${OTHER_PRODUCTS.join(", ")}`] }
    : notEn.length && notEs.length
      ? { status: "pass", summary: `Names ${named.join(", ")} with a non-affiliation line in both languages.`, evidence: hits([...notEn, ...notEs], 6) }
      : { status: "fail", summary: `Names ${named.join(", ")} without a non-affiliation line${notEn.length ? " in Spanish" : notEs.length ? " in English" : ""}.`, evidence: [...hits([...notEn, ...notEs], 6), `named in web/src/: ${named.join(", ")}`], fix: "Add a short line: an independent project, not made or endorsed by these companies, in both languages." };

  // 10.3 RLS
  r["10.3"] = rlsCheck(repo);
  // 10.8 RLS policies
  r["10.8"] = policyCheck(repo);
  // 10.4 secrets
  r["10.4"] = secretCheck(repo);
  // 11.1 cascades
  r["11.1"] = cascadeCheck(repo);
  // 12.1 strings
  r["12.1"] = stringParity(repo, o.i18nModule);
  // 12.2 legal docs in Spanish
  const legal = repo.files.filter(f => notScanner(f) && /(^|\/)(PRIVACY|TERMS|TOS|LEGAL|COOKIES?|ACCEPTABLE[-_]USE|DPA)[^/]*\.md$/i.test(f) && !/\.es\.md$/i.test(f));
  const missingEs = legal.filter(f => !repo.has(f.replace(/\.md$/i, ".es.md")) && !repo.has(path.posix.join(path.posix.dirname(f), "es", path.posix.basename(f))));
  const noTerms = !repo.files.some(f => /(^|\/)(TERMS|TOS)[^/]*\.md$/i.test(f) && notScanner(f));
  r["12.2"] = !legal.length
    ? { status: "fail", summary: "No legal documents found to compare.", evidence: ["looked for PRIVACY, TERMS, TOS, LEGAL, COOKIES, ACCEPTABLE-USE and DPA Markdown files"], fix: "Write the privacy notice and terms in both languages." }
    : missingEs.length || noTerms
      ? { status: "fail", summary: [missingEs.length ? `${missingEs.length} legal document(s) have no Spanish version` : "", noTerms ? "there are no terms of service in either language" : ""].filter(Boolean).join("; ") + ".", evidence: [...missingEs.map(f => `${f}: no ${f.replace(/\.md$/i, ".es.md")}`), ...(noTerms ? ["no TERMS*.md anywhere"] : [])], fix: "Add the Spanish versions next to the English ones (NAME.es.md) and write terms; drafts are in drafts/legal-drafts.md for the lawyer." }
      : { status: "pass", summary: `All ${legal.length} legal documents have a Spanish version.`, evidence: legal };
  // 12.4 disclaimer drafts
  r["12.4"] = disclaimerParity(repo, o.disclaimerFile);
  return r;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function sqlFiles(repo: Repo) {
  return repo.files.filter(f => /^supabase\/migrations\/.*\.sql$/.test(f)).sort();
}

/** Strips -- comments so commented-out SQL doesn't count. */
const noComments = (sql: string) => sql.split("\n").map(l => l.replace(/--.*$/, "")).join("\n");

export function rlsCheck(repo: Repo): Result {
  const files = sqlFiles(repo);
  if (!files.length) return { status: "not_run", summary: "No supabase/migrations folder to read.", evidence: [] };
  const created = new Map<string, string>();
  const enabled = new Set<string>();
  const dropped = new Set<string>();
  for (const f of files) {
    const sql = noComments(repo.read(f));
    const lines = sql.split("\n");
    lines.forEach((line, i) => {
      const c = /create\s+table\s+(if\s+not\s+exists\s+)?(public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/i.exec(line);
      if (c && !/create\s+table\s+(if\s+not\s+exists\s+)?(?!public\.)[a-z_]+\.[a-z_]/i.test(line)) { created.set(c[3], `${f}:${i + 1}`); dropped.delete(c[3]); }
    });
    for (const m of sql.matchAll(/alter\s+table\s+(if\s+exists\s+)?(only\s+)?(public\.)?"?([a-z_][a-z0-9_]*)"?\s+enable\s+row\s+level\s+security/gi)) enabled.add(m[4]);
    for (const m of sql.matchAll(/drop\s+table\s+(if\s+exists\s+)?(public\.)?"?([a-z_][a-z0-9_]*)"?/gi)) dropped.add(m[3]);
  }
  const live = [...created].filter(([t]) => !dropped.has(t));
  const missing = live.filter(([t]) => !enabled.has(t));
  return missing.length
    ? { status: "fail", summary: `${missing.length} of ${live.length} public tables never switch row-level security on in the migrations.`, evidence: missing.map(([t, at]) => `${at}: public.${t} (created here; no "enable row level security" in any migration)`),
        fix: "Add `alter table public.<name> enable row level security;` for each. Hosted Supabase's ensure_rls event trigger may already switch it on there, but local stacks and restores don't have that trigger, so say it in the migration." }
    : { status: "pass", summary: `All ${live.length} public tables switch row-level security on.`, evidence: [`${files.length} migrations read`] };
}

/** The text inside the parentheses that open at s[i]. */
function balanced(s: string, i: number): string {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "(") depth++;
    else if (s[j] === ")" && --depth === 0) return s.slice(i + 1, j);
  }
  return s.slice(i + 1);
}

/** 10.8: every policy that lets a browser role see or change rows ties them to auth.uid(). */
export function policyCheck(repo: Repo): Result {
  const files = sqlFiles(repo);
  if (!files.length) return { status: "not_run", summary: "No supabase/migrations folder to read.", evidence: [] };
  const live = new Map<string, { table: string; name: string; at: string; stmt: string }>();
  for (const f of files) {
    const sql = noComments(repo.read(f));
    let offset = 0;
    for (const stmt of sql.split(";")) {
      const start = offset;
      offset += stmt.length + 1;
      const c = /create\s+policy\s+("([^"]+)"|([a-z_0-9]+))\s+on\s+(public\.)?"?([a-z_0-9]+)"?([\s\S]*)$/i.exec(stmt);
      if (c) {
        const name = c[2] ?? c[3];
        live.set(`${c[5]}/${name}`, { table: c[5], name, at: `${f}:${sql.slice(0, start + c.index).split("\n").length}`, stmt: c[6] });
        continue;
      }
      const d = /drop\s+policy\s+(if\s+exists\s+)?("([^"]+)"|([a-z_0-9]+))\s+on\s+(public\.)?"?([a-z_0-9]+)"?/i.exec(stmt);
      if (d) live.delete(`${d[6]}/${d[3] ?? d[4]}`);
    }
  }
  const bad: string[] = [], ok: string[] = [];
  for (const p of live.values()) {
    const rest = p.stmt;
    const roles = /\bto\s+([a-z_, ]+?)(?=\s+(using|with\s+check|$))/i.exec(rest)?.[1].split(",").map(x => x.trim().toLowerCase()) ?? ["public"];
    const cmd = (/\bfor\s+(select|insert|update|delete|all)\b/i.exec(rest)?.[1] ?? "all").toLowerCase();
    const restrictive = /\bas\s+restrictive\b/i.test(rest);
    const u = /\busing\s*\(/i.exec(rest), w = /\bwith\s+check\s*\(/i.exec(rest);
    const using = u ? balanced(rest, u.index + u[0].length - 1) : null;
    const check = w ? balanced(rest, w.index + w[0].length - 1) : null;
    const owner = (e: string | null) => !!e && /auth\.uid\(\)/i.test(e) && !/^\s*true\s*$/i.test(e);
    const label = `${p.at}: policy "${p.name}" on public.${p.table} (${cmd} to ${roles.join(", ")})`;
    if (roles.every(r => r === "service_role") || restrictive) { ok.push(label); continue; }
    const problems: string[] = [];
    if (roles.some(r => r === "public" || r === "anon")) problems.push(roles.includes("public") ? "applies to every role, signed-out visitors included" : "applies to signed-out visitors (anon)");
    if (cmd === "insert") { if (!owner(check)) problems.push("its with check doesn't tie new rows to auth.uid()"); }
    else {
      if (!owner(using)) problems.push(`its using ${using === null ? "is missing" : `(${using.trim().slice(0, 60)}) doesn't tie rows to auth.uid()`}`);
      if ((cmd === "update" || cmd === "all") && check !== null && !owner(check)) problems.push("its with check doesn't tie changed rows to auth.uid()");
    }
    if (problems.length) bad.push(`${label}: ${problems.join("; ")}`);
    else ok.push(label);
  }
  if (bad.length) return { status: "fail", summary: `${bad.length} row-level security policies let a browser role reach rows that aren't its own.`, evidence: [...bad, ...ok.map(x => `ok: ${x}`)], fix: "Limit each policy to `to authenticated` and `(select auth.uid()) = owner_id` (or a check that leads back to auth.uid()), or drop it and serve the data from the server." };
  return { status: "pass", summary: live.size ? `All ${live.size} row-level security policies tie rows to the signed-in owner; tables without a policy are closed to browser roles.` : "No row-level security policies, so tables with RLS on are closed to browser roles.", evidence: ok.length ? cap(ok, 30) : [`${files.length} migrations read`] };
}

export function cascadeCheck(repo: Repo): Result {
  const files = sqlFiles(repo);
  if (!files.length) return { status: "not_run", summary: "No supabase/migrations folder to read.", evidence: [] };
  const bad: string[] = [], setNull: string[] = [];
  let total = 0;
  for (const f of files) {
    const sql = noComments(repo.read(f));
    const lines = sql.split("\n");
    lines.forEach((line, i) => {
      if (!/references\s+auth\.users/i.test(line)) return;
      total++;
      const clause = line + " " + (lines[i + 1] ?? "");
      const tail = clause.slice(clause.search(/references\s+auth\.users/i));
      const upTo = tail.split(/,\s*$|;/)[0];
      if (/on\s+delete\s+cascade/i.test(upTo)) return;
      (/on\s+delete\s+set\s+null/i.test(upTo) ? setNull : bad).push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  if (bad.length) return { status: "fail", summary: `${bad.length} references to an account don't go away when the account is deleted.`, evidence: [...bad, ...setNull.map(s => `(set null) ${s}`)], fix: "Use `on delete cascade` for rows that belong to the account." };
  if (setNull.length) return { status: "warn", summary: `${total - setNull.length} account references cascade; ${setNull.length} only clear the account id and keep the row.`, evidence: setNull, fix: "Check that each kept row holds nothing personal once its account id is cleared, and say in the privacy notice what is kept and for how long (item 11.5)." };
  return { status: "pass", summary: `All ${total} account references cascade on delete.`, evidence: [`${files.length} migrations read`] };
}

function secretCheck(repo: Repo): Result {
  const found: string[] = [];
  for (const f of repo.text(f => !/package-lock\.json$/.test(f))) {
    const lines = repo.read(f).split("\n");
    lines.forEach((line, i) => {
      for (const { name, re } of SECRET_PATTERNS) {
        const m = re.exec(line);
        if (m) found.push(`${f}:${i + 1}: ${name} ${redact(m[0])}`);
      }
      for (const m of line.matchAll(JWT)) {
        const role = jwtRole(m[0]);
        if (role.role === "service_role" && !role.demo) found.push(`${f}:${i + 1}: service-role JWT ${redact(m[0])}`);
      }
    });
  }
  const envs = repo.files.filter(f => /(^|\/)\.env($|\.(?!example$)[^/]+$)/.test(f));
  found.push(...envs.map(f => `${f}: an .env file is committed`));
  return found.length
    ? { status: "fail", summary: `${found.length} possible secrets are committed.`, evidence: cap(found, 30), fix: "Revoke each one first, then remove it from the repo and its history. Don't just delete the line." }
    : { status: "pass", summary: `No secrets found in ${repo.files.length} tracked files.`, evidence: [`patterns: ${SECRET_PATTERNS.map(p => p.name).join(", ")}, service-role JWTs (Supabase's public local demo keys are allowed), committed .env files`] };
}

const redact = (s: string) => `${s.slice(0, 6)}…(${s.length} chars)`;

function jwtRole(token: string): { role?: string; demo: boolean } {
  try {
    const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return { role: p.role, demo: p.iss === "supabase-demo" };
  } catch { return { demo: false }; }
}

function stringParity(repo: Repo, mod: string): Result {
  if (!repo.has(mod)) return { status: "not_run", summary: `No ${mod} to read.`, evidence: [`looked for ${mod}`] };
  const parsed = readStrings(repo.read(mod), mod);
  if (parsed.error || !parsed.en || !parsed.es) return { status: "fail", summary: `${mod} has no STRINGS.en and STRINGS.es the scanner can read.`, evidence: [`${mod}: ${parsed.error ?? "no en and es"}`, "read by parsing the file; the scanner never imports or runs repository code"] };
  const { missing, same } = compareStrings(parsed.en, parsed.es);
  return missing.length || same.length
    ? { status: "fail", summary: `${missing.length} strings missing in Spanish, ${same.length} left in English.`, evidence: [...missing.map(m => `missing: ${m}`), ...same.map(s => `untranslated: ${s}`)].slice(0, 40), fix: "Translate each one; have a Spanish speaker check the legal ones (item 12.5)." }
    : { status: "pass", summary: "Every English string has a translated Spanish twin.", evidence: [mod, "read by parsing the file; the scanner never imports or runs repository code"] };
}

function disclaimerParity(repo: Repo, file: string): Result {
  if (!repo.has(file)) return { status: "fail", summary: "No beta disclaimer drafts found.", evidence: [file], fix: "Draft the disclaimer for each screen in English and Spanish." };
  let d: Draft;
  try { d = parseDraft(repo.read(file)); } catch (e) { return { status: "fail", summary: `${file} isn't valid disclaimer JSON.`, evidence: [String(e)] }; }
  const problems = draftProblems(d);
  return problems.length
    ? { status: "fail", summary: `${problems.length} problems with the disclaimer drafts.`, evidence: problems, fix: "Fix the drafts so each screen says it's a beta, that AI can make mistakes, that there are no guarantees and that use is at your own risk, with the same links, in both languages." }
    : { status: "pass", summary: `Drafts for ${Object.keys(d.screens).length} screens say every required point, match across English and Spanish, and are marked for lawyer review.`, evidence: [file, `required points: ${CONCEPTS.map(c => c.name).join("; ")}`, `status: ${d.status}`] };
}
