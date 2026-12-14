// Every item the go-live check covers. checklist.md mirrors this list, and a
// test keeps the two in step. "basis" points the reviewer at the rule; it is
// not legal advice.
import type { Item } from "./types.js";

export const CATALOG: Item[] = [
  // 1. Applicability gates
  { id: "1.1", area: 1, tag: "CODE", method: "repo", title: "A data inventory exists: the privacy notice says what personal data is stored", basis: "GDPR Art. 13/30; CCPA notice at collection" },
  { id: "1.2", area: 1, tag: "LAWYER", method: "manual", title: "Does GDPR (EU/EEA) or UK GDPR apply? Sign-up is open to anyone, in English and Spanish", basis: "GDPR Art. 3(2) targeting; UK GDPR" },
  { id: "1.3", area: 1, tag: "LAWYER", method: "manual", title: "Do CCPA/CPRA or other US state privacy laws apply (revenue and volume thresholds)?", basis: "Cal. Civ. Code 1798.140(d); state comprehensive privacy laws" },
  { id: "1.4", area: 1, tag: "CODE", method: "repo", title: "A written breach / incident response plan is in the repo, or kept private and signed off", basis: "GDPR Art. 33-34; US state breach laws", privateSignOff: "an incident plan holds internal contacts and steps, so a public repo may keep it elsewhere" },
  { id: "1.5", area: 1, tag: "LAWYER", method: "manual", title: "Breach notice duties and deadlines (72 hours under GDPR; state laws) are mapped to the plan", basis: "GDPR Art. 33(1); state breach statutes" },
  { id: "1.6", area: 1, tag: "SCAN", method: "browser", title: "The sign-in page links to a privacy policy and terms that open without signing in", basis: "GDPR Art. 13; CalOPPA (Bus. & Prof. Code 22575)" },
  { id: "1.7", area: 1, tag: "CODE", method: "repo", title: "The privacy notice covers rights, retention, recipients, legal basis, contact, complaints and its date, in each language it exists in", basis: "GDPR Art. 13-14; CCPA 1798.100, 1798.130; CalOPPA" },

  // 2. Trackers and consent
  { id: "2.1", area: 2, tag: "SCAN", method: "browser", title: "No third-party requests before consent (fresh profile, no clicks)", basis: "ePrivacy Art. 5(3); GDPR Art. 6-7" },
  { id: "2.2", area: 2, tag: "SCAN", method: "browser", title: "No tracking cookies or storage before consent", basis: "ePrivacy Art. 5(3)" },
  { id: "2.3", area: 2, tag: "SCAN", method: "browser", title: "Global Privacy Control is honored: no trackers load with GPC on", basis: "CCPA regs 7025; Colorado and other state opt-out signals" },
  { id: "2.4", area: 2, tag: "SCAN", method: "browser", title: "Rejecting is as easy as accepting, and reject really stops trackers", basis: "EDPB cookie banner taskforce; CNIL; CPRA dark patterns 7004" },
  { id: "2.5", area: 2, tag: "CODE", method: "repo", title: "No analytics, ads or session-replay SDK in dependencies or source", basis: "ePrivacy Art. 5(3); CCPA 'sale/share'" },
  { id: "2.6", area: 2, tag: "CODE", method: "repo", title: "The privacy notice says personal data isn't sold or shared, or the app offers a Do Not Sell or Share link", basis: "CCPA 1798.120, 1798.135; CPRA 'share'" },
  { id: "2.7", area: 2, tag: "SCAN", method: "browser", title: "Every cookie and browser-storage key the app sets is listed in the privacy notice", basis: "ePrivacy Art. 5(3); GDPR Art. 13; CNIL cookie guidance" },
  { id: "2.8", area: 2, tag: "CODE", method: "repo", title: "Wherever consent is asked, it is per purpose, recorded, and can be withdrawn as easily as given", basis: "GDPR Art. 7(1), 7(3); EDPB Guidelines 05/2020" },

  // 3. Fonts, CDNs, origins
  { id: "3.1", area: 3, tag: "SCAN", method: "browser", title: "Fonts and scripts load from this site only (no font or script CDN)", basis: "LG Munchen I 3 O 17493/20 (Google Fonts); GDPR Art. 44" },
  { id: "3.2", area: 3, tag: "CODE", method: "repo", title: "No font or CDN address in the web source", basis: "Same as 3.1, checked in code" },
  { id: "3.3", area: 3, tag: "SCAN", method: "http", title: "Every outside origin the CSP allows is named in the privacy notice", basis: "GDPR Art. 13(1)(e) recipients" },
  { id: "3.4", area: 3, tag: "SCAN", method: "browser", title: "Every outside origin a page contacts is allowed by the CSP and named in the privacy notice", basis: "GDPR Art. 13(1)(e); CSP consistency" },
  { id: "3.5", area: 3, tag: "CODE", method: "repo", title: "Self-hosted font files ship with their licenses", basis: "SIL Open Font License 1.1" },

  // 4. AI disclosure
  { id: "4.1", area: 4, tag: "SCAN", method: "browser", title: "The sign-in page shows the beta disclaimer, with privacy and terms links, in English and Spanish", basis: "FTC Act s.5 (deception); owner's go-live rule" },
  { id: "4.2", area: 4, tag: "SCAN", method: "account", title: "MCP OAuth consent names the app and its access, has Deny, and never approves on its own", basis: "OAuth 2.1 / RFC 9700 consent; GDPR Art. 7" },
  { id: "4.3", area: 4, tag: "SCAN", method: "browser", title: "The main screen after sign-in shows the beta disclaimer, with privacy and terms links, in English and Spanish", basis: "Owner's go-live rule" },
  { id: "4.4", area: 4, tag: "CODE", method: "repo", title: "The privacy notice says whether memory data is used to train AI models", basis: "FTC guidance on AI training disclosures; GDPR Art. 13" },
  { id: "4.5", area: 4, tag: "LAWYER", method: "manual", title: "Do EU AI Act Art. 50 transparency duties or the California bot law apply?", basis: "EU AI Act Art. 50 (from Aug 2026); Bus. & Prof. Code 17940-17943" },
  { id: "4.6", area: 4, tag: "HUMAN", method: "manual", title: "The owner approved the beta disclaimer wording in English and Spanish", basis: "Owner's go-live rule" },
  { id: "4.7", area: 4, tag: "SCAN", method: "browser", title: "The MCP app-connection consent screen shows the beta disclaimer, with privacy and terms links, in English and Spanish", basis: "Owner's go-live rule; FTC Act s.5 (deception); GDPR Art. 7" },
  { id: "4.8", area: 4, tag: "SCAN", method: "account", title: "Accepting the beta disclaimer is an explicit act, an app can't be approved without it, and the app records who accepted which version, when, on which screen and in which language", basis: "Owner's go-live rule; GDPR Art. 7(1) (able to show consent)" },

  // 5. Accessibility
  { id: "5.1", area: 5, tag: "SCAN", method: "browser", title: "Public pages have no axe WCAG 2.1 A/AA violations (English and Spanish)", basis: "WCAG 2.1 AA; ADA Title III; EU EAA (EN 301 549)" },
  { id: "5.2", area: 5, tag: "SCAN", method: "browser", title: "Signed-in screens have no axe WCAG 2.1 A/AA violations", basis: "WCAG 2.1 AA" },
  { id: "5.3", area: 5, tag: "HUMAN", method: "manual", title: "Keyboard-only, screen reader and 200% zoom walkthrough of sign-in, consent and main screens", basis: "WCAG 2.1 AA (axe finds only part of it)" },
  { id: "5.4", area: 5, tag: "CODE", method: "repo", title: "An accessibility statement says what is supported and how to report a barrier", basis: "EU EAA (Directive 2019/882) Annex V; EN 301 549" },
  { id: "5.5", area: 5, tag: "CODE", method: "repo", title: "No accessibility overlay widget", basis: "FTC v. accessiBe (2025); overlays don't make a site meet WCAG" },

  // 6. Subscriptions and selling
  { id: "6.1", area: 6, tag: "CODE", method: "repo", title: "Billing or subscription code: is there any?", basis: "Gate for 6.2-6.5" },
  { id: "6.2", area: 6, tag: "LAWYER", method: "manual", title: "ROSCA / FTC negative option: clear terms before billing, express consent, simple cancel", basis: "15 U.S.C. 8403; FTC Act s.5 negative-option enforcement" },
  { id: "6.3", area: 6, tag: "LAWYER", method: "manual", title: "State auto-renewal laws, including online click-to-cancel", basis: "Cal. Bus. & Prof. Code 17600-17606; NY GBL 527-a" },
  { id: "6.4", area: 6, tag: "LAWYER", method: "manual", title: "EU 14-day withdrawal right and the digital-content waiver", basis: "Consumer Rights Directive 2011/83/EU Art. 9, 16(m)" },
  { id: "6.5", area: 6, tag: "LAWYER", method: "manual", title: "VAT / OSS registration and prices shown with VAT", basis: "EU VAT Directive; OSS scheme" },
  { id: "6.6", area: 6, tag: "SCAN", method: "browser", title: "A public page names who runs the service and how to contact them", basis: "eCommerce Directive Art. 5; DSA Art. 11-12; CRD Art. 6" },
  { id: "6.7", area: 6, tag: "CODE", method: "repo", title: "Once there is billing: an online cancel path and the renewal terms are in the app, in both languages", basis: "ROSCA 15 U.S.C. 8403; Cal. Bus. & Prof. Code 17602; FTC negative option" },

  // 7. Email and texting
  { id: "7.1", area: 7, tag: "CODE", method: "repo", title: "What email the app sends: sign-in only, or marketing too", basis: "CAN-SPAM 15 U.S.C. 7702(2) commercial vs transactional" },
  { id: "7.2", area: 7, tag: "SCAN", method: "dns", title: "SPF record on the sending domain", basis: "RFC 7208; Gmail/Yahoo bulk sender rules" },
  { id: "7.3", area: 7, tag: "SCAN", method: "dns", title: "DKIM key published for the sending domain", basis: "RFC 6376" },
  { id: "7.4", area: 7, tag: "SCAN", method: "dns", title: "DMARC policy on the sending domain", basis: "RFC 7489; Gmail/Yahoo bulk sender rules" },
  { id: "7.5", area: 7, tag: "CODE", method: "repo", title: "SMS or phone-call code: is there any?", basis: "Gate for TCPA (47 U.S.C. 227)" },
  { id: "7.6", area: 7, tag: "LAWYER", method: "manual", title: "CAN-SPAM and TCPA duties for any planned marketing mail or texts", basis: "15 U.S.C. 7704; 47 U.S.C. 227" },
  { id: "7.7", area: 7, tag: "CODE", method: "repo", title: "Once there is marketing mail: its templates carry an unsubscribe link and a postal address", basis: "CAN-SPAM 15 U.S.C. 7704(a)(3), (a)(5)" },

  // 8. Children and age
  { id: "8.1", area: 8, tag: "CODE", method: "repo", title: "Sign-up or terms state a minimum age, in English and Spanish", basis: "COPPA 16 CFR 312; GDPR Art. 8" },
  { id: "8.2", area: 8, tag: "LAWYER", method: "manual", title: "COPPA (directed to children / actual knowledge) and EU member-state ages 13-16", basis: "16 CFR 312.2; GDPR Art. 8(1)" },

  // 9. Advertising and claims
  { id: "9.1", area: 9, tag: "CODE", method: "repo", title: "No affiliate links or undisclosed paid endorsements in the source", basis: "FTC 16 CFR 255; FTC fake reviews rule 16 CFR 465" },
  { id: "9.2", area: 9, tag: "HUMAN", method: "manual", title: "Every absolute claim in the app (private, nobody, never, secure) is true as built", basis: "FTC Act s.5; FTC AI claims guidance" },
  { id: "9.3", area: 9, tag: "CODE", method: "repo", title: "Other companies' product names come with a non-affiliation line, in both languages", basis: "Nominative fair use (New Kids on the Block); Lanham Act s.43(a)" },
  { id: "9.4", area: 9, tag: "LAWYER", method: "manual", title: "Use of other companies' names and marks is nominative and needs no permission", basis: "15 U.S.C. 1125(a); EU TM Reg. Art. 14" },

  // 10. Security
  { id: "10.1", area: 10, tag: "SCAN", method: "http", title: "Security headers on every kind of response (pages, API, errors, MCP, static files), with a strict CSP and one-year HSTS", basis: "OWASP Secure Headers; GDPR Art. 32" },
  { id: "10.2", area: 10, tag: "SCAN", method: "http", title: "/.well-known/security.txt with Contact and a future Expires", basis: "RFC 9116; EU CRA vulnerability handling" },
  { id: "10.3", area: 10, tag: "CODE", method: "repo", title: "Row-level security is on for every table in the public schema", basis: "GDPR Art. 32; Supabase exposure model" },
  { id: "10.4", area: 10, tag: "CODE", method: "repo", title: "No secrets committed to the repository", basis: "GDPR Art. 32; OWASP secrets management" },
  { id: "10.5", area: 10, tag: "SCAN", method: "http", title: "The browser config gives out public keys only", basis: "GDPR Art. 32" },
  { id: "10.6", area: 10, tag: "SCAN", method: "http", title: "Responses don't reveal the server stack or error traces", basis: "OWASP error handling" },
  { id: "10.7", area: 10, tag: "LAWYER", method: "manual", title: "DMCA: designated agent and repeat-infringer policy, since users can share text with friends", basis: "17 U.S.C. 512(c)(2), (i)" },
  { id: "10.8", area: 10, tag: "CODE", method: "repo", title: "Row-level security policies limit browser roles to the owner's own rows", basis: "GDPR Art. 32; Supabase RLS model" },

  // 11. Deletion and export
  { id: "11.1", area: 11, tag: "CODE", method: "repo", title: "Every owner column cascades on account deletion", basis: "GDPR Art. 17; CCPA 1798.105" },
  { id: "11.2", area: 11, tag: "SCAN", method: "account", title: "Export holds every kind of record a synthetic account made", basis: "GDPR Art. 15, 20; CCPA 1798.110, 1798.130" },
  { id: "11.3", area: 11, tag: "SCAN", method: "account", title: "Deleting a synthetic account leaves no rows and kills its tokens", basis: "GDPR Art. 17; CCPA 1798.105" },
  { id: "11.4", area: 11, tag: "SCAN", method: "account", title: "Cancel is not delete: pausing or disconnecting keeps data, and delete needs a typed confirmation", basis: "ROSCA simple cancel; GDPR Art. 17 (no accidental erasure)" },
  { id: "11.5", area: 11, tag: "LAWYER", method: "manual", title: "Backups and logs: how long deleted data lingers, and that the notice says so", basis: "GDPR Art. 5(1)(e), 13(2)(a)" },

  // 12. English and Spanish parity
  { id: "12.1", area: 12, tag: "CODE", method: "repo", title: "Every English string has a translated Spanish twin", basis: "Consumer law: terms in the language offered" },
  { id: "12.2", area: 12, tag: "CODE", method: "repo", title: "Every legal document has a Spanish version", basis: "Same as 12.1, for documents" },
  { id: "12.3", area: 12, tag: "SCAN", method: "browser", title: "Public pages switch fully to Spanish (lang=\"es\")", basis: "WCAG 3.1.1; consumer law" },
  { id: "12.4", area: 12, tag: "CODE", method: "repo", title: "The disclaimer drafts match across languages and each says beta, AI can make mistakes, no guarantees, own risk", basis: "Owner's go-live rule" },
  { id: "12.5", area: 12, tag: "LAWYER", method: "manual", title: "The Spanish legal text says the same as the English, and which one governs", basis: "Contract law; consumer law in Spanish-speaking markets" },
];

export const byId = new Map(CATALOG.map(i => [i.id, i]));
