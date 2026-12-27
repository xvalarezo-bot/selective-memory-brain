// The split of the end-to-end tests over CI runners (scripts/e2e-shards.ts):
// every file on exactly one shard, the same split everywhere, and a finished
// run that lost, repeated or failed a file is never called whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AFTER, DRILL_AFTER, DRILL_SHARD, problems, split, type Ran } from "../../scripts/e2e-shards.js";

const timings = JSON.parse(readFileSync("scripts/e2e-timings.json", "utf8")) as Record<string, number>;
const onDisk = readdirSync("test/e2e").filter(f => f.endsWith(".test.ts")).map(f => `test/e2e/${f}`).sort();
const drillOnDisk = readdirSync("test/drill").filter(f => f.endsWith(".test.ts")).map(f => `test/drill/${f}`).sort();

test("the files on disk are split with none lost or repeated, for any number of shards", () => {
  for (const n of [1, 2, 3, 4, 5, 8]) {
    const plan = split(onDisk, n, timings, drillOnDisk);
    assert.equal(plan.length, n);
    assert.deepEqual(plan.flat().sort(), onDisk);
  }
  assert.ok(split(onDisk, 4, timings, drillOnDisk).every(l => l.length), "none of the four is empty");
});

test("the split doesn't depend on the order the files are listed in", () => {
  assert.deepEqual(split([...onDisk].reverse(), 4, timings, drillOnDisk), split(onDisk, 4, timings, drillOnDisk));
});

test("a file nobody has timed is still given to a shard, and the drill's time counts for the first", () => {
  assert.deepEqual(split(["a", "b", "c", "new"], 3, { a: 50, b: 40, c: 5, drill: 45, gone: 900 }, ["drill"], {}, "c"), [["c"], ["a"], ["b", "new"]]);
});

test("a file that needs the rows of another runs after it, on the same shard", () => {
  const t = { a: 10, b: 60, c: 50, d: 45, z: 40 };
  assert.deepEqual(split(["a", "b", "c", "d", "z"], 3, t, [], { z: "a" }), [["b"], ["a", "d", "z"], ["c"]]);
  assert.throws(() => split(["a", "b"], 2, t, [], { b: "gone" }), /gone is named in AFTER, but isn't on disk/);
  assert.throws(() => split(["a", "b"], 2, t, [], { a: "b" }), /b doesn't come before a/);
  assert.throws(() => split(["a", "b"], 2, t, ["drill"], {}, "gone"), /gone can't go before the drill/);
  const plan = split(onDisk, 4, timings, drillOnDisk);
  for (const [then, first] of Object.entries(AFTER)) {
    const l = plan.find(l => l.includes(then))!;
    assert.ok(l.includes(first) && l.indexOf(first) < l.indexOf(then), `${then} after ${first}`);
  }
  assert.ok(plan[DRILL_SHARD - 1].includes(DRILL_AFTER));
});

const ran = (file: string, over: Partial<Ran> = {}): Ran => ({ file, ok: true, seconds: 1, tests: 2, passed: 2, failed: 0, cancelled: 0, skipped: 0, todo: 0, ...over });
const files = ["a", "b", "c"], drill = ["drill"], plan = [["a"], ["b", "c"]];

test("a run is whole only when every file ran once, on its shard, and passed", () => {
  const whole = () => [[ran("a"), ran("drill")], [ran("b"), ran("c")]] as (Ran[] | null)[];
  assert.deepEqual(problems(files, drill, plan, whole()), []);
  const cases: [string, (r: (Ran[] | null)[]) => unknown, string[]][] = [
    ["a file is lost", r => r[1]!.pop(), ["c never ran"]],
    ["a file runs on two shards", r => r[0]!.push(ran("c")), ["c ran 2 times (shards 1, 2)"]],
    ["a file runs twice on one shard", r => r[1]!.push(ran("c")), ["c ran 2 times (shards 2, 2)"]],
    ["a file runs on the wrong shard", r => r[0]!.push(r[1]!.pop()!), ["c ran on shard 1, not 2"]],
    ["the drill is lost", r => r[0]!.pop(), ["drill never ran"]],
    ["the drill runs on both", r => r[1]!.push(ran("drill")), ["drill ran 2 times (shards 1, 2)"]],
    ["a file fails", r => { r[1]![0] = ran("b", { ok: false, failed: 1 }); }, ["b failed on shard 2"]],
    ["a file runs nothing", r => { r[1]![0] = ran("b", { tests: 0 }); }, ["b ran no tests on shard 2"]],
    ["a shard leaves nothing", r => { r[1] = null; }, ["shard 2 left no results", "b never ran", "c never ran"]],
    ["a shard isn't there", r => r.pop(), ["1 shards reported, not 2", "b never ran", "c never ran"]],
    ["something else ran", r => r[0]!.push(ran("z")), ["z ran, but is not a test file on disk"]],
  ];
  for (const [name, change, said] of cases) { const r = whole(); change(r); assert.deepEqual(problems(files, drill, plan, r), said, name); }
  assert.deepEqual(problems(["a"], [], [["a"], []], [[ran("a")], []]), ["shard 2 was given no files", "shard 2 left no results"]);
});

test("the commands CI runs: each shard's files, then the check, which fails when a file is missing", () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--import", "tsx", "scripts/e2e-shards.ts", ...a], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  const dir = mkdtempSync(join(tmpdir(), "e2e-shards-"));
  try {
    const given = [1, 2, 3, 4].map(n => cli("files", `${n}/4`).stdout.trim().split("\n"));
    assert.deepEqual(given.flat().sort(), onDisk);
    const save = (n: number, l: string[]) => writeFileSync(join(dir, `shard-${n}.jsonl`), l.map(f => JSON.stringify(ran(f)) + "\n").join(""));
    given.forEach((l, n) => save(n + 1, n ? l : [...l, ...drillOnDisk]));
    const good = cli("verify", "4", dir);
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, new RegExp(`All ${onDisk.length} files in test/e2e ran exactly once`));
    save(3, given[2].slice(1));
    const bad = cli("verify", "4", dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.stdout.includes(`${given[2][0]} never ran`));
    for (const shard of ["0/4", "5/4", "2", "", "2/4x"]) assert.notEqual(cli("files", shard).status, 0, shard);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("GitHub's workflow asks for the shards the split is made for, under the name main requires", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(ci, /shard: \[1, 2, 3, 4\]/);
  assert.equal(ci.split("name: end-to-end tests (local Supabase)\n").length, 2);
  assert.match(ci, /needs: e2e-shard\n    if: always\(\)\n/);
});
