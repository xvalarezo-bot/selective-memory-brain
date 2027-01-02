// The public legal pages (privacy, terms, cookies, refunds, support, copyright
// and accessibility), in English and Spanish. They are the Markdown files in docs/, rendered here
// so they open without signing in and without JavaScript.
//
// The renderer understands only what those files use (headings, paragraphs,
// lists, tables, bold, code and links) and escapes everything else, so a
// document can never put markup or script on the page.
import { readFileSync } from "node:fs";
import path from "node:path";
import { KEPT_FREE, PLAN } from "./billing.js";
import { logoSvg } from "./logo.js";

export const LEGAL_DOCS = {
  privacy: { file: "PRIVACY", title: { en: "Privacy Policy", es: "Política de privacidad" } },
  terms: { file: "TERMS", title: { en: "Terms", es: "Términos" } },
  cookies: { file: "COOKIES", title: { en: "Cookies and browser storage", es: "Cookies y almacenamiento del navegador" } },
  refunds: { file: "REFUNDS", title: { en: "Refunds and cancelling", es: "Reembolsos y cancelación" } },
  support: { file: "SUPPORT", title: { en: "Support", es: "Ayuda" } },
  copyright: { file: "COPYRIGHT", title: { en: "Copyright", es: "Derechos de autor" } },
  accessibility: { file: "ACCESSIBILITY", title: { en: "Accessibility statement", es: "Declaración de accesibilidad" } },
} as const;
export type LegalDoc = keyof typeof LEGAL_DOCS;
export type LegalLang = "en" | "es";
/** The look picked in the app (Light or Dark), passed in the link as ?theme=.
 *  No choice follows the device. The page stays free of scripts and cookies. */
export type LegalTheme = "light" | "dark" | null;
export function legalTheme(query: unknown): LegalTheme {
  return query === "light" || query === "dark" ? query : null;
}

