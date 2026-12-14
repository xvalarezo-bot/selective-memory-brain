// Tests for the go-live check skill (.claude/skills/golive-check). The fixture
// repositories and site plant a violation for each automated item; the clean
// fixtures must pass. Nothing here leaves 127.0.0.1.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CATALOG } from "../../.claude/skills/golive-check/scanner/catalog.js";
import { AREAS, type Result } from "../../.claude/skills/golive-check/scanner/types.js";
import { toFindings, verdict, markdown, signOffProblem } from "../../.claude/skills/golive-check/scanner/report.js";
import { repoChecks } from "../../.claude/skills/golive-check/scanner/repo-checks.js";
import { configCheck, cspNoticeCheck, cspQuality, fetchAll, headerCheck, HSTS_MIN, leakCheck, securityTxtCheck, type Seen } from "../../.claude/skills/golive-check/scanner/http-checks.js";
import { isLoopbackOrigin } from "../../.claude/skills/golive-check/scanner/net.js";
import { compareStrings, readStrings } from "../../.claude/skills/golive-check/scanner/strings.js";
import { draftProblems, parseDraft, screenShows } from "../../.claude/skills/golive-check/scanner/disclaimer.js";
import { SIGNOFFS_PATH } from "../../.claude/skills/golive-check/scanner/run.js";
import { listedIn } from "../../.claude/skills/golive-check/scanner/browser-checks.js";
import { dnsChecks } from "../../.claude/skills/golive-check/scanner/dns-checks.js";
import { assertLocal } from "../../.claude/skills/golive-check/scanner/account-checks.js";
import { runScan } from "../../.claude/skills/golive-check/scanner/run.js";
import { startFixtureSite } from "../../.claude/skills/golive-check/scanner/fixtures/site.js";
import { FIXTURE_REPO_OPTIONS, writeFixtureRepo } from "../../.claude/skills/golive-check/scanner/fixtures/repos.js";

const SKILL = ".claude/skills/golive-check";
const read = (rel: string) => readFileSync(path.join(SKILL, rel), "utf8");

// ---------- the catalog, the checklist and the drafts stay in step

test("the catalog covers all 12 areas, with unique ids and a tag on every item", () => {
  const ids = CATALOG.map(i => i.id);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  assert.deepEqual([...new Set(CATALOG.map(i => i.area))].sort((a, b) => a - b), Object.keys(AREAS).map(Number));
  for (const i of CATALOG) {
    assert.ok(["SCAN", "CODE", "HUMAN", "LAWYER"].includes(i.tag), `${i.id} has a tag`);
    assert.ok(i.basis.trim() && i.title.trim(), `${i.id} has a title and a basis`);
    if (i.tag === "HUMAN" || i.tag === "LAWYER") assert.ok(["manual"].includes(i.method), `${i.id}: a person's item is never decided by a check`);
  }
});

test("checklist.md lists exactly the catalog, with the same tags and titles", () => {
  const lines = read("checklist.md").split("\n").filter(l => l.startsWith("- **"));
  const parsed = lines.map(l => /^- \*\*(\S+)\*\* \[(\w+)\] (.*) _\((.*)\)_$/.exec(l));
  assert.ok(parsed.every(Boolean), "every line has the checklist shape");
  assert.deepEqual(parsed.map(m => [m![1], m![2], m![3], m![4]]), CATALOG.map(i => [i.id, i.tag, i.title, i.basis]));
});

