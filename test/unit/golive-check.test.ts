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
import { toFindings, verdict, markdown } from "../../.claude/skills/golive-check/scanner/report.js";
import { repoChecks } from "../../.claude/skills/golive-check/scanner/repo-checks.js";
import { configCheck, cspNoticeCheck, fetchAll, headerCheck, leakCheck, securityTxtCheck } from "../../.claude/skills/golive-check/scanner/http-checks.js";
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

test("the disclaimer drafts: markdown and JSON say the same, short, in both languages, waiting on a lawyer", () => {
  const d = JSON.parse(read("drafts/beta-disclaimer.json"));
  const md = read("drafts/beta-disclaimer.md");
  assert.match(d.status, /lawyer/i);
  assert.match(d.status, /not wired/i);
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

const CODE_FAILS = ["1.1", "1.4", "2.5", "3.2", "3.5", "4.4", "8.1", "9.1", "9.3", "10.3", "10.4", "11.1", "12.1", "12.2", "12.4"];

test("repo checks catch every planted violation", async () => {
  const r = await repoChecks(badRepo, FIXTURE_REPO_OPTIONS);
  for (const id of CODE_FAILS) assert.equal(r[id]?.status, "fail", `${id} fails: ${r[id]?.summary}`);
  assert.equal(r["6.1"].status, "warn", "billing package found");
  assert.equal(r["7.5"].status, "warn", "SMS package found");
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
});

test("repo checks pass the clean fixture", async () => {
  const r = await repoChecks(goodRepo, FIXTURE_REPO_OPTIONS);
  for (const id of CODE_FAILS) assert.equal(r[id]?.status, "pass", `${id} passes: ${r[id]?.summary} ${r[id]?.evidence.join(" | ")}`);
  for (const id of ["6.1", "7.1", "7.5"]) assert.equal(r[id].status, "info");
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
