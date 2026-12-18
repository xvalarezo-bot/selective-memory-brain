// After the account is deleted, the app signs this browser out and shows the
// sign-in screen. That screen says the account is gone, so a deleted account
// never ends on a page that looks like an ordinary sign-out.
//
// Kept for this page only: a reload or a new sign-in by another account drops it.

let deletedId: string | null = null;
let deleted = false;

/** Called once the server has deleted the account, before signing out. */
export function markAccountDeleted(userId: string | null) { deleted = true; deletedId = userId; }
/** True once this page deleted an account and nobody else has signed in since. */
export const accountDeleted = () => deleted;
/** The account that was deleted, when it was known. */
export const accountDeletedId = () => deletedId;
export function forgetAccountDeleted() { deleted = false; deletedId = null; }
