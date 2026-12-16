// The go-live check: one run, every item, one report.
//
//   npx tsx .claude/skills/golive-check/scanner/run.ts [--target http://127.0.0.1:3000] [options]
//
// Options:
//   --repo DIR            repository to read (default: current folder)
//   --target URL          the running app to scan (HTTP and browser checks)
//   --account local       make a synthetic account on a LOCAL stack (needs SUPABASE_URL,
//                         SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY; refuses anything not local)
//   --allow-origin URL    an outside origin the app needs (its backend); repeatable
//   --mail-domain NAME    the domain sign-in mail is sent from, for SPF/DKIM/DMARC
//   --dkim-selector NAME  the mail provider's DKIM selector; repeatable
//   --signoffs FILE       JSON list of {id, by, date, note} that a person wrote for HUMAN/LAWYER items
//                         (default: the repo's .claude/skills/golive-check/signoffs.json, if it has one)
//   --chrome PATH         Chrome to use (default: CHROME_PATH or the usual places)
//   --out DIR             where report.md and report.json go (default: golive-report)
//   --strict              exit 1 unless the verdict is ready
//
// It sends nothing anywhere but the target, the local stack and DNS lookups for
// the mail domain. No telemetry. In the browser, requests to outside origins are
// recorded and blocked.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG } from "./catalog.js";
import { Repo } from "./files.js";
import { configCheck, cspNoticeCheck, cspOrigins, fetchAll, headerCheck, leakCheck, securityTxtCheck } from "./http-checks.js";
import { DISCLAIMER_FILE, privacyDoc, repoChecks } from "./repo-checks.js";
import { parseDraft, type Draft } from "./disclaimer.js";
import { dnsChecks, type TxtLookup } from "./dns-checks.js";
import { manualEvidence } from "./manual.js";
import { isLoopbackOrigin } from "./net.js";
import { markdown, toFindings, verdict, type RunInfo } from "./report.js";
import type { Finding, Result, SignOff } from "./types.js";

export interface ScanOptions {
  repo: string;
  target?: string;
  account?: { supabaseUrl: string; anonKey: string; serviceKey: string };
  allowOrigins?: string[];
  mailDomain?: string;
  dkimSelectors?: string[];
  /** Read from the sign-offs file; each is checked (id, by, date) before it counts. */
  signOffs?: unknown[];
  chromePath?: string | null;
  /** For tests: a fake DNS. */
  txt?: TxtLookup;
  /** For tests: where the disclaimer drafts and i18n module are. */
  repoOptions?: Parameters<typeof repoChecks>[1];
}

export async function runScan(o: ScanOptions): Promise<{ findings: Finding[]; info: RunInfo }> {
  const startedAt = new Date().toISOString();
  const results: Record<string, Result> = {};
  const ran: string[] = [], skipped: string[] = [], notes: string[] = [];
  const notRun = (method: string, why: string) => {
    for (const i of CATALOG.filter(i => i.method === method)) results[i.id] ??= { status: "not_run", summary: why, evidence: [] };
    skipped.push(`${method} checks (${why.replace(/\.$/, "")})`);
  };

  Object.assign(results, await repoChecks(o.repo, o.repoOptions));
  ran.push("repository checks");
  const repo = new Repo(o.repo);
  const pdoc = privacyDoc(repo, o.repoOptions);
  const notice = pdoc ? repo.read(pdoc) : null;
  const dfile = o.repoOptions?.disclaimerFile ?? DISCLAIMER_FILE;
  let disclaimer: Draft | null = null;
  try { disclaimer = repo.has(dfile) ? parseDraft(repo.read(dfile)) : null; } catch { /* 12.4 reports it */ }

  if (o.target) {
    const seen = await fetchAll(o.target);
    const https = o.target.startsWith("https://");
    results["10.1"] = headerCheck(seen, https);
    results["10.2"] = securityTxtCheck(seen);
    results["10.5"] = configCheck(seen);
    results["10.6"] = leakCheck(seen);
    results["3.3"] = cspNoticeCheck(seen, notice);
    ran.push(`HTTP checks (${seen.length} response kinds)`);

    // The app's own backend, when it is on this machine, may be reached by the browser.
    const csp = seen[0]?.headers["content-security-policy"] ?? "";
    const allow = [...(o.allowOrigins ?? []), ...cspOrigins(csp).filter(isLoopbackOrigin)];

    let account: import("./account-checks.js").SyntheticAccount | null = null;
    if (o.account) {
      const { SyntheticAccount } = await import("./account-checks.js");
      account = new SyntheticAccount({ target: o.target, repo: o.repo, ...o.account });
    } else notRun("account", "No synthetic account: run with --account local against a local stack.");

    try {
      if (account) {
        await account.setup();
        // First, before anything else accepts the beta notice for this account.
        results["4.8"] = await account.disclaimerAccept();
        await account.fill();
        results["4.2"] = await account.oauthConsent();
        results["11.4"] = await account.cancelIsNotDelete();
        results["11.2"] = await account.exportComplete();
        ran.push("synthetic account checks");
        notes.push(`Synthetic account steps: ${account.log.join("; ")}`);
      }
      const chrome = o.chromePath === null ? undefined : o.chromePath ?? (await import("./browser-checks.js")).findChrome();
      if (chrome) {
        try {
          const { browserChecks } = await import("./browser-checks.js");
          Object.assign(results, await browserChecks({ target: o.target, chromePath: chrome, allowOrigins: allow, notice, disclaimer, signIn: account?.signIn, consentUrl: account?.consentUrl }));
          ran.push("browser checks (headless Chrome, fresh profiles, English and Spanish)");
          if (!account) for (const id of ["4.3", "4.7", "5.2"]) results[id] = { status: "not_run", summary: "Needs a signed-in synthetic account (--account local).", evidence: [] };
        } catch (e) {
          notes.push(`The browser checks stopped early: ${(e as Error).message.split("\n")[0]}`);
        }
      } else notRun("browser", "No Chrome found here: set CHROME_PATH or --chrome.");
      // Deletion always runs last, even when a browser check stopped early.
      if (account) results["11.3"] = await account.deleteLeavesNothing();
    } catch (e) {
      notes.push(`A live check stopped early: ${(e as Error).message}`);
    } finally {
      await account?.cleanup();
    }
  } else {
    for (const m of ["http", "browser", "account"]) notRun(m, "No --target: start the app and pass its address.");
  }

  Object.assign(results, await dnsChecks(o.mailDomain, o.dkimSelectors, o.txt));
  if (o.mailDomain) ran.push(`DNS checks for ${o.mailDomain}`);
  else skipped.push("DNS checks (no --mail-domain)");

  for (const [id, r] of Object.entries(manualEvidence(o.repo, results))) results[id] = r;

  const { findings, notes: signNotes } = toFindings(results, o.signOffs);
  let commit: string | null = null;
  try { commit = execFileSync("git", ["-C", o.repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* not a checkout */ }
  return { findings, info: { startedAt, target: o.target ?? null, repo: path.resolve(o.repo), commit, ran, skipped, notes: [...notes, ...signNotes] } };
}

export function writeReport(out: string, findings: Finding[], info: RunInfo) {
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "report.md"), markdown(findings, info));
  writeFileSync(path.join(out, "report.json"), JSON.stringify({ info, verdict: verdict(findings), findings }, null, 2) + "\n");
}

