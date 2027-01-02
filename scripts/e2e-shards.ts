// Splits the end-to-end tests over several CI runners, and proves afterwards
// that together they ran every file once, whole.
//
//   files 2/4            the files of shard 2 of 4, each ended by a NUL, for scripts/e2e-local.sh
//   verify 4 <folder>    checks what the shards really ran (the last CI job)
//
// The split comes from the files on disk, subfolders included, so a new test
// file is picked up with nothing to keep by hand. What isn't plainly a test or
// a known helper stops everything, and so does a test file the base branch has
// and this one lost. `verify` also holds every file under test/ to being given
// to a runner: what `npm test` hands to the unit and UI runs, and the
// shards and the drill here. scripts/e2e-timings.json only balances the shards: a file
// missing from it is taken to be average, one that is gone is ignored.
// `verify` prints fresh timings to paste there when the shards drift apart.
// Node alone runs this (no packages), so the last job needs no install.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

/** The only files beside the tests in test/e2e: what the tests import. */
export const HELPERS = ["consent-model.ts", "fake-app.ts", "fake-stripe.ts", "harness.ts", "in-flight.ts", "pr63-completion.scenario.ts"].map(f => `test/e2e/${f}`);
/** And in the other test folders. Data belongs in a fixtures folder, as JSON, and needs no line here. */
export const OTHER_HELPERS = ["test/unit/helpers.ts", "test/unit/migration-fixture.ts", "test/unit/minilm.ts"];
/** The only tests that may be skipped, by file and exact name, each once and at the top of its file, never as a suite: they take pictures for design reviews and check nothing.
 *  One of them marked TODO as well passes too: Node reports only the skip. */
export const MAY_SKIP: Record<string, string[]> = { "test/e2e/screenshots.test.ts": ["screenshots: desktop", "screenshots: phone"] };
/** Test files taken away or renamed on purpose, each with why. Any other that the base branch has must still be here. */
export const REMOVED: Record<string, string> = {};
/** Seconds taken for a file nobody has timed yet. */
export const UNTIMED = 20;
/** The restore drill wipes the database, so it runs once, last, on this shard. */
export const DRILL_SHARD = 1;
/** Files that run after another one, on the same shard.
 *  A workaround; its cause is not proven. First on an empty database, the stale-page table failed 3
 *  times out of 3 with "different vector dimensions 384 and 0". After a file that leaves 10,000 cues
 *  or more, as in a full run, it has passed. The local database has pgvector 0.8.2, and 0.8.4 lists a fix for
 *  "inserts during HNSW vacuuming", which would fit. To settle it: run the table alone on 0.8.2 and
 *  on 0.8.4. */
export const AFTER: Record<string, string> = {
  "test/e2e/stale-page-table.test.ts": "test/e2e/edits-imports-exports.test.ts",
  "test/e2e/stale-page-table-saving.test.ts": "test/e2e/restore-pieces.test.ts",
};
/** And the file whose rows the drill backs up and restores: 5,000 memories, as in a full run. */
export const DRILL_AFTER = "test/e2e/restore-pieces.test.ts";

export type Timings = Record<string, number>;
const COUNTS = ["tests", "passed", "failed", "cancelled", "skipped", "todo"] as const;
type Counts = Record<typeof COUNTS[number], number>;
export interface Skip { name: string; nesting: number; suite: boolean }
/** One file's line from scripts/e2e-reporter.ts: `finished` tests were reported one by one; `skips` and `todos` name theirs, suites too. */
export interface Ran extends Counts { file: string; ok: boolean; seconds: number; finished: number; skips: Skip[]; todos: string[] }

const byName = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const known = (timings: Timings, file: string) => Object.hasOwn(timings, file) ? timings[file] : UNTIMED;

