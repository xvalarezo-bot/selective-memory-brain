// What a tick on the two boxes is worth: the versions and the minimum age this
// build shows. The web app has them built in beside the words of its boxes and
// sends them with every accept, so a page from another build can't have a tick
// recorded as one on this wording. Browser and server both load this file.

/** The "Last updated" dates in docs/TERMS.md and docs/PRIVACY.md (a test holds
 *  them equal). Changing one asks everyone again, with a note nobody has to
 *  answer; it blocks no account that accepted an earlier version. */
export const TERMS_VERSION = "2027-01-03";
export const PRIVACY_VERSION = "2027-01-03";
/** The age the Terms box says (a test holds the words equal, in both languages). */
export const MIN_AGE = 18;
