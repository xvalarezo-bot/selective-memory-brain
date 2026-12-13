// Fixture repositories for the scanner's own tests, written to a temporary
// folder at test time. "bad" plants a violation for each CODE item; "good"
// should pass them. Planted secrets are assembled here at run time, so no
// secret-shaped string is ever committed.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fakeJwt } from "./site.js";

export const FIXTURE_REPO_OPTIONS = {
  privacyDocs: ["docs/PRIVACY.md"],
  i18nModule: "web/src/i18n.ts",
  disclaimerFile: "drafts/beta-disclaimer.json",
};

// The good drafts say all four required points in both languages, in 45 words or fewer.
const disclaimer = () => JSON.stringify({
  status: "DRAFT, waiting on lawyer review",
  screens: Object.fromEntries(["signin", "mcp_consent", "main"].map(s => [s, {
    en: { text: `Fixture Memory (${s}) is in beta. AI apps can make mistakes, there are no guarantees, and you use it at your own risk.`, links: { privacy: "/legal/privacy", terms: "/legal/terms" } },
    es: { text: `Fixture Memory (${s}) está en beta. Las apps de IA pueden cometer errores, sin garantías, y lo usas bajo tu propia responsabilidad.`, links: { privacy: "/legal/privacy", terms: "/legal/terms" } },
  }])),
}, null, 2);

const PRIVACY_EN = `# Privacy

Last updated: 2026-01-01.

## What is stored

Your email and the memories you save, in Supabase.

We don't use your memories to train AI models. We never sell or share your personal data.

## Your rights

You have the right to access, correct, export and delete your data.

## How long we keep it

We keep your memories until you delete them; backups are kept for 30 days.

## Who receives it

Our processors: Supabase (database) and Google Cloud (hosting).

## Legal basis

Performance of our contract with you.

## Contact and complaints

Contact: privacy@example.com. You can also complain to your data protection authority.

## Browser storage

- lang: remembers your language choice.

You must be at least 16 years old.
`;

const PRIVACY_ES = `# Privacidad

Última actualización: 2026-01-01.

## Qué guardamos

Tu correo y tus recuerdos, en Supabase. Nunca vendemos ni compartimos tus datos.

## Tus derechos

Puedes acceder, corregir, exportar y borrar tus datos.

## Cuánto tiempo

Conservamos tus recuerdos hasta que los borres.

## Quién los recibe

Proveedores: Supabase y Google Cloud.

## Base legal

Ejecución del contrato contigo.

## Contacto y reclamaciones

Contacto: privacy@example.com. Puedes presentar una reclamación ante la autoridad de protección de datos.

Debes tener al menos 16 años.
`;

export function writeFixtureRepo(dir: string, profile: "bad" | "good") {
  const put = (rel: string, body: string) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), body); };
  if (profile === "good") {
    put("package.json", JSON.stringify({ name: "fixture", dependencies: { express: "5.0.0" } }));
    put("docs/PRIVACY.md", PRIVACY_EN);
    put("docs/PRIVACY.es.md", PRIVACY_ES);
    put("docs/ACCESSIBILITY.md", "# Accessibility statement\n\nWe aim for WCAG 2.1 AA. Report a barrier to hello@example.com.\n");
    put("docs/TERMS.md", "# Terms\n\nBeta service.\n");
    put("docs/TERMS.es.md", "# Términos\n\nServicio en beta.\n");
    put("docs/INCIDENT-RESPONSE.md", "# Incident response\n\nWho decides, how to contain, who to tell.\n");
    put("web/src/i18n.ts", `export const STRINGS = {
  en: { hello: "Welcome back", apps: "Works with Claude and ChatGPT. An independent project, not affiliated with these companies.", n: (k: number) => k + " memories" },
  es: { hello: "Bienvenido de nuevo", apps: "Funciona con Claude y ChatGPT. Un proyecto independiente, sin afiliación con estas empresas.", n: (k: number) => k + " recuerdos" },
};
`);
    put("web/src/fonts/inter.woff2", "fixture font bytes");
    put("web/src/fonts/OFL.txt", "SIL Open Font License 1.1 (fixture)");
    put("supabase/migrations/20260101000000_init.sql", `create table public.memories (
  id uuid primary key,
  owner_id uuid not null references auth.users (id)
    on delete cascade,
  text text not null
);
alter table public.memories enable row level security;
create policy "owner reads" on public.memories for select to authenticated using (owner_id = (select auth.uid()));
create policy "owner writes" on public.memories for insert to authenticated with check (owner_id = (select auth.uid()));
`);
    put("drafts/beta-disclaimer.json", disclaimer());
    return;
  }

  // bad
  put("package.json", JSON.stringify({ name: "fixture", dependencies: { express: "5.0.0", "posthog-js": "1.0.0", stripe: "1.0.0", twilio: "1.0.0", "@mailchimp/mailchimp_marketing": "1.0.0" } }));
  put("docs/PRIVACY.md", "# Privacy\n\nWe care about your privacy.\n");
  put("web/index.html", `<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">\n<script src="https://cdn.userway.org/widget.js" data-account="FIXTURE"></script>\n`);
  put("web/src/track.ts", `declare const gtag: (...a: unknown[]) => void;\nexport const go = () => gtag("event", "signup");\n`);
  put("web/src/i18n.ts", `export const STRINGS = {
  en: { hello: "Welcome back", bye: "See you soon", apps: "Works with Claude and ChatGPT.", buy: "Get the book https://amzn.to/fixture" },
  es: { hello: "Welcome back", apps: "Funciona con Claude y ChatGPT.", buy: "Compra el libro https://amzn.to/fixture" },
};
`);
  put("web/src/fonts/inter.woff2", "fixture font bytes");
  // A planted service-role JWT and a planted AWS-style key id, built here so neither is in the repo.
  put("src/config.ts", `export const key = "${fakeJwt("service_role")}";\nexport const aws = "${["AK", "IA"].join("")}${"FIXTURE0".repeat(2)}";\n`);
  put(".env.production", "SECRET=fixture\n");
  put("supabase/migrations/20260101000000_init.sql", `create table public.memories (
  id uuid primary key,
  owner_id uuid not null references auth.users (id),
  text text not null
);
create table public.notes (
  id uuid primary key,
  owner_id uuid references auth.users (id) on delete set null
);
alter table public.notes enable row level security;
create policy "anyone" on public.notes for select using (true);
`);
  put("drafts/beta-disclaimer.json", JSON.stringify({ status: "DRAFT", screens: { signin: { en: { text: "Beta.", links: { privacy: "/p" } }, es: { text: "Beta.", links: { privacy: "/p" } } } } }));
}
