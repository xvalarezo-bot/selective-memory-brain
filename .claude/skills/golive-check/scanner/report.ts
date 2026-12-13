// Turns results into findings and writes the report. The rule that an automated
// run never passes a HUMAN or LAWYER item lives here, in one place.
import { CATALOG } from "./catalog.js";
import { AREAS, type Finding, type Result, type SignOff, type Status } from "./types.js";

export function toFindings(results: Record<string, Result>, signOffs: SignOff[] = []): { findings: Finding[]; notes: string[] } {
  const notes: string[] = [];
  const signed = new Map(signOffs.map(s => [s.id, s]));
  const findings = CATALOG.map(item => {
    const r: Result = results[item.id] ?? { status: "not_run", summary: "This run didn't reach it.", evidence: [] };
    let f: Finding = { ...item, ...r, evidence: [...r.evidence] };
    if (item.tag === "HUMAN" || item.tag === "LAWYER") {
      if (f.status !== "review") {
        // Whatever the evidence says, a person decides.
        f = { ...f, status: "review", summary: `${f.status === "not_run" ? "" : "Evidence gathered; "}${item.tag === "LAWYER" ? "a lawyer" : "a person"} decides. ${f.summary}`.trim() };
      }
      const s = signed.get(item.id);
      if (s) f = { ...f, status: "signed_off", summary: `Signed off by ${s.by} on ${s.date}.${s.note ? ` ${s.note}` : ""}`, evidence: [...f.evidence, "sign-off recorded by a person in the sign-offs file, not by the scanner"] };
    } else if (signed.has(item.id)) {
      notes.push(`Ignored a sign-off for ${item.id}: ${item.tag} items pass only on the scanner's own evidence.`);
    }
    return f;
  });
  for (const id of signed.keys()) if (!CATALOG.some(i => i.id === id)) notes.push(`Ignored a sign-off for unknown item ${id}.`);
  return { findings, notes };
}

export function counts(findings: Finding[]): Record<Status, number> {
  const c: Record<Status, number> = { pass: 0, fail: 0, warn: 0, info: 0, review: 0, not_run: 0, signed_off: 0 };
  for (const f of findings) c[f.status]++;
  return c;
}

export function verdict(findings: Finding[]): { ready: boolean; line: string } {
  const c = counts(findings);
  if (!c.fail && !c.review && !c.not_run) return { ready: true, line: `Ready: no automated failures, nothing left unchecked, and every person and lawyer item is signed off${c.warn ? ` (${c.warn} warnings to read)` : ""}.` };
  const parts = [c.fail && `${c.fail} automated ${c.fail === 1 ? "failure" : "failures"}`, c.review && `${c.review} ${c.review === 1 ? "item waits" : "items wait"} on a person or lawyer`, c.not_run && `${c.not_run} not run here`].filter(Boolean);
  return { ready: false, line: `Not ready: ${parts.join(", ")}.` };
}

const LABEL: Record<Status, string> = { pass: "PASS", fail: "FAIL", warn: "WARN", info: "INFO", review: "REVIEW", not_run: "NOT RUN", signed_off: "SIGNED OFF" };

export interface RunInfo { startedAt: string; target: string | null; repo: string; commit: string | null; ran: string[]; skipped: string[]; notes: string[] }

export function markdown(findings: Finding[], info: RunInfo): string {
  const c = counts(findings);
  const v = verdict(findings);
  const L: string[] = [];
  L.push("# Go-live check report", "");
  L.push(v.line, "");
  L.push(`- Run: ${info.startedAt}`, `- Target: ${info.target ?? "none (repository checks only)"}`, `- Repository: ${info.repo}${info.commit ? ` at ${info.commit}` : ""}`);
  L.push(`- Ran: ${info.ran.join(", ") || "nothing"}`);
  if (info.skipped.length) L.push(`- Not run here: ${info.skipped.join("; ")}`);
  L.push(`- Results: ${(Object.keys(LABEL) as Status[]).filter(s => c[s]).map(s => `${c[s]} ${LABEL[s].toLowerCase()}`).join(", ")}`, "");
  L.push("This report proposes fixes; it changes nothing. Items tagged HUMAN or LAWYER never pass on their own: a person records a sign-off. Nothing here is legal advice.", "");
  for (const n of info.notes) L.push(`> ${n}`);
  if (info.notes.length) L.push("");

  const fails = findings.filter(f => f.status === "fail");
  if (fails.length) {
    L.push("## Fix first", "");
    for (const f of fails) L.push(`- **${f.id}** ${f.title}: ${f.summary}`);
    L.push("");
  }
  const people = findings.filter(f => f.status === "review");
  if (people.length) {
    L.push("## Waiting on a person or lawyer", "");
    for (const f of people) L.push(`- **${f.id} [${f.tag}]** ${f.title}`);
    L.push("");
  }
  for (const [area, name] of Object.entries(AREAS)) {
    L.push(`## ${area}. ${name}`, "");
    for (const f of findings.filter(x => x.area === Number(area))) {
      L.push(`### ${f.id} [${f.tag}] ${f.title}`, "");
      L.push(`**${LABEL[f.status]}**: ${f.summary}`, "");
      L.push(`Basis: ${f.basis}`, "");
      if (f.evidence.length) { L.push("Evidence:", ""); for (const e of f.evidence.slice(0, 40)) L.push(`- ${mdSafe(e)}`); L.push(""); }
      if (f.fix && f.status !== "pass") L.push(`Proposed fix: ${f.fix}`, "");
    }
  }
  return L.join("\n");
}

/** Evidence is shown as code-ish text, never as live markup or links. */
const mdSafe = (s: string) => "`" + s.replace(/`/g, "'").replace(/\n/g, " ") + "`";
