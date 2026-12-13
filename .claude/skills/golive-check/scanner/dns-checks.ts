// [SCAN] checks on the mail domain's DNS records. Only DNS lookups; no mail is sent.
import { resolveTxt } from "node:dns/promises";
import type { Result } from "./types.js";

export type TxtLookup = (name: string) => Promise<string[]>;
export const realTxt: TxtLookup = async name => {
  try { return (await resolveTxt(name)).map(parts => parts.join("")); }
  catch (e) { if (["ENOTFOUND", "ENODATA"].includes((e as NodeJS.ErrnoException).code ?? "")) return []; throw e; }
};

const COMMON_SELECTORS = ["google", "default", "selector1", "selector2", "k1", "k2", "s1", "s2", "mail", "dkim", "resend", "sendgrid", "smtp", "mandrill", "pm", "postmark", "mg", "amazonses", "supabase"];

export async function dnsChecks(domain: string | undefined, selectors: string[] = [], txt: TxtLookup = realTxt): Promise<Record<string, Result>> {
  if (!domain) {
    const why = { status: "not_run" as const, summary: "No mail domain given (--mail-domain), so DNS wasn't checked.", evidence: ["sign-in mail goes through Supabase Auth: give the domain its SMTP setting sends from"] };
    return { "7.2": why, "7.3": why, "7.4": why };
  }
  const out: Record<string, Result> = {};
  try {
    const spf = (await txt(domain)).filter(t => /^v=spf1\b/i.test(t));
    out["7.2"] = spf.length === 1
      ? /[~-]all\b/.test(spf[0])
        ? { status: "pass", summary: `${domain} has an SPF record that ends in a fail rule.`, evidence: [spf[0]] }
        : { status: "warn", summary: `${domain} has SPF, but it lets any server send (no -all or ~all).`, evidence: [spf[0]], fix: "End the record with ~all or -all." }
      : spf.length > 1
        ? { status: "fail", summary: `${domain} has ${spf.length} SPF records; receivers treat that as an error.`, evidence: spf, fix: "Merge them into one record." }
        : { status: "fail", summary: `${domain} has no SPF record.`, evidence: [`TXT ${domain}: none starting v=spf1`], fix: "Publish the SPF record your mail provider gives you." };

    const sels = [...new Set([...selectors, ...COMMON_SELECTORS])];
    const found: string[] = [];
    for (const s of sels) {
      const recs = (await txt(`${s}._domainkey.${domain}`)).filter(t => /\bp=[A-Za-z0-9+/=]{20,}/.test(t) || /v=DKIM1/i.test(t));
      if (recs.length) found.push(`${s}._domainkey.${domain}: ${recs[0].slice(0, 80)}…`);
    }
    out["7.3"] = found.length
      ? { status: "pass", summary: `${domain} publishes a DKIM key.`, evidence: found }
      : { status: selectors.length ? "fail" : "warn", summary: selectors.length ? `No DKIM key under the selectors given.` : `No DKIM key under ${sels.length} common selectors. Give the provider's selector with --dkim-selector to be sure.`, evidence: [`tried: ${sels.join(", ")}`], fix: "Publish the DKIM key your mail provider gives you." };

    const dmarc = (await txt(`_dmarc.${domain}`)).filter(t => /^v=DMARC1\b/i.test(t));
    const p = dmarc[0] ? /\bp=(none|quarantine|reject)\b/i.exec(dmarc[0])?.[1]?.toLowerCase() : undefined;
    out["7.4"] = !dmarc.length
      ? { status: "fail", summary: `${domain} has no DMARC record.`, evidence: [`TXT _dmarc.${domain}: none`], fix: `Publish at least "v=DMARC1; p=none; rua=mailto:<owner's address>", then move to quarantine.` }
      : p === "none"
        ? { status: "warn", summary: `${domain} has DMARC in monitor-only mode (p=none).`, evidence: dmarc, fix: "Move to p=quarantine once reports look clean." }
        : { status: "pass", summary: `${domain} has a DMARC policy of ${p}.`, evidence: dmarc };
  } catch (e) {
    const why = { status: "not_run" as const, summary: "DNS lookups failed here.", evidence: [(e as Error).message] };
    for (const id of ["7.2", "7.3", "7.4"]) out[id] ??= why;
  }
  return out;
}
