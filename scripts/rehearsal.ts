// Migration rehearsal (phase 3), run by hand with the service role. It has no
// MCP tool and no web endpoint.
//
//   npm run rehearsal -- account --email <address>        a throwaway account, local Supabase only
//   npm run rehearsal -- digest  --owner <id> [--out <file>]
//   npm run rehearsal -- empty   --owner <id>
//   npm run rehearsal -- checks  --owner <id> --file <import.json> --manifest <manifest.json>
//                                --source-revision <rev> --eval <eval.json> --out <report.json> [--baseline <report.json>]
//
// digest prints the sha256 of the account's state as the run left it, by
// source id; two imports of one file must give the same one. Its --out file
// holds real text, like the import file: keep it private. empty counts what
// the account holds, for after a cleanup. checks runs the plan's acceptance
// checks; its report holds counts, source ids and sha256s, never text.
//
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, and EMBED_PROVIDER,
// SEMANTIC_THRESHOLD and SWEEP_LIMIT as the server reads them, so recall is
// tested with the server's own settings.

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { createEmbedder } from "../src/embeddings.js";
import { defaultThreshold, migrationEmbedProvider } from "../src/config.js";
import { MigrationError, parseImport } from "../src/migration.js";
import { accountDigest, parseEvalSet, runChecks, type AcceptanceReport } from "../src/rehearsal.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    owner: { type: "string" }, email: { type: "string" }, file: { type: "string" }, manifest: { type: "string" },
    "source-revision": { type: "string" }, eval: { type: "string" }, out: { type: "string" }, baseline: { type: "string" },
  },
});

function need(name: keyof typeof values): string {
  const v = values[name];
  if (typeof v !== "string" || !v) throw new MigrationError(`--${name} is required`);
  return v;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new MigrationError(`${name} is not set`);
  return v;
}

/** A number setting read as the server reads it: unset means the default, anything else must be in range. */
function setting(name: string, fallback: number, lo: number, hi: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new MigrationError(`${name} must be a number from ${lo} to ${hi}`);
  return n;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Tables that hold an account's data, and the column that names the owner. */
const OWNED: [string, string][] = [
  ["memories", "owner_id"], ["memory_cues", "owner_id"], ["memory_links", "owner_id"], ["todos", "owner_id"],
  ["migration_runs", "owner_id"], ["migration_map", "owner_id"], ["migration_todos", "owner_id"], ["migration_links", "owner_id"],
  ["projects", "owner_id"], ["dream_proposals", "owner_id"], ["session_recalls", "owner_id"],
];

async function main() {
  const command = positionals[0];
  const url = env("SUPABASE_URL");
  const db = createClient(url, env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  if (command === "account") {
    if (!LOCAL_HOSTS.has(new URL(url).hostname)) throw new MigrationError("account makes throwaway accounts on a local Supabase only");
    const { data, error } = await db.auth.admin.createUser({
      // Never used to sign in; Supabase Auth takes at most 72 characters.
      email: need("email"), password: randomBytes(32).toString("base64url"), email_confirm: true,
    });
    if (error) throw new MigrationError(`create the account: ${error.message}`);
    console.log(JSON.stringify({ owner: data.user!.id }));
    return;
  }
  const owner = need("owner");
  if (command === "digest") {
    const { digest, sha256 } = await accountDigest(db, owner);
    if (values.out) writeFileSync(values.out, JSON.stringify(digest, null, 2));
    console.log(JSON.stringify({ sha256, out: values.out ?? null }));
  } else if (command === "empty") {
    const counts: Record<string, number> = {};
    for (const [table, column] of OWNED) {
      const { count, error } = await db.from(table).select("*", { count: "exact", head: true }).eq(column, owner);
      if (error) throw new MigrationError(`count ${table}: ${error.message}`);
      counts[table] = count ?? 0;
    }
    console.log(JSON.stringify({ empty: Object.values(counts).every(n => n === 0), counts }, null, 2));
  } else if (command === "checks") {
    const provider = (() => { try { return migrationEmbedProvider(); } catch (e) { throw new MigrationError((e as Error).message); } })();
    const embedder = createEmbedder(provider);
    const input = parseImport(readFileSync(need("file")), readFileSync(need("manifest")), need("source-revision"));
    const evalSet = parseEvalSet(readFileSync(need("eval")), input);
    const baseline = values.baseline ? JSON.parse(readFileSync(values.baseline, "utf8")) as AcceptanceReport : undefined;
    const report = await runChecks(db, embedder, owner, input, evalSet, {
      semanticThreshold: setting("SEMANTIC_THRESHOLD", defaultThreshold(provider), 0, 1),
      sweepLimit: setting("SWEEP_LIMIT", 5, 1, 20),
      baseline,
      onSweep: n => { if (n % 250 === 0) process.stderr.write(`${n} sweeps\n`); },
    });
    writeFileSync(need("out"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      ok: report.ok, out: values.out, digest_sha256: report.digest_sha256, duration_ms: report.duration_ms,
      checks: report.checks.map(c => ({ check: c.check, pass: c.pass, counts: c.counts, failures: c.failures.length })),
    }, null, 2));
    if (!report.ok) process.exitCode = 1;
  } else {
    throw new MigrationError("the command must be account, digest, empty or checks");
  }
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
