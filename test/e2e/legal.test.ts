// The public legal pages, security.txt, the security headers, and the record
// of each accept of the beta disclaimer. Synthetic accounts only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { signUp, startServer, web, type Harness, type User } from "./harness.js";
import { DISCLAIMER_VERSION } from "../../src/disclaimer.js";

let h: Harness; let u: User;
before(async () => { h = await startServer(); u = await signUp({ disclaimer: "none" }); });
after(async () => { await h.stop(); });

test("the privacy policy, terms and accessibility statement are public pages, in English and Spanish", async () => {
  const pages: [string, string, RegExp][] = [
    ["privacy", "en", /<h1[^>]*>Privacy Policy<\/h1>/], ["privacy", "es", /<h1[^>]*>Política de privacidad<\/h1>/i],
    ["terms", "en", /<h1[^>]*>Terms<\/h1>/], ["terms", "es", /<h1[^>]*>Términos<\/h1>/],
    ["accessibility", "en", /<h1[^>]*>Accessibility/i], ["accessibility", "es", /<h1[^>]*>(Declaración de )?accesibilidad/i],
    ["cookies", "en", /<h1[^>]*>Cookies and/], ["cookies", "es", /<h1[^>]*>Cookies y/], ["refunds", "en", /<h1[^>]*>Refunds/], ["refunds", "es", /<h1[^>]*>Reembolsos/],
    ["support", "en", /<h1[^>]*>Support/], ["support", "es", /<h1[^>]*>Ayuda/], ["copyright", "en", /<h1[^>]*>Copyright/], ["copyright", "es", /<h1[^>]*>Derechos de autor/],
  ];
  for (const [doc, lang, h1] of pages) {
    const r = await fetch(`${h.base}/legal/${doc}?lang=${lang}`);
    assert.equal(r.status, 200, `${doc} ${lang}`);
    assert.match(r.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(r.headers.get("content-language"), lang);
    const html = await r.text();
    assert.match(html, new RegExp(`<html lang="${lang}"`));
    assert.match(html, h1, `${doc} ${lang} heading`);
    assert.match(html, /xavierv@pantheonai\.app/, `${doc} ${lang} gives the contact`);
    assert.doesNotMatch(html, /<script/i, "no scripts on a legal page");
  }
  const map = await fetch(`${h.base}/sitemap.xml`);
  assert.match(map.headers.get("content-type") ?? "", /xml/);
  assert.match(await map.text(), /\/legal\/refunds\?lang=es<\/loc>/);
  assert.match(await (await fetch(`${h.base}/robots.txt`)).text(), /^Sitemap: http.*\/sitemap\.xml$/m);
  // The browser's language picks the version when the link doesn't.
  const es = await fetch(`${h.base}/legal/privacy`, { headers: { "Accept-Language": "es-MX,es;q=0.9" } });
  assert.equal(es.headers.get("content-language"), "es");
  assert.equal((await fetch(`${h.base}/legal/nope`)).status, 404);
  assert.equal((await fetch(`${h.base}/legal/..%2Fpackage.json`)).status, 404);
});

test("the privacy policy covers what the go-live rules ask for", async () => {
  const en = await (await fetch(`${h.base}/legal/privacy?lang=en`)).text();
  for (const re of [/never sell/i, /share/i, /train/i, /18 years old/, /Supabase\): 7 days/, /Resend/, /pending-legal-accept/, /pending-disclaimer-accept/, /password-recovery/, /sb-&lt;project&gt;-auth-token|sb-<project>-auth-token/])
    assert.match(en, re, `privacy policy mentions ${re}`);
  const es = await (await fetch(`${h.base}/legal/privacy?lang=es`)).text();
  for (const re of [/nunca vendemos/i, /Supabase\): 7 días/, /Resend/])
    assert.match(es, re, `política de privacidad menciona ${re}`);
  // Honest about backups (docs/BACKUP.md): one every night, each kept 35 days, said in both places that speak of them.
  for (const [html, says, never] of [[en, /back(?:ed)? up[^.]{0,30}every\s+night[^.]{0,40}35\s+days/gi, /no automatic backups|backups[^.]{0,12}none/i],
    [es, /copia[^.]{0,50}cada\s+noche[^.]{0,40}35\s+días/gi, /no (?:hace|tiene)\s+copias de seguridad autom|copias de seguridad[^.]{0,12}ninguna/i]] as const) {
    assert.equal(html.match(says)?.length, 2);
    assert.doesNotMatch(html, never);
  }
  for (const [doc, lang] of [["terms", "en"], ["terms", "es"]]) {
    const html = await (await fetch(`${h.base}/legal/${doc}?lang=${lang}`)).text();
    assert.doesNotMatch(html, /backups? within|backups? (are|is) kept for|copias de seguridad[^.]{0,80}30 días|copias de seguridad se (conservan|borran)/i, `${doc} ${lang} implies no backups`);
  }
});