/** The longest first, each to the shard with the least to do. The same input always gives the same split. */
export function split(files: string[], shards: number, timings: Timings, drill: string[] = [], after = AFTER, drillAfter = DRILL_AFTER): string[][] {
  if (!Number.isInteger(shards) || shards < 1) throw new Error(`not a number of shards: ${shards}`);
  const out: string[][] = Array.from({ length: shards }, () => []), load = out.map(() => 0);
  const give = (to: number, unit: string[]) => { for (const f of unit) { out[to].push(f); load[to] += known(timings, f); } };
  const joined = new Set<string>(), units: string[][] = [], time = (u: string[]) => u.reduce((n, f) => n + known(timings, f), 0);
  for (const [then, first] of Object.entries(after)) {
    for (const f of [first, then]) if (!files.includes(f)) throw new Error(`${f} is named in AFTER, but isn't on disk`);
    // Each shard runs its files by name.
    if (byName(first, then) >= 0) throw new Error(`${first} doesn't come before ${then}`);
    if (joined.has(first) || joined.has(then)) throw new Error(`${first} or ${then} is in AFTER twice`);
    units.push([first, then]); joined.add(first).add(then);
  }
  units.push(...files.filter(f => !joined.has(f)).map(f => [f]));
  if (drill.length) {
    const at = units.findIndex(u => u.includes(drillAfter));
    if (at < 0) throw new Error(`${drillAfter} can't go before the drill: it isn't on disk`);
    give(DRILL_SHARD - 1, units.splice(at, 1)[0]);
    load[DRILL_SHARD - 1] += time(drill);
  }
  for (const u of units.sort((a, b) => time(b) - time(a) || byName(a[0], b[0]))) give(load.indexOf(Math.min(...load)), u);
  return out.map(l => l.sort(byName));
}

const notFile = (f: string) => `${f} is a link or something else that isn't a file`;
/** Node takes these as a pattern, finds nothing and calls that a pass. Spaces and the shell's own characters are fine. */
const PATTERN = /[*?[\]{}()!\\\p{Cc}]/u, patterned = (f: string) => `${f} has characters in its name that the test runner reads as a pattern`;

/** The test files in a folder and below it, and everything there that is neither a test that runs nor a known helper. */
export function look(dir: string, helpers: string[] = []): { tests: string[]; wrong: string[] } {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { tests: [], wrong: [`${dir} isn't a folder of its own (missing, or a link)`] };
  const tests: string[] = [], wrong: string[] = [], seen = new Set<string>();
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const f = `${at}/${e.name}`;
      if (e.isDirectory()) walk(f);
      else if (!e.isFile()) wrong.push(notFile(f));
      else if (helpers.includes(f)) seen.add(f);
      else if (!f.endsWith(".test.ts")) wrong.push(`${f} would never run: name it .test.ts, or list it in HELPERS if tests import it`);
      else if (PATTERN.test(f)) wrong.push(patterned(f));
      else tests.push(f);
    }
  };
  walk(dir);
  for (const h of helpers) if (!seen.has(h)) wrong.push(`${h} is listed in HELPERS, but isn't there`);
  return { tests: tests.sort(byName), wrong: wrong.sort(byName) };
}

/** Folders that could be taken for test/e2e or test/drill and hold tests nobody runs: the same name in other letters, or
 *  a `test` that is a link. */
export function lookalikes(root = "."): string[] {
  const wrong: string[] = [], among = (at: string, names: string[]) => readdirSync(join(root, at)).filter(e => !names.includes(e) && names.includes(e.trim().toLowerCase())).map(e => `${join(at, e)} is not ${names.map(n => join(at, n)).find(n => n.toLowerCase() === join(at, e).trim().toLowerCase())}: nothing in it would run`);
  wrong.push(...among("", ["test"]));
  if (lstatSync(join(root, "test"), { throwIfNoEntry: false })?.isDirectory()) wrong.push(...among("test", ["e2e", "drill"]));
  else wrong.push("test isn't a folder of its own (missing, or a link)");
  return wrong.sort(byName);
}

/** Every file git holds under test/, whatever the letters: a new one can be anywhere. A link, or another repository inside
 *  this one, is no file: it is named, whatever it is called and whoever is given it. */
export function tracked(cwd = "."): { files: string[]; wrong: string[] } {
  const files: string[] = [], wrong: string[] = [];
  for (const line of execFileSync("git", ["ls-files", "-s", "-z", "--", ":(icase)test"], { cwd, encoding: "utf8" }).split("\0").filter(Boolean)) {
    const f = line.slice(line.indexOf("\t") + 1);
    if (/^100(644|755) /.test(line)) files.push(f); else wrong.push(notFile(f));
  }
  return { files: files.sort(byName), wrong: wrong.sort(byName) };
}

/** The files `npm test` hands to the test runner. Nothing is run: `test` must be one line that starts the runner, or
 *  scripts of such lines joined by &&, and only the patterns in them go to the shell, to be spelled out as it does for
 *  npm. Anything else (another program or a path to one, an option not listed here, a variable, a quote, a script npm
 *  runs before or after) could run other files than it seems to, or fewer, so it is an error until this knows it. */
