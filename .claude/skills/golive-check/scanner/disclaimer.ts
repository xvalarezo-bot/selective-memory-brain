// The beta disclaimer: what every draft must say, and how a screen is checked
// against the draft wording for its screen and language. The wording in
// drafts/beta-disclaimer.json is what the owner approves (item 4.6) and the
// lawyer reviews; a screen passes only if it shows that exact wording with
// working privacy and terms links.

export type Lang = "en" | "es";
export type Screen = "signin" | "mcp_consent" | "main";
export const SCREENS: Screen[] = ["signin", "mcp_consent", "main"];
export const LANGS: Lang[] = ["en", "es"];

export interface DraftText { text: string; links: Record<string, string> }
export interface Draft { status: string; screens: Partial<Record<Screen, Partial<Record<Lang, DraftText>>>> }

/** What every draft must say, in each language. A draft missing any of these fails 12.4. */
export const CONCEPTS: { name: string; en: RegExp; es: RegExp }[] = [
  { name: "it is a beta", en: /\bbeta\b/i, es: /\bbeta\b/i },
  { name: "AI can make mistakes", en: /\bAI\b[^.;]*\b(make mistakes|get things wrong|be wrong)\b/i, es: /\bIA\b[^.;]*\b(cometer errores|equivocarse)\b/i },
  { name: "no guarantees", en: /\bno guarantees?\b|\bwithout (any )?(guarantee|warranty)/i, es: /\bsin garantías?\b|\bno ofrece garantías?\b/i },
  { name: "use at your own risk", en: /\bat your own risk\b/i, es: /\bbajo tu (propia )?responsabilidad\b|\ba tu propio riesgo\b/i },
];

export const SCREEN_NAMES: Record<Screen, string> = { signin: "sign-in page", mcp_consent: "MCP app-connection consent screen", main: "main screen after sign-in" };

const norm = (s: string) => s.normalize("NFC").replace(/[ \s]+/g, " ").replace(/[‘’]/g, "'").trim().toLowerCase();

export function parseDraft(json: string): Draft {
  const d = JSON.parse(json) as Draft;
  if (!d || typeof d !== "object" || typeof d.screens !== "object") throw new Error("no screens");
  return d;
}

export function missingConcepts(text: string, lang: Lang): string[] {
  return CONCEPTS.filter(c => !c[lang].test(text)).map(c => c.name);
}

/** Problems with the drafts themselves: every screen, both languages, same links, the required concepts, short. */
export function draftProblems(d: Draft): string[] {
  const problems: string[] = [];
  for (const s of SCREENS) if (!d.screens?.[s]) problems.push(`no draft for the ${SCREEN_NAMES[s]}`);
  for (const [s, langs] of Object.entries(d.screens ?? {}) as [Screen, Partial<Record<Lang, DraftText>>][]) {
    const en = langs?.en, es = langs?.es;
    if (!en || !es) { problems.push(`${s}: needs both en and es`); continue; }
    if (!en.text?.trim() || !es.text?.trim()) { problems.push(`${s}: empty text`); continue; }
    if (en.text === es.text) problems.push(`${s}: Spanish is the same as English`);
    for (const l of ["privacy", "terms"]) if (!en.links?.[l] || !es.links?.[l]) problems.push(`${s}: needs a ${l} link in both languages`);
    if (JSON.stringify(Object.entries(en.links ?? {}).sort()) !== JSON.stringify(Object.entries(es.links ?? {}).sort())) problems.push(`${s}: the two languages link to different places`);
    for (const [lang, v] of [["en", en], ["es", es]] as const) {
      const words = v.text.split(/\s+/).filter(Boolean).length;
      if (words > 45) problems.push(`${s}.${lang}: ${words} words; keep it to 45`);
      for (const c of missingConcepts(v.text, lang)) problems.push(`${s}.${lang}: doesn't say "${c}"`);
    }
  }
  if (!/lawyer/i.test(d.status ?? "")) problems.push("status must say where lawyer review stands");
  return problems;
}

export interface ScreenSeen { url: string; text: string; links: { text: string; href: string }[] }

/** Does a screen show the draft wording for its language, with the draft's privacy and terms links? */
export function screenShows(seen: ScreenSeen, draft: DraftText | undefined, lang: Lang): { ok: boolean; evidence: string[] } {
  const where = `${seen.url} (${lang})`;
  if (!draft) return { ok: false, evidence: [`${where}: no draft wording to compare against`] };
  const ev: string[] = [];
  const shown = norm(seen.text).includes(norm(draft.text));
  ev.push(shown ? `${where}: shows the draft wording` : `${where}: the draft wording isn't on the screen`);
  if (!shown) {
    const missing = missingConcepts(seen.text, lang);
    ev.push(missing.length ? `${where}: the screen doesn't say ${missing.map(m => `"${m}"`).join(", ")}` : `${where}: the screen says each required point, but not in the approved words`);
  }
  let linksOk = true;
  for (const [kind, path] of Object.entries(draft.links)) {
    const hit = seen.links.find(l => { try { return new URL(l.href).pathname.replace(/\/$/, "") === path.replace(/\/$/, ""); } catch { return false; } });
    if (hit) ev.push(`${where}: ${kind} link to ${path}`);
    else { linksOk = false; ev.push(`${where}: no ${kind} link to ${path}`); }
  }
  return { ok: shown && linksOk, evidence: ev };
}
