# Beta disclaimer: drafts

**Status: in the app since 2026-12-13, on the owner's go for the beta; no lawyer review yet [LAWYER].** Not legal advice. The app shows these words exactly (web/src/i18n.ts, `beta.*`), and each accept is recorded with the version in src/disclaimer.ts. Change this file, `beta-disclaimer.json`, the app strings and that version together (checklist items 4.1, 4.3, 4.6, 4.7, 4.8 and 12.4).

The words below are the same as `beta-disclaimer.json`, which the scanner reads; a test keeps them in step. Tone: calm and short. Every draft says four things in both languages: it's a beta, AI can make mistakes, there are no guarantees, and you use it at your own risk (item 12.4 checks each one). Each one links to the Privacy Policy and the Terms, which the app serves as public pages at `/legal/privacy` and `/legal/terms` (from docs/PRIVACY.md and docs/TERMS.md, with Spanish twins).

A screen passes 4.1, 4.3 or 4.7 only when it shows these exact words for its language, with both links. Change the words here and the scanner checks the new ones.

## Sign-in page

- EN: Selective Memory is in beta. The AI apps you connect can make mistakes, and the service comes with no guarantees, so use it at your own risk and keep your own copy of anything important. Please read the Privacy Policy and Terms.
- ES: Selective Memory está en beta. Las apps de IA que conectes pueden cometer errores y el servicio no ofrece garantías, así que úsalo bajo tu propia responsabilidad y guarda tu propia copia de lo importante. Lee la Política de privacidad y los Términos.

## MCP consent screen (under the access choices)

- EN: This is a beta service with no guarantees, and you use it at your own risk. The AI app you approve can make mistakes and can reach your memories as shown above; you can disconnect it at any time. See the Privacy Policy and Terms.
- ES: Este es un servicio en beta, sin garantías, que usas bajo tu propia responsabilidad. La app de IA que apruebes puede cometer errores y acceder a tus recuerdos como se indica arriba; puedes desconectarla cuando quieras. Consulta la Política de privacidad y los Términos.

## Main screen after sign-in (a quiet line, not a pop-up)

- EN: Beta: AI apps can make mistakes, and Selective Memory comes with no guarantees. Use it at your own risk, and export your memories now and then to keep a copy. Privacy Policy · Terms
- ES: Beta: las apps de IA pueden cometer errores y Selective Memory no ofrece garantías. Úsalo bajo tu propia responsabilidad y exporta tus recuerdos de vez en cuando para guardar una copia. Política de privacidad · Términos

## Questions for the lawyer

1. Is "no guarantees" with "at your own risk" enough on screen, or should each line point to a warranty disclaimer in the Terms?
2. The app now asks for an explicit accept (a box the person ticks on the sign-in form and the consent screen, an Accept button on the main screen) and records who accepted which version, when, where and in which language. Is that enough as consent to the Terms where you plan to launch?
3. Does "the AI apps you connect can make mistakes" describe the service fairly, given the service stores memories and the connected apps write them?
4. Does the Spanish need a regional variant (Spain vs Latin America)?
