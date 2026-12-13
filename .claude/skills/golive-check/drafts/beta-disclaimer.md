# Beta disclaimer: drafts

**Status: DRAFT, waiting on lawyer review [LAWYER].** Not legal advice. Not wired into the app: a separate PR adds them once XV and the lawyer approve the wording (checklist items 4.1, 4.3, 4.6, 4.7 and 12.4).

The words below are the same as `beta-disclaimer.json`, which the scanner reads; a test keeps them in step. Tone: calm and short. Every draft says four things in both languages: it's a beta, AI can make mistakes, there are no guarantees, and you use it at your own risk (item 12.4 checks each one). Each one links to the Privacy Policy and the Terms, which don't exist yet as public pages (item 1.6). The links point at `/legal/privacy` and `/legal/terms` as placeholders.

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
2. Should the sign-in line ask for a tick ("I agree to the Terms") or is a link before "Create account" enough where you plan to launch? (No box is drafted; ticking one would be the user's act.)
3. Does "the AI apps you connect can make mistakes" describe the service fairly, given the service stores memories and the connected apps write them?
4. Does the Spanish need a regional variant (Spain vs Latin America)?
