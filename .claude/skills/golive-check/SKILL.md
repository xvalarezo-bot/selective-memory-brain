---
name: golive-check
description: Run the go-live compliance check for Selective Memory Brain in one go (privacy and consent, trackers, fonts and CDNs, AI disclosure, accessibility, subscriptions, email, age, claims, security headers, RLS, secrets, deletion and export, English/Spanish parity) and write a plain report with evidence. Use before any release that changes what people see or what data is kept, or when asked whether the app is ready to go live.
---

# Go-live check

One run checks every item in `checklist.md` (71 items in 12 areas) and writes `golive-report/report.md` and `report.json`. Each item is tagged:

- **[SCAN]** checked against the running app, over HTTP or in headless Chrome.
- **[CODE]** checked in the repository.
- **[HUMAN]** a person decides. The run gathers evidence only.
- **[LAWYER]** a lawyer decides. The run gathers evidence only.

**The scanner never passes a [HUMAN] or [LAWYER] item.** `scanner/report.ts` forces every one of them to REVIEW, whatever the evidence says. A person records a decision in a sign-offs file (below); a sign-off for a [SCAN] or [CODE] item is ignored, because those pass only on the scanner's own evidence. The one exception is 1.4: an incident plan holds internal contacts and steps, so a public repo may keep it elsewhere, and a sign-off then stands in for the failed repo check (never for any other result).

## Rules for whoever runs it

1. **Synthetic data only.** The account checks create a throwaway `golive-<uuid>@example.com` account with made-up memories, and delete it at the end. `--account local` refuses any target or Supabase URL that is not `127.0.0.1`, `localhost` or `[::1]`. Never point it at production or at a copy of real memories.
2. **Nothing leaves the machine.** No telemetry. The browser records every request to an outside origin, then blocks it. The only network traffic is to the target, the local Supabase stack, and DNS lookups for `--mail-domain`.
3. **It proposes; it never fixes.** Every failure comes with a proposed fix in the report. Fixes land as their own pull requests after the report is read.
4. **Legal text is a draft.** Everything in `drafts/` is tagged [LAWYER] and is not wired into the app. Words in `{BRACES}` are facts only the owner can give.
5. **Pinned dependencies.** `axe-core` 4.14.1 and `playwright-core` 1.66.0 are pinned to exact versions (no `^` or `~`) in `package.json` and the lockfile; the run uses the Chrome already on the machine and downloads nothing.
6. **It never runs the code it scans.** The repository checks read files as text. The English and Spanish strings in `web/src/i18n.ts` are read by parsing the file with the TypeScript parser, never by importing it, so nothing in the scanned repository can run during a scan.

## How to run it

Repository checks only (no app running):

```
npm run golive
```

Everything, against a local build with a local Supabase stack (this is what the e2e job in CI does):

```
npx supabase start
eval "$(npx supabase status -o env | sed -n 's/^API_URL=/export SUPABASE_URL=/p; s/^ANON_KEY=/export SUPABASE_ANON_KEY=/p; s/^SERVICE_ROLE_KEY=/export SUPABASE_SERVICE_ROLE_KEY=/p')"
npm run build && PORT=3000 npm start &
npm run golive -- --target http://127.0.0.1:3000 --account local
```

Options: `--allow-origin URL` (an outside origin the app needs; repeatable), `--mail-domain NAME` and `--dkim-selector NAME` (SPF, DKIM and DMARC for the sign-in mail domain), `--signoffs FILE`, `--chrome PATH` (or `CHROME_PATH`), `--out DIR`, `--strict` (exit 1 unless the verdict is Ready).

Checks that can't run here say NOT RUN with the reason (no Chrome, no target, no mail domain), so a partial run never reads as a pass.

## What each kind of check does

- **Repository:** greps the tracked files (scanner files excluded) for tracker SDKs, consent banners, accessibility overlays, font and CDN addresses, billing, SMS and marketing-mail packages, affiliate links, secrets and `service_role` keys, tables without row-level security, row-level security policies that aren't owner-only (public or anon roles, `using`/`with check` without `auth.uid()`), owner columns that don't cascade on delete, English strings without a Spanish twin, legal documents without a `.es.md` twin, the topics a privacy notice must cover (rights, retention, recipients, legal basis, contact, complaints, last updated), a not-sold-or-shared statement or Do Not Sell or Share link, an accessibility statement, and the disclaimer drafts. Billing (cancel path, renewal terms) and marketing mail (unsubscribe, postal address) are checked once that code exists, and say INFO until then.
- **HTTP:** fetches each kind of response (page, 404, API 401 and 400, MCP, OAuth, static file, `/config.js`, `security.txt`) and checks the security headers on every one: a CSP with no `unsafe-eval`, no `unsafe-inline` or wildcard script sources (style `unsafe-inline` and a missing `object-src 'none'`, `base-uri` or `form-action` are warnings), `nosniff`, a strict Referrer-Policy, framing blocked, Permissions-Policy, Cross-Origin-Opener-Policy on pages, and on https an HSTS max-age of at least one year; the keys `/config.js` gives out, stack traces, and that every CSP origin is named in the privacy notice.
- **Browser:** fresh Chrome profiles, no clicks: third-party requests and cookies before consent, Global Privacy Control, the reject button against the accept button, font and script origins, every cookie and storage key set on any visit against the privacy notice, axe WCAG 2.1 A/AA in English and Spanish, and `lang="es"`. The beta disclaimer is checked on the sign-in page, the main screen after sign-in and the MCP app-connection consent screen, each in English and Spanish: the screen must show the exact wording in `drafts/beta-disclaimer.json` for that screen and language, with links to the privacy policy and terms. Every draft must say it is a beta, AI can make mistakes, there are no guarantees, and use is at your own risk.
- **Synthetic account:** signs in through the web app in English and Spanish, opens the consent screen for a synthetic MCP app, then checks OAuth consent (Deny works, read-only scope gets no write tools), pause and disconnect keep data, export holds every kind of record made, and deleting the account leaves zero rows and kills its tokens.
- **DNS:** SPF, DKIM and DMARC for `--mail-domain`.

## Reading the report

The first line is the verdict; it ends with who signed off which item and when. "Fix first" lists automated failures; "Waiting on a person or lawyer" lists every [HUMAN] and [LAWYER] item with the evidence gathered for it. Each item shows its status, the rule behind it (a pointer, not legal advice), the evidence (files and lines, URLs, headers, axe rule ids) and a proposed fix.

## Sign-offs

A JSON list a person writes, for [HUMAN] and [LAWYER] items only:

```json
[{ "id": "4.6", "by": "XV", "date": "2026-12-20", "note": "Approved EN and ES wording" }]
```

The repo keeps its own sign-offs in `.claude/skills/golive-check/signoffs.json`, which the scanner reads when `--signoffs` isn't given; a change to it is reviewed like any other change.

A sign-off counts only if `id` is a [HUMAN] or [LAWYER] item (or 1.4 while its repo check fails, for a plan kept private), `by` names a person (up to 80 characters), and `date` is a real day written `YYYY-MM-DD` that isn't in the future. Anything else is ignored and the report says why. The verdict, the report's "Signed off by a person" section and `report.json` show who signed off each item and when. The file records a person's decision; the scanner can't check that the person really made it, so keep it under review like any other change.

## Tests

`test/unit/golive-*.test.ts` runs the scanner against a fixture repository and a fixture site with planted violations, and against a clean fixture that must pass. Browser tests skip where there's no Chrome and are required in CI. `test/e2e/golive.test.ts` runs the full check against the real app and a local Supabase stack in the e2e job.
