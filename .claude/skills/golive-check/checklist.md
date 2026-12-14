# Go-live checklist

Generated from `scanner/catalog.ts`; a unit test fails if the two differ. Tags: **[SCAN]** checked against a running site, **[CODE]** checked in the repo, **[HUMAN]** a person decides, **[LAWYER]** a lawyer decides. The scanner never passes a [HUMAN] or [LAWYER] item.

## 1. Which laws apply (GDPR, CCPA, state privacy, breach notice)

- **1.1** [CODE] A data inventory exists: the privacy notice says what personal data is stored _(GDPR Art. 13/30; CCPA notice at collection)_
- **1.2** [LAWYER] Does GDPR (EU/EEA) or UK GDPR apply? Sign-up is open to anyone, in English and Spanish _(GDPR Art. 3(2) targeting; UK GDPR)_
- **1.3** [LAWYER] Do CCPA/CPRA or other US state privacy laws apply (revenue and volume thresholds)? _(Cal. Civ. Code 1798.140(d); state comprehensive privacy laws)_
- **1.4** [CODE] A written breach / incident response plan is in the repo, or kept private and signed off _(GDPR Art. 33-34; US state breach laws)_
- **1.5** [LAWYER] Breach notice duties and deadlines (72 hours under GDPR; state laws) are mapped to the plan _(GDPR Art. 33(1); state breach statutes)_
- **1.6** [SCAN] The sign-in page links to a privacy policy and terms that open without signing in _(GDPR Art. 13; CalOPPA (Bus. & Prof. Code 22575))_
- **1.7** [CODE] The privacy notice covers rights, retention, recipients, legal basis, contact, complaints and its date, in each language it exists in _(GDPR Art. 13-14; CCPA 1798.100, 1798.130; CalOPPA)_

## 2. Trackers and consent (pre-consent, GPC, reject as easy as accept)

- **2.1** [SCAN] No third-party requests before consent (fresh profile, no clicks) _(ePrivacy Art. 5(3); GDPR Art. 6-7)_
- **2.2** [SCAN] No tracking cookies or storage before consent _(ePrivacy Art. 5(3))_
- **2.3** [SCAN] Global Privacy Control is honored: no trackers load with GPC on _(CCPA regs 7025; Colorado and other state opt-out signals)_
- **2.4** [SCAN] Rejecting is as easy as accepting, and reject really stops trackers _(EDPB cookie banner taskforce; CNIL; CPRA dark patterns 7004)_
- **2.5** [CODE] No analytics, ads or session-replay SDK in dependencies or source _(ePrivacy Art. 5(3); CCPA 'sale/share')_
- **2.6** [CODE] The privacy notice says personal data isn't sold or shared, or the app offers a Do Not Sell or Share link _(CCPA 1798.120, 1798.135; CPRA 'share')_
- **2.7** [SCAN] Every cookie and browser-storage key the app sets is listed in the privacy notice _(ePrivacy Art. 5(3); GDPR Art. 13; CNIL cookie guidance)_
- **2.8** [CODE] Wherever consent is asked, it is per purpose, recorded, and can be withdrawn as easily as given _(GDPR Art. 7(1), 7(3); EDPB Guidelines 05/2020)_

## 3. Fonts, CDNs and third-party origins (self-hosting, CSP, privacy notice)

- **3.1** [SCAN] Fonts and scripts load from this site only (no font or script CDN) _(LG Munchen I 3 O 17493/20 (Google Fonts); GDPR Art. 44)_
- **3.2** [CODE] No font or CDN address in the web source _(Same as 3.1, checked in code)_
- **3.3** [SCAN] Every outside origin the CSP allows is named in the privacy notice _(GDPR Art. 13(1)(e) recipients)_
- **3.4** [SCAN] Every outside origin a page contacts is allowed by the CSP and named in the privacy notice _(GDPR Art. 13(1)(e); CSP consistency)_
- **3.5** [CODE] Self-hosted font files ship with their licenses _(SIL Open Font License 1.1)_

## 4. AI disclosure (EU AI Act Art. 50, California bot law, training use, MCP OAuth consent)

