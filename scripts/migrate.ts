// Migration importer, run by hand with the service role. Development only:
// synthetic files until phase 2 makes real ones. It has no MCP tool and no
// web endpoint.
//
//   npm run migrate -- import  --owner <account id> --file <import.json> --manifest <manifest.json> --source-revision <rev>
//   npm run migrate -- status  --owner <account id>
//   npm run migrate -- cleanup --owner <account id> --run <migration id>
//   npm run migrate -- reverse --owner <account id> --baseline <export.json> --current <export.json> --out <reverse.json>
//
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY; EMBED_PROVIDER, which
// must be set to local or openai, the same one the server uses (hash is for
// tests and is refused here); and MAX_MEMORIES_PER_ACCOUNT and
// MAX_LINKS_PER_ACCOUNT, read as the server reads them, so a bad value is
// refused and an unset one means the server's default. Running import again
// with the same three inputs and the same embedder resumes a run that
// stopped; a changed input or embedder is refused until the run is cleaned up.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { createEmbedder } from "../src/embeddings.js";
import { accountCaps } from "../src/config.js";
import { MigrationError, cleanupRun, currentRun, parseImport, runImport } from "../src/migration.js";
import { buildReverseManifest, type MapRow } from "../src/reverse.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    owner: { type: "string" }, file: { type: "string" }, manifest: { type: "string" },
    "source-revision": { type: "string" }, run: { type: "string" },
    baseline: { type: "string" }, current: { type: "string" }, out: { type: "string" },
  },
});

function need(name: keyof typeof values): string {
  const v = values[name];
  if (typeof v !== "string" || !v) throw new MigrationError(`--${name} is required`);
  return v;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new MigrationError(`${name} is not set`);
  return v;
}

/** The embedder, named outright: a typo must not fall back to another one,
 *  since a run's vectors all come from one embedder. */
function embedProvider(): "local" | "openai" {
  const v = (process.env.EMBED_PROVIDER ?? "").trim();
  if (v === "hash") throw new MigrationError("EMBED_PROVIDER=hash is for tests; set local or openai, the one the server uses");
  if (v !== "local" && v !== "openai") throw new MigrationError("EMBED_PROVIDER must be set to local or openai, the one the server uses");
  if (v === "openai" && !process.env.OPENAI_API_KEY) throw new MigrationError("EMBED_PROVIDER=openai needs OPENAI_API_KEY");
  return v;
}

async function main() {
  const command = positionals[0];
  const owner = need("owner");
  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  if (command === "import") {
    const caps = accountCaps();
    const embedder = createEmbedder(embedProvider());
    const parsed = parseImport(readFileSync(need("file")), readFileSync(need("manifest")), need("source-revision"));
    const report = await runImport(db, embedder, owner, parsed, caps);
    console.log(JSON.stringify(report, null, 2));
  } else if (command === "status") {
    console.log(JSON.stringify(await currentRun(db, owner), null, 2));
  } else if (command === "cleanup") {
    console.log(JSON.stringify(await cleanupRun(db, owner, need("run")), null, 2));
  } else if (command === "reverse") {
    const run = await currentRun(db, owner);
    if (!run) throw new MigrationError("this account has no migration run");
    const { data, error } = await db.from("migration_map").select("source_id, memory_id, outcome")
      .eq("owner_id", owner).eq("migration_id", run.id).order("source_id").limit(100000);
    if (error) throw new MigrationError(`read the migration map: ${error.message}`);
    const manifest = buildReverseManifest(
      JSON.parse(readFileSync(need("baseline"), "utf8")), JSON.parse(readFileSync(need("current"), "utf8")), (data ?? []) as MapRow[]);
    writeFileSync(need("out"), JSON.stringify(manifest, null, 2));
    console.log(JSON.stringify({ out: values.out, counts: manifest.counts, batches: manifest.batches.length, sha256: manifest.sha256 }, null, 2));
  } else {
    throw new MigrationError("the command must be import, status, cleanup or reverse");
  }
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
