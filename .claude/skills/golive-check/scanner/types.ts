// Shared types for the go-live scanner.

/** How an item is decided. SCAN and CODE can pass on their own; HUMAN and LAWYER never do. */
export type Tag = "SCAN" | "CODE" | "HUMAN" | "LAWYER";

/**
 * pass / fail / warn: an automated verdict, with evidence.
 * info: a fact the run found, not a verdict (for example "no billing code found").
 * review: waits on a person (every HUMAN and LAWYER item, always).
 * not_run: the run could not check it here; the reason says why.
 * signed_off: a person recorded a sign-off in the sign-offs file (never set by the scanner itself).
 */
export type Status = "pass" | "fail" | "warn" | "info" | "review" | "not_run" | "signed_off";

/** How the scanner gets at an item. "manual" items still gather evidence where they can. */
export type Method = "repo" | "http" | "browser" | "account" | "dns" | "manual";

export interface Item {
  id: string;
  area: number;
  tag: Tag;
  title: string;
  /** The rule or law behind it, in a few words. Pointers for the reviewer, not legal advice. */
  basis: string;
  method: Method;
  /** Set only where the evidence may rightly be kept out of a public repo (1.4).
   *  Then a person's sign-off can stand in for a failed repo check, and this says why. */
  privateSignOff?: string;
}

export interface Result {
  status: Status;
  /** One plain sentence. */
  summary: string;
  /** What was looked at and what was seen: URLs, files with line numbers, headers, rule ids. */
  evidence: string[];
  /** A proposed fix. The scanner never changes anything itself. */
  fix?: string;
}

export interface Finding extends Item, Result {
  /** Set only on a HUMAN or LAWYER item a person signed off. */
  signOff?: SignOff;
}

export interface SignOff { id: string; by: string; date: string; note?: string }

export const AREAS: Record<number, string> = {
  1: "Which laws apply (GDPR, CCPA, state privacy, breach notice)",
  2: "Trackers and consent (pre-consent, GPC, reject as easy as accept)",
  3: "Fonts, CDNs and third-party origins (self-hosting, CSP, privacy notice)",
  4: "AI disclosure (EU AI Act Art. 50, California bot law, training use, MCP OAuth consent)",
  5: "Accessibility (WCAG 2.1 AA)",
  6: "Subscriptions and selling (ROSCA, state auto-renewal, EU withdrawal, VAT, trader identity)",
  7: "Email and texting (CAN-SPAM, SPF, DKIM, DMARC, TCPA)",
  8: "Children and age (COPPA, EU digital age of consent)",
  9: "Advertising and claims (FTC endorsements, claims, other companies' names)",
  10: "Security (headers on every response, RLS, secrets, security.txt, DMCA)",
  11: "Deletion and export (cascade, export completeness, cancel is not delete)",
  12: "English and Spanish legal parity",
};
