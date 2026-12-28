// Fills memory_cues.embedding_large (OpenAI text-embedding-3-large, 3,072
// numbers) for every semantic cue that has none, of the accounts that agreed
// to OpenAI (src/openai-consent.ts) and no others. Run by hand, after the
// 20270109000000_recall_large migration, from a machine that may read the key:
//
//   npm run reembed:large                      # plan: counts and estimated cost, no API call
//   npm run reembed:large -- --run             # embed what is missing (active memories only), cap $1.00
//   npm run reembed:large -- --run --max-usd 0.25
//   npm run reembed:large -- --run --owner <account id>   # one account only
//
// Its requests also count against the service's daily ceiling (OPENAI_DAILY_USD,
// $5 unless set, as on the server), which live recall is held to as well.
//
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, and for --run
// RECALL_OPENAI_FROM, the same UTC time the server announces in its notice
// (--run refuses before it, so no text goes to OpenAI ahead of the notice
// date), and OPENAI_API_KEY, which should come straight from Secret Manager into the
// environment of this one command (docs/DEPLOY.md shows how). The key is
// never printed. Prints counts, tokens and cost only. Its calls are counted
// with the admin counters (admin_embedding_daily, lane "backfill"), like the
// server's. Safe to run again: only cues
// still missing a vector are embedded, and live recall keeps working
// throughout (a cue without a larger vector is matched once it has one).

import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { OpenAILargeEmbedder } from "../src/embeddings.js";
import { AdminCounters } from "../src/admin-counters.js";
import { planReembed, runReembed } from "../src/reembed.js";
import { noticeTime, spendLimits } from "../src/config.js";
import { reserveSpend } from "../src/openai-spend.js";

const { values } = parseArgs({ options: { run: { type: "boolean" }, "max-usd": { type: "string" }, owner: { type: "string" } } });

function env(name: string): string {
  const v = (process.env[name] ?? "").trim();
  if (!v) { console.error(`${name} is not set`); process.exit(2); }
  return v;
}

async function main() {
  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const maxUsd = values["max-usd"] === undefined ? 1 : Number(values["max-usd"]);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > 20) { console.error("--max-usd must be a number above 0 and at most 20"); process.exit(2); }
  const daily = spendLimits();
  const owner = values.owner;
  if (owner !== undefined && !/^[0-9a-f-]{36}$/i.test(owner)) { console.error("--owner must be an account id"); process.exit(2); }
  if (values.run) {
    // Checked before anything is read or sent: the same strict reading as the server.
    let from: number;
    try { from = noticeTime(env("RECALL_OPENAI_FROM")); }
    catch (err) { console.error((err as Error).message); process.exit(2); }
    if (from > Date.now()) { console.error(`the notice date (${new Date(from).toISOString()}) has not come yet; nothing was sent`); process.exit(1); }
  }
  const plan = await planReembed(db, owner);
  console.log(`accounts that agreed to OpenAI: ${plan.accounts}${owner ? " (of the one asked for)" : ""}; no other account is looked at`);
  console.log(`semantic cues: ${plan.semanticCues}; active memories' cues without a larger vector: ${plan.missing} (${plan.missingChars} characters)`);
  console.log(`estimated: ${plan.tokensTypical} tokens typical / ${plan.tokensHigh} at most, $${plan.usdTypical.toFixed(4)} / $${plan.usdHigh.toFixed(4)} (cap $${maxUsd.toFixed(2)}, never passed)`);
  if (!values.run) { console.log("plan only; add --run to embed"); return; }
  if (!plan.missing) { console.log("nothing to embed"); return; }
  if (plan.usdHigh > maxUsd) console.log("the most it could cost is over the cap: it will stop at the cap; run again with a higher --max-usd for the rest");
  const counters = new AdminCounters(db);
  let tokens = 0;
  const embedder = new OpenAILargeEmbedder(env("OPENAI_API_KEY"), (lane, u) => {
    tokens += u.inputTokens;
    counters.recordEmbeddingUsage(lane, u);
  });
  const tokensSoFar = () => tokens;
  try {
    // Counted against the service's daily ceiling too, so a bulk run and live
    // recall together stay under it. No account's own share is touched.
    const r = await runReembed(db, embedder, { maxUsd, tokensSoFar, owner, today: async t => (await reserveSpend(db, null, t, daily)) === "ok" });
    console.log(`embedded ${r.embedded}, saved ${r.saved}${r.deferred ? `, ${r.deferred} left for the next run (changed before a retry)` : ""}${r.withheld ? `, ${r.withheld} not sent (the account no longer agrees, or that couldn't be checked)` : ""}`);
    console.log(`API requests: ${r.calls}${r.failedCalls ? ` (${r.failedCalls} failed)` : ""}; tokens confirmed by OpenAI: ${r.tokens}, $${r.usd.toFixed(4)}`);
    console.log(`held against the cap: ${r.reservedTokens} tokens at most, $${r.reservedUsd.toFixed(4)}${r.stoppedAtCap ? "; STOPPED at the cap, run again with a higher --max-usd" : ""}${r.stoppedForToday ? `; STOPPED: the service's daily ceiling of $${daily.serviceUsd.toFixed(2)} has no room left today, or could not be read. Run it again after 00:00 UTC` : ""}`);
    const after = await planReembed(db, owner);
    console.log(`still without a larger vector: ${after.missing}`);
  } finally {
    if (!(await counters.flush())) console.log("the usage counts could not be saved; the numbers above are what was used");
  }
}

main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });
