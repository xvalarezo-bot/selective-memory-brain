// public.rls_auto_enable() is Supabase's helper behind the ensure_rls event
// trigger (it turns row level security on for new tables). Migration
// 20261219000000_lock_rls_auto_enable takes EXECUTE on it away from public,
// anon and authenticated. A fresh local Supabase does not have the function,
// so this test installs Supabase's documented version, runs the migration
// file again, checks who can and cannot run it, and removes what it added.
//
// It talks to the local database container with `docker exec … psql`, so it
// never reaches anything but the local stack. In CI a missing container fails
// the test; on a machine without one it is skipped and says so.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { admin, signUp, type User } from "./harness.js";

const CONTAINER = "supabase_db_selective-memory-brain";
const MIGRATION = join(process.cwd(), "supabase/migrations/20261219000000_lock_rls_auto_enable.sql");

const running = (() => {
  try { return execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER], { encoding: "utf8" }).trim() === "true"; }
  catch { return false; }
})();
if (!running && process.env.CI) throw new Error(`the local database container ${CONTAINER} is not running`);
const skip = running ? false : `the local database container ${CONTAINER} is not running here`;

/** Runs SQL in the local database as postgres, the role migrations run as, and returns psql's unaligned output. */
const sql = (text: string) => execFileSync("docker", ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-Atq"],
  { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

const can = (role: string) => sql(`select has_function_privilege('${role}', 'public.rls_auto_enable()', 'execute')`) === "t";
const installed = () => sql(`select to_regprocedure('public.rls_auto_enable()') is not null`) === "t";

// Supabase's documented rls_auto_enable() and ensure_rls event trigger, as a project gets them.
const SUPABASE_HELPER = `
create function public.rls_auto_enable() returns event_trigger
language plpgsql security definer set search_path = pg_catalog as $$
declare cmd record;
begin
  for cmd in select * from pg_event_trigger_ddl_commands()
    where command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') and schema_name = 'public'
  loop
    execute format('alter table if exists %s enable row level security', cmd.object_identity);
  end loop;
end $$;
create event trigger ensure_rls on ddl_command_end
  when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  execute function public.rls_auto_enable();
`;

let addedHelper = false;
let user: User;

before(async () => {
  if (skip) return;
  user = await signUp();
}, { timeout: 30_000 });
after(() => {
  if (skip) return;
  sql("drop table if exists public.rls_auto_enable_probe");
  if (addedHelper) sql("drop event trigger if exists ensure_rls; drop function if exists public.rls_auto_enable();");
});

test("without Supabase's helper the migration applies cleanly and changes nothing", { skip }, () => {
  if (installed()) return;   // this database has the real helper; the next test covers it
  sql(readFileSync(MIGRATION, "utf8"));
  assert.equal(installed(), false, "the migration never creates the function");
});

test("with the helper installed, only anon and authenticated lose EXECUTE, and new tables still get RLS", { skip, timeout: 60_000 }, async () => {
  if (!installed()) { sql(SUPABASE_HELPER); addedHelper = true; }
  assert.equal(can("anon"), true, "Supabase's default grants let anon run it, which is the advisor's finding");
  const serviceBefore = can("service_role");

  sql(readFileSync(MIGRATION, "utf8"));
  sql(readFileSync(MIGRATION, "utf8"));   // running it twice is harmless

  assert.equal(can("anon"), false);
  assert.equal(can("authenticated"), false);
  assert.equal(can("public"), false);
  assert.equal(can("service_role"), serviceBefore, "service_role keeps what it had");
  assert.equal(sql(`select count(*) from pg_event_trigger where evtname = 'ensure_rls' and evtenabled <> 'D'`), "1", "the event trigger stays on");

  // Over the REST API the database refuses the call for anon and for a signed-in user.
  const rpc = async (key: string) => {
    for (let i = 0; i < 20; i++) {   // PostgREST reloads its schema cache after DDL
      const res = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/rls_auto_enable`, {
        method: "POST", body: "{}",
        headers: { apikey: process.env.SUPABASE_ANON_KEY!, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      });
      const body = await res.json() as { code?: string };
      if (body.code !== "PGRST202") return { status: res.status, code: body.code };
      await new Promise(r => setTimeout(r, 250));
    }
    throw new Error("PostgREST never saw the function");
  };
  for (const [who, key] of [["anon", process.env.SUPABASE_ANON_KEY!], ["a signed-in user", user.jwt]] as const) {
    const r = await rpc(key);
    assert.equal(r.code, "42501", `${who} gets permission denied (got ${JSON.stringify(r)})`);
    assert.ok(r.status === 401 || r.status === 403, `${who} gets ${r.status}`);
  }

  // The service role still works as before.
  const { error } = await admin().from("brain_settings").select("owner_id").limit(1);
  assert.equal(error, null);

  // A migration can still create tables, and the event trigger still turns RLS on for them.
  sql("create table public.rls_auto_enable_probe (id int)");
  assert.equal(sql(`select relrowsecurity from pg_class where oid = 'public.rls_auto_enable_probe'::regclass`), "t");
});