test("the disclaimer drafts: markdown and JSON say the same, short, in both languages, and say where lawyer review stands", () => {
  const d = JSON.parse(read("drafts/beta-disclaimer.json"));
  const md = read("drafts/beta-disclaimer.md");
  assert.match(d.status, /lawyer/i);
  assert.match(d.status, /in the app/i);
  assert.deepEqual(Object.keys(d.screens).sort(), ["main", "mcp_consent", "signin"]);
  for (const [screen, langs] of Object.entries<any>(d.screens)) {
    for (const lang of ["en", "es"]) {
      const v = langs[lang];
      assert.ok(md.includes(v.text), `${screen}.${lang} text appears in the markdown`);
      assert.ok(v.text.split(/\s+/).length <= 45, `${screen}.${lang} is short`);
      assert.deepEqual(Object.keys(v.links).sort(), ["privacy", "terms"]);
    }
    assert.notEqual(langs.en.text, langs.es.text);
  }
  assert.match(md, /\[LAWYER\]/);
  assert.match(read("drafts/legal-drafts.md"), /\[LAWYER\]/);
  assert.deepEqual(draftProblems(parseDraft(read("drafts/beta-disclaimer.json"))), [], "every draft says beta, AI can make mistakes, no guarantees and use at your own risk, in both languages");
});

test("draft checks catch a weak disclaimer, and a screen passes only with the exact wording and both links", () => {
  const weak = parseDraft(JSON.stringify({ status: "DRAFT", screens: { signin: {
    en: { text: "This app is in beta.", links: { privacy: "/p", terms: "/t" } },
    es: { text: "Esta app está en beta.", links: { privacy: "/p" } } } } }));
  const p = draftProblems(weak).join("\n");
  for (const want of [/no draft for the MCP/, /no draft for the main/, /AI can make mistakes/, /no guarantees/, /own risk/, /terms link/, /lawyer/]) assert.match(p, want);
  const d = parseDraft(read("drafts/beta-disclaimer.json")).screens.main!.en!;
  const link = (path: string) => ({ text: "x", href: `http://127.0.0.1:3000${path}` });
  assert.equal(screenShows({ url: "/app", text: `Hello\n${d.text}\nmore`, links: [link(d.links.privacy), link(d.links.terms)] }, d, "en").ok, true);
  assert.equal(screenShows({ url: "/app", text: `Hello\n${d.text}`, links: [link(d.links.privacy)] }, d, "en").ok, false, "a missing terms link fails");
  const close = screenShows({ url: "/app", text: "Beta. AI apps can make mistakes, no guarantees, use at your own risk.", links: [link(d.links.privacy), link(d.links.terms)] }, d, "en");
  assert.equal(close.ok, false, "the required points in other words aren't the approved wording");
  assert.match(close.evidence.join(), /not in the approved words/);
});

// ---------- the report never passes a person's item

test("HUMAN and LAWYER items are always review, whatever a check claims", () => {
  const results: Record<string, Result> = {};
  for (const i of CATALOG) results[i.id] = { status: "pass", summary: "claimed", evidence: [] };
  const { findings } = toFindings(results);
  for (const f of findings) {
    if (f.tag === "HUMAN" || f.tag === "LAWYER") assert.equal(f.status, "review", `${f.id} stays with a person`);
    else assert.equal(f.status, "pass");
  }
  assert.equal(verdict(findings).ready, false, "an all-pass run is still not ready without sign-offs");
});

test("sign-offs count only for HUMAN and LAWYER items, and only a full set makes it ready", () => {
  const results: Record<string, Result> = {};
  for (const i of CATALOG) results[i.id] = { status: i.id === "10.1" ? "fail" : "pass", summary: "x", evidence: [] };
  const people = CATALOG.filter(i => i.tag === "HUMAN" || i.tag === "LAWYER");
  const signOffs = [...people.map(i => ({ id: i.id, by: "Fixture Person", date: "2026-12-13" })), { id: "10.1", by: "Fixture Person", date: "2026-12-13" }, { id: "99.9", by: "x", date: "x" }];
  const { findings, notes } = toFindings(results, signOffs);
  assert.equal(findings.find(f => f.id === "10.1")!.status, "fail", "a sign-off can't clear an automated failure");
  assert.ok(notes.some(n => n.includes("10.1")) && notes.some(n => n.includes("99.9")));
  assert.equal(verdict(findings).ready, false);
  results["10.1"] = { status: "pass", summary: "x", evidence: [] };
  assert.equal(verdict(toFindings(results, signOffs).findings).ready, true);
  assert.equal(verdict(toFindings(results, signOffs.slice(1)).findings).ready, false, "one missing sign-off keeps it not ready");
});

test("1.4 alone takes a sign-off for a plan kept private, and only while its repo check fails", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const results: Record<string, Result> = {};
  for (const i of CATALOG) results[i.id] = { status: "pass", summary: "x", evidence: [] };
  results["1.4"] = { status: "fail", summary: "No breach or incident response plan in the docs.", evidence: ["searched"] };
  results["10.1"] = { status: "fail", summary: "x", evidence: [] };
  const so = [{ id: "1.4", by: "Fixture Person", date: "2026-12-13", note: "Kept private." }, { id: "10.1", by: "Fixture Person", date: "2026-12-13" }];
  const { findings, notes } = toFindings(results, so, now);
  const plan = findings.find(f => f.id === "1.4")!;
  assert.equal(plan.status, "signed_off");
  assert.match(plan.summary, /Kept private; signed off by Fixture Person on 2026-12-13/);
  assert.ok(plan.evidence.some(e => /kept out of the repo on purpose/.test(e)));
  assert.equal(findings.find(f => f.id === "10.1")!.status, "fail", "no other automated item takes a sign-off");
  assert.ok(notes.some(n => n.includes("10.1")));
  assert.deepEqual(verdict(findings).signedOff, [{ id: "1.4", by: "Fixture Person", date: "2026-12-13" }]);
  assert.deepEqual(CATALOG.filter(i => i.privateSignOff).map(i => i.id), ["1.4"], "1.4 is the only exception");

  results["1.4"] = { status: "pass", summary: "x", evidence: [] };
  const passed = toFindings(results, so, now);
  assert.equal(passed.findings.find(f => f.id === "1.4")!.status, "pass", "a public plan passes on its own evidence");
  assert.ok(passed.notes.some(n => /1\.4: the repo check passes/.test(n)));
  results["1.4"] = { status: "not_run", summary: "x", evidence: [] };
  assert.equal(toFindings(results, so, now).findings.find(f => f.id === "1.4")!.status, "not_run", "a sign-off can't stand in for a check that didn't run");
  results["1.4"] = { status: "fail", summary: "x", evidence: [] };
  assert.equal(toFindings(results, [{ id: "1.4", date: "2026-12-13" }], now).findings.find(f => f.id === "1.4")!.status, "fail", "an unnamed sign-off doesn't count");
});

test("the repo's own sign-offs file is valid, and names only items a sign-off can count for", () => {
  const list: unknown = JSON.parse(readFileSync(SIGNOFFS_PATH, "utf8"));
  assert.ok(Array.isArray(list));
  for (const s of list as { id: string }[]) {
    assert.equal(signOffProblem(s), null, JSON.stringify(s));
    const item = CATALOG.find(i => i.id === s.id);
    assert.ok(item && (item.tag === "HUMAN" || item.tag === "LAWYER" || item.privateSignOff), `${s.id} can take a sign-off`);
  }
});

test("a sign-off needs a known person item, a name and a real past date, and the verdict says who and when", () => {
  const now = new Date("2026-12-13T12:00:00Z");
  assert.equal(signOffProblem({ id: "4.6", by: "Fixture Person", date: "2026-12-13" }, now), null);
  assert.match(signOffProblem({ id: "4.6", date: "2026-12-13" }, now)!, /who/);
  assert.match(signOffProblem({ id: "4.6", by: "  ", date: "2026-12-13" }, now)!, /who/);
  assert.match(signOffProblem({ id: "4.6", by: "x".repeat(81), date: "2026-12-13" }, now)!, /80/);
  assert.match(signOffProblem({ id: "4.6", by: "A", date: "13/12/2026" }, now)!, /YYYY-MM-DD/);
  assert.match(signOffProblem({ id: "4.6", by: "A", date: "2026-02-30" }, now)!, /real day/);
  assert.match(signOffProblem({ id: "4.6", by: "A", date: "2027-01-01" }, now)!, /future/);
  assert.match(signOffProblem("yes", now)!, /object/);

  const results: Record<string, Result> = {};
  for (const i of CATALOG) results[i.id] = { status: "pass", summary: "x", evidence: [] };
  const people = CATALOG.filter(i => i.tag === "HUMAN" || i.tag === "LAWYER");
  const good = people.map(i => ({ id: i.id, by: "Fixture Person", date: "2026-12-13" }));
  const { findings: ok } = toFindings(results, good, now);
  const v = verdict(ok);
  assert.equal(v.ready, true);
  assert.equal(v.signedOff.length, people.length);
  assert.match(v.line, /Signed off: \S+ by Fixture Person on 2026-12-13/);
  assert.match(markdown(ok, { startedAt: "t", target: null, repo: "/r", commit: null, ran: [], skipped: [], notes: [] }), /## Signed off by a person/);

  const bad = [...good.slice(1), { id: people[0].id, date: "2026-12-13" }];
  const { findings, notes } = toFindings(results, bad, now);
  assert.equal(findings.find(f => f.id === people[0].id)!.status, "review", "a sign-off without a name doesn't count");
  assert.ok(notes.some(n => n.includes(people[0].id) && /who/.test(n)));
  assert.equal(verdict(findings).ready, false);
  const future = toFindings(results, good.map((g, i) => i ? g : { ...g, date: "2030-01-01" }), now);
  assert.equal(verdict(future.findings).ready, false, "a sign-off dated in the future doesn't count");
});

test("the report shows evidence as text, not live links or markup", () => {
  const { findings } = toFindings({ "2.1": { status: "fail", summary: "x", evidence: ["<script>alert(1)</script> [click](https://example.com) `tick`"] } });
  const md = markdown(findings, { startedAt: "t", target: null, repo: "/r", commit: null, ran: [], skipped: [], notes: [] });
  assert.ok(md.includes("- `<script>alert(1)</script> [click](https://example.com) 'tick'`"));
  assert.match(md, /Nothing here is legal advice/);
});

// ---------- repository checks on planted fixtures

let badRepo: string, goodRepo: string;
before(() => {
  badRepo = mkdtempSync(path.join(tmpdir(), "golive-bad-"));
  goodRepo = mkdtempSync(path.join(tmpdir(), "golive-good-"));
  writeFixtureRepo(badRepo, "bad");
  writeFixtureRepo(goodRepo, "good");
});
after(() => { rmSync(badRepo, { recursive: true, force: true }); rmSync(goodRepo, { recursive: true, force: true }); });

const CODE_FAILS = ["1.1", "1.4", "1.7", "2.5", "2.6", "5.4", "5.5", "10.8", "3.2", "3.5", "4.4", "8.1", "9.1", "9.3", "10.3", "10.4", "11.1", "12.1", "12.2", "12.4"];

test("repo checks catch every planted violation", async () => {
  const r = await repoChecks(badRepo, FIXTURE_REPO_OPTIONS);
  for (const id of CODE_FAILS) assert.equal(r[id]?.status, "fail", `${id} fails: ${r[id]?.summary}`);
  assert.equal(r["6.1"].status, "warn", "billing package found");
  assert.equal(r["7.5"].status, "warn", "SMS package found");
  assert.equal(r["7.1"].status, "warn", "marketing-mail package found");
  for (const id of ["2.8", "6.7", "7.7"]) assert.equal(r[id]?.status, "fail", `${id} applies once trackers, billing or marketing mail exist: ${r[id]?.summary}`);
  assert.equal(r["9.2"].status, "review");
  const ev = (id: string) => r[id].evidence.join("\n");
  assert.match(ev("10.4"), /service-role JWT/);
  assert.match(ev("10.4"), /AWS access key/);
  assert.match(ev("10.4"), /\.env\.production/);
  assert.doesNotMatch(ev("10.4"), /FIXTURE0FIXTURE0/, "secrets are redacted in the evidence");
  assert.match(ev("10.3"), /public\.memories/);
  assert.doesNotMatch(ev("10.3"), /public\.notes/);
  assert.match(ev("11.1"), /init\.sql:3/);
  assert.match(ev("12.1"), /missing: bye/);
  assert.match(ev("12.1"), /untranslated: hello/);
  assert.match(ev("2.5"), /posthog-js/);
  assert.match(ev("2.5"), /gtag/);
  assert.match(ev("5.5"), /userway/);
  assert.match(ev("10.8"), /anyone/);
  assert.match(ev("1.7"), /legal basis/);
});

test("repo checks pass the clean fixture", async () => {
  const r = await repoChecks(goodRepo, FIXTURE_REPO_OPTIONS);
  for (const id of CODE_FAILS) assert.equal(r[id]?.status, "pass", `${id} passes: ${r[id]?.summary} ${r[id]?.evidence.join(" | ")}`);
  for (const id of ["6.1", "7.1", "7.5", "2.8", "6.7", "7.7"]) assert.equal(r[id].status, "info", `${id}: ${r[id].summary}`);
});

test("the Spanish strings are read by parsing, never by running the file", () => {
  const src = `throw new Error("ran");
globalThis.process.exit(3);
const en = { hi: "Hello", n: (k: number) => k + " items", list: ["a", "b"] };
const es: typeof en = { hi: "Hola", list: ["a"] } as typeof en;
export const STRINGS = { en, es };
`;
  const r = readStrings(src, "i18n.ts");
  assert.equal(r.error, undefined);
  const missing = compareStrings(r.en!, r.es!).missing;
  assert.ok(missing.includes("n") && missing.includes("list"), missing.join());
  assert.match(readStrings("const = ;", "i18n.ts").error ?? "no strings", /./);
});

test("only real loopback addresses count as local", () => {
  for (const x of ["http://127.0.0.1:54321", "http://127.0.0.1", "ws://localhost:3000", "https://localhost", "http://[::1]:8080", "127.0.0.1:3000"]) assert.equal(isLoopbackOrigin(x), true, x);
  for (const x of ["https://127.evil.com", "http://127.0.0.1.example.com", "http://localhost.example.com", "https://example.com/127.0.0.1", "http://127.0.0.999", "http://10.0.0.1"]) assert.equal(isLoopbackOrigin(x), false, x);
});

test("CSP quality: unsafe or wildcard script sources fail, weaker style rules warn", () => {
  const strict = "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  assert.deepEqual(cspQuality(strict), { fail: [], warn: [] });
  for (const bad of ["default-src 'self'; script-src 'self' 'unsafe-inline'", "default-src 'self'; script-src 'self' 'unsafe-eval'", "default-src *", "default-src 'self'; script-src https:", "style-src 'self'"])
    assert.ok(cspQuality(bad).fail.length, `fails: ${bad}`);
  assert.equal(cspQuality("default-src 'self'; script-src 'self' 'nonce-abc' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'").fail.length, 0, "unsafe-inline next to a nonce is ignored by browsers");
  assert.ok(cspQuality("default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'").warn.length);
});

test("headers: HSTS needs a year on https, and COOP and Permissions-Policy are required", () => {
  const h = (extra: Record<string, string>): Seen[] => [{ probe: { name: "home", path: "/" }, status: 200, body: "", headers: {
    "content-type": "text/html", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "permissions-policy": "camera=()", "cross-origin-opener-policy": "same-origin", ...extra } }];
  assert.equal(headerCheck(h({ "strict-transport-security": `max-age=${HSTS_MIN}` }), true).status, "pass");
  assert.equal(headerCheck(h({ "strict-transport-security": "max-age=10000000" }), true).status, "fail", "about 115 days is too short");
  assert.equal(headerCheck(h({}), true).status, "fail", "no HSTS on https");
  assert.equal(headerCheck(h({ "cross-origin-opener-policy": "" }), false).status, "fail", "no COOP");
  assert.equal(headerCheck(h({ "permissions-policy": "" }), false).status, "fail", "no Permissions-Policy");
});

test("a cookie or storage name may be written in the notice with a placeholder for its project id", () => {
  const notice = "We keep sb-<project>-auth-token (your sign-in) and lang (your language).";
  assert.equal(listedIn("sb-127-auth-token", notice), true);
  assert.equal(listedIn("sb-abcdefghijklmnopqrst-auth-token", notice), true);
  assert.equal(listedIn("lang", notice), true);
  assert.equal(listedIn("_ga", notice), false);
  assert.equal(listedIn("lang_v2", notice), false);
});

test("the scanner's own files never count against the app", async () => {
  // This repository holds the fixtures and the tracker lists; none of them may show up as app findings.
  const r = await repoChecks(".");
  for (const id of ["2.5", "3.2", "9.1", "10.4"]) {
    assert.ok(!r[id].evidence.some(e => /golive/.test(e)), `${id} evidence stays out of the scanner: ${r[id].evidence.join(" | ")}`);
  }
});

// ---------- HTTP checks on the fixture site

test("HTTP checks catch the planted header, key, leak and security.txt problems", async () => {
  const site = await startFixtureSite("bad");
  try {
    const seen = await fetchAll(site.base);
    assert.ok(seen.some(s => s.probe.name === "static file"), "a static file is probed too");
    assert.equal(headerCheck(seen, false).status, "fail");
    assert.equal(securityTxtCheck(seen).status, "fail");
    const cfg = configCheck(seen);
    assert.equal(cfg.status, "fail");
    assert.match(cfg.evidence.join(), /service_role/);
    const leak = leakCheck(seen);
    assert.equal(leak.status, "fail");
    assert.match(leak.evidence.join("\n"), /X-Powered-By/);
    assert.match(leak.evidence.join("\n"), /stack trace/);
    assert.match(leak.evidence.join("\n"), /nginx\/1\.25\.3/);
    assert.equal(cspNoticeCheck(seen, "notice").status, "fail");
  } finally { await site.stop(); }
});

test("HTTP checks pass the clean fixture site", async () => {
  const site = await startFixtureSite("good");
  try {
    const seen = await fetchAll(site.base);
    for (const [name, r] of [["headers", headerCheck(seen, false)], ["security.txt", securityTxtCheck(seen)], ["config", configCheck(seen)], ["leaks", leakCheck(seen)]] as const)
      assert.equal(r.status, "pass", `${name}: ${r.summary} ${r.evidence.join(" | ")}`);
    assert.equal(cspNoticeCheck(seen, "Accounts are stored with Supabase.").status, "pass");
    const unnamed = cspNoticeCheck(seen, "We store nothing anywhere else.");
    assert.equal(unnamed.status, "fail", "an origin the notice doesn't name fails");
    assert.match(unnamed.evidence.join(), /fixtureproject\.supabase\.co/);
  } finally { await site.stop(); }
});

test("security.txt: an expired or far-off Expires fails", () => {
  const seen = (body: string) => [{ probe: { name: "security.txt", path: "/.well-known/security.txt" }, status: 200, headers: { "content-type": "text/plain" }, body }];
  const now = new Date("2026-12-13T00:00:00Z");
  assert.equal(securityTxtCheck(seen("Contact: mailto:a@example.com\nExpires: 2026-01-01T00:00:00Z"), now).status, "fail");
  assert.equal(securityTxtCheck(seen("Contact: mailto:a@example.com\nExpires: 2029-01-01T00:00:00Z"), now).status, "fail");
  assert.equal(securityTxtCheck(seen("Contact: mailto:a@example.com\nExpires: 2027-06-01T00:00:00Z"), now).status, "pass");
  assert.equal(securityTxtCheck(seen("Expires: 2027-06-01T00:00:00Z"), now).status, "fail");
});

// ---------- DNS checks with a fake resolver (no lookups leave the machine)

test("DNS checks read SPF, DKIM and DMARC", async () => {
  const zone = (records: Record<string, string[]>) => async (name: string) => records[name] ?? [];
  const good = await dnsChecks("mail.example.test", ["sel"], zone({
    "mail.example.test": ["v=spf1 include:_spf.example.test -all"],
    "sel._domainkey.mail.example.test": ["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAfixture"],
    "_dmarc.mail.example.test": ["v=DMARC1; p=quarantine; rua=mailto:dmarc@example.test"],
  }));
  assert.deepEqual(["7.2", "7.3", "7.4"].map(i => good[i].status), ["pass", "pass", "pass"]);
  const bad = await dnsChecks("mail.example.test", ["sel"], zone({ "mail.example.test": ["v=spf1 +all", "v=spf1 -all"], "_dmarc.mail.example.test": ["v=DMARC1; p=none"] }));
  assert.deepEqual(["7.2", "7.3", "7.4"].map(i => bad[i].status), ["fail", "fail", "warn"]);
  const none = await dnsChecks(undefined);
  assert.equal(none["7.2"].status, "not_run");
});

// ---------- account mode refuses anything that isn't local

test("account checks refuse a server or database that isn't on this machine", () => {
  assert.throws(() => assertLocal({ target: "https://brain.example.com", supabaseUrl: "http://127.0.0.1:54321" }), /refusing/);
  assert.throws(() => assertLocal({ target: "http://127.0.0.1:3000", supabaseUrl: "https://abc.supabase.co" }), /refusing/);
  assert.throws(() => assertLocal({ target: "http://127.0.0.1.example.com:3000", supabaseUrl: "http://127.0.0.1:54321" }), /refusing/);
  assert.doesNotThrow(() => assertLocal({ target: "http://localhost:3000", supabaseUrl: "http://127.0.0.1:54321" }));
});

// ---------- one full run: nothing is left unaccounted for

test("a full run reports every catalog item, and says what it couldn't run", async () => {
  const site = await startFixtureSite("bad");
  try {
    const { findings, info } = await runScan({ repo: badRepo, target: site.base, chromePath: null, repoOptions: FIXTURE_REPO_OPTIONS });
    assert.equal(findings.length, CATALOG.length);
    for (const f of findings.filter(f => f.method === "browser")) assert.equal(f.status, "not_run");
    for (const f of findings.filter(f => f.method === "account")) assert.equal(f.status, "not_run");
    for (const f of findings.filter(f => f.tag === "HUMAN" || f.tag === "LAWYER")) assert.equal(f.status, "review");
    assert.ok(info.skipped.some(s => /browser/.test(s)) && info.skipped.some(s => /account/.test(s)));
    assert.equal(verdict(findings).ready, false);
    for (const f of findings.filter(f => f.status !== "not_run")) assert.ok(f.evidence.length, `${f.id} gives evidence`);
  } finally { await site.stop(); }
});

test("a full run on the clean fixtures gives evidence for every item it checked", async () => {
  const site = await startFixtureSite("good");
  try {
    const { findings } = await runScan({ repo: goodRepo, target: site.base, chromePath: null, repoOptions: FIXTURE_REPO_OPTIONS });
    for (const f of findings.filter(f => f.status !== "not_run")) assert.ok(f.evidence.length, `${f.id} gives evidence`);
  } finally { await site.stop(); }
});

test("the app shows the beta disclaimer exactly as drafted, on every screen, linking to the public legal pages", async () => {
  const { STRINGS } = await import("../../web/src/i18n.ts" as string);
  const PRIVACY_PATH = "/legal/privacy", TERMS_PATH = "/legal/terms";   // web/src/disclaimer.tsx and src/legal.ts
  const drafts = JSON.parse(read("drafts/beta-disclaimer.json")).screens;
  const key = { signin: "signin", mcp_consent: "consent", main: "main" } as const;
  for (const screen of Object.keys(key) as (keyof typeof key)[])
    for (const lang of ["en", "es"] as const) {
      assert.equal(STRINGS[lang].beta[key[screen]], drafts[screen][lang].text, `${screen} ${lang}`);
      assert.equal(drafts[screen][lang].links.privacy, PRIVACY_PATH);
      assert.equal(drafts[screen][lang].links.terms, TERMS_PATH);
      // The words the app turns into links are in the text.
      assert.ok(drafts[screen][lang].text.includes(STRINGS[lang].beta.privacy), `${screen} ${lang} names the privacy policy`);
      assert.ok(drafts[screen][lang].text.includes(STRINGS[lang].beta.terms), `${screen} ${lang} names the terms`);
    }
});
