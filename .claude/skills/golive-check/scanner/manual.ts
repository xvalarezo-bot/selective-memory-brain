// Evidence for HUMAN and LAWYER items. These never get a verdict here: report.ts
// turns every one into "review". What this adds is what the reviewer should look at.
import { Repo, appSource, docsFile, where } from "./files.js";
import type { Result } from "./types.js";

const ref = (results: Record<string, Result>, id: string) => results[id] ? `${id}: ${results[id].status} — ${results[id].summary}` : `${id}: not run`;

export function manualEvidence(root: string, results: Record<string, Result>): Record<string, Result> {
  const repo = new Repo(root);
  const g = (re: RegExp, f: (p: string) => boolean = p => appSource(p) || docsFile(p), n = 6) => repo.grep(re, f).slice(0, n).map(where);
  const review = (summary: string, evidence: string[]): Result => ({ status: "review", summary, evidence });
  return {
    "1.2": review("Facts for the GDPR question.", [
      ...g(/\b(es|español|spanish)\b.*\b(lang|LANGS)\b|LANGS\s*=/i, p => /^web\/src\/i18n\.ts$/.test(p), 2),
      ...g(/sign ?up|create account|signUp\(/i, p => /^web\/src\//.test(p), 3),
      "Question for the owner: will people in the EU, EEA or UK be able to sign up, and is the Spanish version aimed at Spain?",
    ]),
    "1.3": review("Owner facts decide this.", ["Questions for the owner: yearly revenue; how many California (and other state) residents' data per year; any selling or sharing of data (the scan found none: see 2.5)."]),
    "1.5": review("The lawyer maps notice duties onto the plan.", [ref(results, "1.4")]),
    "4.5": review("Facts for the AI Act and bot-law question.", [
      "As built (check): the service stores memories for the AI apps a person connects, and no model here writes text to people.",
      ...g(/EMBED_PROVIDER|openai/i, p => /^(src\/embeddings\.ts|docs\/PRIVACY\.md)$/.test(p), 4),
      ref(results, "4.4"),
    ]),
    "4.6": review("The owner reads and approves the drafts.", [".claude/skills/golive-check/drafts/beta-disclaimer.md", ref(results, "12.4")]),
    "5.3": review("A person does the walkthrough axe can't.", ["Screens: sign-in (EN/ES), OAuth consent, main screen, Privacy & data, delete account.", ref(results, "5.1"), ref(results, "5.2")]),
    "6.2": review("Applies once there is billing.", [ref(results, "6.1")]),
    "6.3": review("Applies once there is billing.", [ref(results, "6.1")]),
    "6.4": review("Applies once there is billing to EU consumers.", [ref(results, "6.1")]),
    "6.5": review("Applies once there is billing.", [ref(results, "6.1")]),
    "7.6": review("Applies to any marketing mail or texts.", [ref(results, "7.1"), ref(results, "7.5")]),
    "8.2": review("The lawyer picks the minimum age.", [ref(results, "8.1")]),
    "9.4": review("Names of other companies used in the app.", [...g(/\b(Claude|ChatGPT|Gemini|Grok|Muse|OpenAI)\b/, p => /^web\/src\/i18n\.ts$/.test(p), 4), ref(results, "9.3")]),
    "10.7": review("Users can send text to friends, so others' content can pass through.", [...g(/share|friend/i, p => /^src\/shares\.ts$/.test(p), 2), "No DMCA agent or copyright contact found in the docs." + (g(/dmca|copyright (agent|notice|complaint)/i, docsFile).length ? " (wording found: check it)" : "")]),
    "11.5": review("What lingers after deletion.", [ref(results, "11.1"), ...g(/backup|retention|retain|log(s|ging)? (are|is) kept/i, docsFile, 6)]),
    "12.5": review("The lawyer compares the two languages.", [ref(results, "12.1"), ref(results, "12.2")]),
  };
}
