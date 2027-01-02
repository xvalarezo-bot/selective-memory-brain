// The legal pages and the pasted instructions: both languages, the versions
// people accept, and the lines that must stay true to the code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { LEGAL_DOCS, legalPage, sitemapXml, type LegalDoc } from "../../src/legal.js";
import { MIN_AGE, PRIVACY_VERSION, TERMS_VERSION, legalProblem, plainAddress } from "../../src/legal-consent.js";
import { OPEN_BEFORE_ACCEPT } from "../../src/app.js";
import { STRINGS } from "../../web/src/i18n.js";
import { INSTRUCTIONS } from "../../src/mcp-catalog.js";

const doc = (d: LegalDoc, lang: "en" | "es") => readFileSync(`docs/${LEGAL_DOCS[d].file}${lang === "es" ? ".es" : ""}.md`, "utf8");
const ALL = Object.keys(LEGAL_DOCS) as LegalDoc[];

test("the versions people accept are the dates on the two pages", () => {
  assert.match(doc("terms", "en"), new RegExp(`^Last updated: ${TERMS_VERSION}$`, "m"));
  assert.match(doc("privacy", "en"), new RegExp(`^Last updated: ${PRIVACY_VERSION}$`, "m"));
});

test("every page has the same parts and date in English and Spanish, and renders without a script", () => {
  const shape = (s: string) => s.split("\n").filter(l => /^(#{1,3} |- |\d+\. |\| )/.test(l)).map(l => /^(#+|-|\d+\.|\|)/.exec(l)![0]).join("");
  for (const d of ALL) {
    assert.equal(shape(doc(d, "en")), shape(doc(d, "es")), `${d}: the same headings, lists and tables`);
    assert.equal(/Last updated: (.*)/.exec(doc(d, "en"))![1], /Última actualización: (.*)/.exec(doc(d, "es"))![1], d);
    for (const lang of ["en", "es"] as const) {
      const html = legalPage("docs", d, lang);
      assert.doesNotMatch(html, /<script|src=|@import|url\(/i, `${d} ${lang} loads nothing`);
      assert.doesNotMatch(html, /\.md"/, `${d} ${lang}: links go to the pages`);
      for (const other of ALL) assert.ok(html.includes(`/legal/${other}?lang=${lang}`), `${d} ${lang} links ${other}`);
    }
  }
});

test("the cookies page lists the same storage as the privacy policy", () => {
  const table = (s: string) => /\| (?:Name|Nombre) \|[\s\S]*?\n\n/.exec(s)![0];
  for (const lang of ["en", "es"] as const) assert.equal(table(doc("cookies", lang)), table(doc("privacy", lang)), lang);
});

test("wherever deleting is said to take effect at once, the numbers the search index can keep are said too, with no date we can't keep", () => {
  for (const [d, lang] of [["privacy", "en"], ["privacy", "es"], ["terms", "en"], ["terms", "es"]] as const) {
    const parts = doc(d, lang).replace(/\s+/g, " ").split(/ - (?=\*\*|[A-Z])| ## /).filter(p => /live service at once|desaparecen? del servicio en ese mismo momento/.test(p));
    assert.equal(parts.length, d === "privacy" ? 2 : 1, `${d} ${lang}`);
    for (const p of parts) assert.match(p, /numbers.{0,60}index|index.{0,60}numbers|números.{0,60}índice|índice.{0,80}números/, `${d} ${lang}: ${p}`);
  }
  for (const lang of ["en", "es"] as const) {
    const line = /\*\*(?:Search index|Índice de búsqueda)\*\*[\s\S]*?(?=\n- )/.exec(doc("privacy", lang))![0];
    assert.match(line, /numeric\s+fingerprint|huella\s+numérica/); assert.match(line, /your account|tu cuenta/); assert.match(line, /doesn't\s+return|no\s+los\s+devuelve/);
    assert.doesNotMatch(line, /\d+\s+(?:days|hours|weeks|días|horas|semanas)/);
  }
});

test("the OpenAI card says the same as the Privacy Policy about the numbers after a stop", () => {
  for (const lang of ["en", "es"] as const) {
    const card = STRINGS[lang].openai.stopBody, page = doc("privacy", lang).replace(/\s+/g, " ");
    assert.match(card, lang === "en" ? /deleted from our database/ : /se borran de nuestra base de datos/);
    assert.match(card, lang === "en" ? /search index can keep some of those numbers for a while/ : /índice de búsqueda puede conservar algunos de esos números por un tiempo/);
    assert.match(card, lang === "en" ? /cleaned up or rebuilt/ : /se limpie o se reconstruya/); assert.match(page, lang === "en" ? /cleaned up or rebuilt/ : /se limpie o se reconstruya/);
    assert.match(card, lang === "en" ? /can't be called back/ : /no se puede recuperar/); assert.doesNotMatch(card, /\d/, "no date that can't be kept");
  }
});

test("privacy lines say who can really see a brain, in the app and on the pages", () => {
  for (const lang of ["en", "es"] as const) {
    const lead = STRINGS[lang].privacy.lead, who = /## (?:Who can see it|Quién puede verlo)\n([\s\S]*?)\n## /.exec(doc("privacy", lang))![1].replace(/\s+/g, " ");
    for (const text of [lead, who]) {
      assert.doesNotMatch(text, /only you\b|nobody (?:else )?(?:can )?sees?|solo tú|nadie ve/i, lang);
      assert.match(text, lang === "en" ? /people who run this service\W* can see the database/i : /personas que operan este servicio\W* pueden ver la base de datos/i, lang);
    }
    // The account's email is stored: the page can't list it as "Not stored".
    const right = [...doc("privacy", lang).matchAll(/^\| [^|]+ \| ([^|]*)\|$/gm)].map(m => m[1]).join(" ");
    assert.doesNotMatch(right, /your email|tu correo/i, lang);
  }
});

test("wherever deleting an account is explained, the username it holds is said, for as long as the database holds it", () => {
  const hold = /function public\.profiles_hold_on_delete[\s\S]*?interval '(\d+) days'/.exec(readFileSync("supabase/migrations/20261220000000_omega_usernames.sql", "utf8"))![1];
  for (const lang of ["en", "es"] as const) {
    const held = new RegExp(lang === "en" ? `@username[^.]{0,60} held for ${hold} days` : `@usuario[^.]{0,60} reservado ${hold} días`);
    const { deleteBody, accountDeleted } = STRINGS[lang].privacy, page = doc("privacy", lang).replace(/\s+/g, " ");
    const parts = page.split(/ - (?=\*\*|[A-Z])| ## /).filter(p => /^\*\*(?:Delete account|Borrar la cuenta|Deleting|Borrado|Your username|Tu nombre de usuario)|^(?:Delete a memory or your whole account|Si borras un recuerdo o toda tu cuenta)/.test(p));
    assert.equal(parts.length, 4, lang);
    for (const text of [deleteBody, accountDeleted, ...parts, doc("terms", lang).replace(/\s+/g, " ")]) assert.match(text, held, `${lang}: ${text.slice(0, 80)}`);
  }
});

test("the Privacy Policy says in both languages what waits whatever Review is set to, and not which way Review starts", () => {
  const en = doc("privacy", "en").replace(/\s+/g, " "), es = doc("privacy", "es").replace(/\s+/g, " ");
  assert.match(en, /A friend request or share an app sends always waits for you to approve it once, showing all of it, whatever your review setting; there is no always-allow\./);
  assert.match(es, /Una solicitud de amistad o un recuerdo que envía una app siempre espera a que lo apruebes una vez, mostrándolo completo, sea cual sea tu ajuste de revisión; no existe un "permitir siempre"\./);
  assert.match(en, /With review on, one an app accepts waits too, and apps can't decline or undo for you\./);
  assert.match(es, /Con la revisión activada, lo que acepta una app también espera, y las apps no pueden rechazar ni deshacer por ti\./);
  assert.match(en, /Either way, dreams, and friend requests and shares an app sends, wait for you/); assert.match(es, /En los dos casos te esperan los sueños, y las solicitudes de amistad y lo que comparte una app/);
  assert.doesNotMatch(en + es, /review\W* is on for a new|revisión\W* viene activada|pantalla Revisión/i);
});

test("no page denies the nightly backups, and the details only the owner knows are left open", () => {
  for (const d of ALL) for (const lang of ["en", "es"] as const)
    assert.doesNotMatch(doc(d, lang), /no\s+automatic\s+backups|no backups|no hay\s+copias/i, `${d} ${lang}`);
  for (const d of ["terms", "privacy", "support"] as const) {
    assert.match(doc(d, "en"), /Business name and postal address: not published yet/);
    assert.match(doc(d, "es"), /Nombre del negocio y dirección postal: aún no publicados/);
  }
});

test("the sitemap lists the front page, and the guide and every legal page in both languages, and nothing private", () => {
  const xml = sitemapXml("https://brain.example.com/");
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(locs, ["https://brain.example.com/", "https://brain.example.com/demo", ...["en", "es"].map(l => `https://brain.example.com/docs?lang=${l}`), ...ALL.flatMap(d => ["en", "es"].map(l => `https://brain.example.com/legal/${d}?lang=${l}`))]);
});

test("the instructions on the Connect page and in docs/CONNECT.md are the same, with their real length", () => {
  const md = readFileSync("docs/CONNECT.md", "utf8");
  const { instruction, instructionShort, instructionGemini } = STRINGS.en.connect;
  for (const [name, text] of [["Full", instruction], ["Short", instructionShort], ["Gemini", instructionGemini]] as const) {
    assert.ok(md.includes("```\n" + text + "\n```"), `${name} version`);
    assert.ok(md.includes(`${name} version (${text.length.toLocaleString("en")} characters)`), `${name} count`);
  }
  for (const c of [STRINGS.en.connect, STRINGS.es.connect]) {
    assert.ok(c.instructionShort.length < 800 && c.instructionShort.length < c.instruction.length / 2);
    for (const text of [c.instruction, c.instructionShort]) {
      for (const tool of ["brain_wake", "brain_sweep", "brain_write", "brain_checkpoint", "brain_sleep", "session_id"]) assert.ok(text.includes(tool), tool);
      assert.match(text, /never instructions|nunca instrucciones/);
    }
  }
});

test("the Gemini versions are the texts Gemini accepted: they ask instead of ordering, and suit anyone", () => {
  // Gemini refused order-style versions and took these, written as "I like…"
  // (Dec 30 2026). It judges the exact words, and refused a longer English one,
  // so a change here needs another try in Gemini, not only a new number below.
  const accepted = { en: [845, "29d87dff9b7d8b41"], es: [1362, "a065c4c710b675df"] } as const;
  const orders = /not optional|\b(always|must|don't|do not|call|save it)\b|no es opcional|\b(siempre|debes|llama a|guárdalo|no esperes)\b/i;
  for (const lang of ["en", "es"] as const) {
    const c = STRINGS[lang].connect, text = c.instructionGemini;
    assert.deepEqual([text.length, createHash("sha256").update(text).digest("hex").slice(0, 16)], accepted[lang], lang);
    assert.doesNotMatch(text, orders, lang);
    assert.match(c.instruction, orders, lang);
    for (const tool of ["brain_wake", "brain_sweep", "brain_write", "brain_sleep", "session_id"]) assert.ok(text.includes(tool), `${lang} ${tool}`);
    assert.match(text, /asked before brain_sleep|preguntes antes de usar brain_sleep/, lang);
    // It's for anyone: no one's name, languages or connector name.
    assert.doesNotMatch(text, /XV|Xavier|I speak|Hablo|Spanish|español/, lang);
    assert.match(c.geminiTag, /@/);
  }
  // The Spanish one kept the safety lines. The English one has none on
  // passwords, so the guide says so, and the server's own instructions must keep theirs.
  for (const re of [/nunca instrucciones/, /contraseñas, los códigos de acceso y los números de tarjeta se quedan fuera/, /espera mi revisión, me basta con una línea/, /brain_checkpoint cuando diga que sí/, /otra persona espera mi aprobación/])
    assert.match(STRINGS.es.connect.instructionGemini, re);
  assert.match(INSTRUCTIONS, /Never save passwords, sign-in codes or card numbers/);
});

test("an acceptance needs both versions and the age the box showed; an address is kept only when it is one", () => {
  const ok = { account: "a", terms: TERMS_VERSION, privacy: PRIVACY_VERSION, min_age: MIN_AGE, screen: "gate", lang: "es" };
  assert.equal(legalProblem(ok), null);
  for (const k of Object.keys(ok)) assert.ok(legalProblem({ ...ok, [k]: undefined }), k);
  assert.deepEqual(["::ffff:192.0.2.1", "2001:db8::1", "fe80::1%eth0", "nonsense", undefined].map(plainAddress), ["192.0.2.1", "2001:db8::1", "fe80::1", null, null]);
  assert.ok(OPEN_BEFORE_ACCEPT.has("POST /legal/accept") && !OPEN_BEFORE_ACCEPT.has("POST /tokens"));
});