- **4.1** [SCAN] The sign-in page shows the beta disclaimer, with privacy and terms links, in English and Spanish _(FTC Act s.5 (deception); owner's go-live rule)_
- **4.2** [SCAN] MCP OAuth consent names the app and its access, has Deny, and never approves on its own _(OAuth 2.1 / RFC 9700 consent; GDPR Art. 7)_
- **4.3** [SCAN] The main screen after sign-in shows the beta disclaimer, with privacy and terms links, in English and Spanish _(Owner's go-live rule)_
- **4.4** [CODE] The privacy notice says whether memory data is used to train AI models _(FTC guidance on AI training disclosures; GDPR Art. 13)_
- **4.5** [LAWYER] Do EU AI Act Art. 50 transparency duties or the California bot law apply? _(EU AI Act Art. 50 (from Aug 2026); Bus. & Prof. Code 17940-17943)_
- **4.6** [HUMAN] The owner approved the beta disclaimer wording in English and Spanish _(Owner's go-live rule)_
- **4.7** [SCAN] The MCP app-connection consent screen shows the beta disclaimer, with privacy and terms links, in English and Spanish _(Owner's go-live rule; FTC Act s.5 (deception); GDPR Art. 7)_
- **4.8** [SCAN] Accepting the beta disclaimer is an explicit act, an app can't be approved without it, and the app records who accepted which version, when, on which screen and in which language _(Owner's go-live rule; GDPR Art. 7(1) (able to show consent))_

## 5. Accessibility (WCAG 2.1 AA)

- **5.1** [SCAN] Public pages have no axe WCAG 2.1 A/AA violations (English and Spanish) _(WCAG 2.1 AA; ADA Title III; EU EAA (EN 301 549))_
- **5.2** [SCAN] Signed-in screens have no axe WCAG 2.1 A/AA violations _(WCAG 2.1 AA)_
- **5.3** [HUMAN] Keyboard-only, screen reader and 200% zoom walkthrough of sign-in, consent and main screens _(WCAG 2.1 AA (axe finds only part of it))_
- **5.4** [CODE] An accessibility statement says what is supported and how to report a barrier _(EU EAA (Directive 2019/882) Annex V; EN 301 549)_
- **5.5** [CODE] No accessibility overlay widget _(FTC v. accessiBe (2025); overlays don't make a site meet WCAG)_

## 6. Subscriptions and selling (ROSCA, state auto-renewal, EU withdrawal, VAT, trader identity)

- **6.1** [CODE] Billing or subscription code: is there any? _(Gate for 6.2-6.5)_
- **6.2** [LAWYER] ROSCA / FTC negative option: clear terms before billing, express consent, simple cancel _(15 U.S.C. 8403; FTC Act s.5 negative-option enforcement)_
- **6.3** [LAWYER] State auto-renewal laws, including online click-to-cancel _(Cal. Bus. & Prof. Code 17600-17606; NY GBL 527-a)_
- **6.4** [LAWYER] EU 14-day withdrawal right and the digital-content waiver _(Consumer Rights Directive 2011/83/EU Art. 9, 16(m))_
- **6.5** [LAWYER] VAT / OSS registration and prices shown with VAT _(EU VAT Directive; OSS scheme)_
- **6.6** [SCAN] A public page names who runs the service and how to contact them _(eCommerce Directive Art. 5; DSA Art. 11-12; CRD Art. 6)_
- **6.7** [CODE] Once there is billing: an online cancel path and the renewal terms are in the app, in both languages _(ROSCA 15 U.S.C. 8403; Cal. Bus. & Prof. Code 17602; FTC negative option)_

## 7. Email and texting (CAN-SPAM, SPF, DKIM, DMARC, TCPA)

- **7.1** [CODE] What email the app sends: sign-in only, or marketing too _(CAN-SPAM 15 U.S.C. 7702(2) commercial vs transactional)_
- **7.2** [SCAN] SPF record on the sending domain _(RFC 7208; Gmail/Yahoo bulk sender rules)_
- **7.3** [SCAN] DKIM key published for the sending domain _(RFC 6376)_
- **7.4** [SCAN] DMARC policy on the sending domain _(RFC 7489; Gmail/Yahoo bulk sender rules)_
- **7.5** [CODE] SMS or phone-call code: is there any? _(Gate for TCPA (47 U.S.C. 227))_
- **7.6** [LAWYER] CAN-SPAM and TCPA duties for any planned marketing mail or texts _(15 U.S.C. 7704; 47 U.S.C. 227)_
- **7.7** [CODE] Once there is marketing mail: its templates carry an unsubscribe link and a postal address _(CAN-SPAM 15 U.S.C. 7704(a)(3), (a)(5))_

## 8. Children and age (COPPA, EU digital age of consent)

- **8.1** [CODE] Sign-up or terms state a minimum age, in English and Spanish _(COPPA 16 CFR 312; GDPR Art. 8)_
- **8.2** [LAWYER] COPPA (directed to children / actual knowledge) and EU member-state ages 13-16 _(16 CFR 312.2; GDPR Art. 8(1))_

## 9. Advertising and claims (FTC endorsements, claims, other companies' names)

- **9.1** [CODE] No affiliate links or undisclosed paid endorsements in the source _(FTC 16 CFR 255; FTC fake reviews rule 16 CFR 465)_
- **9.2** [HUMAN] Every absolute claim in the app (private, nobody, never, secure) is true as built _(FTC Act s.5; FTC AI claims guidance)_
- **9.3** [CODE] Other companies' product names come with a non-affiliation line, in both languages _(Nominative fair use (New Kids on the Block); Lanham Act s.43(a))_
- **9.4** [LAWYER] Use of other companies' names and marks is nominative and needs no permission _(15 U.S.C. 1125(a); EU TM Reg. Art. 14)_

## 10. Security (headers on every response, RLS, secrets, security.txt, DMCA)

- **10.1** [SCAN] Security headers on every kind of response (pages, API, errors, MCP, static files), with a strict CSP and one-year HSTS _(OWASP Secure Headers; GDPR Art. 32)_
- **10.2** [SCAN] /.well-known/security.txt with Contact and a future Expires _(RFC 9116; EU CRA vulnerability handling)_
- **10.3** [CODE] Row-level security is on for every table in the public schema _(GDPR Art. 32; Supabase exposure model)_
- **10.4** [CODE] No secrets committed to the repository _(GDPR Art. 32; OWASP secrets management)_
- **10.5** [SCAN] The browser config gives out public keys only _(GDPR Art. 32)_
- **10.6** [SCAN] Responses don't reveal the server stack or error traces _(OWASP error handling)_
- **10.7** [LAWYER] DMCA: designated agent and repeat-infringer policy, since users can share text with friends _(17 U.S.C. 512(c)(2), (i))_
- **10.8** [CODE] Row-level security policies limit browser roles to the owner's own rows _(GDPR Art. 32; Supabase RLS model)_

## 11. Deletion and export (cascade, export completeness, cancel is not delete)

- **11.1** [CODE] Every owner column cascades on account deletion _(GDPR Art. 17; CCPA 1798.105)_
- **11.2** [SCAN] Export holds every kind of record a synthetic account made _(GDPR Art. 15, 20; CCPA 1798.110, 1798.130)_
- **11.3** [SCAN] Deleting a synthetic account leaves no rows and kills its tokens _(GDPR Art. 17; CCPA 1798.105)_
- **11.4** [SCAN] Cancel is not delete: pausing or disconnecting keeps data, and delete needs a typed confirmation _(ROSCA simple cancel; GDPR Art. 17 (no accidental erasure))_
- **11.5** [LAWYER] Backups and logs: how long deleted data lingers, and that the notice says so _(GDPR Art. 5(1)(e), 13(2)(a))_

## 12. English and Spanish legal parity

- **12.1** [CODE] Every English string has a translated Spanish twin _(Consumer law: terms in the language offered)_
- **12.2** [CODE] Every legal document has a Spanish version _(Same as 12.1, for documents)_
- **12.3** [SCAN] Public pages switch fully to Spanish (lang="es") _(WCAG 3.1.1; consumer law)_
- **12.4** [CODE] The disclaimer drafts match across languages and each says beta, AI can make mistakes, no guarantees, own risk _(Owner's go-live rule)_
- **12.5** [LAWYER] The Spanish legal text says the same as the English, and which one governs _(Contract law; consumer law in Spanish-speaking markets)_
