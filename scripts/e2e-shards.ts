// Splits the end-to-end tests over several CI runners, and proves afterwards
// that together they ran every file once.
//
//   files 2/4            the files of shard 2 of 4, one a line (scripts/e2e-local.sh)
//   verify 4 <folder>    checks what the shards really ran (the last CI job)
//
// The split comes from the files on disk, so a new test file is picked up with
// nothing to keep by hand. scripts/e2e-timings.json only balances the shards:
// a file missing from it is taken to be average, one that is gone is ignored.
// `verify` prints fresh timings to paste there when the shards drift apart.
// Node alone runs this (no packages), so the last job needs no install.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Seconds taken for a file nobody has timed yet. */
export const UNTIMED = 20;
/** The restore drill wipes the database, so it runs once, last, on this shard. */
export const DRILL_SHARD = 1;
/** Files that run after another one, on the same shard, because they need the rows it leaves.
 *  The stale-page table saves and vacuums without pause. On a nearly empty memory_cues that meets
 *  a bug in pgvector 0.8.2, fixed in 0.8.4 ("inserts during HNSW vacuuming"): a save now and then
 *  fails with "different vector dimensions 384 and 0". The 10,000 cues of the import file, there
 *  before it in a full run too, keep the two apart. */
export const AFTER: Record<string, string> = { "test/e2e/stale-page-table.test.ts": "test/e2e/edits-imports-exports.test.ts" };
/** And the file whose rows the drill backs up and restores: 5,000 memories, as in a full run. */
export const DRILL_AFTER = "test/e2e/restore-pieces.test.ts";

export type Timings = Record<string, number>;
export interface Ran { file: string; ok: boolean; seconds: number; tests: number; passed: number; failed: number; cancelled: number; skipped: number; todo: number }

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
    units.push([first, then]); joined.add(first).add(then);
  }
  if (drill.length) {
    if (!files.includes(drillAfter) || joined.has(drillAfter)) throw new Error(`${drillAfter} can't go before the drill`);
    give(DRILL_SHARD - 1, [drillAfter]); joined.add(drillAfter);
    load[DRILL_SHARD - 1] += time(drill);
  }
  units.push(...files.filter(f => !joined.has(f)).map(f => [f]));
  for (const u of units.sort((a, b) => time(b) - time(a) || byName(a[0], b[0]))) give(load.indexOf(Math.min(...load)), u);
  return out.map(l => l.sort(byName));
}

/** Everything wrong with a finished run: nothing, when every file ran once, where it should, and passed. `ran` holds each shard's own list, or null when it left none. */
export function problems(files: string[], drill: string[], plan: string[][], ran: (Ran[] | null)[]): string[] {
  const wrong: string[] = [], times = new Map<string, number[]>();
  if (ran.length !== plan.length) wrong.push(`${ran.length} shards reported, not ${plan.length}`);
  plan.forEach((l, n) => { if (!l.length) wrong.push(`shard ${n + 1} was given no files`); });
  ran.forEach((list, n) => {
    if (!list?.length) { wrong.push(`shard ${n + 1} left no results`); return; }
    for (const r of list) {
      times.set(r.file, [...times.get(r.file) ?? [], n + 1]);
      if (!r.ok || r.failed || r.cancelled) wrong.push(`${r.file} failed on shard ${n + 1}`);
      if (!r.tests) wrong.push(`${r.file} ran no tests on shard ${n + 1}`);
    }
  });
  const should = new Map([...plan.flatMap((l, n) => l.map(f => [f, n + 1] as const)), ...drill.map(f => [f, DRILL_SHARD] as const)]);
  for (const f of [...files, ...drill]) {
    const on = times.get(f) ?? [];
    if (!on.length) wrong.push(`${f} never ran`);
    else if (on.length > 1) wrong.push(`${f} ran ${on.length} times (shards ${on.join(", ")})`);
    else if (on[0] !== should.get(f)) wrong.push(`${f} ran on shard ${on[0]}, not ${should.get(f)}`);
  }
  for (const f of times.keys()) if (!files.includes(f) && !drill.includes(f)) wrong.push(`${f} ran, but is not a test file on disk`);
  return wrong;
}

const onDisk = (dir: string) => readdirSync(dir).filter(f => f.endsWith(".test.ts")).map(f => `${dir}/${f}`).sort(byName);
const add = (list: Ran[], k: "tests" | "passed" | "failed" | "skipped" | "seconds") => Math.round(list.reduce((n, r) => n + r[k], 0));

function main([command, ...args]: string[]) {
  const files = onDisk("test/e2e"), drill = onDisk("test/drill");
  const timings: Timings = JSON.parse(readFileSync(new URL("e2e-timings.json", import.meta.url), "utf8"));
  if (command === "files") {
    const m = /^(\d+)\/(\d+)$/.exec(args[0] ?? ""), at = Number(m?.[1]), of = Number(m?.[2]);
    if (!m || at < 1 || at > of) throw new Error(`not a shard: ${args[0]} (write it as 2/4)`);
    const mine = split(files, of, timings, drill)[at - 1];
    // With no files, the test runner would go looking for some itself.
    if (!mine.length) throw new Error(`shard ${args[0]} has no files`);
    console.log(mine.join("\n"));
  } else if (command === "verify" && args.length === 2) {
    const shards = Number(args[0]), plan = split(files, shards, timings, drill);
    const ran = plan.map((_, n): Ran[] | null => {
      try { return readFileSync(join(args[1], `shard-${n + 1}.jsonl`), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)); } catch { return null; }
    });
    const wrong = problems(files, drill, plan, ran), all = ran.flatMap(l => l ?? []);
    const e2e = all.filter(r => !drill.includes(r.file)), drilled = all.filter(r => drill.includes(r.file));
    const row = (name: string, l: Ran[]) => `| ${name} | ${l.length} | ${add(l, "tests")} | ${add(l, "passed")} | ${add(l, "failed")} | ${add(l, "skipped")} | ${add(l, "seconds")} |`;
    const table = ["| | files | tests | passed | failed | skipped | seconds |", "|---|---|---|---|---|---|---|",
      ...ran.map((l, n) => row(`shard ${n + 1}`, l ?? [])), row("end-to-end, all shards", e2e), row("restore drill", drilled)];
    const said = wrong.length ? wrong.map(w => `- ${w}`) : [`All ${files.length} files in test/e2e ran exactly once, and so did the restore drill.`];
    console.log([...table, "", ...said].join("\n"));
    console.log(`\nTimings, for scripts/e2e-timings.json:\n${JSON.stringify(Object.fromEntries([...all].sort((a, b) => byName(a.file, b.file)).map(r => [r.file, Math.round(r.seconds)])), null, 1)}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [...table, "", ...said, ""].join("\n"));
    if (wrong.length) process.exitCode = 1;
  } else throw new Error("usage: e2e-shards.ts files 2/4 | verify 4 <folder>");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
