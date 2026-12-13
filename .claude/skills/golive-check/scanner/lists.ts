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
