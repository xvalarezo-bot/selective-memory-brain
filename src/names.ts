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
 *  confirm the name, so it always gets the warning. When `callbacks` is set,
 *  `domains` is only what the person is shown, and every registered address
 *  must be one of those exact https addresses instead. */
export const RESERVED_APP_NAMES: { name: string; key: string; domains: string[]; callbacks?: string[] }[] = [
  { name: "Claude", key: "claude", domains: ["claude.ai", "claude.com", "anthropic.com"] },
  { name: "ChatGPT", key: "chatgpt", domains: ["chatgpt.com", "openai.com"] },
  // Only gemini.google.com: the whole of google.com would also let
  // script.google.com or sites.google.com, which anyone can publish on,
  // register as a verified Gemini.
  { name: "Gemini", key: "gemini", domains: ["gemini.google.com"] },
  { name: "Grok", key: "grok", domains: ["grok.com", "x.ai"] },
  // Muse registers from Meta's agent site, and every stored registration
  // sends people back to this one callback. Pinned to that exact host and
  // path: not muse.ai, not the rest of meta.ai, not other paths on
  // agent.meta.ai.
  { name: "Muse", key: "muse", domains: ["agent.meta.ai"], callbacks: ["https://agent.meta.ai/api/hatch/oauth/callback"] },
];

/** Splits camelCase and acronym joins into words: "ClaudeAI" becomes
 *  "Claude AI" and "AIClaude" becomes "AI Claude". */
function splitCamel(name: string): string {
  return name
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
}

/** The reserved name a client name claims, if any ("Claude Desktop" claims
 *  Claude, and so does "ClaudeAI"). */
export function reservedNameIn(clientName: string): (typeof RESERVED_APP_NAMES)[number] | null {
  const sk = nameSkeleton(clientName);
  const words = new Set<string>();
  for (const form of [sk, nameSkeleton(splitCamel(clientName))]) {
    const w = form.split(" ");
    // Each word, and each pair of neighbours, so "Chat GPT Helper" and
    // "MyChatGPTHelper" both claim ChatGPT.
    w.forEach((x, i) => { words.add(x); if (i > 0) words.add(w[i - 1] + x); });
  }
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
  /** True when the name is checked against exact callback addresses rather
   *  than a domain, so a warning should say the address doesn't match the
   *  approved callback instead of that the domain isn't the provider's. */
  callbackPinned: boolean;
}

/** Does a self-chosen client name hold up against the addresses it registered? */
export function checkClientName(clientName: string, redirectUris: string[]): NameCheck {
  const r = reservedNameIn(clientName);
  if (!r) return { reserved: null, domains: [], verified: false, callbackPinned: false };
  const verified = r.domains.length > 0 && redirectUris.length > 0 && redirectUris.every(u => {
    try {
      const x = new URL(u);
      if (x.protocol !== "https:") return false;
      // Compared after URL parsing, so case in the host and a written :443
      // don't matter, but another host, port, path, query or fragment does.
      if (r.callbacks) return r.callbacks.some(c => new URL(c).href === x.href);
      return onDomain(x.hostname, r.domains);
    }
    catch { return false; }
  });
  return { reserved: r.name, domains: r.domains, verified, callbackPinned: !!r.callbacks };
}
