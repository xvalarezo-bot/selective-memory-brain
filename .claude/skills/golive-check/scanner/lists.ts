// Names the checks look for. Kept apart so a reviewer can read them in one place.

/** Hosts of analytics, ads, session replay and tag managers. A request to any is a tracker. */
export const TRACKER_HOSTS = [
  "google-analytics.com", "googletagmanager.com", "doubleclick.net", "googlesyndication.com", "googleadservices.com",
  "facebook.net", "facebook.com", "connect.facebook.net", "analytics.tiktok.com", "snap.licdn.com", "px.ads.linkedin.com",
  "static.ads-twitter.com", "analytics.twitter.com", "bat.bing.com", "clarity.ms", "hotjar.com", "hotjar.io",
  "segment.com", "segment.io", "cdn.segment.com", "mixpanel.com", "amplitude.com", "heap.io", "heapanalytics.com",
  "posthog.com", "i.posthog.com", "fullstory.com", "logrocket.com", "mouseflow.com", "plausible.io", "umami.is",
  "matomo.cloud", "statcounter.com", "quantserve.com", "scorecardresearch.com", "intercom.io", "hs-scripts.com",
  "hs-analytics.net", "newrelic.com", "nr-data.net", "sentry.io", "ingest.sentry.io",
];

/** Hosts that serve fonts or shared scripts. Loading from them sends the visitor's IP to a third party. */
export const CDN_HOSTS = [
  "fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net", "p.typekit.net", "fonts.bunny.net",
  "cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "ajax.googleapis.com", "code.jquery.com",
  "kit.fontawesome.com", "use.fontawesome.com", "stackpath.bootstrapcdn.com", "maxcdn.bootstrapcdn.com", "esm.sh",
];

/** npm packages for analytics, ads, session replay and error tracking that sends page data out. */
export const TRACKER_PACKAGES = [
  "react-ga", "react-ga4", "ga-4-react", "@analytics/google-analytics", "analytics", "@segment/analytics-next",
  "@segment/analytics.js-core", "mixpanel-browser", "mixpanel", "@amplitude/analytics-browser", "amplitude-js",
  "posthog-js", "posthog-node", "@fullstory/browser", "logrocket", "hotjar-js", "@hotjar/browser", "react-hotjar",
  "@vercel/analytics", "@vercel/speed-insights", "plausible-tracker", "@sentry/browser", "@sentry/react",
  "@sentry/node", "@datadog/browser-rum", "@datadog/browser-logs", "newrelic", "@newrelic/browser-agent",
  "@microsoft/clarity", "react-facebook-pixel", "@intercom/messenger-js-sdk",
];

