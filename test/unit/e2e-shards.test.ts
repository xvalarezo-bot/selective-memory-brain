// The split of the end-to-end tests over CI runners (scripts/e2e-shards.ts) and
// the check after it: every file on exactly one shard, the same split
// everywhere, no test file that quietly never runs or disappears, and a run
// that lost, repeated, skipped or didn't finish anything is never called whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AFTER, baseTests, DRILL_AFTER, DRILL_SHARD, given, HELPERS, look, lookalikes, lost, MAY_SKIP, OTHER_HELPERS, problems, read, split, tracked, unmatched, type Ran, type Skip } from "../../scripts/e2e-shards.js";

const timings = JSON.parse(readFileSync("scripts/e2e-timings.json", "utf8")) as Record<string, number>;
const here = look("test/e2e", HELPERS), onDisk = here.tests, drillOnDisk = look("test/drill").tests;
const inTemp = (use: (dir: string) => void) => { const dir = mkdtempSync(join(tmpdir(), "e2e-shards-")); try { use(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
/** False on a disk that takes E2E and e2e for one name, as Macs do: there the two can't stand side by side. */
const casesDiffer = !existsSync("TEST/E2E");
const put = (dir: string, f: string, text = "") => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); };

// ---------------------------------------------------------------- the split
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

test("a file that runs after another is on the same shard, later", () => {
  const t = { a: 10, b: 60, c: 50, d: 45, z: 40 };
  assert.deepEqual(split(["a", "b", "c", "d", "z"], 3, t, [], { z: "a" }), [["b"], ["a", "d", "z"], ["c"]]);
  assert.throws(() => split(["a", "b"], 2, t, [], { b: "gone" }), /gone is named in AFTER, but isn't on disk/);
  assert.throws(() => split(["a", "b"], 2, t, [], { a: "b" }), /b doesn't come before a/);
  assert.throws(() => split(["a", "b", "c"], 2, t, [], { b: "a", c: "a" }), /a or c is in AFTER twice/);
  assert.throws(() => split(["a", "b"], 2, t, ["drill"], {}, "gone"), /gone can't go before the drill/);
  // What the drill follows can itself be followed: all of it goes to the first shard.
  assert.deepEqual(split(["a", "b", "c", "z"], 2, { ...t, drill: 70 }, ["drill"], { z: "a" }, "a"), [["a", "z"], ["b", "c"]]);
  const plan = split(onDisk, 4, timings, drillOnDisk);
  for (const [then, first] of Object.entries(AFTER)) {
    const l = plan.find(l => l.includes(then))!;
    assert.ok(l.includes(first) && l.indexOf(first) < l.indexOf(then), `${then} after ${first}`);
  }
  assert.ok(plan[DRILL_SHARD - 1].includes(DRILL_AFTER));
});

test("the stale-page table's two files hold the same rules, word for word, and all seven tests between them", () => {
  const [all, saving] = ["stale-page-table", "stale-page-table-saving"].map(f => readFileSync(`test/e2e/${f}.test.ts`, "utf8"));
  const between = (s: string, from: string, to: string) => { const a = s.indexOf(from), b = s.indexOf(to, a); assert.ok(a >= 0 && b > a, `${from} … ${to}`); return s.slice(a, b); };
  const start = "import { before, after, test }", skipped = "/** Cells whose history can't happen";
  // The one thing said differently: how decide() sees that a decision waits, and what it needs for that.
  const waits = (s: string) => between(s, "  let gave: unknown;\n", "    if (settled) {");
  const own = between(saving, "/** How long a decision may take", "\n/** One database connection");
  assert.match(waits(all), /await s\.run\(/);
  // The same decision is sent, with the clock started before it, and every look until it waits is held to that clock.
  const [sent, clock, looks] = [/^  const deciding = .*$/m, /  const until = performance\.now\(\) \+ WAIT_MS;\n  const deciding = /, waits(saving).slice(waits(saving).indexOf("  if (h.pending) {"))];
  assert.equal(waits(saving).match(sent)?.[0], waits(all).match(sent)?.[0]);
  assert.match(waits(saving), clock);
  assert.deepEqual([...looks.matchAll(/await (.*)$/gm)].map(m => m[1]), ['inTime(until, s.run("select pg_backend_pid()"));', "seen(until, () => settled, () => watching[lane].run(waits(holder, o)));"]);
  assert.equal(between(saving, start, skipped).replace(own, "").replace(waits(saving), waits(all)), between(all, start, "// ---------------------------------------------------------------- wrong decisions"));
  const counts = (s: string) => between(s, skipped, "};\n") + "};\n";
  assert.equal(counts(saving), counts(all));
  const tests = (s: string) => [...s.matchAll(/^test\("(.*)", /gm)].map(m => m[1]);
  assert.deepEqual(tests(saving), ["two changes, the second still being saved, wherever the first or the second moves a status"]);
  assert.deepEqual(tests(all), ["wrong decisions are caught, in every action", "the versions Review sends are the ones the page was given", "one change in between, or none",
    "one change still being saved as the decision arrives", "one change landing in the middle of the owner's save, between what it reads", "every two changes in between, in either order"]);
});

test("a decision seen done or waiting counts only within its 7 seconds, and so does any look for it", async () => {
  const text = readFileSync("test/e2e/stale-page-table-saving.test.ts", "utf8"), from = text.indexOf("const late = "), code = text.slice(from, text.indexOf("/** Whether a request to the REST API", from));
  assert.ok(from > 0 && code.length > 500 && code.length < 1800);
  let now = 0;
  type InTime = (until: number, look: Promise<string>) => Promise<string>;
  type Seen = (until: number, done: () => boolean, look: () => Promise<string>) => Promise<void>;
  const { inTime, seen } = new Function("WAIT_MS", "performance", `${ts.transpile(code, { target: ts.ScriptTarget.ES2022 })}; return { inTime, seen };`)(7000, { now: () => now }) as { inTime: InTime; seen: Seen };
  const late = /the decision wasn't seen done or waiting for the change within 7 s/, at = (t: number, said: string) => new Promise<string>(ok => setImmediate(() => { now = t; ok(said); }));
  for (const [t, said] of [[0, "t"], [6999, "t"], [6999, "f"]] as [number, string][]) { now = 0; assert.equal(await inTime(7000, at(t, said)), said, `${said} at ${t}`); }
  // Late is late, a yes as much as a no: what a stuck look says afterwards proves nothing.
  for (const [t, said] of [[7000, "t"], [7100, "t"], [8100, "t"], [8100, "f"]] as [number, string][]) { now = 0; await assert.rejects(inTime(7000, at(t, said)), late, `${said} at ${t}`); }
  now = 6990; const began = Date.now();
  await assert.rejects(inTime(7000, new Promise(() => {})), late, "a look that never comes back");
  assert.ok(Date.now() - began < 3000, "and it isn't waited for beyond that");
  now = 0; await assert.rejects(inTime(7000, Promise.reject(new Error("psql closed"))), /psql closed/);

  // The whole watch: when the decision is done, or is first seen waiting, with looks that take 100 ms each.
  const never = Infinity;
  for (const [done, waiting, ok] of [[0, never, true], [50, never, true], [6999, never, true], [7000, never, false], [7100, never, false], [8100, never, false], [never, 0, true], [never, 6800, true], [never, 6900, false], [never, 7000, false], [never, 8100, false], [never, never, false]] as [number, number, boolean][]) {
    now = 0; let looks = 0;
    const watch = seen(7000, () => now >= done, async () => { if (++looks > 100) throw new Error("still looking"); const said = now >= waiting ? "t" : "f"; now = Math.min(now + 100, now < done ? done : never); return said; }), name = `done at ${done}, waiting at ${waiting}`;
    if (ok) await assert.doesNotReject(watch, name); else await assert.rejects(watch, late, name);
  }
  // Done late between two looks, both of them quick: nothing but the clock can tell.
  for (const [t, ok] of [[6999, true], [7000, false], [7100, false], [8100, false]] as [number, boolean][]) {
    now = 0; let done = false;
    const watch = seen(7000, () => done, async () => { setImmediate(() => { now = t; done = true; }); return "f"; });
    if (ok) await assert.doesNotReject(watch, `done at ${t}`); else await assert.rejects(watch, late, `done at ${t}`);
  }
});

// ---------------------------------------------------------------- finding the files
test("every file in test/e2e and test/drill is a test that runs or a known helper", () => {
  assert.deepEqual(here.wrong, []);
  assert.deepEqual(look("test/drill").wrong, []);
  assert.deepEqual(lookalikes(), []);
});

test("a file that looks like a test and wouldn't run is named; subfolders, spaces and the shell's characters are fine", () => inTemp(dir => {
  const at = (f: string) => `${dir}/${f}`;
  const fine = ["a.test.ts", "sub/deep/b.test.ts", "with space.test.ts", "it's $HOME; & more.test.ts", ".hidden.test.ts", "sub/a.test.ts"];
  for (const f of [...fine, "helper.ts"]) put(dir, f);
  assert.deepEqual(look(dir, [at("helper.ts")]), { tests: fine.map(at).sort(), wrong: [] });
  assert.deepEqual(look(dir).wrong, [`${at("helper.ts")} would never run: name it .test.ts, or list it in HELPERS if tests import it`]);
  assert.deepEqual(look(dir, [at("helper.ts"), at("old.ts")]).wrong, [`${at("old.ts")} is listed in HELPERS, but isn't there`]);
  for (const f of ["lost.ts", "sub/lost.ts", "Odd.Test.ts", "odd.test.TS", "page.test.tsx", "x.spec.ts", "x.test.js", "test.ts", "space .test.ts ", "notes.md"]) {
    put(dir, f);
    assert.deepEqual(look(dir, [at("helper.ts")]).wrong, [`${at(f)} would never run: name it .test.ts, or list it in HELPERS if tests import it`], f);
    rmSync(join(dir, f));
  }
  for (const f of ["a*.test.ts", "a?.test.ts", "a[1].test.ts", "{a,b}.test.ts", "a(1).test.ts", "a!.test.ts", "a\\b.test.ts", "a\nb.test.ts", "sub[1]/a.test.ts"]) {
    put(dir, f);
    assert.deepEqual(look(dir, [at("helper.ts")]).wrong, [`${at(f)} has characters in its name that the test runner reads as a pattern`], f);
    rmSync(join(dir, f));
  }
  for (const [to, name] of [["a.test.ts", "link.test.ts"], ["sub", "linked"]]) {
    symlinkSync(at(to), at(name));
    assert.deepEqual(look(dir, [at("helper.ts")]).wrong, [`${at(name)} is a link or something else that isn't a file`], name);
    rmSync(at(name));
  }
}));

test("the folders themselves: a link, a missing one, or the same name in other letters is named", () => inTemp(dir => {
  const at = (f: string) => join(dir, f), said = (f: string, name: string) => `${f} is not ${name}: nothing in it would run`;
  for (const f of ["test/e2e/a.test.ts", "test/drill/d.test.ts", "test/unit/u.test.ts", "elsewhere/x.test.ts", "elsewhere/e2e/x.test.ts"]) put(dir, f);
  assert.deepEqual(lookalikes(dir), []);
  for (const [f, name] of [["test/E2E", "test/e2e"], ["test/E2e", "test/e2e"], ["test/e2e ", "test/e2e"], ["test/Drill", "test/drill"], ["Test", "test"], ["TEST", "test"]]) {
    if (!casesDiffer && f === f.trim()) continue;
    put(dir, `${f}/lost.test.ts`);
    assert.deepEqual(lookalikes(dir), [said(f, name)], f);
    rmSync(at(f), { recursive: true });
  }
  if (casesDiffer) { symlinkSync(at("elsewhere"), at("test/E2E")); assert.deepEqual(lookalikes(dir), [said("test/E2E", "test/e2e")], "a link is no better"); rmSync(at("test/E2E")); }

  const root = (f: string) => ({ tests: [], wrong: [`${f} isn't a folder of its own (missing, or a link)`] });
  rmSync(at("test/e2e"), { recursive: true }); assert.deepEqual(look(at("test/e2e")), root(at("test/e2e")), "missing");
  put(dir, "test/e2e"); assert.deepEqual(look(at("test/e2e")), root(at("test/e2e")), "a file"); rmSync(at("test/e2e"));
  symlinkSync(at("elsewhere"), at("test/e2e")); assert.deepEqual(look(at("test/e2e")), root(at("test/e2e")), "a link, though there are tests behind it");
  renameSync(at("test"), at("real")); assert.deepEqual(lookalikes(dir), ["test isn't a folder of its own (missing, or a link)"]);
  symlinkSync(at("real"), at("test")); assert.deepEqual(lookalikes(dir), ["test isn't a folder of its own (missing, or a link)"]);
}));

// ---------------------------------------------------------------- every file under test/ and the runners
const stray = (f: string) => `${f} is given to no test runner: move it to where one looks (test/unit, test/ui, test/drill, or anywhere in test/e2e), or list it as a helper if tests import it`;

test("every file under test/ is given to a runner, is a listed helper, or is a fixture", () => {
  const npm = given();
  assert.deepEqual(tracked().wrong, []);
  assert.deepEqual(npm, tracked().files.filter(f => /^test\/(unit|ui)\/[^/]+\.test\.ts$/.test(f)));
  assert.deepEqual(unmatched(tracked().files, [...onDisk, ...drillOnDisk, ...npm]), []);
});

test("a file no runner is given is named, wherever it lies under test/", () => {
  const fine = ["test/unit/a.test.ts", "test/ui/b.test.ts", "test/e2e/sub/c d.test.ts", "test/drill/e.test.ts"], helpers = ["test/unit/helpers.ts"], more = [...helpers, "test/unit/fixtures/x.json", "test/ui/deep/fixtures/sub/y.test.json"];
  const check = (...extra: string[]) => unmatched([...fine, ...more, ...extra], fine, helpers);
  assert.deepEqual(check(), []);
  for (const f of ["test/forgotten.test.ts", "test/integration/new.test.ts", "test/unit/sub/new.test.ts", "test/ui/deep/new.test.ts", "test/drill/deep/new.test.ts", "test/unit/lost.ts", "test/unit/page.test.tsx", "test/unit/x.spec.js",
    "test/integration/run.sh", "test/unit/fixtures/hidden.test.ts", "test/fixtures.json", "test/unit/data.json", "test/linked", "Test/unit/a.test.ts", "test/Unit/a.test.ts", "test/unit/sub/helpers.ts"]) assert.deepEqual(check(f), [stray(f)], f);
  assert.deepEqual(unmatched([...fine, ...more, "test/unit/a[1].test.ts"], [...fine, "test/unit/a[1].test.ts"], helpers), ["test/unit/a[1].test.ts has characters in its name that the test runner reads as a pattern"], "given, but Node finds nothing by it");
  assert.deepEqual(unmatched(fine, fine, helpers), ["test/unit/helpers.ts is listed as a helper, but isn't there"]);
  assert.deepEqual(OTHER_HELPERS, ["test/unit/helpers.ts", "test/unit/migration-fixture.ts", "test/unit/minilm.ts"]);
});

test("a link, or another repository, is named before anyone is asked whether a runner is given it", () => inTemp(dir => {
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.com", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  for (const f of ["test/unit/a.test.ts", "test/unit/fixtures/x.json", "test/sp ace/it's\nodd.ts", "elsewhere/b.test.ts"]) put(dir, f);
  chmodSync(join(dir, "test/unit/a.test.ts"), 0o755);
  git("add", "-A"); git("commit", "-q", "-m", "x"); const commit = git("rev-parse", "HEAD");
  const files = ["test/sp ace/it's\nodd.ts", "test/unit/a.test.ts", "test/unit/fixtures/x.json"];
  assert.deepEqual(tracked(dir), { files, wrong: [] });
  const not = (f: string) => `${f} is a link or something else that isn't a file`;
  for (const [f, to] of [["test/unit/link.test.ts", "a.test.ts"], ["test/unit/out.test.ts", "../../elsewhere/b.test.ts"], ["test/ui/gone.test.ts", "nowhere"], ["test/unit/fixtures/y.json", "x.json"], ["test/unit/helpers.ts", "a.test.ts"], ["test/linked", "../elsewhere"], ["Test/unit", "../elsewhere"]]) {
    if (!casesDiffer && f.startsWith("Test")) continue;
    mkdirSync(dirname(join(dir, f)), { recursive: true }); symlinkSync(to, join(dir, f)); git("add", f);
    assert.deepEqual(tracked(dir), { files, wrong: [not(f)] }, f);
    git("rm", "-q", "--cached", f); rmSync(join(dir, f));
  }
  git("update-index", "--add", "--cacheinfo", `160000,${commit},test/unit/other`);
  assert.deepEqual(tracked(dir), { files, wrong: [not("test/unit/other")] }, "another repository");
}));

test("what npm test gives the runner is read from its scripts, and nothing in them is run", () => inTemp(dir => {
  const scripts = (o: Record<string, unknown>) => put(dir, "package.json", JSON.stringify({ name: "synthetic", private: true, scripts: o }));
  const both = { test: "npm run test:unit && npm run test:ui", "test:unit": "NODE_ENV=test tsx --test test/unit/*.test.ts", "test:ui": "NODE_ENV=test TSX_TSCONFIG_PATH=web/tsconfig.json tsx --test ./test/ui/*.test.ts" };
  for (const f of ["test/unit/a.test.ts", "test/unit/it's $HOME; b.test.ts", "test/unit/sub/c.test.ts", "test/ui/d.test.ts", "test/forgotten.test.ts"]) put(dir, f);
  // Whatever could be started in its place leaves a mark.
  for (const f of ["node_modules/.bin/tsx", "node_modules/.bin/other", "bin/tsx"]) { put(dir, f, `#!/bin/sh\ntouch '${join(dir, "ran")}'\n`); chmodSync(join(dir, f), 0o755); }
  const a = "test/unit/a.test.ts", d = "test/ui/d.test.ts", lost = "test/forgotten.test.ts", plain = (name = "test") => new RegExp(`^npm test can't be read: "${name}" isn't a plain "tsx --test" and files\\. Teach given\\(\\)`);
  const cases: [string, Record<string, unknown>, string[] | RegExp][] = [
    ["unit and UI", both, [d, a, "test/unit/it's $HOME; b.test.ts"]],
    ["the UI tests dropped from npm test", { ...both, test: "npm run test:unit" }, [a, "test/unit/it's $HOME; b.test.ts"]],
    ["files named by themselves, one twice", { test: `tsx --test ${lost} ${d} ./${d}` }, [lost, d]],
    ["one at a time", { test: `tsx --test --test-concurrency=1 ${d}` }, [d]],
    // An option's value isn't a file, and some options keep files or tests from running.
    ...["--test-name-pattern", "--test-skip-pattern", "--import", "--require", "-r", "--test-reporter", "--test-reporter-destination", "--tsconfig", "--test-concurrency", "--conditions", "--env-file", "--"].map((o): [string, Record<string, unknown>, RegExp] => [`the value of ${o}`, { test: `tsx --test ${o} ${lost} ${d}` }, plain()]),
    ...["--test-only", "--test-name-pattern=x", "--test-shard=1/2", "--watch", "--test-concurrency=1x"].map((o): [string, Record<string, unknown>, RegExp] => [o, { test: `tsx --test ${o} ${d}` }, plain()]),
    ["an option after the files", { test: `tsx --test ${d} --test-name-pattern ${lost}` }, plain()],
    // Other ways to the runner, or to something that only looks like it.
    ...["./node_modules/.bin/tsx", "node_modules/.bin/tsx", "bin/tsx", join(dir, "bin/tsx"), "npx tsx", "npm exec tsx --", "node --import tsx", "command tsx", "env tsx", "exec tsx", "time tsx", "sh -c tsx", "PATH=bin tsx", "NODE_OPTIONS=--test-only tsx", "$TSX", "`which tsx`", "other"].map((c): [string, Record<string, unknown>, RegExp] => [c, { test: `${c} --test ${d}` }, plain()]),
    ["a path in one of two scripts", { ...both, "test:ui": `./node_modules/.bin/tsx --test ${d}` }, plain("test:ui")],
    ["run, but not as tests", { test: `tsx ${lost}` }, plain()],
    ["no files", { test: "tsx --test" }, plain()],
    ["nothing", { test: "true" }, plain()],
    // What a shell would make of the rest.
    ...[`; other`, ` || other`, ` | other`, ` & other`, ` && other`, ` && tsx --test ${lost}`, `\nother`, ` > x`, ` #x`, ` $(other)`, ` $X`, ` "${lost}"`, ` '${lost}'`, ` {a,b}`, ` ~/x`, ` test/unit/[ab].test.ts`, ` test/unit/?.test.ts`, "  "].map((t): [string, Record<string, unknown>, RegExp] => [`then${t}`, { test: `tsx --test ${d}${t}` }, plain()]),
    ...[" || true", "; true", " && true", " -- --test-only", " --if-present", " && npm run"].map((t): [string, Record<string, unknown>, RegExp] => [`npm run, then${t}`, { ...both, test: `npm run test:unit${t}` }, plain()]),
    ["a script of scripts of scripts", { ...both, test: "npm run all", all: "npm run test:unit" }, plain("all")],
    ["a script that isn't there", { ...both, test: "npm run test:unit && npm run test:more" }, /^npm test can't be read: there is no script "test:more"/],
    ["no test script", {}, /^npm test can't be read: there is no script "test"/],
    ...["pretest", "posttest", "pretest:ui", "posttest:unit"].map((n): [string, Record<string, unknown>, RegExp] => [n, { ...both, [n]: "other" }, new RegExp(`^npm test can't be read: npm runs "${n}" with it`)]),
  ];
  const check = (name: string, want: string[] | RegExp) => {
    if (want instanceof RegExp) assert.throws(() => given(dir), (e: Error) => { assert.match(e.message, want, name); return true; }, name); else assert.deepEqual(given(dir), want, name);
    assert.ok(!existsSync(join(dir, "ran")), `${name}: nothing is run`);
  };
  for (const [name, o, want] of cases) { scripts(o); check(name, want); }
  scripts(both);
  for (const [rc, want] of [["script-shell=bin/tsx", /\.npmrc changes how npm runs scripts/], ["node-options=--test-only", /\.npmrc changes how npm runs scripts/], ["fund=false", cases[0][2]]] as [string, string[] | RegExp][]) { put(dir, ".npmrc", rc); check(rc, want); }
}));

// ---------------------------------------------------------------- nothing gone from the base branch
test("a test file the base has must be here, unless it was taken away on purpose", () => {
  assert.deepEqual(lost(["a", "b"], ["a", "b", "new"], {}), []);
  assert.deepEqual(lost(["a", "b"], ["a", "renamed"], {}), ["b is on the base branch and gone here: if that is meant, name it in REMOVED"]);
  assert.deepEqual(lost(["a", "b"], ["a"], { b: "covered by a" }), []);
  assert.deepEqual(lost(["a"], ["a"], { b: "covered by a" }), [], "an old entry is no trouble once it is merged");
  assert.deepEqual(lost(["a", "b"], ["a", "b"], { b: "covered by a" }), ["b is named in REMOVED, but is here"], "so it can't be put back and then lost unseen");
});

test("the base is read from the merge GitHub checks out, or from what a push replaced; anything else is an error", () => inTemp(dir => {
  const repo = join(dir, "repo"), git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.com", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(repo); git(repo, "init", "-q", "-b", "main"); git(repo, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (...files: string[]) => { for (const f of files) put(repo, f); git(repo, "add", "-A"); git(repo, "commit", "-q", "--allow-empty", "-m", "x"); return git(repo, "rev-parse", "HEAD"); };
  const empty = commit("README"), one = commit("test/e2e/a.test.ts", "test/e2e/sub/b c.test.ts", "test/e2e/helper.ts", "test/drill/d.test.ts", "test/unit/u.test.ts", "elsewhere/x.test.ts");
  git(repo, "checkout", "-q", "-b", "pr"); const head = commit("test/e2e/mine.test.ts");
  git(repo, "checkout", "-q", "main"); const two = commit("test/e2e/later.test.ts");
  git(repo, "merge", "-q", "--no-ff", "-m", "merge", "pr"); const merge = git(repo, "rev-parse", "HEAD");
  const first = ["test/drill/d.test.ts", "test/e2e/a.test.ts", "test/e2e/sub/b c.test.ts", "test/unit/u.test.ts"], base = [...first.slice(0, 2), "test/e2e/later.test.ts", ...first.slice(2)];
  const clone = (name: string, depth: number) => { const to = join(dir, name); git(dir, "clone", "-q", "--depth", String(depth), `file://${repo}`, to); return to; };
  const pr = (PR_HEAD?: string) => ({ GITHUB_EVENT_NAME: "pull_request", PR_HEAD }), push = (PUSH_BEFORE?: string) => ({ GITHUB_EVENT_NAME: "push", PUSH_BEFORE });
  const d2 = clone("depth2", 2), d1 = clone("depth1", 1);
  // The base as it was merged: what main got after the pull request was opened is in it.
  assert.deepEqual(baseTests(pr(head), d2), base);
  assert.throws(() => baseTests(pr(head), d1), /the base can't be read: this isn't the merge/, "fetched without its parents");
  for (const wrong of [two, undefined]) assert.throws(() => baseTests(pr(wrong), d2), /the base can't be read: this isn't the merge/);
  git(d2, "checkout", "-q", two); assert.throws(() => baseTests(pr(head), d2), /this isn't the merge/, "not a merge at all");
  // A push of several commits: what was there before all of them, fetched when the checkout doesn't hold it.
  assert.deepEqual(baseTests(push(one), clone("push", 1)), first);
  assert.deepEqual(baseTests(push(two), d1), base);
  for (const wrong of [undefined, "", "0".repeat(40), "main", merge.slice(0, 7)]) assert.throws(() => baseTests(push(wrong), d1), /the push doesn't say/, String(wrong));
  assert.throws(() => baseTests(push("1".repeat(40)), d1), /git fetch/, "a commit nobody has");
  assert.throws(() => baseTests(push(empty), d1), /has no test files/);
  for (const e of [{}, { GITHUB_EVENT_NAME: "schedule" }]) assert.throws(() => baseTests(e, d2), /no rule for the event/);
}));

// ---------------------------------------------------------------- what ran
const ran = (file: string, over: Partial<Ran> = {}): Ran => ({ file, ok: true, seconds: 1, tests: 2, passed: 2, failed: 0, cancelled: 0, skipped: 0, todo: 0, finished: 2, skips: [], todos: [], ...over });
/** Tests skipped at the top of their file. */
const top = (...names: string[]): Skip[] => names.map(name => ({ name, nesting: 0, suite: false }));
const files = ["a", "b", "c"], drill = ["drill"], plan = [["a"], ["b", "c"]];

test("a run is whole only when every file ran once, in its place, finished and passed", () => {
  type Run = { s: Ran[][]; d: Ran[] };
  const whole = (): Run => ({ s: [[ran("a")], [ran("b"), ran("c")]], d: [ran("drill")] });
  const check = (r: Run) => problems(files, drill, plan, r.s, r.d, { b: ["picture one", "picture two"] });
  assert.deepEqual(check(whole()), []);
  const b = (over: Partial<Ran>) => (r: Run) => { r.s[1][0] = ran("b", over); };
  const cases: [string, (r: Run) => unknown, string[]][] = [
    ["a file is lost", r => r.s[1].pop(), ["c never ran"]],
    ["a file runs on two shards", r => r.s[0].push(ran("c")), ["c ran 2 times (shard 1, shard 2)"]],
    ["a file runs twice on one shard", r => r.s[1].push(ran("c")), ["c ran 2 times (shard 2, shard 2)"]],
    ["a file runs on the wrong shard", r => r.s[0].push(r.s[1].pop()!), ["c ran in shard 1, not shard 2"]],
    ["the drill is lost", r => r.d.pop(), ["drill never ran"]],
    ["the drill runs again", r => r.s[1].push(ran("drill")), ["drill ran 2 times (shard 2, the drill)"]],
    ["the drill runs among the tests", r => r.s[0].push(r.d.pop()!), ["drill ran in shard 1, not the drill"]],
    ["a shard isn't there", r => r.s.pop(), ["1 shards reported, not 2", "b never ran", "c never ran"]],
    ["something else ran", r => r.s[0].push(ran("z")), ["z ran, but is not a test file on disk"]],
    ["a test fails", b({ ok: false, passed: 1, failed: 1 }), ["b failed"]],
    ["a failure the runner forgave", b({ passed: 1, failed: 1 }), ["b failed"]],
    ["a test is cancelled", b({ passed: 1, cancelled: 1 }), ["b failed"]],
    ["the file fails outside its tests", b({ ok: false }), ["b failed"]],
    ["a file runs nothing", b({ tests: 0, passed: 0, finished: 0 }), ["b passed nothing"]],
    ["tests that never reported", b({ tests: 5 }), ["b has counts that don't add up"]],
    ["counts that miss some tests, all of them reported", b({ tests: 5, finished: 5 }), ["b has counts that don't add up"]],
    ["fewer finished than counted", b({ finished: 1 }), ["b has counts that don't add up"]],
    ["all skipped", b({ passed: 0, skipped: 2, skips: top("x", "y") }), ['b skipped "x"', 'b skipped "y"', "b passed nothing"]],
    ["one skipped", b({ passed: 1, skipped: 1, skips: top("x") }), ['b skipped "x"']],
    ["a skip without a name", b({ passed: 1, skipped: 1 }), ["b counts 1 skipped and names 0"]],
    ["a name without a skip", b({ skips: top("picture one") }), ["b counts 0 skipped and names 1"]],
    ["a whole suite skipped, which counts no test", b({ skips: [{ name: "a group", nesting: 0, suite: true }] }), ['b skipped a whole suite, "a group"']],
    ["a skipped suite with a picture's name", b({ skips: [{ name: "picture one", nesting: 0, suite: true }] }), ['b skipped a whole suite, "picture one"']],
    ["a skipped suite beside both pictures", b({ passed: 0, skipped: 2, skips: [...top("picture one", "picture two"), { name: "picture one", nesting: 0, suite: true }] }), ['b skipped a whole suite, "picture one"']],
    ["a picture's name inside another test", b({ passed: 1, skipped: 1, skips: [{ name: "picture one", nesting: 1, suite: false }] }), ['b skipped "picture one", inside another test']],
    ["a picture's name in other letters", b({ passed: 1, skipped: 1, skips: top("Picture one") }), ['b skipped "Picture one"']],
    ["a picture's name and a space", b({ passed: 1, skipped: 1, skips: top("picture one ") }), ['b skipped "picture one "']],
    ["TODO", b({ passed: 1, todo: 1, todos: ["later"] }), ["b has unfinished tests (TODO): later"]],
    ["all TODO", b({ passed: 0, todo: 2, todos: ["later", "too"] }), ["b has unfinished tests (TODO): later; too", "b passed nothing"]],
    ["a group marked TODO", b({ todos: ["a group"] }), ["b has unfinished tests (TODO): a group"]],
    ["both pictures skipped", b({ passed: 0, skipped: 2, skips: top("picture one", "picture two") }), []],
    ["one picture taken", b({ passed: 1, skipped: 1, skips: top("picture two") }), []],
    ["a third skip beside the pictures", b({ tests: 3, finished: 3, passed: 0, skipped: 3, skips: top("picture one", "picture two", "x") }), ['b skipped "x"', "b passed nothing"]],
    ["a picture renamed", b({ passed: 0, skipped: 2, skips: top("picture one", "picture 2") }), ['b skipped "picture 2"', "b passed nothing"]],
    ["the same picture twice", b({ passed: 0, skipped: 2, skips: top("picture one", "picture one") }), ['b skipped "picture one"', "b passed nothing"]],
    ["a picture's name in another file", r => { r.s[1][1] = ran("c", { passed: 1, skipped: 1, skips: top("picture one") }); }, ['c skipped "picture one"']],
  ];
  for (const [name, change, said] of cases) { const r = whole(); change(r); assert.deepEqual(check(r), said, name); }
  assert.deepEqual(problems(["a"], [], [["a"], []], [[ran("a")], []], []), ["shard 2 was given no files"]);
  assert.deepEqual(MAY_SKIP, { "test/e2e/screenshots.test.ts": ["screenshots: desktop", "screenshots: phone"] }, "only these two, ever");
});

/** A part's results as the reporter writes them. */
const written = (l: Ran[], end: object = {}) => {
  const sum = (k: "tests" | "passed" | "failed" | "cancelled" | "skipped" | "todo") => l.reduce((n, r) => n + r[k], 0);
  return [...l, { end: true, ok: true, tests: sum("tests"), passed: sum("passed"), failed: sum("failed"), cancelled: sum("cancelled"), skipped: sum("skipped"), todo: sum("todo"), ...end }].map(x => JSON.stringify(x) + "\n").join("");
};

test("results that are missing, cut short, damaged or don't add up are never read as fine", () => {
  const l = [ran("a"), ran("b")], good = written(l), rows = good.split("\n");
  assert.deepEqual(read("shard 1", good), { ran: l, wrong: [] });
  const line = (r: object) => `${JSON.stringify(r)}\n${rows[2]}\n`, a = ran("a");
  const cases: [string, string | null, string[]][] = [
    ["no file", null, ["shard 1 left no results"]],
    ["an empty file", "", ["shard 1 left no results"]],
    ["cut in the middle of a line", good.slice(0, -9), ["shard 1's results are cut short"]],
    ["cut after a file", `${rows[0]}\n`, ["shard 1's results stop before the end of the run"]],
    ["a file's line gone", `${rows[0]}\n${rows[2]}\n`, ["shard 1's files don't add up to its whole run (tests, passed)"]],
    ["only the end", `${rows[2]}\n`, ["shard 1's files don't add up to its whole run (tests, passed)"]],
    ["the run failed though its files didn't", written(l, { ok: false }), ["shard 1's run failed"]],
    ["not JSON", `oops\n${good}`, ["shard 1's results can't be read at line 1"]],
    ["null", `null\n${good}`, ["shard 1's results can't be read at line 1"]],
    ["something after the end", `${good}${rows[0]}\n`, ["shard 1's results can't be read at line 4"]],
    ["a number given twice", good.replace('"failed":0', '"failed":3,"failed":0'), ["shard 1's results can't be read at line 1"]],
    ["a number written another way", good.replace('"tests":2', '"tests":2.0'), ["shard 1's results can't be read at line 1"]],
    ["spaces", good.replace('"failed":0', '"failed": 0'), ["shard 1's results can't be read at line 1"]],
    ["an empty line", `${rows[0]}\n\n${rows[1]}\n${rows[2]}\n`, ["shard 1's results can't be read at line 2"]],
    ["an end that says more", written(l, { more: 1 }), ["shard 1's results can't be read at line 3"]],
    ["an end with an unsafe count", written([{ ...ran("a"), tests: 2 ** 52, passed: 2 ** 52, finished: 2 ** 52 }], { tests: 2 ** 53, passed: 2 ** 53 }), ["shard 1's results can't be read at line 2"]],
    ["two ends", `${good}${rows[2]}\n`, ["shard 1's results can't be read at line 4"]],
    ...([{ passed: undefined }, { passed: "2" }, { passed: 1.5 }, { failed: -1 }, { tests: null }, { ok: "yes" }, { ok: undefined }, { file: undefined }, { seconds: undefined }, { finished: undefined }, { skips: undefined }, { skips: [1] }, { skips: ["x"] }, { skips: [null] }, { skips: [{ name: "x", nesting: 0 }] }, { skips: [{ name: "x", nesting: -1, suite: false }] }, { skips: [{ name: "x", nesting: 0, suite: "no" }] }, { skips: [{ name: "x", nesting: 0, suite: false, more: 1 }] }, { todos: "x" },
      { seconds: -0.1 }, { seconds: "1" }, { tests: 2 ** 53 }, { finished: 2 ** 53 }, { more: 1 }, { end: true }] as object[])
      .map((o): [string, string, string[]] => [`a wrong value: ${JSON.stringify(o)} ${Object.keys(o)}`, line({ ...a, ...o }), ["shard 1's results can't be read at line 1"]]),
  ];
  for (const [name, text, said] of cases) assert.deepEqual(read("shard 1", text).wrong, said, name);
});

test("real runs, through the runner and the reporter", () => inTemp(dir => {
  const t = 'import { describe, test } from "node:test";\n', ok = 'test("fine", () => {});\n';
  const runs: [string, string, string[]][] = [
    ["fine with spaces & $HOME.test.ts", ok, []],
    ["a skip.test.ts", `${ok}test("left out", { skip: "why" }, () => {});`, ['skipped "left out"']],
    ["b all skipped.test.ts", 'test("left out", t => t.skip());', ['skipped "left out"', "passed nothing"]],
    ["c group skipped.test.ts", `${ok}describe.skip("a group", () => { test("hidden", () => { throw new Error("never seen"); }); });`, ['skipped a whole suite, "a group"']],
    ["d todo.test.ts", `${ok}test("later", { todo: true }, () => { throw new Error("not yet"); });`, ["has unfinished tests (TODO): later"]],
    ["e hangs.test.ts", `${ok}test("never ends", () => new Promise(() => {}));`, ["failed"]],
    ["f fails.test.ts", `${ok}test("bad", () => { throw new Error("bad"); });`, ["failed"]],
    ["g nested skip.test.ts", 'test("outer", async t => { await t.test("inner", { skip: true }, () => {}); });', ['skipped "inner", inside another test']],
    ["h quits.test.ts", `${ok}test("quits", () => { process.exit(0); }); test("after", () => {});`, ["never ran"]],
    ["i holds no test.test.ts", "export {};", ["never ran"]],
  ];
  for (const [f, text] of runs) put(dir, f, f.startsWith("i ") ? text : t + text);
  const go = (names: string[]) => {
    const out = join(dir, "out.jsonl"); rmSync(out, { force: true });
    // Without the variable by which a test runner knows it is inside another.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    spawnSync(resolve("node_modules/.bin/tsx"), ["--test", "--test-concurrency=1", "--test-reporter=tap", "--test-reporter-destination=stdout", `--test-reporter=${resolve("scripts/e2e-reporter.ts")}`, `--test-reporter-destination=${out}`, ...names], { cwd: dir, env });
    const r = read("the part", readFileSync(out, "utf8"));
    return { r, said: [...r.wrong, ...problems(names, [], [names], [r.ran], [])] };
  };
  const { r, said } = go(runs.map(([f]) => f));
  assert.deepEqual(said.filter(s => !s.startsWith("the part")).sort(), runs.flatMap(([f, , l]) => l.map(s => `${f} ${s}`)).sort());
  assert.ok(r.wrong.includes("the part's run failed"));
  assert.deepEqual(go(["fine with spaces & $HOME.test.ts"]).said, []);
  // The two allowed names, as real skips: at the top they pass; as a suite, or inside another test, they don't.
  const shots = "test/e2e/screenshots.test.ts", [one, two] = MAY_SKIP[shots], skip = (n: string) => `test("${n}", { skip: "why" }, () => {});\n`;
  for (const [text, said] of [[skip(one) + skip(two), []], [skip(one) + skip(two) + skip(one), [`${shots} skipped "${one}"`, `${shots} passed nothing`]],
    [`${ok}describe.skip("${one}", () => { ${ok} });`, [`${shots} skipped a whole suite, "${one}"`]],
    [`${ok}describe("shots", () => { ${skip(two)} });`, [`${shots} skipped "${two}", inside another test`]]] as [string, string[]][]) {
    put(dir, shots, t + text);
    assert.deepEqual(go([shots]).said, said, text);
  }
  // Node itself calls these two a pass, with nothing red anywhere.
  for (const f of ["h quits.test.ts", "i holds no test.test.ts"]) assert.deepEqual(go([f]).said, ["the part's files don't add up to its whole run (tests, passed)", `${f} never ran`]);
}));

// ---------------------------------------------------------------- the commands
test("the commands CI runs, in a copy of this repository's test folders", () => inTemp(dir => {
  const script = resolve("scripts/e2e-shards.ts"), node = resolve("node_modules/tsx/dist/loader.mjs");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.com", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const results = join(dir, "results"); mkdirSync(results);
  cpSync("test", join(dir, "test"), { recursive: true }); cpSync("package.json", join(dir, "package.json"));
  git("init", "-q", "-b", "main"); git("add", "test", "package.json"); git("commit", "-q", "-m", "base"); const base = git("rev-parse", "HEAD");
  let before = base;
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--import", node, script, ...a], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GITHUB_EVENT_NAME: "push", PUSH_BEFORE: before } });
  const given = () => [1, 2, 3, 4].map(n => cli("files", `${n}/4`).stdout.split("\0").slice(0, -1));
  const save = (l: string[][]) => { l.forEach((f, n) => writeFileSync(join(results, `shard-${n + 1}.jsonl`), written(f.map(x => ran(x))))); writeFileSync(join(results, "drill.jsonl"), written(drillOnDisk.map(x => ran(x)))); };
  const verify = () => { const r = cli("verify", "4", results); return { status: r.status, out: r.stdout + r.stderr }; };

  put(dir, "test/e2e/new folder/a new one's.test.ts");
  const four = given();
  assert.deepEqual(four.flat().sort(), [...onDisk, "test/e2e/new folder/a new one's.test.ts"].sort());
  save(four);
  let v = verify();
  assert.equal(v.status, 0, v.out);
  assert.match(v.out, new RegExp(`All ${onDisk.length + 1} files in test/e2e ran exactly once`));

  save(four.map((l, n) => n === 2 ? l.slice(1) : l)); v = verify();
  assert.equal(v.status, 1); assert.ok(v.out.includes(`${four[2][0]} never ran`));
  for (const f of ["shard-5.jsonl", "shard-1 (2).jsonl", "old.jsonl"]) {
    save(four); writeFileSync(join(results, f), written([ran(four[0][0])])); v = verify(); rmSync(join(results, f));
    assert.equal(v.status, 1, f); assert.ok(v.out.includes(`${f} is among the results, but no shard writes it`), v.out);
  }
  save(four); before = ""; v = verify(); before = base;
  assert.equal(v.status, 1, "a base that can't be read"); assert.ok(v.out.includes("the base can't be read"));
  rmSync(join(results, "drill.jsonl")); v = verify();
  assert.equal(v.status, 1); assert.ok(v.out.includes("the drill left no results"));

  // Four ordinary tests in places no runner looks. Each would fail; npm test passes without them, and only this check says so.
  const strays = ["test/forgotten.test.ts", "test/integration/new.test.ts", "test/ui/deep/new.test.ts", "test/unit/sub/new.test.ts"];
  save(four);
  for (const l of [...strays.map(f => [f]), strays]) {
    for (const f of l) put(dir, f, 'throw new Error("never seen");');
    git("add", "test"); v = verify(); git("rm", "-q", "-f", ...l);
    assert.equal(v.status, 1); assert.deepEqual(v.out.split("\n").filter(x => x.startsWith("- ")), l.map(f => `- ${stray(f)}`));
  }
  // A link a runner is given is refused all the same, once, and so is one in test/e2e.
  for (const f of ["test/unit/link.test.ts", "test/ui/link.test.ts", "test/e2e/link.test.ts"]) {
    symlinkSync("../unit/text.test.ts", join(dir, f)); git("add", f); v = verify(); git("rm", "-q", "-f", f);
    assert.equal(v.status, 1); assert.deepEqual(v.out.split("\n").filter(x => x.startsWith("- ")), [`- ${f} is a link or something else that isn't a file`], f);
  }
  // A unit test the base has, gone.
  git("rm", "-q", "test/unit/text.test.ts"); v = verify(); git("reset", "-q", "--hard", base); put(dir, "test/e2e/new folder/a new one's.test.ts");
  assert.equal(v.status, 1); assert.deepEqual(v.out.split("\n").filter(x => x.startsWith("- ")), ["- test/unit/text.test.ts is on the base branch and gone here: if that is meant, name it in REMOVED"]);

  // An ordinary test deleted, or renamed to another test: everything that is left runs and passes, and it still goes red.
  const gone = "test/e2e/item-13.test.ts", said = `${gone} is on the base branch and gone here`;
  renameSync(join(dir, gone), join(dir, "test/e2e/item-14.test.ts")); save(given()); v = verify();
  assert.equal(v.status, 1); assert.ok(v.out.includes(said));
  rmSync(join(dir, "test/e2e/item-14.test.ts")); save(given()); v = verify();
  assert.equal(v.status, 1); assert.ok(v.out.includes(said)); assert.ok(!v.out.includes("never ran"));
  // Its suffix lost: no shard starts, and the check says why.
  put(dir, "test/e2e/item-13.ts");
  assert.notEqual(cli("files", "1/4").status, 0);
  assert.ok(verify().out.includes("test/e2e/item-13.ts would never run"));

  rmSync(join(dir, "test/e2e/item-13.ts")); put(dir, "test/e2e /lost.test.ts"); save(four);
  assert.notEqual(cli("files", "1/4").status, 0);
  assert.ok(verify().out.includes("test/e2e  is not test/e2e: nothing in it would run"));

  for (const shard of ["0/4", "5/4", "2", "", "2/4x"]) assert.notEqual(cli("files", shard).status, 0, shard);
}));

test("GitHub's workflow asks for the shards the split is made for, under the name main requires, and fetches the base", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8"), last = ci.slice(ci.indexOf("  e2e:\n"), ci.indexOf("  recall:\n"));
  assert.match(ci, /shard: \[1, 2, 3, 4\]/);
  assert.equal(ci.split("      - run: npm test\n").length, 2, "given() reads what this command runs");
  assert.equal(ci.split("name: end-to-end tests (local Supabase)\n").length, 2);
  assert.match(last, /needs: e2e-shard\n    if: always\(\)\n/);
  assert.match(last, /test "\$SHARDS" = success/);
  assert.match(last, /fetch-depth: 2\n/);
  assert.match(last, /PR_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n\s+PUSH_BEFORE: \$\{\{ github\.event\.before \}\}\n\s+run: node scripts\/e2e-shards\.ts verify 4 /);
});