function args(argv: string[]) {
  const many: Record<string, string[]> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const k = a.slice(2);
    if (k === "strict") { flags.add(k); continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error(`${a} needs a value`);
    (many[k] ??= []).push(v);
  }
  return { one: (k: string) => many[k]?.at(-1), many: (k: string) => many[k] ?? [], flag: (k: string) => flags.has(k) };
}

/** The repo's own sign-offs file, if it has one. */
export function defaultSignOffs(repo: string): string | null {
  const p = path.join(repo, SIGNOFFS_PATH);
  return existsSync(p) ? p : null;
}
export const SIGNOFFS_PATH = ".claude/skills/golive-check/signoffs.json";

async function main() {
  const a = args(process.argv.slice(2));
  const known = new Set(["repo", "target", "account", "allow-origin", "mail-domain", "dkim-selector", "signoffs", "chrome", "out"]);
  for (const k of process.argv.slice(2).filter(x => x.startsWith("--")).map(x => x.slice(2))) if (!known.has(k) && k !== "strict") throw new Error(`unknown option --${k}`);
  let account: ScanOptions["account"];
  if (a.one("account")) {
    if (a.one("account") !== "local") throw new Error("--account only takes 'local'");
    const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set (npx supabase status -o env)`); return v; };
    account = { supabaseUrl: env("SUPABASE_URL"), anonKey: env("SUPABASE_ANON_KEY"), serviceKey: env("SUPABASE_SERVICE_ROLE_KEY") };
  }
  const signOffsFile = a.one("signoffs") ?? defaultSignOffs(a.one("repo") ?? process.cwd());
  if (signOffsFile && !a.one("signoffs")) console.error(`Using sign-offs from ${signOffsFile}`);
  const signOffs: unknown = signOffsFile ? JSON.parse(readFileSync(signOffsFile, "utf8")) : [];
  if (!Array.isArray(signOffs)) throw new Error("--signoffs must be a JSON list of {id, by, date, note}");
  const { findings, info } = await runScan({
    repo: a.one("repo") ?? process.cwd(), target: a.one("target"), account,
    allowOrigins: a.many("allow-origin"), mailDomain: a.one("mail-domain"), dkimSelectors: a.many("dkim-selector"),
    signOffs, chromePath: a.one("chrome"),
  });
  const out = a.one("out") ?? "golive-report";
  writeReport(out, findings, info);
  const v = verdict(findings);
  console.log(v.line);
  console.log(`Report: ${path.join(out, "report.md")}`);
  if (a.flag("strict") && !v.ready) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error(`golive-check: ${(e as Error).message}`); process.exitCode = 2; });
}
