// What the app keeps in a browser, against the two pages that list it. The names
// come from the code itself, and from the real auth client run on a made-up auth
// server, so a new key fails here until both pages have a row for it, in both
// languages. A write this file can't read fails too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { AUTH_OPTIONS } from "../../web/src/auth-url.js";

const WHERE = { "Local storage": "local", "Almacenamiento local": "local", "Session storage": "session", "Almacenamiento de sesión": "session" } as Record<string, string>;
/** The rows of a page: name -> [where, what for, how long]. */
function listed(file: string): Map<string, string[]> {
  const rows = [...readFileSync(`docs/${file}`, "utf8").matchAll(/^\| `([^`]+)` \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)];
  return new Map(rows.map(([, name, where, why, till]) => [name, [WHERE[where], why, till]]));
}
const PAGES = ["PRIVACY.md", "PRIVACY.es.md", "COOKIES.md", "COOKIES.es.md"];

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.posix.join(dir, e.name);
  return e.isDirectory() ? (["node_modules", "dist"].includes(e.name) ? [] : files(p)) : /\.(tsx?|jsx?|mjs|html)$/.test(e.name) ? [p] : [];
});
const code = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[\s;{}()])\/\/.*$/gm, "$1");

/** Another name for the browser's storage, where a file uses one. */
const ALIASES: Record<string, string> = { "web/src/invite.ts store()": "local" };
/** Writes whose key comes from the auth client: the test below runs it. The second keeps everything in memory. */
const AUTH_CLIENT = ["web/src/late-signin.ts kept!.setItem(k", "web/src/late-signin.ts setItem: (k", "web/src/api.ts setItem: (k"];

/** Every key a file writes, as [name, where]; what can't be read is in `unread`. */
function written(f: string, text = code(f)) {
  const keys: [string, string][] = [], unread: string[] = [], auth: string[] = [];
  const named = (arg: string): string | null => {
    const literal = /^["'`]([^"'`$]+)["'`]$/.exec(arg);
    if (literal) return literal[1];
    const constant = /^\w+$/.test(arg) ? new RegExp(`\\bconst ${arg} = ["']([^"']+)["'];`).exec(text) : null;
    if (constant) return constant[1];
    const call = /^(\w+)\((\w+)\)$/.exec(arg);   // key(account), for const key = (account) => `name-${account}`
    const made = call && new RegExp(`\\bconst ${call[1]} = \\(\\w+: string\\) => \`([^\`$]+)\\$\\{(\\w+)\\}\`;`).exec(text);
    return made ? `${made[1]}<${made[2]} id>` : null;
  };
  for (const m of text.matchAll(/([\w.]+(?:\(\))?[?!]?\.)?setItem(\(|: \()((?:\w+\(\w+\)|[^,()])+)/g)) {
    const at = `${f} ${m[0]}`, on = (m[1] ?? "").replace(/^window\./, "").replace(/[?!]?\.$/, "");
    if (AUTH_CLIENT.includes(at)) { auth.push(at); continue; }
    const where = on === "localStorage" ? "local" : on === "sessionStorage" ? "session" : ALIASES[`${f} ${on}`], name = named(m[3].trim());
    if (where && name) keys.push([name, where]); else unread.push(at);
  }
  if ([...text.replace(/Pick<Storage,[^>]*>/g, "").matchAll(/\bsetItem\b/g)].length !== keys.length + unread.length + auth.length) unread.push(`${f}: a setItem written another way`);
  // Everything else a page can keep something in, and storage written without setItem.
  for (const m of text.matchAll(/\b(?:indexedDB|cookieStore|caches|document\.cookie|navigator\.storage|serviceWorker)\b|\b(?:local|session)Storage(?:\[|\.(?!getItem\b|setItem\b|removeItem\b)\w+)/g)) unread.push(`${f} ${m[0]}`);
  return { keys, unread, auth };
}

const PROJECT = "sb-abcdefghijklmnopqrst-auth-token";
/** The real auth client, set up as the app does it, on a storage that remembers and an auth server that says yes. */
function authClient() {
  const kept = new Map<string, string>(), ever = new Set<string>();
  const user = { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", email: "ana@example.com", app_metadata: {}, user_metadata: {}, created_at: "2026-12-01T00:00:00Z" };
  const jwt = [{ alg: "HS256", typ: "JWT" }, { sub: user.id, exp: 4102444800 }].map(o => Buffer.from(JSON.stringify(o)).toString("base64url")).join(".") + ".c2ln";
  const client = createClient(`https://${PROJECT.split("-")[1]}.supabase.co`, "made-up", {
    auth: { ...AUTH_OPTIONS, autoRefreshToken: false, storage: { getItem: k => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); ever.add(k); }, removeItem: k => { kept.delete(k); } } },
    global: { fetch: async input => {
      const url = String(input);
      const body = /\/(token|verify)/.test(url) ? { access_token: jwt, refresh_token: "made-up", token_type: "bearer", expires_in: 3600, expires_at: 4102444800, user } : /\/signup/.test(url) ? user : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    } },
  });
  /** As the pages name them. */
  const name = (k: string) => k.replace(PROJECT, "sb-<project>-auth-token").replace(/-flow-[\w]{8,64}-/, "-flow-<id>-");
  return { auth: client.auth, kept, now: () => [...kept.keys()].map(name).sort(), ever: () => [...new Set([...ever].map(name))].sort() };
}
const SESSION = "sb-<project>-auth-token", LAST = `${SESSION}-code-verifier`, ONE = `${SESSION}-flow-<id>-code-verifier`, LIST = `${SESSION}-flows-code-verifier`;

test("the four lists name every key the app writes and no other, with where it is kept", async () => {
  const found = files("web").map(f => written(f));
  assert.deepEqual(found.flatMap(f => f.unread), [], "a write this test can't name: give it a plain name, then a row on both pages");
  assert.deepEqual(found.flatMap(f => f.auth).sort(), [...AUTH_CLIENT].sort());
  const c = authClient();
  await c.auth.signUp({ email: "ana@example.com", password: "made-up-password" });
  await c.auth.verifyOtp({ token_hash: "a".repeat(32), type: "email" });
  const want = new Map([...found.flatMap(f => f.keys), ...c.ever().map(k => [k, "local"] as [string, string])]);
  assert.ok(want.size > 15, `${want.size} keys found`);
  for (const page of PAGES) assert.deepEqual(Object.fromEntries([...listed(page)].map(([k, r]) => [k, r[0]]).sort()), Object.fromEntries([...want].sort()), page);
});

test("the server sets no cookie, as the pages say", () => {
  for (const f of files("src")) assert.doesNotMatch(code(f), /set-cookie|\.cookie\(|cookie-session|cookie-parser/i, f);
});

test("the one-time codes stay as long as the pages say", async () => {
  const c = authClient(), email = "ana@example.com";
  await c.auth.resetPasswordForEmail(email);
  assert.deepEqual(c.now(), [LAST, ONE, LIST].sort());
  // A password or confirmation link doesn't use the code, so it is still there afterwards.
  await c.auth.verifyOtp({ token_hash: "a".repeat(32), type: "recovery" });
  assert.deepEqual(c.now(), [SESSION, LAST, ONE, LIST].sort());
  await c.auth.signOut({ scope: "local" });
  assert.deepEqual(c.now(), [], "signing out takes them all");
  // A sign-in link uses its own.
  await c.auth.signInWithOtp({ email });
  const flow = [...c.kept.keys()].map(k => /-flow-(\w+)-/.exec(k)?.[1]).find(Boolean)!;
  assert.equal((await c.auth.exchangeCodeForSession("made-up-code", { flowId: flow } as never)).error, null);
  assert.deepEqual(c.now(), [SESSION]);
  await c.auth.signOut({ scope: "local" });
  // Five wait at most: the sixth takes the place of the first.
  const slots = () => [...c.kept.keys()].filter(k => /-flow-\w+-/.test(k));
  await c.auth.signInWithOtp({ email }); const [first] = slots();
  for (let i = 0; i < 4; i++) await c.auth.signInWithOtp({ email });
  assert.ok(slots().length === 5 && slots().includes(first));
  await c.auth.signInWithOtp({ email });
  assert.ok(slots().length === 5 && !slots().includes(first));
  for (const [page, five, stays] of [["PRIVACY.md", /five newer/, /it stays after/], ["PRIVACY.es.md", /cinco correos más nuevos/, /se queda después/]] as const) {
    assert.match(listed(page).get(ONE)![2], five); assert.match(listed(page).get(LAST)![2], stays);
  }
});

test("the reader of the code sees a new key, and one it can't name", () => {
  const f = "web/src/new.ts";
  assert.deepEqual(written(f, 'const K = "seen"; localStorage.setItem(K, "1"); window.sessionStorage.setItem("tab", x);').keys, [["seen", "local"], ["tab", "session"]]);
  assert.deepEqual(written(f, 'const key = (account: string) => `done-${account}`; localStorage.setItem(key(account), "1");').keys, [["done-<account id>", "local"]]);
  for (const text of ["localStorage.setItem(name, v);", "localStorage.setItem(`a-${b}`, v);", "box.setItem('a', v);", "localStorage.a = 1;", "sessionStorage['a'] = 1;", "document.cookie = 'a=1';", "indexedDB.open('a');", "const { setItem } = localStorage;", "localStorage['setItem']('a', v);", "caches.open('a');"])
    assert.notDeepEqual(written(f, text).unread, [], text);
});
