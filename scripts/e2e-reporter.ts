// A second reporter for the end-to-end run, beside the normal output: one JSON
// line for each test file that really ran, with its counts and how long it
// took. scripts/e2e-shards.ts reads these to prove that every file ran once.
import { relative } from "node:path";

export default async function* (events: AsyncIterable<{ type: string; data: any }>) {
  let since = Date.now();
  for await (const { type, data } of events) {
    // One summary comes per file, and one without a file for the whole run.
    if (type !== "test:summary" || !data.file) continue;
    const now = Date.now(), { tests, passed, failed, cancelled, skipped, todo } = data.counts;
    yield JSON.stringify({ file: relative(process.cwd(), data.file).replaceAll("\\", "/"), ok: data.success, seconds: Math.round((now - since) / 100) / 10, tests, passed, failed, cancelled, skipped, todo }) + "\n";
    since = now;
  }
}
