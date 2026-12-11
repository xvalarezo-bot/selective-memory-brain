import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const docFiles = ["README.md", ...readdirSync("docs").filter((f) => f.endsWith(".md")).map((f) => join("docs", f))];
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { name: string; scripts: Record<string, string> };

test("README clones this repo and changes into its folder", () => {
  const readme = readFileSync("README.md", "utf8");
  assert.match(readme, new RegExp(`git clone https://github\\.com/[\\w.-]+/${pkg.name}\\.git\\n`));
  assert.match(readme, new RegExp(`\\ncd ${pkg.name}\\n`));
});


test("docs link only to files that exist and npm scripts that exist", () => {
  for (const f of docFiles) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:)/.test(target)) continue;
      assert.ok(existsSync(normalize(join(dirname(f), target))), `${f} links to missing ${target}`);
    }
    for (const m of text.matchAll(/npm run ([\w:-]+)/g)) {
      assert.ok(m[1] in pkg.scripts, `${f} mentions missing script ${m[1]}`);
    }
  }
});
