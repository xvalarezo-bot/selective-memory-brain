// Says yes to OpenAI for the accounts whose owners were already told about it
// (your family, say), once, before the server that asks everyone goes live:
//
//   npm run openai:carry-over                              # lists the accounts; changes nothing
//   npm run openai:carry-over -- --told <id> --told <id>   # carries over exactly these
//   npm run openai:carry-over -- --clear-others            # removes the vectors OpenAI already made
//                                                          # for every account without a yes
//
// Name only people you told yourself. Everyone else is asked in the web app
// and stays on the built-in model until they agree. An account made after the
// rule was set, or one that already answered, is refused (the database checks).
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Prints account ids and
// shortened emails to this terminal only; keep them out of git and chats.

import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { carryOver, clearWithoutYes, listAccounts } from "../src/openai-carry-over.js";

const { values } = parseArgs({ options: { told: { type: "string", multiple: true }, "clear-others": { type: "boolean" } } });

function env(name: string): string {
  const v = (process.env[name] ?? "").trim();
  if (!v) { console.error(`${name} is not set`); process.exit(2); }
  return v;
}

const SAYS = {
  carried_over: "carried over", already_answered: "left alone: it already gave its own answer or was carried over before",
  too_new: "refused: it was made after the rule was set, so its owner is asked in the web app", no_account: "refused: there is no such account",
};

async function main() {
  const ids = (values.told ?? []).map(x => x.trim().toLowerCase());
  const bad = ids.filter(x => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x));
  if (bad.length) { console.error("--told takes a whole account id from the list; nothing was changed"); process.exit(2); }
  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  let refused = 0;
  for (const id of new Set(ids)) {
    const r = await carryOver(db, id);
    if (r === "too_new" || r === "no_account") refused++;
    console.log(`${id}  ${SAYS[r]}`);
  }
  if (values["clear-others"]) {
    const r = await clearWithoutYes(db, await listAccounts(db));
    console.log(`vectors made by OpenAI removed for ${r.cleared} account(s) without a yes${r.left ? `; ${r.left} not finished, run this again` : ""}`);
    if (r.left) refused++;
  }
  console.log("\naccount                               made        memories  answer about OpenAI     email");
  for (const a of await listAccounts(db))
    console.log(`${a.id}  ${a.made.slice(0, 10)}  ${String(a.memories).padStart(8)}  ${(a.answer + (a.vectors && !a.answer.startsWith("agreed") ? " *" : "")).padEnd(22)}  ${a.email}`);
  console.log("* vectors made by OpenAI are stored but not used (--clear-others removes them)");
  if (!ids.length && !values["clear-others"]) console.log("\nNothing was changed. Add --told <id> for each person you told yourself.");
  if (refused) process.exit(1);
}

main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });
