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

const disclaimer = (es: (s: string) => string) => JSON.stringify({
  status: "DRAFT, waiting on lawyer review",
  screens: Object.fromEntries(["signin", "mcp_consent", "main"].map(s => [s, {
    en: { text: `Fixture Memory is in beta (${s}).`, links: { privacy: "/legal/privacy", terms: "/legal/terms" } },
    es: { text: es(`Fixture Memory está en beta (${s}).`), links: { privacy: "/legal/privacy", terms: "/legal/terms" } },
  }])),
}, null, 2);

export function writeFixtureRepo(dir: string, profile: "bad" | "good") {
  const put = (rel: string, body: string) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), body); };
  if (profile === "good") {
    put("package.json", JSON.stringify({ name: "fixture", dependencies: { express: "5.0.0" } }));
    put("docs/PRIVACY.md", "# Privacy\n\n## What is stored\n\nYour email and the memories you save, in Supabase.\n\nWe don't use your memories to train AI models.\n\nYou must be at least 16 years old.\n");
    put("docs/PRIVACY.es.md", "# Privacidad\n\n## Qué guardamos\n\nTu correo y tus recuerdos, en Supabase.\n\nDebes tener al menos 16 años.\n");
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
`);
    put("drafts/beta-disclaimer.json", disclaimer(s => s));
    return;
  }

  // bad
  put("package.json", JSON.stringify({ name: "fixture", dependencies: { express: "5.0.0", "posthog-js": "1.0.0", stripe: "1.0.0", twilio: "1.0.0" } }));
  put("docs/PRIVACY.md", "# Privacy\n\nWe care about your privacy.\n");
  put("web/index.html", `<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">\n`);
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
`);
  put("drafts/beta-disclaimer.json", JSON.stringify({ status: "DRAFT", screens: { signin: { en: { text: "Beta.", links: { privacy: "/p" } }, es: { text: "Beta.", links: { privacy: "/p" } } } } }));
}