/** ?lang= wins; otherwise Spanish when the browser asks for Spanish first. */
export function legalLang(query: unknown, acceptLanguage: string | undefined): LegalLang {
  if (query === "en" || query === "es") return query;
  const first = (acceptLanguage ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  return first.startsWith("es") ? "es" : "en";
}

const cache = new Map<string, string>();
export function legalMarkdown(docsDir: string, doc: LegalDoc, lang: LegalLang): string {
  const file = path.join(docsDir, `${LEGAL_DOCS[doc].file}${lang === "es" ? ".es" : ""}.md`);
  if (!cache.has(file)) cache.set(file, readFileSync(file, "utf8"));
  return cache.get(file)!;
}

/** The plan this server sells, for the refunds page; null while it sells none. */
export interface PlanOnSale { free: number; full: number; refundDays: number }

/** The part of docs/REFUNDS.md that depends on the server. As written, it is
 *  the page of a server that sells nothing. */
export const PLANS_TODAY = { en: "## The plans today", es: "## Los planes hoy" } as const;
export function refundsMarkdown(docsDir: string, lang: LegalLang, sale: PlanOnSale | null): string {
  const md = legalMarkdown(docsDir, "refunds", lang).replace(/\r\n/g, "\n");
  const from = md.indexOf(`${PLANS_TODAY[lang]}\n`), to = md.indexOf("\n## ", from);
  if (from < 0 || to < 0) throw new Error("docs/REFUNDS: the part on today's plans isn't where it should be");
  if (!sale) return md;
  const n = (v: number) => v.toLocaleString("en-US"), usd = (cents: number) => `$${n(cents / 100)}`;
  const lines = lang === "en" ? [
    `- **Free**: up to ${n(sale.free)} memories, counting the ones that wait for your review. No card needed.`,
    `- **Paid**: ${usd(PLAN.month)} (US dollars) a month, or ${usd(PLAN.year)} a year, for ${sale.full ? `up to ${n(sale.full)} memories` : "as many memories as you like"}. Everything else is the same. It renews by itself at the same price until you cancel.`,
    `- **The first ${KEPT_FREE} accounts**: free for good, with the paid plan's limit.`,
    sale.refundDays
      ? `- **Refunds**: write to us within ${sale.refundDays} ${sale.refundDays === 1 ? "day" : "days"} of a payment, the first or a renewal, and we give all of it back. The plan then ends at once. After that we don't refund the rest of a period, and you keep the plan until it ends.`
      : "- **Refunds**: we don't refund a period that has started. Cancel any time and you keep the plan until that period ends.",
  ] : [
    `- **Gratis**: hasta ${n(sale.free)} recuerdos, contando los que esperan tu revisión. Sin tarjeta.`,
    `- **De pago**: ${usd(PLAN.month)} (dólares estadounidenses) al mes, o ${usd(PLAN.year)} al año, para ${sale.full ? `hasta ${n(sale.full)} recuerdos` : "todos los recuerdos que quieras"}. Todo lo demás es igual. Se renueva solo, al mismo precio, hasta que canceles.`,
    `- **Las primeras ${KEPT_FREE} cuentas**: gratis para siempre, con el límite del plan de pago.`,
    sale.refundDays
      ? `- **Reembolsos**: escríbenos en ${sale.refundDays === 1 ? "el día siguiente" : `los ${sale.refundDays} días siguientes`} a un pago, el primero o una renovación, y te lo devolvemos entero. El plan termina entonces en ese momento. Después no devolvemos el resto de un período, y conservas el plan hasta que termine.`
      : "- **Reembolsos**: no devolvemos un período que ya empezó. Cancela cuando quieras y conservas el plan hasta que termine ese período.",
  ];
  return `${md.slice(0, from)}${PLANS_TODAY[lang]}\n\n${lines.join("\n")}\n${md.slice(to)}`;
}

/** The public guide to connecting an app and to every tool, at /docs. */
export const GUIDE = { file: "GUIDE", title: { en: "Guide and tools", es: "Guía y herramientas" }, friends: { en: "### Friends and shared memories", es: "### Amigos y recuerdos compartidos" } } as const;

/** The guide as this server works: the part on friends and sharing is there
 *  only while the server offers those tools. */
export function guideMarkdown(docsDir: string, lang: LegalLang, sharing: boolean): string {
  const file = path.join(docsDir, `${GUIDE.file}${lang === "es" ? ".es" : ""}.md`);
  if (!cache.has(file)) cache.set(file, readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
  const md = cache.get(file)!;
  if (sharing) return md;
  const from = md.indexOf(`${GUIDE.friends[lang]}\n`), to = md.indexOf("\n## ", from);
  if (from < 0 || to < 0) throw new Error(`docs/${GUIDE.file}: the part on friends isn't where it should be`);
  return md.slice(0, from) + md.slice(to + 1);
}

/** Links between the public documents point at their pages here. */
const DOC_LINKS: Record<string, string> = Object.fromEntries([...(Object.keys(LEGAL_DOCS) as LegalDoc[]).flatMap(d => [
  [`${LEGAL_DOCS[d].file}.md`, `/legal/${d}?lang=en`], [`${LEGAL_DOCS[d].file}.es.md`, `/legal/${d}?lang=es`],
]), [`${GUIDE.file}.md`, "/docs?lang=en"], [`${GUIDE.file}.es.md`, "/docs?lang=es"]]);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Bold, code and links inside one line of text. Links go only to http(s),
 *  mailto or a path on this site; anything else stays as plain text. */
export function inline(text: string): string {
  let out = "";
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    out += esc(text.slice(last, m.index));
    if (m[1] !== undefined) out += `<code>${esc(m[1])}</code>`;
    else if (m[2] !== undefined) out += `<strong>${inline(m[2])}</strong>`;
    else {
      const href = DOC_LINKS[m[4]] ?? m[4];
      out += /^(https:\/\/|mailto:|\/(?!\/))/.test(href) ? `<a href="${esc(href)}">${esc(m[3])}</a>` : esc(m[3]);
    }
    last = m.index! + m[0].length;
  }
  return out + esc(text.slice(last));
}

const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const id = h[2].toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      out.push(`<h${level} id="${esc(id)}">${inline(h[2])}</h${level}>`);
      i++; continue;
    }
    if (/^\|/.test(line) && /^\|[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? "")) {
      const head = cells(line);
      i += 2;
      const body: string[][] = [];
      while (i < lines.length && /^\|/.test(lines[i])) body.push(cells(lines[i++]));
      out.push(`<table><thead><tr>${head.map(c => `<th scope="col">${inline(c)}</th>`).join("")}</tr></thead><tbody>${
        body.map(r => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const li = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/;
    if (li.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && lines[i].trim()) {
        const m = li.exec(lines[i]);
        if (m) items.push(m[2]);
        else items[items.length - 1] += " " + lines[i].trim();   // a wrapped line of the same item
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map(x => `<li>${inline(x)}</li>`).join("")}</${tag}>`);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\|)/.test(lines[i]) && !li.test(lines[i])) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

