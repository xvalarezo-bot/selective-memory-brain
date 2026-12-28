// The beta disclaimer: the approved words, with links to the public privacy
// policy and terms, and the accept that goes with it. Each accept is sent to
// the server, which records who accepted which version, when, on which
// screen and in which language.
import type { ReactNode } from "react";
import { api, disclaimerVersion, type Api } from "./api";
import { useT, type Lang } from "./i18n";
import { savedTheme, useTheme } from "./theme";
import { sameEmail } from "./account";

export const PRIVACY_PATH = "/legal/privacy";
export const TERMS_PATH = "/legal/terms";
export const ACCESSIBILITY_PATH = "/legal/accessibility";
export const COOKIES_PATH = "/legal/cookies";
export const REFUNDS_PATH = "/legal/refunds";
export const SUPPORT_PATH = "/legal/support";
export const COPYRIGHT_PATH = "/legal/copyright";
/** A legal page in the language and look the app shows now (the server renders it). */
export const legalHref = (path: string, lang: Lang, theme = savedTheme()) =>
  `${path}?lang=${lang}${theme === "system" ? "" : `&theme=${theme}`}`;

/** Every legal page, for the foot of the landing page and of Privacy & data. */
export function LegalLinks() {
  const { t, lang } = useT();
  const [theme] = useTheme();
  const pages: [string, string][] = [[PRIVACY_PATH, t.beta.privacy], [TERMS_PATH, t.beta.terms], [COOKIES_PATH, t.legal.cookies],
    [REFUNDS_PATH, t.legal.refunds], [SUPPORT_PATH, t.legal.support], [COPYRIGHT_PATH, t.legal.copyright], [ACCESSIBILITY_PATH, t.legal.accessibility]];
  return <nav className="landing-legal small" aria-label={t.legal.nav}>
    {pages.map(([path, name]) => <a key={path} href={legalHref(path, lang, theme)}>{name}</a>)}
  </nav>;
}

/** The disclaimer text with the privacy and terms names turned into links.
 *  The words stay exactly as approved; only the last mention of each name
 *  becomes a link. */
export function DisclaimerText({ text, privacy, terms, lang }: { text: string; privacy: string; terms: string; lang: Lang }) {
  const [theme] = useTheme();   // the links follow a change of look at once
  const parts: ReactNode[] = [];
  const marks = [{ word: privacy, href: legalHref(PRIVACY_PATH, lang, theme) }, { word: terms, href: legalHref(TERMS_PATH, lang, theme) }]
    .map(m => ({ ...m, at: text.lastIndexOf(m.word) }))
    .filter(m => m.at >= 0)
    .sort((a, b) => a.at - b.at);
  let from = 0;
  for (const m of marks) {
    if (m.at < from) continue;
    parts.push(text.slice(from, m.at));
    parts.push(<a key={m.href} href={m.href}>{m.word}</a>);
    from = m.at + m.word.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}

// An accept ticked on the sign-in form waits here until the session starts,
// then goes to the server. It lives for this tab only, and counts only for the
// address that was in the form when the box was ticked.
const PENDING = "pending-disclaimer-accept";

export function rememberSigninAccept(lang: Lang, email: string) {
  try { sessionStorage.setItem(PENDING, JSON.stringify({ version: disclaimerVersion, lang, email: email.trim() })); } catch { /* private mode: the main screen asks instead */ }
}

/** Sends a sign-in accept waiting in this tab, if it was this address's. True when one was recorded.
 *  `stays`: says, before anything is sent, whether this sign-in is still the one here. If not, it waits for that address's next one. */
export async function sendPendingAccept(email: string | null | undefined, stays: () => Promise<boolean>): Promise<boolean> {
  let raw: string | null = null;
  const forget = () => sessionStorage.removeItem(PENDING);
  try { raw = sessionStorage.getItem(PENDING); } catch { return false; }
  if (!raw) return false;
  try {
    const p = JSON.parse(raw) as { version?: string; lang?: string; email?: string };
    if (p.version !== disclaimerVersion || !p.email || !sameEmail(p.email, email)) { forget(); return false; }
    if (!await stays()) return false;
    forget();
    await api("/disclaimer/accept", { body: { screen: "signin", version: p.version, lang: p.lang } });
    return true;
  } catch { try { forget(); } catch { /* nothing kept */ } return false; }
}

/** The main screen's accept, for the version the server says applies now. */
export function acceptOnMain(lang: Lang, version: string, send: Api) {
  return send("/disclaimer/accept", { body: { screen: "main", version, lang } });
}
