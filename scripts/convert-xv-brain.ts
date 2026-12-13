// Phase 2 conversion: reads XV Brain's data tree at one pinned commit,
// read-only, and writes the import file, manifest, planned map and reports
// for the phase 1 importer. It writes nothing to either brain.
//
//   npm run convert -- --repo <xv-brain clone> --revision <40-character commit> --principal <owner's principal id> --out <private folder> [--decisions <decisions.json>]
//
// The outputs hold real memory text. --out must be a new folder, under an
// existing parent outside every git repository (this one, the old brain's and
// any above the parent); it is made readable by its owner only, and each file
// is written owner-only without following links. report.redacted.json holds counts, source ids and field
// names, never text, and is the one file to show reviewers.
//
// Until the decisions file settles every duplicate summary, long summary and
// TODO choice, and the importer's own preflight passes, the import file and
// manifest are written as import.draft.json and manifest.draft.json and the
// command exits with code 2.

import { closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { convert, parseDecisions, readTree } from "../src/conversion.js";
import { MigrationError, sha256 } from "../src/migration.js";

/** True when path is inside dir (or is dir). A name like "..notes" is inside. */
export function inside(path: string, dir: string) {
  const r = relative(dir, path);
  return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`));
}

/** A folder git would take as a repository itself: a bare one, or a .git folder. */
function isGitDir(d: string) {
  return existsSync(join(d, "HEAD")) && existsSync(join(d, "objects")) && existsSync(join(d, "refs"));
}

/** The nearest folder above a path (or the path) that is in a git repository,
 *  a work tree with .git or a bare repository, or null. */
export function repoAbove(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git")) || isGitDir(d)) return d;
    if (dirname(d) === d) return null;
  }
}

/** Checks --out and returns the folder to make: a new folder, under an
 *  existing parent that is resolved through links, outside every git
 *  repository (the repositories named and any above the parent). A folder
 *  that already exists is refused, so no earlier file, link or ready import
 *  can be in it. */
export function checkOut(out: string, repos: string[]): string {
  const abs = resolve(out);
  const name = basename(abs);
  if (!name || name === "." || name === "..") throw new MigrationError(`--out ${out} must name a new folder`);
  let parent: string;
  try { parent = realpathSync(dirname(abs)); } catch { throw new MigrationError(`--out ${out}: its parent folder must exist`); }
  if (!lstatSync(parent).isDirectory()) throw new MigrationError(`--out ${out}: its parent is not a folder`);
  const target = join(parent, name);
  if (existsSync(target) || isLink(target)) throw new MigrationError(`--out ${out} already exists; give a new folder so no earlier file is mixed in`);
  const above = repoAbove(parent);
  if (above) throw new MigrationError(`--out ${out} is inside the git repository at ${above}; write the outputs to a private folder outside every repository`);
  for (const r of repos) {
    let real: string;
    try { real = realpathSync(r); } catch { real = resolve(r); }
    if (inside(target, real)) throw new MigrationError(`--out ${out} is inside the git repository at ${r}; write the outputs to a private folder outside every repository`);
  }
  return target;
}

function isLink(path: string) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** Makes the new folder (owner only) and writes each file into it without
 *  following links, failing if any file is already there. */
export function writeOutputs(target: string, files: { name: string; bytes: string }[]) {
  mkdirSync(target, { mode: 0o700 });
  const st = lstatSync(target);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new MigrationError(`${target} is not the folder just made`);
  for (const f of files) {
    if (f.name.includes("/") || f.name.includes(sep)) throw new MigrationError(`bad output name ${f.name}`);
    const fd = openSync(join(target, f.name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      const buf = Buffer.from(f.bytes, "utf8");
      for (let at = 0; at < buf.length;) at += writeSync(fd, buf, at, buf.length - at);
    } finally { closeSync(fd); }
  }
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
  const target = checkOut(out, [repoAbove(realpathSync(here)), repoAbove(realpathSync(resolve(values.repo!))), resolve(values.repo!)].filter((r): r is string => !!r));

  const decisionsBytes = values.decisions ? readFileSync(values.decisions) : null;
  const decisions = decisionsBytes ? parseDecisions(decisionsBytes) : undefined;
  const snap = readTree(values.repo!, values.revision!);
  const result = convert(snap, { principal: values.principal!, decisions, decisions_sha256: decisionsBytes ? sha256(decisionsBytes) : null });

  writeOutputs(target, result.files);
  // Only counts and ids go to the terminal.
  const r = result.redacted;
  console.log(JSON.stringify({ ready: r.ready, problems: r.problems, preflight: r.preflight, counts: r.counts }, null, 2));
  console.log(result.ready ? `ready: ${target}` : `draft only: settle the problems listed in ${join(target, "report.json")}`);
  process.exitCode = result.ready ? 0 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error(e instanceof MigrationError ? e.message : e);
    process.exitCode = 1;
  });
}