const STYLE = `
:root{color-scheme:light dark;--bg:#eef1f2;--panel:#fbfcfc;--ink:#172338;--muted:#4d5a6e;--line:#d3dade;--logo:#170a4f}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){color-scheme:dark;--bg:#111b2b;--panel:#172437;--ink:#e8edf4;--muted:#a6b3c6;--line:#2a3a52;--logo:#fff6e8}}
:root[data-theme=dark]{color-scheme:dark;--bg:#111b2b;--panel:#172437;--ink:#e8edf4;--muted:#a6b3c6;--line:#2a3a52;--logo:#fff6e8}
:root[data-theme=light]{color-scheme:light}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
header,main,footer{max-width:46rem;margin:0 auto;padding:1rem 1.25rem}
header{display:flex;flex-wrap:wrap;gap:.75rem 1.25rem;justify-content:space-between;align-items:center}
.home{display:flex;align-items:center;gap:.75rem}.logo{display:block;flex:none;height:3rem;width:auto;aspect-ratio:1007/420;color:var(--logo)}
nav{display:flex;flex-wrap:wrap;gap:.5rem 1rem}
a{color:inherit;text-decoration:underline;text-underline-offset:2px}
a[aria-current]{font-weight:700;text-decoration:none}
main{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow-wrap:anywhere}
h1{font-size:1.75rem;line-height:1.25}h2{font-size:1.25rem;margin-top:2rem}h3{font-size:1.05rem}
table{border-collapse:collapse;width:100%;font-size:.9375rem;table-layout:fixed}
th,td{border:1px solid var(--line);padding:.4rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}
.guide th:first-child{width:36%}.guide th:last-child{width:22%}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em;overflow-wrap:anywhere}
footer{color:var(--muted);font-size:.875rem}
`;

const UI = {
  en: { back: "Home", other: "Leer en español", docs: "Legal pages" },
  es: { back: "Inicio", other: "Read in English", docs: "Páginas legales" },
} as const;

/** The public pages, for search engines: the front page, and the guide and each
 *  legal page in both languages. Nothing that needs a sign-in is listed. */
export function sitemapXml(publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  const url = (at: string, l: LegalLang) => esc(`${base}/${at}?lang=${l}`);
  const entry = (d: string, l: LegalLang) => `<url><loc>${url(d, l)}</loc>${(["en", "es"] as const).map(x =>
    `<xhtml:link rel="alternate" hreflang="${x}" href="${url(d, x)}"/>`).join("")}</url>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
<url><loc>${esc(base)}/</loc></url>
<url><loc>${esc(base)}/demo</loc></url>
${["docs", ...Object.keys(LEGAL_DOCS).map(d => `legal/${d}`)].flatMap(d => [entry(d, "en"), entry(d, "es")]).join("\n")}
</urlset>
`;
}

export function legalPage(docsDir: string, doc: LegalDoc, lang: LegalLang, theme: LegalTheme = null, sale: PlanOnSale | null = null): string {
  const md = doc === "refunds" ? refundsMarkdown(docsDir, lang, sale) : legalMarkdown(docsDir, doc, lang);
  return publicPage(`/legal/${doc}`, LEGAL_DOCS[doc].title[lang], md, lang, theme);
}

export function guidePage(docsDir: string, lang: LegalLang, sharing: boolean, theme: LegalTheme = null): string {
  return publicPage("/docs", GUIDE.title[lang], guideMarkdown(docsDir, lang, sharing), lang, theme);
}

function publicPage(at: string, title: string, md: string, lang: LegalLang, theme: LegalTheme): string {
  const ui = UI[lang];
  const other: LegalLang = lang === "en" ? "es" : "en";
  // Moving between these pages keeps the look the app passed in.
  const keep = theme ? `&amp;theme=${theme}` : "";
  const links = (Object.keys(LEGAL_DOCS) as LegalDoc[]).map(d =>
    `<a href="/legal/${d}?lang=${lang}${keep}"${at === `/legal/${d}` ? ' aria-current="page"' : ""}>${esc(LEGAL_DOCS[d].title[lang])}</a>`).join("");
  const body = renderMarkdown(md)
    .replace(/href="(\/(?:legal\/[a-z]+|docs)\?lang=(?:en|es))"/g, `href="$1${keep}"`);
  return `<!doctype html>
<html lang="${lang}"${theme ? ` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Selective Memory</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">
<link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${STYLE}</style>
</head>
<body>
<header>
<a class="home" href="/">${logoSvg()}${esc(ui.back)}</a>
<a href="${at}?lang=${other}${keep}" lang="${other}" hreflang="${other}">${esc(ui.other)}</a>
</header>
<main${at === "/docs" ? ' class="guide"' : ""}>
${body}
</main>
<footer><nav aria-label="${esc(ui.docs)}">${links}</nav></footer>
</body>
</html>`;
}
