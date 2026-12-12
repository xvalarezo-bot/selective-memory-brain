// Omega: usernames, friends, invite codes and shared memories.
//
// This is the only part of the server that crosses from one account to
// another, so isolation is the product:
//  - The acting account always comes from the caller's own session or token
//    (this.ownerId); nothing a request sends can name who is acting.
//  - Other people are known by their username alone. No email, no display
//    name, no memory, no count of anything ever crosses before both people
//    have said yes, and then only what one of them chose to send.
//  - Every step that touches two accounts runs in one database function that
//    checks, in the same transaction, that they are friends and that neither
//    has blocked the other (see the omega migrations).
//
// Like Brain, every query here filters by this.ownerId itself.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BrainError } from "./brain.js";

/** Usernames: 3 to 20 lowercase letters, digits and underscore, starting with a letter. */
export const USERNAME_RE = /^[a-z][a-z0-9_]{2,19}$/;
export const USERNAME_RENAME_DAYS = 30;
export const USERNAME_HOLD_DAYS = 90;

/** What someone typed as a username, as the server reads it: NFKC, trimmed,
 *  without a leading @, lowercased. Anything else (other scripts, spaces,
 *  dots, invisible characters) stays in and fails the format check. */
export function normalizeUsername(raw: unknown): string {
  return String(raw ?? "").normalize("NFKC").trim().replace(/^@/, "").toLowerCase();
}

/** The username rules as words, for error messages. */
export const USERNAME_RULE = "A username is 3 to 20 characters: lowercase letters, numbers and underscore, starting with a letter.";

export interface Profile {
  username: string | null;
  /** The handle given up in the last rename, which friends see as "formerly @x" until previous_until. */
  previous_username: string | null;
  previous_until: string | null;
  /** When the next rename is allowed; null when it is allowed now. */
  can_rename_at: string | null;
  requests_qr_only: boolean;
}

function fail(context: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${context}: ${error.message}`);
}

export class Social {
  constructor(private db: SupabaseClient, readonly ownerId: string) {}

  // ------------------------------------------------------------ usernames
  async profile(): Promise<Profile> {
    const { data, error } = await this.db.from("profiles")
      .select("username, username_changed_at, previous_username, previous_until, requests_qr_only")
      .eq("owner_id", this.ownerId).maybeSingle();
    fail("read profile", error);
    if (!data) return { username: null, previous_username: null, previous_until: null, can_rename_at: null, requests_qr_only: false };
    const next = new Date(new Date(data.username_changed_at).getTime() + USERNAME_RENAME_DAYS * 86_400_000);
    const formerly = data.previous_until && new Date(data.previous_until) > new Date();
    return {
      username: data.username,
      previous_username: formerly ? data.previous_username : null,
      previous_until: formerly ? data.previous_until : null,
      can_rename_at: next > new Date() ? next.toISOString() : null,
      requests_qr_only: !!data.requests_qr_only,
    };
  }

  /** Sets or changes this account's username. The database applies every
   *  rule (format, reserved words, lookalikes, held handles, the 30-day wait). */
  async setUsername(raw: unknown): Promise<Profile> {
    const username = normalizeUsername(raw);
    if (!USERNAME_RE.test(username)) throw new BrainError(USERNAME_RULE);
    const { data, error } = await this.db.rpc("username_set", { p_owner: this.ownerId, p_username: username });
    fail("set username", error);
    switch (data as string) {
      case "ok": case "unchanged": return this.profile();
      case "format": throw new BrainError(USERNAME_RULE);
      case "reserved": throw new BrainError("That username contains a word that's kept back, such as the name of an app or a word like \"system\" or \"admin\". Try another.");
      case "taken": throw new BrainError("That username, or one that looks like it, is taken. Try another.", 409);
      case "cooldown": {
        const p = await this.profile();
        throw new BrainError(`You can change your username once every ${USERNAME_RENAME_DAYS} days. You can change it again after ${p.can_rename_at?.slice(0, 10)}.`, 409);
      }
      default: throw new Error(`set username: unexpected outcome ${String(data)}`);
    }
  }

  /** This account's own username, or a 409 asking for one: nothing social
   *  works before the account has a handle others can see. */
  async requireUsername(): Promise<string> {
    const p = await this.profile();
    if (!p.username) throw new BrainError("Pick a username first, on the Friends screen. It's how friends find you.", 409);
    return p.username;
  }
}
