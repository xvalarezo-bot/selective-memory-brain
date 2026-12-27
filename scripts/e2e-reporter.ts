// A second reporter for the end-to-end run, beside the normal output: one JSON
// line for each test file that really ran, and a last one for the whole run.
// scripts/e2e-shards.ts reads them to prove that every file ran once, whole.
import { relative } from "node:path";

const counts = ({ tests, passed, failed, cancelled, skipped, todo }: Record<string, number>) => ({ tests, passed, failed, cancelled, skipped, todo });

export default async function* (events: AsyncIterable<{ type: string; data: any }>) {
  let since = performance.now(), finished = 0, skips: { name: string; nesting: number; suite: boolean }[] = [], todos: string[] = [];
  for await (const { type, data } of events) {
    if (type === "test:pass" || type === "test:fail") {
      const suite = data.details?.type === "suite";
      if (!suite) finished++;
      // Where it stood is kept too: only a test at the top may be skipped, and a skipped suite counts no test at all.
      if (data.skip !== undefined && data.skip !== false) skips.push({ name: data.name, nesting: data.nesting, suite });
      else if (data.todo !== undefined && data.todo !== false) todos.push(data.name);
    }
    if (type !== "test:summary") continue;
    // One summary comes per file, and a last one, without a file, for the run.
    if (!data.file) { yield JSON.stringify({ end: true, ok: data.success, ...counts(data.counts) }) + "\n"; continue; }
    const now = performance.now();
    yield JSON.stringify({ file: relative(process.cwd(), data.file).replaceAll("\\", "/"), ok: data.success, seconds: Math.round((now - since) / 100) / 10, ...counts(data.counts), finished, skips, todos }) + "\n";
    since = now; finished = 0; skips = []; todos = [];
  }
}