export function given(cwd = "."): string[] {
  const scripts: Record<string, unknown> = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts ?? {}, rc = join(cwd, ".npmrc");
  const unknown = (what: string) => new Error(`npm test can't be read: ${what}. Teach given() in scripts/e2e-shards.ts first`);
  if (existsSync(rc) && /script-shell|node-options/i.test(readFileSync(rc, "utf8"))) throw unknown(".npmrc changes how npm runs scripts");
  const line = (name: string): string => {
    const text = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
    if (typeof text !== "string") throw unknown(`there is no script "${name}"`);
    for (const more of [`pre${name}`, `post${name}`]) if (Object.hasOwn(scripts, more)) throw unknown(`npm runs "${more}" with it`);
    return text;
  };
  const test = line("test"), names = /^npm run [\w:-]+(?: && npm run [\w:-]+)*$/.test(test) ? test.split(" && ").map(c => c.slice("npm run ".length)) : ["test"];
  const files = names.flatMap(name => {
    const m = /^(?:(?:NODE_ENV|TSX_TSCONFIG_PATH)=[\w./-]+ )*tsx --test(?: --test-concurrency=\d+)?((?: [\w.*][\w./*-]*)+)$/.exec(line(name));
    if (!m) throw unknown(`"${name}" isn't a plain "tsx --test" and files`);
    return execFileSync("/bin/sh", ["-c", `printf '%s\\0'${m[1]}`], { cwd, encoding: "utf8" }).split("\0").filter(Boolean).map(f => posix.normalize(f));
  });
  return [...new Set(files)].sort(byName);
}

/** Files under test/ that no runner is given: a test there would never run, and nothing would say so. Only a listed helper, or JSON in a fixtures folder, may be left over. */
export function unmatched(here: string[], supplied: string[], helpers = [...HELPERS, ...OTHER_HELPERS]): string[] {
  const data = (f: string) => /^test\/(?:[^/]+\/)*fixtures\/.+\.json$/.test(f);
  return [...here.filter(f => !supplied.includes(f) && !helpers.includes(f) && !data(f)).map(f => `${f} is given to no test runner: move it to where one looks (test/unit, test/ui, test/drill, or anywhere in test/e2e), or list it as a helper if tests import it`),
    ...here.filter(f => supplied.includes(f) && PATTERN.test(f)).map(patterned),
    ...helpers.filter(f => !here.includes(f)).map(f => `${f} is listed as a helper, but isn't there`)];
}

/** The test files of the branch this goes into, or an error: what can't be read is never taken for "nothing is missing".
 *  On a pull request GitHub checks out the merge of it, whose first parent is that branch as it was merged; a run made
 *  again gets the same commit. On a push it is what the branch held before. */
export function baseTests(env: Record<string, string | undefined> = process.env, cwd = "."): string[] {
  const git = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let base: string;
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const [, first, second, ...more] = git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ");
    if (!first || !second || more.length || second !== env.PR_HEAD) throw new Error("the base can't be read: this isn't the merge of the pull request, or it was fetched without its parents");
    base = first;
  } else if (env.GITHUB_EVENT_NAME === "push") {
    base = env.PUSH_BEFORE ?? "";
    if (!/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) throw new Error("the base can't be read: the push doesn't say what was there before");
    try { git("cat-file", "-e", `${base}^{commit}`); } catch { git("fetch", "--quiet", "--no-tags", "--depth=1", "origin", base); }
  } else throw new Error(`the base can't be read: no rule for the event ${env.GITHUB_EVENT_NAME ?? "(none)"}`);
  const files = git("ls-tree", "-r", "-z", "--name-only", base, "--", "test").split("\0").filter(f => f.endsWith(".test.ts"));
  if (!files.length) throw new Error(`the base can't be read: ${base} has no test files`);
  return files.sort(byName);
}

/** Test files the base has and this doesn't, unless REMOVED says so; and what REMOVED names though it is here. */
export function lost(base: string[], here: string[], removed = REMOVED): string[] {
  return [...base.filter(f => !here.includes(f) && !Object.hasOwn(removed, f)).map(f => `${f} is on the base branch and gone here: if that is meant, name it in REMOVED`),
    ...Object.keys(removed).filter(f => here.includes(f)).map(f => `${f} is named in REMOVED, but is here`)];
}

const whole = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const words = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === "string");
/** Exactly these keys: a line that says more, or less, isn't the reporter's. */
const keys = (r: object, ...names: string[]) => Object.keys(r).sort().join() === names.sort().join();
const skipped = (v: unknown) => Array.isArray(v) && v.every(x => x && typeof x === "object" && keys(x, "name", "nesting", "suite") && typeof x.name === "string" && whole(x.nesting) && typeof x.suite === "boolean");
/** One part's results, as the reporter wrote them, and what is wrong with the file itself: missing, cut short, or not adding up to its own last line. */
export function read(name: string, text: string | null): { ran: Ran[]; wrong: string[] } {
  if (!text) return { ran: [], wrong: [`${name} left no results`] };
  const lines = text.split("\n"), ran: Ran[] = [], wrong: string[] = [];
  if (lines.pop() !== "") return { ran, wrong: [`${name}'s results are cut short`] };
  let end: (Counts & { ok: boolean }) | null = null;
  for (const [n, line] of lines.entries()) {
    let r: any = null;
    try { r = JSON.parse(line); } catch { /* said below */ }
    // Written again it must be the very same line, so nothing in it was given twice or lost in reading.
    if (!r || typeof r !== "object" || JSON.stringify(r) !== line || typeof r.ok !== "boolean" || !COUNTS.every(k => whole(r[k])) || end) { wrong.push(`${name}'s results can't be read at line ${n + 1}`); continue; }
    if (r.end === true && keys(r, "end", "ok", ...COUNTS)) { end = r; continue; }
    if (!keys(r, "file", "ok", "seconds", "finished", "skips", "todos", ...COUNTS) || typeof r.file !== "string" || !Number.isFinite(r.seconds) || r.seconds < 0 || !whole(r.finished) || !skipped(r.skips) || !words(r.todos)) wrong.push(`${name}'s results can't be read at line ${n + 1}`);
    else ran.push(r);
  }
  if (wrong.length) return { ran, wrong };
  if (!end) return { ran, wrong: [`${name}'s results stop before the end of the run`] };
  const off = COUNTS.filter(k => end[k] !== ran.reduce((n, r) => n + r[k], 0));
  if (off.length) wrong.push(`${name}'s files don't add up to its whole run (${off.join(", ")})`);
  if (!end.ok) wrong.push(`${name}'s run failed`);
  return { ran, wrong };
}

/** What keeps one file's run from counting as whole. */
function flaws(r: Ran, maySkip: Record<string, string[]>): string[] {
  const wrong: string[] = [], left = [...Object.hasOwn(maySkip, r.file) ? maySkip[r.file] : []];
  if (!r.ok || r.failed || r.cancelled) wrong.push(`${r.file} failed`);
  if (r.passed + r.failed + r.cancelled + r.skipped + r.todo !== r.tests || r.finished !== r.tests) wrong.push(`${r.file} has counts that don't add up`);
  if (r.todo || r.todos.length) wrong.push(`${r.file} has unfinished tests (TODO): ${r.todos.join("; ") || r.todo}`);
  let allowed = 0;
  for (const { name, nesting, suite } of r.skips) {
    if (suite) wrong.push(`${r.file} skipped a whole suite, "${name}"`);
    else if (!nesting && left.includes(name)) { left.splice(left.indexOf(name), 1); allowed++; }
    else wrong.push(`${r.file} skipped "${name}"${nesting ? ", inside another test" : ""}`);
  }
  const named = r.skips.filter(s => !s.suite).length;
  if (r.skipped !== named) wrong.push(`${r.file} counts ${r.skipped} skipped and names ${named}`);
  if (!r.passed && !(r.tests && allowed === r.tests)) wrong.push(`${r.file} passed nothing`);
  return wrong;
}

/** Everything wrong with a finished run: nothing, when every file ran once, where it should, and passed. `ran` holds each shard's files, `drilled` the restore drill's. */
export function problems(files: string[], drill: string[], plan: string[][], ran: Ran[][], drilled: Ran[], maySkip = MAY_SKIP): string[] {
  const wrong: string[] = [], on = new Map<string, string[]>();
  if (ran.length !== plan.length) wrong.push(`${ran.length} shards reported, not ${plan.length}`);
  plan.forEach((l, n) => { if (!l.length) wrong.push(`shard ${n + 1} was given no files`); });
  const parts: [string, Ran[]][] = [...ran.map((l, n): [string, Ran[]] => [`shard ${n + 1}`, l]), ["the drill", drilled]];
  for (const [name, list] of parts) for (const r of list) { on.set(r.file, [...on.get(r.file) ?? [], name]); wrong.push(...flaws(r, maySkip)); }
  const should: [string, string][] = [...plan.flatMap((l, n) => l.map((f): [string, string] => [f, `shard ${n + 1}`])), ...drill.map((f): [string, string] => [f, "the drill"])];
  const place = new Map(should);
  for (const f of [...files, ...drill]) {
    const where = on.get(f) ?? [];
    if (!where.length) wrong.push(`${f} never ran`);
    else if (where.length > 1) wrong.push(`${f} ran ${where.length} times (${where.join(", ")})`);
    else if (where[0] !== place.get(f)) wrong.push(`${f} ran in ${where[0]}, not ${place.get(f)}`);
  }
  for (const f of on.keys()) if (!files.includes(f) && !drill.includes(f)) wrong.push(`${f} ran, but is not a test file on disk`);
  return wrong;
}

const add = (list: Ran[], k: "tests" | "passed" | "failed" | "skipped" | "seconds") => Math.round(list.reduce((n, r) => n + r[k], 0));

function main([command, ...args]: string[]) {
  const e2eHere = look("test/e2e", HELPERS), drillHere = look("test/drill"), files = e2eHere.tests, drill = drillHere.tests;
  const odd = [...lookalikes(), ...e2eHere.wrong, ...drillHere.wrong];
  const timings: Timings = JSON.parse(readFileSync(new URL("e2e-timings.json", import.meta.url), "utf8"));
  if (command === "files") {
    if (odd.length) throw new Error(odd.join("\n"));
    const m = /^(\d+)\/(\d+)$/.exec(args[0] ?? ""), at = Number(m?.[1]), of = Number(m?.[2]);
    if (!m || at < 1 || at > of) throw new Error(`not a shard: ${args[0]} (write it as 2/4)`);
    const mine = split(files, of, timings, drill)[at - 1];
    // With no files, the test runner would go looking for some itself.
    if (!mine.length) throw new Error(`shard ${args[0]} has no files`);
    process.stdout.write(mine.map(f => `${f}\0`).join(""));
  } else if (command === "verify" && args.length === 2) {
    const shards = Number(args[0]), plan = split(files, shards, timings, drill), wrong = [...odd];
    const part = (name: string, file: string) => {
      let text: string | null = null;
      try { text = readFileSync(join(args[1], file), "utf8"); } catch { /* read() says so */ }
      const r = read(name, text);
      wrong.push(...r.wrong);
      return r.ran;
    };
    const ran = plan.map((_, n) => part(`shard ${n + 1}`, `shard-${n + 1}.jsonl`)), drilled = part("the drill", "drill.jsonl");
    wrong.push(...problems(files, drill, plan, ran, drilled));
    try {
      const held = tracked();
      wrong.push(...held.wrong);
      const supplied = [...files, ...drill, ...given()];
      wrong.push(...unmatched(held.files, supplied), ...lost(baseTests(), supplied));
    } catch (e) { wrong.push((e as Error).message.trim()); }
    const parts = [...plan.map((_, n) => `shard-${n + 1}.jsonl`), "drill.jsonl"];
    try { wrong.push(...readdirSync(args[1]).filter(f => !parts.includes(f)).sort(byName).map(f => `${f} is among the results, but no shard writes it`)); } catch { /* every part is missing then, and read() says so */ }
    const e2e = ran.flat(), all = [...e2e, ...drilled];
    const row = (name: string, l: Ran[]) => `| ${name} | ${l.length} | ${add(l, "tests")} | ${add(l, "passed")} | ${add(l, "failed")} | ${add(l, "skipped")} | ${add(l, "seconds")} |`;
    const table = ["| | files | tests | passed | failed | skipped | seconds |", "|---|---|---|---|---|---|---|",
      ...ran.map((l, n) => row(`shard ${n + 1}`, l)), row("end-to-end, all shards", e2e), row("restore drill", drilled)];
    const said = wrong.length ? [...new Set(wrong)].map(w => `- ${w}`) : [`All ${files.length} files in test/e2e ran exactly once, and so did the restore drill. Every other test file under test/ is given to a runner by npm test, and none on the base branch is gone.`];
    console.log([...table, "", ...said].join("\n"));
    console.log(`\nTimings, for scripts/e2e-timings.json:\n${JSON.stringify(Object.fromEntries([...all].sort((a, b) => byName(a.file, b.file)).map(r => [r.file, Math.round(r.seconds)])), null, 1)}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [...table, "", ...said, ""].join("\n"));
    if (wrong.length) process.exitCode = 1;
  } else throw new Error("usage: e2e-shards.ts files 2/4 | verify 4 <folder>");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
