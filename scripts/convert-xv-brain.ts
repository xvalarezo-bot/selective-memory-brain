// Phase 2 conversion: reads XV Brain's data tree at one pinned commit,
// read-only, and writes the import file, manifest, planned map and reports
// for the phase 1 importer. It writes nothing to either brain.
//
//   npm run convert -- --repo <xv-brain clone> --revision <40-character commit> --principal <owner's principal id> --out <private folder> [--decisions <decisions.json>]
//
// The outputs hold real memory text. --out must be a private folder outside
// this repository and outside the old brain's; the files are written readable
// by their owner only. report.redacted.json holds counts, source ids and field
// names, never text, and is the one file to show reviewers.
//
// Until the decisions file settles every duplicate summary, long summary and
// TODO choice, and the importer's own preflight passes, the import file and
// manifest are written as import.draft.json and manifest.draft.json and the
// command exits with code 2.

import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { convert, parseDecisions, readTree } from "../src/conversion.js";
import { MigrationError, sha256 } from "../src/migration.js";

/** True when path is inside dir (or is dir). */
export function inside(path: string, dir: string) {
  const r = relative(dir, path);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/** The folder a path resolves to, through symlinks, even when it does not exist yet. */
function real(path: string): string {
  const abs = resolve(path);
  try { return realpathSync(abs); } catch { return join(real(dirname(abs)), abs.slice(dirname(abs).length + 1)); }
}

function gitTop(dir: string): string | null {
  try { return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return null; }
}

/** Refuses an output folder inside this repository or the old brain's, so
 *  real memory text can't be committed by mistake. */
export function checkOut(out: string, repos: string[]) {
  const o = real(out);
  for (const r of repos) if (r && inside(o, real(r)))
    throw new MigrationError(`--out ${out} is inside the git repository at ${r}; write the outputs to a private folder outside every repository`);
}

async function main() {
  const { values } = parseArgs({ options: {
    repo: { type: "string" }, revision: { type: "string" }, principal: { type: "string" },
    out: { type: "string" }, decisions: { type: "string" },
  } });
  for (const k of ["repo", "revision", "principal", "out"] as const)
    if (!values[k]) throw new MigrationError(`--${k} is required`);
  const here = dirname(fileURLToPath(import.meta.url));
  const out = values.out!;
  const repos = [gitTop(here), gitTop(values.repo!), gitTop(dirname(resolve(out)))].filter((r): r is string => !!r);
  checkOut(out, repos);

  const decisionsBytes = values.decisions ? readFileSync(values.decisions) : null;
  const decisions = decisionsBytes ? parseDecisions(decisionsBytes) : undefined;
  const snap = readTree(values.repo!, values.revision!);
  const result = convert(snap, { principal: values.principal!, decisions, decisions_sha256: decisionsBytes ? sha256(decisionsBytes) : null });

  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  for (const f of result.files) {
    const path = join(out, f.name);
    writeFileSync(path, f.bytes, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  // Only counts and ids go to the terminal.
  const r = result.redacted;
  console.log(JSON.stringify({ ready: r.ready, problems: r.problems, preflight: r.preflight, counts: r.counts }, null, 2));
  console.log(result.ready ? `ready: ${out}` : `draft only: settle the problems listed in ${join(out, "report.json")}`);
  process.exitCode = result.ready ? 0 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error(e instanceof MigrationError ? e.message : e);
    process.exitCode = 1;
  });
}
