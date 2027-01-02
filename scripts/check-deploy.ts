// Checks a running server from the outside, the way a browser and an AI app
// will see it. Run it after every deploy:
//
//   npm run check:deploy -- https://brain.example.com
//
// It only reads public pages; it needs no keys and changes nothing.

const base = (process.argv[2] ?? process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("usage: npm run check:deploy -- https://your-server");
  process.exit(2);
}
const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base);
let failures = 0;
const ok = (name: string, pass: boolean, detail = "") => {
  console.log(`${pass ? "ok  " : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures++;
};
async function get(path: string, init?: RequestInit) {
  try { return await fetch(`${base}${path}`, { redirect: "manual", ...init }); }
  catch (err) { return { ok: false, status: 0, headers: new Headers(), json: async () => ({}), text: async () => String(err) } as unknown as Response; }
}

async function main() {
  ok("address uses https", base.startsWith("https://") || local, local ? "local address, skipped" : base);

  const health = await get("/health");
  const h: any = health.status === 200 ? await health.json() : {};
  ok("health check answers", h.ok === true, `status ${health.status}`);
  ok("meaning-based recall uses a real model", typeof h.embeddings === "string" && h.embeddings !== "hash", h.embeddings ?? "unknown");
  ok("recall setting and answers about OpenAI readable (migrations 20270111000000, 20270120000000)", h.recall_ready === true);
  ok("legal acceptances readable (migration 20270121000000)", h.legal_ready === true);
  // "billing" is missing from a server older than the plan.
  ok("the paid plan is off, or its tables are readable (migration 20270202000000)", h.billing !== "on" || h.billing_ready === true, h.billing ?? "unknown");
  ok("configured recall space", h.recall_embeddings !== "hash-large", h.recall_embeddings ?? "off");

  const home = await get("/");
  const csp = home.headers.get("content-security-policy") ?? "";
  ok("web app is served", home.status === 200, `status ${home.status}`);
  ok("strict Content-Security-Policy", /script-src 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp));
  ok("page cannot be framed", home.headers.get("x-frame-options") === "DENY");
  if (!local) ok("browsers are told to keep using https", !!home.headers.get("strict-transport-security"));

  const cfgJs = await (await get("/config.js")).text();
  ok("browser settings hold no secret key", !/service_role|sb_secret_/.test(cfgJs) && !cfgJs.includes(process.env.SUPABASE_SERVICE_ROLE_KEY ?? "\u0000"));
  const m = /"publicUrl":"([^"]+)"/.exec(cfgJs);
  ok("server knows its own address", m?.[1] === base, `PUBLIC_URL is ${m?.[1] ?? "missing"}`);

  const prm: any = await (await get("/.well-known/oauth-protected-resource")).json().catch(() => ({}));
  ok("AI apps can find how to sign in", prm.resource === `${base}/mcp`, `resource ${prm.resource ?? "missing"}`);
  const asm: any = await (await get("/.well-known/oauth-authorization-server")).json().catch(() => ({}));
  ok("sign-in server describes itself", asm.issuer === base && asm.code_challenge_methods_supported?.includes("S256"),
    `issuer ${asm.issuer ?? "missing"}`);

  ok("sign-in documents name the guide, privacy policy and terms",
    prm.resource_documentation === `${base}/docs` && prm.resource_policy_uri === `${base}/legal/privacy` && prm.resource_tos_uri === `${base}/legal/terms`
    && asm.service_documentation === `${base}/docs` && asm.op_policy_uri === `${base}/legal/privacy` && asm.op_tos_uri === `${base}/legal/terms`);
  const icon = await get("/icon-512.png");
  ok("512 icon is served", icon.status === 200 && (icon.headers.get("content-type") ?? "").startsWith("image/png"), `status ${icon.status}`);

  const mcp = await get("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  ok("memory endpoint refuses strangers", mcp.status === 401, `status ${mcp.status}`);
  ok("and points them to sign in", (mcp.headers.get("www-authenticate") ?? "").includes(`${base}/.well-known/oauth-protected-resource`));

  for (const p of ["privacy", "terms", "cookies", "refunds", "support", "copyright", "accessibility"]) {
    const [en, es] = [await get(`/legal/${p}?lang=en`), await get(`/legal/${p}?lang=es`)];
    ok(`legal page ${p}, English and Spanish`, en.status === 200 && es.status === 200, `status ${en.status}, ${es.status}`);
  }
  const [guide, guia] = [await get("/docs?lang=en"), await get("/docs?lang=es")];
  ok("guide and tools, English and Spanish", guide.status === 200 && guia.status === 200 && (await guide.text()).includes("brain_sweep"), `status ${guide.status}, ${guia.status}`);
  const map = await get("/sitemap.xml");
  ok("sitemap lists this address", map.status === 200 && (await map.text()).includes(`<loc>${base}/</loc>`), `status ${map.status}`);
  const deep = await get("/memories");
  ok("deep links load the app", deep.status === 200, `status ${deep.status}`);

  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}
main();
