// Names an app chooses for itself can't be trusted: anyone can register an
// OAuth client called "Claude". This file folds lookalike letters so names
// can be compared, and checks a well-known AI name against the addresses the
// app registered, so a name only counts when the app really comes from that
// provider.

/** Letters from other scripts (and digits) that look like Latin ones. */
const LOOKALIKES: Record<string, string> = {
  // Cyrillic
  "\u0430": "a", "\u0435": "e", "\u043e": "o", "\u0440": "p", "\u0441": "c", "\u0443": "y", "\u0445": "x", "\u0456": "i", "\u0458": "j", "\u04cf": "l", "\u0455": "s", "\u0501": "d", "\u051b": "q", "\u051d": "w", "\u043a": "k", "\u043c": "m", "\u043d": "h", "\u0432": "b", "\u0442": "t",
  // Greek
  "\u03bf": "o", "\u03b1": "a", "\u03bd": "v", "\u03b9": "i", "\u03ba": "k", "\u03c1": "p", "\u03c4": "t", "\u03c5": "u", "\u03c7": "x", "\u03b5": "e",
  // digits and signs often used as letters
  "0": "o", "1": "l", "3": "e", "5": "s", "|": "l", "@": "a", "$": "s",
};

/** A name folded for comparison: Unicode-normalized, accents dropped,
 *  lowercase, lookalike letters mapped to Latin, everything else a space. */
export function nameSkeleton(name: string): string {
  const folded = name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
  let out = "";
  for (const ch of folded) out += LOOKALIKES[ch] ?? ch;
  // Dotless i and the script l survive NFKD as themselves.
  out = out.replace(/\u0131/g, "i").replace(/\u2113/g, "l");
  return out.replace(/[^a-z]+/g, " ").trim();
}

/** Well-known AI names an app may not use unless every address it registered
 *  is on that provider's own domain. An empty list means no domain can
 *  confirm the name, so it always gets the warning. */
export const RESERVED_APP_NAMES: { name: string; key: string; domains: string[] }[] = [
  { name: "Claude", key: "claude", domains: ["claude.ai", "claude.com", "anthropic.com"] },
  { name: "ChatGPT", key: "chatgpt", domains: ["chatgpt.com", "openai.com"] },
  { name: "Gemini", key: "gemini", domains: ["gemini.google.com", "google.com"] },
  { name: "Grok", key: "grok", domains: ["grok.com", "x.ai"] },
  { name: "Muse", key: "muse", domains: [] },
];

/** The reserved name a client name claims, if any ("Claude Desktop" claims Claude). */
export function reservedNameIn(clientName: string): (typeof RESERVED_APP_NAMES)[number] | null {
  const sk = nameSkeleton(clientName);
  const words = new Set(sk.split(" "));
  const joined = sk.replace(/ /g, "");
  return RESERVED_APP_NAMES.find(r => words.has(r.key) || joined === r.key) ?? null;
}

function onDomain(host: string, domains: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return domains.some(d => h === d || h.endsWith(`.${d}`));
}

export interface NameCheck {
  /** The well-known name the app uses, such as "Claude", or null. */
  reserved: string | null;
  /** The provider's own domains, to show the person. */
  domains: string[];
  /** True when the app uses a well-known name and every registered address is
   *  https on that provider's domain. */
  verified: boolean;
}

/** Does a self-chosen client name hold up against the addresses it registered? */
export function checkClientName(clientName: string, redirectUris: string[]): NameCheck {
  const r = reservedNameIn(clientName);
  if (!r) return { reserved: null, domains: [], verified: false };
  const verified = r.domains.length > 0 && redirectUris.length > 0 && redirectUris.every(u => {
    try { const x = new URL(u); return x.protocol === "https:" && onDomain(x.hostname, r.domains); }
    catch { return false; }
  });
  return { reserved: r.name, domains: r.domains, verified };
}