test("a legal page follows the look picked in the app, keeps it on its links, and stays free of scripts", async () => {
  const dark = await (await fetch(`${h.base}/legal/terms?lang=en&theme=dark`)).text();
  assert.match(dark, /<html lang="en" data-theme="dark">/);
  assert.match(dark, /:root\[data-theme=dark\]\{color-scheme:dark;--bg:#111b2b/, "the dark colours apply without the device asking");
  assert.match(dark, /href="\/legal\/privacy\?lang=en&amp;theme=dark"/, "the other legal pages keep the look");
  assert.match(dark, /href="\/legal\/terms\?lang=es&amp;theme=dark"/, "the other language keeps the look");
  assert.doesNotMatch(dark, /<script/i);
  const light = await (await fetch(`${h.base}/legal/privacy?lang=es&theme=light`)).text();
  assert.match(light, /<html lang="es" data-theme="light">/);
  assert.match(light, /:root:not\(\[data-theme=light\]\)/, "Light wins over a dark device");
  // Anything else follows the device, and is never echoed into the page.
  const odd = await (await fetch(`${h.base}/legal/privacy?lang=en&theme=%22%3E%3Cb%3E`)).text();
  assert.match(odd, /<html lang="en">/);
  assert.doesNotMatch(odd, /&amp;theme=|"><b>/);
});

test("security.txt names the project contact and an expiry", async () => {
  const r = await fetch(`${h.base}/.well-known/security.txt`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /text\/plain/);
  const body = await r.text();
  assert.match(body, /^Contact: mailto:xavierv@pantheonai\.app$/m);
  const expires = /^Expires: (.+)$/m.exec(body)?.[1];
  assert.ok(expires && new Date(expires).getTime() > Date.now(), "not expired");
  assert.ok(new Date(expires!).getTime() < Date.now() + 366 * 86400_000, "expires within a year, as RFC 9116 advises");
  assert.match(body, /^Preferred-Languages: en, es$/m);
});

test("every response carries the security headers", async () => {
  for (const p of ["/", "/legal/terms", "/.well-known/security.txt", "/api/me"]) {
    const r = await fetch(`${h.base}${p}`);
    assert.match(r.headers.get("permissions-policy") ?? "", /camera=\(\)/, p);
    assert.match(r.headers.get("permissions-policy") ?? "", /geolocation=\(\)/, p);
    assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin", p);
  }
});

test("the beta disclaimer accept is explicit, checked and recorded", async () => {
  const cfg = await (await fetch(`${h.base}/config.js`)).text();
  assert.match(cfg, new RegExp(`"disclaimerVersion":"${DISCLAIMER_VERSION}"`));

  const me0 = await web(h, u, "/me");
  assert.deepEqual(me0.body.disclaimer, { version: DISCLAIMER_VERSION, accepted: false, accepted_at: null });

  assert.equal((await web(h, null, "/disclaimer/accept", { body: { screen: "main", version: DISCLAIMER_VERSION, lang: "en" } })).status, 401);
  for (const bad of [
    { screen: "main", version: "2000-01-01", lang: "en" },
    { screen: "mcp_consent", version: DISCLAIMER_VERSION, lang: "en" },
    { screen: "main", version: DISCLAIMER_VERSION, lang: "fr" },
    { version: DISCLAIMER_VERSION, lang: "en" },
  ]) assert.equal((await web(h, u, "/disclaimer/accept", { body: bad })).status, 400, JSON.stringify(bad));
  assert.equal((await web(h, u, "/me")).body.disclaimer.accepted, false, "nothing bad was recorded");

  const ok = await web(h, u, "/disclaimer/accept", { body: { screen: "signin", version: DISCLAIMER_VERSION, lang: "es" } });
  assert.equal(ok.status, 201);
  const me1 = (await web(h, u, "/me")).body.disclaimer;
  assert.equal(me1.accepted, true);
  assert.ok(me1.accepted_at);

  const rows = (await web(h, u, "/export")).body.disclaimer_acceptances;
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], id: undefined, accepted_at: undefined },
    { id: undefined, accepted_at: undefined, version: DISCLAIMER_VERSION, screen: "signin", lang: "es", client_id: null });

  // Another person sees none of it.
  const other = await signUp({ disclaimer: "none" });
  assert.deepEqual((await web(h, other, "/export")).body.disclaimer_acceptances, []);
  assert.equal((await web(h, other, "/me")).body.disclaimer.accepted, false);
});
