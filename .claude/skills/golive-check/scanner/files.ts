// Reading the repository: which files, and searching them with line numbers.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".cache", "test-results", "playwright-report", ".shots", "golive-report"]);
const TEXT = /\.(ts|tsx|js|mjs|cjs|jsx|json|md|html|css|sql|toml|ya?ml|txt|sh|env|example)$|(^|\/)(Dockerfile|\.env[^/]*)$/i;

export class Repo {
  readonly files: string[];
  private cache = new Map<string, string>();

  constructor(readonly root: string) {
    this.files = listFiles(root);
  }

  has(rel: string): boolean { return existsSync(path.join(this.root, rel)); }

  read(rel: string): string {
    let t = this.cache.get(rel);
    if (t === undefined) {
      try { t = readFileSync(path.join(this.root, rel), "utf8"); } catch { t = ""; }
      this.cache.set(rel, t);
    }
    return t;
  }

  text(filter: (rel: string) => boolean = () => true): string[] {
    return this.files.filter(f => TEXT.test(f) && filter(f));
  }

  /** Every line matching re, as "file:line: text" (text cut to 160 characters). */
  grep(re: RegExp, filter: (rel: string) => boolean = () => true): Hit[] {
    const out: Hit[] = [];
    for (const f of this.text(filter)) {
      const lines = this.read(f).split("\n");
      lines.forEach((line, i) => {
        if (re.test(line)) out.push({ file: f, line: i + 1, text: line.trim().slice(0, 160) });
        re.lastIndex = 0;
      });
    }
    return out;
  }
}

export interface Hit { file: string; line: number; text: string }
export const where = (h: Hit) => `${h.file}:${h.line}: ${h.text}`;

/** Tracked files when the folder is a git checkout; otherwise every file but build output. */
function listFiles(root: string): string[] {
  if (existsSync(path.join(root, ".git"))) {
    try {
      const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      return out.split("\0").filter(f => f && existsSync(path.join(root, f)));
    } catch { /* fall through to a walk */ }
  }
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

/** Files the scanner's own folder holds (fixtures and lists of tracker names) are not the app. */
export const notScanner = (f: string) => !f.startsWith(".claude/skills/golive-check/") && !f.startsWith("test/unit/golive") && !f.startsWith("test/e2e/golive");
export const webSource = (f: string) => notScanner(f) && (/^web\//.test(f) || /(^|\/)index\.html$/.test(f) || /\.css$/.test(f));
export const appSource = (f: string) => notScanner(f) && /^(src|web)\//.test(f);
export const docsFile = (f: string) => notScanner(f) && /\.md$/i.test(f) && !/^\.claude\//.test(f) && !/node_modules/.test(f);
