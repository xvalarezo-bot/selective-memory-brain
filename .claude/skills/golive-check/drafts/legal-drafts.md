# Legal text drafts, for XV and a lawyer

**Every section is a DRAFT tagged [LAWYER].** None of it is legal advice, and none of it is in the app. Words in `{BRACES}` are facts only XV can supply. Where a draft states how the app works, it says what the code does today; the lawyer checks that the promise is one XV wants to make.

Each section names the checklist item it answers.

## 1. Training use (item 4.4) [LAWYER]

- EN: We don't use your memories to train AI models. The AI apps you connect see the memories they are given, under their own terms.
- ES: No usamos tus recuerdos para entrenar modelos de IA. Las apps de IA que conectes ven los recuerdos que reciben, según sus propias condiciones.
- For the lawyer: if the server runs with `EMBED_PROVIDER=openai`, cue and message text goes to OpenAI's embeddings API (docs/PRIVACY.md says so). Name OpenAI here too in that case.

## 2. Minimum age (item 8.1, decided in 8.2) [LAWYER]

- EN: You must be at least {MIN_AGE} years old to use Selective Memory.
- ES: Debes tener al menos {MIN_AGE} años para usar Selective Memory.
- For the lawyer: pick {MIN_AGE} for the markets in scope (EU member states set 13 to 16; COPPA turns on 13).

## 3. Who runs the service (item 6.6) [LAWYER]

- EN: Selective Memory is run by {OPERATOR_LEGAL_NAME}, {POSTAL_ADDRESS}. Contact: {CONTACT_EMAIL}.
- ES: Selective Memory es un servicio de {OPERATOR_LEGAL_NAME}, {POSTAL_ADDRESS}. Contacto: {CONTACT_EMAIL}.

## 4. What stays after you delete your account (item 11.5) [LAWYER]

- EN: When you delete your account, your memories and everything linked to them are deleted at once. Copies a friend already accepted stay theirs. Backups that hold your data are deleted within {BACKUP_DAYS} days, and server logs within {LOG_DAYS} days.
- ES: Cuando eliminas tu cuenta, tus recuerdos y todo lo vinculado a ellos se eliminan en el acto. Las copias que un amigo ya aceptó siguen siendo suyas. Las copias de seguridad con tus datos se eliminan en un plazo de {BACKUP_DAYS} días, y los registros del servidor en {LOG_DAYS} días.
- For the lawyer: the backups bucket used for the migration has a 90-day delete rule, and its long-term retention is still open. Some rows keep a cleared account id instead of being deleted (see item 11.1 in the report).

## 5. Pausing is not deleting (item 11.4) [LAWYER]

- EN: Pausing memory or disconnecting an app keeps everything. Only "Delete my account" deletes your data.
- ES: Pausar la memoria o desconectar una app no borra nada. Solo "Eliminar mi cuenta" borra tus datos.

## 6. Breach and incident plan outline (items 1.4, 1.5) [LAWYER]

A plan to put in `docs/INCIDENT-RESPONSE.md`. The lawyer fills in the deadlines that apply.

1. Who decides: {INCIDENT_OWNER}. Backup person: {BACKUP_OWNER}.
2. Contain: revoke the keys involved (Supabase, Cloud Run, OAuth), pause sign-in if needed, keep logs.
3. Assess: what data, whose, how many accounts, since when.
4. Tell: the supervisory authority within {DEADLINE} where GDPR applies; affected people without undue delay where the risk is high; US state notices as the lawyer lists them.
5. Record every incident, even ones that needed no notice.

## 7. Terms of service outline (item 12.2) [LAWYER]

Headings only; the lawyer writes the text, in English and Spanish:
1. Who we are (section 3 above). 2. Beta: what that means, no uptime promise. 3. Your account and minimum age (section 2). 4. Your content: you own it, you give us only what is needed to run the service. 5. Sharing with friends: what happens once a friend accepts. 6. Acceptable use. 7. Connected AI apps: their own terms apply. 8. Ending: delete any time; what stays (section 4). 9. Warranty disclaimer and limits. 10. Governing law and which language governs. 11. Changes to these terms. 12. Contact.

## 8. Copyright notices (item 10.7) [LAWYER]

- EN: To report content that infringes your copyright, write to {DMCA_AGENT_EMAIL} with the details 17 U.S.C. 512(c)(3) asks for.
- ES: Para denunciar contenido que infrinja tus derechos de autor, escribe a {DMCA_AGENT_EMAIL} con los datos que pide la ley.
- For the lawyer: whether to register a DMCA agent with the US Copyright Office depends on whether friend sharing makes this a host of others' content.

## 9. What the privacy notice must cover (item 1.7) [LAWYER]

Headings only; the lawyer writes the text, in English and Spanish (`docs/PRIVACY.md` and `docs/PRIVACY.es.md`). The scanner looks for each topic in both files:
1. Last updated: {DATE}. 2. What is stored and why. 3. Your rights: access, correction, export, deletion, objection, and how to use them. 4. How long each kind of data is kept (section 4 above). 5. Who receives it: each processor or service provider, what for, and where. 6. The legal basis for each use. 7. Contact (section 3 above). 8. How to complain to a data protection authority. 9. Cookies and browser storage (section 11 below).

## 10. Not sold or shared (item 2.6) [LAWYER]

- EN: We never sell or share your personal data, for advertising or for anything else.
- ES: Nunca vendemos ni compartimos tus datos personales, ni para publicidad ni para nada más.
- For the lawyer: this is true only while the app has no trackers (item 2.5). If trackers are ever added, this sentence must go and a Do Not Sell or Share link must be added instead.

## 11. Cookies and browser storage (item 2.7) [LAWYER]

- EN: Selective Memory keeps only what it needs to work in your browser: {NAME}: {PURPOSE}, kept {HOW_LONG}. It sets no advertising or analytics cookies.
- ES: Selective Memory solo guarda en tu navegador lo que necesita para funcionar: {NAME}: {PURPOSE}, se conserva {HOW_LONG}. No usa cookies de publicidad ni de analítica.
- For XV: item 2.7 in the report lists every cookie and storage key the scan saw, signed out and signed in. List each one here. A name that holds the project id may be written with `<project>` in its place.

## 12. Accessibility statement (item 5.4) [LAWYER]

- EN: We aim for Selective Memory to meet WCAG 2.1 level AA. Known gaps: {KNOWN_GAPS}. If something stops you from using it, write to {CONTACT_EMAIL} and we'll reply within {DAYS} days.
- ES: Queremos que Selective Memory cumpla las WCAG 2.1 nivel AA. Problemas conocidos: {KNOWN_GAPS}. Si algo te impide usarlo, escribe a {CONTACT_EMAIL} y te responderemos en un plazo de {DAYS} días.