/** Tell-tale calls of tracking snippets pasted into source. */
export const TRACKER_SNIPPETS = /\b(gtag\(|fbq\(|_paq\.push|ttq\.track|clarity\(|hj\(|mixpanel\.(init|track)|posthog\.(init|capture)|analytics\.(track|page|identify)\()/;

/** Cookie and storage names that belong to trackers. */
export const TRACKER_COOKIES = /^(_ga|_gid|_gat|_gcl_|_fbp|_fbc|_hj|ajs_|mp_|amp_|ph_|_clck|_clsk|_uet|__utm|_pk_|IDE$|test_cookie$|fr$)/;

export const BILLING_PACKAGES = ["stripe", "@stripe/stripe-js", "@stripe/react-stripe-js", "@paddle/paddle-js", "@paddle/paddle-node-sdk",
  "@lemonsqueezy/lemonsqueezy.js", "chargebee", "braintree", "@paypal/checkout-server-sdk", "@paypal/react-paypal-js", "recurly"];
export const MAIL_PACKAGES = ["nodemailer", "@sendgrid/mail", "resend", "postmark", "mailgun.js", "mailgun-js", "@mailchimp/mailchimp_marketing",
  "@mailchimp/mailchimp_transactional", "@aws-sdk/client-ses", "@aws-sdk/client-sesv2", "@getbrevo/brevo", "sib-api-v3-sdk", "loops"];
export const MARKETING_MAIL_PACKAGES = ["@mailchimp/mailchimp_marketing", "loops", "@getbrevo/brevo", "sib-api-v3-sdk"];
export const SMS_PACKAGES = ["twilio", "@vonage/server-sdk", "nexmo", "plivo", "messagebird", "@aws-sdk/client-sns", "telnyx", "@sinch/sdk-core"];

/** Products of other companies an AI memory app is likely to name. */
export const OTHER_PRODUCTS = ["Claude", "ChatGPT", "OpenAI", "Gemini", "Grok", "Copilot", "Perplexity", "Manus", "Muse", "Llama", "Mistral"];

/** Words that make an absolute promise. A person checks each one is true as built. */
export const CLAIM_WORDS = /\b(private|privately|nobody|no one|never|always|secure|securely|guarantee[ds]?|100 ?%|encrypted|only you|can't be|cannot be|unhackable|forever|nadie|nunca|siempre|privad[oa]s?|segur[oa]s?|garantiza|cifrad[oa]s?|solo tú)\b/i;

/** Parameters and hosts used for affiliate links. */
export const AFFILIATE = /([?&](tag|aff|aff_id|affiliate|affiliate_id|irclickid|ref_id|clickref)=|amzn\.to\/|shareasale\.com|impact\.com\/|partnerstack\.com|awin1\.com|go\.skimresources|rstyle\.me|linksynergy\.com)/i;

const j = (...p: string[]) => p.join("");
/** Secret formats. Built from parts so this file doesn't match itself. */
export const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "AWS access key", re: new RegExp(j("\\b(A", "KIA|A", "SIA)[0-9A-Z]{16}\\b")) },
  { name: "private key block", re: new RegExp(j("-----BEGIN ([A-Z]+ )?PRIV", "ATE KEY-----")) },
  { name: "GitHub token", re: new RegExp(j("\\b(gh", "[pousr]_[A-Za-z0-9]{36}|github", "_pat_[A-Za-z0-9_]{60,})\\b")) },
  { name: "OpenAI key", re: new RegExp(j("\\bs", "k-(proj-)?[A-Za-z0-9_-]{32,}\\b")) },
  { name: "Anthropic key", re: new RegExp(j("\\bs", "k-ant-[A-Za-z0-9_-]{32,}\\b")) },
  { name: "Slack token", re: new RegExp(j("\\bxo", "x[abposr]-[A-Za-z0-9-]{10,}\\b")) },
  { name: "Supabase secret key", re: new RegExp(j("\\bsb", "_secret_[A-Za-z0-9_-]{20,}\\b")) },
  { name: "Google API key", re: new RegExp(j("\\bAI", "za[0-9A-Za-z_-]{35}\\b")) },
  { name: "Stripe live key", re: new RegExp(j("\\b(sk|rk)", "_live_[A-Za-z0-9]{20,}\\b")) },
];
/** A JWT anywhere; its payload is decoded to see whether it is a service-role key. */
export const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

/** Accessibility overlay widgets. They don't make a site meet WCAG and the FTC has acted on claims that they do. */
export const OVERLAY_HOSTS = ["acsbapp.com", "acsbap.com", "accessibe.com", "userway.org", "audioeye.com", "equalweb.com",
  "nagich.co.il", "maxaccess.io", "accessibilityadapter.com", "adally.com", "accessiway.com", "eye-able.com", "reciteme.com"];
export const OVERLAY_PACKAGES = ["@userway/widget-react", "@accessibe/react", "accessibe", "userway-widget", "@eye-able/react"];

/** Cookie-consent banner packages and code. Where one is found, consent must be granular, recorded and withdrawable. */
export const CONSENT_PACKAGES = ["react-cookie-consent", "vanilla-cookieconsent", "cookieconsent", "@osano/cookieconsent", "klaro",
  "tarteaucitronjs", "react-cookie-banner", "@cookiehub/cookiehub", "@usercentrics/cmp-browser-sdk", "cookie-consent-banner"];
export const CONSENT_CODE = /cookie ?consent|cookieconsent|CookieBanner|cookie banner|consentmanager|onetrust|cookiebot|usercentrics/i;

/** What a privacy notice must cover, in English and Spanish. Pointers for item 1.7; the lawyer checks the words (1.2, 1.3). */
export const NOTICE_TOPICS: { name: string; en: RegExp; es: RegExp }[] = [
  { name: "your rights (access, correction, deletion, export)", en: /\byour rights\b|\bright to (access|delete|erasure|correct|know|opt out|portability|object)/i, es: /\btus derechos\b|\bderecho (a|de) (acceder|acceso|supresión|borrar|eliminar|rectifica|portabilidad|oponerte|oposición)/i },
  { name: "how long data is kept", en: /\bretention\b|\bretain(ed)?\b|\bhow long\b|\bkeep [^.\n]{0,40}\bfor \d|\bkept (for|until)\b/i, es: /\bconserva(mos|ción|n)?\b|\bplazo\b|\bcuánto tiempo\b/i },
  { name: "who receives it (processors, service providers)", en: /\bsub-?processors?\b|\bprocessors?\b|\bservice providers?\b|\brecipients?\b|\bthird[- ]part(y|ies)\b/i, es: /\bencargados?\b|\bproveedores?\b|\bdestinatarios?\b|\bterceros\b/i },
  { name: "the legal basis for using it", en: /\b(legal|lawful) basis\b|\blegitimate interests?\b|\bperformance of (a|the|our) contract\b/i, es: /\bbase (legal|jurídica)\b|\binterés legítimo\b|\bejecución (de|del) (un |el )?contrato\b/i },
  { name: "how to contact the operator", en: /\bcontact\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i, es: /\bcontacto\b|\bcontáctanos\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i },
  { name: "how to complain to a regulator", en: /\bcomplain(t)?\b|\bsupervisory authority\b|\bdata protection authority\b|\bregulator\b/i, es: /\breclamaci[oó]n\b|\bautoridad de (control|protección de datos)\b/i },
  { name: "when it was last updated", en: /\blast updated\b|\beffective (date|from|as of)\b|\bupdated on\b/i, es: /(?:^|[^\wáéíóúñü])última actualización|\bvigente desde\b|\bactualizad[oa] el\b/i },
];

/** A notice saying data isn't sold or shared, or a "Do Not Sell or Share" link (CCPA). */
export const NOT_SOLD = /\b(do not|don't|never|will not|won't|does not|doesn't)\s+(sell|share|sell or share|sell or rent)\b[^.\n]{0,80}\b(personal|data|information|memories)\b/i;
export const DO_NOT_SELL_LINK = /do not sell( or share)?( my personal information)?|no vender( ni compartir)?/i;
