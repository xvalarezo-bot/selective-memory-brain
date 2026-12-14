// Turns results into findings and writes the report. The rule that an automated
// run never passes a HUMAN or LAWYER item lives here, in one place.
import { CATALOG } from "./catalog.js";
import { AREAS, type Finding, type Result, type SignOff, type Status } from "./types.js";

/** Why a sign-off can't count, or null if it can. A sign-off names a person and a real date that isn't in the future. */
export function signOffProblem(s: unknown, now = new Date()): string | null {
  if (!s || typeof s !== "object") return "it isn't an object";
  const o = s as Record<string, unknown>;
  if (typeof o.id !== "string" || !o.id.trim()) return "it has no item id";
  if (typeof o.by !== "string" || !o.by.trim()) return "it doesn't say who signed off (by)";
  if (o.by.length > 80) return "its by is longer than 80 characters";
  if (typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) return "its date isn't written YYYY-MM-DD";
  const t = Date.parse(`${o.date}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== o.date) return `its date ${o.date} isn't a real day`;
  if (t > now.getTime()) return `its date ${o.date} is in the future`;
  if (o.note !== undefined && typeof o.note !== "string") return "its note isn't text";
  return null;
}

export function toFindings(results: Record<string, Result>, signOffs: unknown[] = [], now = new Date()): { findings: Finding[]; notes: string[] } {
  const notes: string[] = [];
  const signed = new Map<string, SignOff>();
  for (const s of signOffs) {
    const problem = signOffProblem(s, now);
    const id = (s as { id?: unknown })?.id;
    if (problem) { notes.push(`Ignored a sign-off${typeof id === "string" ? ` for ${id}` : ""}: ${problem}.`); continue; }
    const so = s as SignOff;
    if (signed.has(so.id)) notes.push(`Two sign-offs for ${so.id}; the later one in the file counts.`);
    signed.set(so.id, { id: so.id, by: so.by.trim(), date: so.date, ...(so.note ? { note: so.note } : {}) });
  }
  const findings = CATALOG.map(item => {
    const r: Result = results[item.id] ?? { status: "not_run", summary: "This run didn't reach it.", evidence: [] };
    let f: Finding = { ...item, ...r, evidence: [...r.evidence] };
    if (item.tag === "HUMAN" || item.tag === "LAWYER") {
      if (f.status !== "review") {
        // Whatever the evidence says, a person decides.
        f = { ...f, status: "review", summary: `${f.status === "not_run" ? "" : "Evidence gathered; "}${item.tag === "LAWYER" ? "a lawyer" : "a person"} decides. ${f.summary}`.trim() };
      }
      const s = signed.get(item.id);
      if (s) f = { ...f, status: "signed_off", signOff: s, summary: `Signed off by ${s.by} on ${s.date}.${s.note ? ` ${s.note}` : ""}`, evidence: [...f.evidence, "sign-off recorded by a person in the sign-offs file, not by the scanner"] };
    } else if (signed.has(item.id) && item.privateSignOff && f.status === "fail") {
      // The one exception: evidence that may rightly stay out of a public repo. A sign-off
      // stands in only for the repo check's failure, never for any other automated result.
      const s = signed.get(item.id)!;
      f = { ...f, status: "signed_off", signOff: s, summary: `Kept private; signed off by ${s.by} on ${s.date}.${s.note ? ` ${s.note}` : ""}`, evidence: [...f.evidence, `kept out of the repo on purpose: ${item.privateSignOff}`, "sign-off recorded by a person in the sign-offs file, not by the scanner"] };
    } else if (signed.has(item.id)) {
      notes.push(item.privateSignOff
        ? `Ignored a sign-off for ${item.id}: the repo check ${f.status === "pass" ? "passes on its own evidence" : `is ${f.status}, not a failure a private plan explains`}.`
        : `Ignored a sign-off for ${item.id}: ${item.tag} items pass only on the scanner's own evidence.`);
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

/** Who signed off what and when, from the findings (only valid sign-offs on HUMAN and LAWYER items get this far). */
export function signedOff(findings: Finding[]): { id: string; by: string; date: string }[] {
  return findings.filter(f => f.status === "signed_off" && f.signOff).map(f => ({ id: f.id, by: f.signOff!.by, date: f.signOff!.date }));
}

export function verdict(findings: Finding[]): { ready: boolean; line: string; signedOff: { id: string; by: string; date: string }[] } {
  const c = counts(findings);
  const so = signedOff(findings);
  const who = so.length ? ` Signed off: ${so.map(s => `${s.id} by ${s.by} on ${s.date}`).join("; ")}.` : "";
  if (!c.fail && !c.review && !c.not_run) return { ready: true, signedOff: so, line: `Ready: no automated failures, nothing left unchecked, and every person and lawyer item is signed off${c.warn ? ` (${c.warn} warnings to read)` : ""}.${who}` };
  const parts = [c.fail && `${c.fail} automated ${c.fail === 1 ? "failure" : "failures"}`, c.review && `${c.review} ${c.review === 1 ? "item waits" : "items wait"} on a person or lawyer`, c.not_run && `${c.not_run} not run here`].filter(Boolean);
  return { ready: false, signedOff: so, line: `Not ready: ${parts.join(", ")}.${who}` };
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
  const so = signedOff(findings);
  if (so.length) {
    L.push("## Signed off by a person", "");
    for (const x of so) L.push(`- **${x.id}** by ${mdText(x.by)} on ${x.date}`);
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
/** A name a person typed, shown as plain text. */
const mdText = (s: string) => s.replace(/[\\`*_[\]()<>#!|]/g, c => `\\${c}`).replace(/\n/g, " ");
