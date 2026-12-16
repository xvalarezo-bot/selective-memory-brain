// Omega: usernames, friends, invite codes and shared memories.
//
// This is the only part of the server that crosses from one account to
// another, so isolation is the product:
//  - The acting account always comes from the caller's own session or token
//    (this.ownerId); nothing a request sends can name who is acting.
//  - Other people are known by their username alone. No email, no display
//    name, no memory, no count of anything ever crosses before both people
//    have said yes, and then only what one of them chose to send. Not their
//    internal account id either: nothing this file returns carries one, and
//    the web API names friends and blocked accounts by username.
//  - Every step that touches two accounts runs in one database function that
//    checks, in the same transaction, that they are friends and that neither
//    has blocked the other (see the omega migrations).
//
// Like Brain, every query here filters by this.ownerId itself.

import type { SupabaseClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { BrainError, isUuid } from "./brain.js";
import { hashToken } from "./auth.js";
import { oneLine } from "./text.js";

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

/** Friend attempts (by username, email, share link or QR code) per sender per day. */
export const FRIEND_ATTEMPTS_PER_DAY = 20;
/** Waiting requests one sender may have out, sent by username or share link. */
export const FRIEND_PENDING_CAP = 50;
/** A request or email lookup answers no sooner than this, so how long it takes
 *  can't tell the sender whether an account exists. */
export const REQUEST_FLOOR_MS = 400;
export const NICKNAME_MAX = 24;
/** Friend requests an AI app may have waiting for the owner's approval at once. */
export const FRIEND_HOLD_CAP = 20;
/** QR codes and share links. */
export const IN_PERSON_MINUTES = 15;
export const LINK_MAX_DAYS = 7;
/** Codes made, and codes looked at before use, per account per day. */
export const INVITE_ATTEMPTS_PER_DAY = 100;
export type InviteKind = "in_person" | "link";
/** One answer for every code that doesn't work, whatever the reason. */
export const INVITE_INVALID = "This code doesn't work. Ask your friend for a new one.";
/** A code as the person who made it sees it. The token itself is shown once,
 *  when it is made; only its hash is kept. */
export interface Invite { id: string; kind: InviteKind; created_at: string; expires_at: string; used_at: string | null }
/** What using a code did. */
export type RedeemResult = { result: "friends" | "requested"; with: Person };

/** A nickname the owner gives a friend: one line, no hidden characters, no
 *  quotes, brackets or angle brackets (so it can't pass for markup or a fence
 *  in an AI app's output), at most 24 characters. Empty means none. */
export function cleanNickname(raw: unknown): string | null {
  const v = oneLine(raw).replace(/["'`<>\[\]{}\\|]/g, "").replace(/\s+/g, " ").trim();
  return [...v].slice(0, NICKNAME_MAX).join("").trim() || null;
}

/** Every held ask that isn't waiting any more answers this. */
export const HELD_GONE = "That request isn't waiting for your approval any more. It may have run out.";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Someone else, as this account may see them: their username only, never
 *  their internal account id. */
export interface Person { username: string | null; previous_username: string | null }
export interface Friend extends Person { nickname: string | null; since: string }
export interface IncomingRequest { id: string; from: Person; via: "username" | "email" | "link"; created_at: string; expires_at: string }
/** A row of this account's own list of what it sent: the username as it was
 *  typed, or a share link's owner. It reads as waiting until it expires, is
 *  cancelled, or the two become friends, whatever happened to it: whether the
 *  name exists, declined or blocked is never shown. Requests by email get no
 *  row. */
/** A friend request an AI app asked to send, waiting for the owner to approve
 *  it once or deny it in the web app. Only the username the app typed, never
 *  anything looked up about that account. */
export interface HeldRequest { id: string; to: { username: string }; asked_by: string; created_at: string; expires_at: string }
export interface OutgoingRequest { id: string; to: { username: string | null }; via: "username" | "link"; status: "pending"; created_at: string; expires_at: string }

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

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export class Social {
  constructor(private db: SupabaseClient, readonly ownerId: string, private opts: { requestFloorMs?: number } = {}) {}
  /** Each account's current handle, and, for this account's friends only,
   *  the one before it while it is still held ("formerly @x"). Someone who
   *  isn't a friend never learns an old handle. */
  async people(ids: string[]): Promise<Map<string, Person>> {
    const out = new Map<string, Person>(ids.map(id => [id, { username: null, previous_username: null }]));
    if (!ids.length) return out;
    const unique = [...new Set(ids)];
    const [{ data, error }, { data: fr, error: frErr }] = await Promise.all([
      this.db.from("profiles").select("owner_id, username, previous_username, previous_until").in("owner_id", unique),
      this.db.from("friendships").select("friend_id").eq("owner_id", this.ownerId).in("friend_id", unique),
    ]);
    fail("read usernames", error);
    fail("read friends", frErr);
    const friends = new Set((fr ?? []).map(r => r.friend_id as string));
    const now = new Date();
    for (const p of data ?? []) out.set(p.owner_id, {
      username: p.username,
      previous_username: friends.has(p.owner_id) && p.previous_until && new Date(p.previous_until) > now ? p.previous_username : null,
    });
    return out;
  }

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

  async setRequestsQrOnly(on: boolean): Promise<Profile> {
    await this.requireUsername();
    const { error } = await this.db.from("profiles").update({ requests_qr_only: on }).eq("owner_id", this.ownerId);
    fail("save setting", error);
    return this.profile();
  }

  // ------------------------------------------------------------ requests
  /** Sends a friend request by username or email. The answer is the same
   *  whether the account exists, has blocked this one, takes requests only
   *  through its QR code, or already has one waiting, and it takes at least
   *  REQUEST_FLOOR_MS either way. */
  async sendRequest(input: { username?: unknown; email?: unknown }): Promise<{ sent: true }> {
    const byEmail = input.email !== undefined && input.email !== null && input.email !== "";
    const target = byEmail ? String(input.email).normalize("NFKC").trim() : normalizeUsername(input.username);
    if (byEmail ? target.length > 254 || !EMAIL_RE.test(target) : !USERNAME_RE.test(target))
      throw new BrainError(byEmail ? "That doesn't look like an email address." : USERNAME_RULE);
    await this.requireUsername();
    return this.atLeastFloor(async () => {
      const { data, error } = await this.db.rpc("friend_request_send", {
        p_sender: this.ownerId, p_via: byEmail ? "email" : "username", p_target: target,
        p_daily: FRIEND_ATTEMPTS_PER_DAY, p_pending_cap: FRIEND_PENDING_CAP,
      });
      fail("send friend request", error);
      return this.requestOutcome(data as string);
    });
  }

  /** Runs f and answers no sooner than REQUEST_FLOOR_MS after it started,
   *  whether it succeeds or throws, so how long the database took (one
   *  outcome or another) can't be read from the answer's timing. */
  private async atLeastFloor<T>(f: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try { return await f(); } finally {
      const wait = (this.opts.requestFloorMs ?? REQUEST_FLOOR_MS) - (Date.now() - started);
      if (wait > 0) await sleep(wait);
    }
  }

  protected requestOutcome(outcome: string): { sent: true } {
    switch (outcome) {
      case "sent": case "quiet": return { sent: true };
      case "self": throw new BrainError("That's you.");
      case "rate_limited": throw new BrainError(`You've used today's ${FRIEND_ATTEMPTS_PER_DAY} friend requests and codes. Try again tomorrow.`, 429);
      case "pending_cap": throw new BrainError(`You have ${FRIEND_PENDING_CAP} friend requests waiting. Cancel some, or wait for answers.`, 429);
      default: throw new Error(`friend request: unexpected outcome ${outcome}`);
    }
  }

  // ------------------------------------------------------------ outbound hold
  /** An AI app asks to send a friend request. It never goes from here: it
   *  waits for the owner to approve it once in the web app, whatever the
   *  review setting, and nothing is looked up about the username until then.
   *  Asking again for the same username while one waits gives that one. */
  async holdRequest(rawUsername: unknown, askedBy: string): Promise<{ id: string; already: boolean }> {
    const target = normalizeUsername(rawUsername);
    if (!USERNAME_RE.test(target)) throw new BrainError(USERNAME_RULE);
    await this.requireUsername();
    const { data, error } = await this.db.rpc("friend_hold_create", {
      p_owner: this.ownerId, p_target: target, p_asked_by: oneLine(askedBy).slice(0, 80) || "app", p_cap: FRIEND_HOLD_CAP,
    });
    fail("hold friend request", error);
    const row = (data as { outcome: string; hold_id: string | null }[])[0];
    switch (row?.outcome) {
      case "held": return { id: row.hold_id!, already: false };
      case "already": return { id: row.hold_id!, already: true };
      case "cap": throw new BrainError(`${FRIEND_HOLD_CAP} friend requests from apps already wait for the owner's approval. They decide those in the web app first.`, 429);
      default: throw new Error(`hold friend request: unexpected outcome ${row?.outcome}`);
    }
  }

  /** Friend requests apps asked to send that still wait for the owner, newest first. */
  async held(): Promise<HeldRequest[]> {
    const { data, error } = await this.db.from("friend_holds").select("id, target, asked_by, created_at, expires_at")
      .eq("owner_id", this.ownerId).eq("status", "held").gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false }).limit(FRIEND_HOLD_CAP);
    fail("read held friend requests", error);
    return (data ?? []).map(r => ({ id: r.id, to: { username: r.target }, asked_by: oneLine(r.asked_by).slice(0, 80), created_at: r.created_at, expires_at: r.expires_at }));
  }

  /** The owner approves one held request, once: it is sent now, exactly as if
   *  they had typed the username on the Friends screen. Web app only. If the
   *  send is refused (today's limit, too many waiting), the ask goes back to
   *  waiting and the refusal is passed on. */
  async approveHeld(id: string): Promise<{ sent: true }> {
    const claimed = await this.decideHeld(id, "sent");
    try {
      return await this.sendRequest({ username: claimed.target });
    } catch (e) {
      await this.db.from("friend_holds").update({ status: "held", decided_at: null })
        .eq("owner_id", this.ownerId).eq("id", claimed.id).eq("status", "sent");
      throw e;
    }
  }

  /** The owner denies one held request. Nothing is sent and nobody is told. */
  async denyHeld(id: string): Promise<boolean> {
    try { await this.decideHeld(id, "denied"); return true; } catch (e) {
      if (e instanceof BrainError && e.status === 404) return false;
      throw e;
    }
  }

  /** Moves one waiting ask out of waiting, so it is decided exactly once. */
  private async decideHeld(id: string, status: "sent" | "denied"): Promise<{ id: string; target: string }> {
    if (!isUuid(id)) throw new BrainError(HELD_GONE, 404);
    const { data, error } = await this.db.from("friend_holds").update({ status, decided_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).eq("id", id).eq("status", "held").gt("expires_at", new Date().toISOString())
      .select("id, target");
    fail("decide held friend request", error);
    if (!data?.length) throw new BrainError(HELD_GONE, 404);
    return data[0] as { id: string; target: string };
  }

  async incoming(): Promise<IncomingRequest[]> {
    const { data, error } = await this.db.from("friend_requests").select("id, sender_id, via, created_at, expires_at")
      .eq("recipient_id", this.ownerId).eq("status", "pending").gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false }).limit(100);
    fail("read friend requests", error);
    const who = await this.people((data ?? []).map(r => r.sender_id));
    return (data ?? []).map(r => ({ id: r.id, from: who.get(r.sender_id)!, via: r.via, created_at: r.created_at, expires_at: r.expires_at }));
  }

  /** This account's own list of what it sent. Built from friend_sent, never
   *  from the real requests, so nothing here depends on what became of them;
   *  a row leaves the list only when it expires, is cancelled, or the two are
   *  friends now (which the friends list shows anyway). */
  async outgoing(): Promise<OutgoingRequest[]> {
    const { data, error } = await this.db.from("friend_sent").select("id, via, target, created_at, expires_at")
      .eq("sender_id", this.ownerId).is("cancelled_at", null).gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false }).limit(100);
    fail("read sent requests", error);
    // Shown by the name the row holds (typed, or the link owner's name when the
    // link was used), never looked up through the account: a lookup would
    // tell the sender that an old and a new name are one person.
    return (data ?? []).map(r => ({
      id: r.id, via: r.via, status: "pending" as const, created_at: r.created_at, expires_at: r.expires_at,
      to: { username: r.target === "-" ? null : r.target },
    }));
  }

  /** Accepts a friend request. Only the web app calls this; AI apps can't. */
  async acceptRequest(id: string): Promise<{ friend: Friend }> {
    await this.requireUsername();
    if (!isUuid(id)) throw new BrainError("That request isn't waiting any more.", 404);
    const { data, error } = await this.db.rpc("friend_request_accept", { p_owner: this.ownerId, p_request: id });
    fail("accept friend request", error);
    if (data !== "ok") throw new BrainError("That request isn't waiting any more.", 404);
    const { data: req } = await this.db.from("friend_requests").select("sender_id").eq("id", id).eq("recipient_id", this.ownerId).single();
    return { friend: (await this.friendRows()).find(f => f.id === req!.sender_id)!.friend };
  }

  /** The recipient declines (the sender is not told) or the sender cancels. */
  async endRequest(id: string, as: "recipient" | "sender"): Promise<boolean> {
    if (!isUuid(id)) return false;
    const { data, error } = await this.db.rpc("friend_request_end", { p_owner: this.ownerId, p_request: id, p_as: as });
    fail("end friend request", error);
    return data === true;
  }

  // ------------------------------------------------------------ friends
  async friends(): Promise<Friend[]> {
    return (await this.friendRows()).map(r => r.friend);
  }

  /** This account's friends with their account ids, for this file and the
   *  share code only. The ids never leave the server. */
  private async friendRows(): Promise<{ id: string; friend: Friend }[]> {
    const { data, error } = await this.db.from("friendships").select("friend_id, nickname, created_at")
      .eq("owner_id", this.ownerId).order("created_at", { ascending: true }).limit(1000);
    fail("read friends", error);
    const who = await this.people((data ?? []).map(r => r.friend_id));
    return (data ?? []).map(r => ({ id: r.friend_id as string, friend: { ...who.get(r.friend_id)!, nickname: r.nickname, since: r.created_at } }));
  }

  /** The friend this account calls by this username (their current one), with
   *  the account id for server-side use only. An account id is never accepted
   *  as the name: callers know other people by username alone. */
  async friend(ref: unknown): Promise<{ id: string; friend: Friend } | null> {
    const name = normalizeUsername(ref);
    if (!USERNAME_RE.test(name)) return null;
    return (await this.friendRows()).find(r => r.friend.username === name) ?? null;
  }

  async setNickname(username: unknown, raw: unknown): Promise<Friend> {
    const f = await this.friend(username);
    if (!f) throw new BrainError("no friend with that username", 404);
    const nickname = cleanNickname(raw);
    const { data, error } = await this.db.from("friendships").update({ nickname })
      .eq("owner_id", this.ownerId).eq("friend_id", f.id).select("friend_id");
    fail("save nickname", error);
    if (!data?.length) throw new BrainError("no friend with that username", 404);
    return { ...f.friend, nickname };
  }

  async removeFriend(username: unknown): Promise<boolean> {
    const f = await this.friend(username);
    if (!f) return false;
    const { data, error } = await this.db.rpc("friend_remove", { p_owner: this.ownerId, p_friend: f.id });
    fail("remove friend", error);
    return data === true;
  }

  /** Blocks a friend by username, or whoever sent this account a request,
   *  by the request's id. Never a row of this account's own sent list: that
   *  would tell the sender whether the name they typed exists. */
  async block(ref: { friend?: unknown; requestId?: string }): Promise<void> {
    let target: string | null = null;
    if (ref.friend !== undefined) target = (await this.friend(ref.friend))?.id ?? null;
    if (ref.requestId && isUuid(ref.requestId)) {
      const { data, error } = await this.db.from("friend_requests").select("sender_id")
        .eq("id", ref.requestId).eq("recipient_id", this.ownerId).maybeSingle();
      fail("read friend request", error);
      if (data) target = data.sender_id;
    }
    if (!target) throw new BrainError("nobody to block there", 404);
    const { error } = await this.db.rpc("friend_block", { p_owner: this.ownerId, p_target: target });
    fail("block", error);
  }

  async blocked(): Promise<Person[]> {
    return (await this.blockedRows()).map(r => r.person);
  }

  private async blockedRows(): Promise<{ id: string; person: Person }[]> {
    const { data, error } = await this.db.from("blocks").select("blocked_id").eq("owner_id", this.ownerId)
      .order("created_at", { ascending: false }).limit(500);
    fail("read blocks", error);
    const who = await this.people((data ?? []).map(r => r.blocked_id));
    return (data ?? []).map(r => ({ id: r.blocked_id as string, person: who.get(r.blocked_id)! }));
  }

  /** Unblocks an account this one blocked, by its current username. */
  async unblock(username: unknown): Promise<boolean> {
    const name = normalizeUsername(username);
    if (!USERNAME_RE.test(name)) return false;
    const row = (await this.blockedRows()).find(r => r.person.username === name);
    if (!row) return false;
    const { data, error } = await this.db.from("blocks").delete().eq("owner_id", this.ownerId).eq("blocked_id", row.id).select("blocked_id");
    fail("unblock", error);
    return (data ?? []).length > 0;
  }

  // ------------------------------------------------------------ QR codes and share links
  /** Makes an in-person code (15 minutes, works once, scanning makes friends)
   *  or a share link (up to 7 days, only sends a request). Revokes this
   *  account's live codes of the same kind. */
  async createInvite(kind: unknown, days?: unknown): Promise<Invite & { token: string }> {
    if (kind !== "in_person" && kind !== "link") throw new BrainError("kind must be in_person or link");
    const d = days === undefined || days === null ? LINK_MAX_DAYS : Number(days);
    if (kind === "link" && (!Number.isInteger(d) || d < 1 || d > LINK_MAX_DAYS))
      throw new BrainError(`a share link lasts 1 to ${LINK_MAX_DAYS} days`);
    await this.requireUsername();
    const token = randomBytes(32).toString("base64url");
    const { data, error } = await this.db.rpc("friend_invite_create", {
      p_owner: this.ownerId, p_kind: kind, p_token_hash: hashToken(token),
      p_minutes: kind === "in_person" ? IN_PERSON_MINUTES : d * 24 * 60, p_daily: INVITE_ATTEMPTS_PER_DAY,
    });
    fail("make code", error);
    if (!data) throw new BrainError(`You've made ${INVITE_ATTEMPTS_PER_DAY} codes today. Try again tomorrow.`, 429);
    const { data: row, error: rErr } = await this.db.from("friend_invites").select("id, kind, created_at, expires_at, used_at")
      .eq("owner_id", this.ownerId).eq("id", data as string).single();
    fail("read code", rErr);
    return { ...(row as Invite), token };
  }

  /** This account's codes that still work. */
  async invites(): Promise<Invite[]> {
    const { data, error } = await this.db.from("friend_invites").select("id, kind, created_at, expires_at, used_at")
      .eq("owner_id", this.ownerId).is("revoked_at", null).gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false }).limit(20);
    fail("read codes", error);
    return ((data ?? []) as Invite[]).filter(i => i.kind === "link" || !i.used_at);
  }

  /** Revokes one code by id, or every live code of a kind. True when any changed. */
  async revokeInvites(ref: { id?: string; kind?: unknown }): Promise<boolean> {
    let q = this.db.from("friend_invites").update({ revoked_at: new Date().toISOString() })
      .eq("owner_id", this.ownerId).is("revoked_at", null);
    if (ref.id !== undefined) { if (!isUuid(ref.id)) return false; q = q.eq("id", ref.id); }
    else if (ref.kind === "in_person" || ref.kind === "link") q = q.eq("kind", ref.kind);
    else throw new BrainError("say which code, or which kind");
    const { data, error } = await q.select("id");
    fail("revoke code", error);
    return (data ?? []).length > 0;
  }

  /** Whose code is this, and what would using it do? Changes nothing. */
  async peekInvite(token: unknown): Promise<{ kind: InviteKind; owner: Person }> {
    return this.atLeastFloor(() => this.peekNow(token));
  }
  private async peekNow(token: unknown): Promise<{ kind: InviteKind; owner: Person }> {
    const hash = tokenHash(token);
    if (!hash) throw new BrainError(INVITE_INVALID, 404);
    const { data, error } = await this.db.rpc("friend_invite_peek", { p_user: this.ownerId, p_token_hash: hash, p_daily: INVITE_ATTEMPTS_PER_DAY });
    fail("read code", error);
    if (!data) throw new BrainError(INVITE_INVALID, 404);
    if (data === this.ownerId) throw new BrainError("That's your own code. Show it to a friend to scan.", 400);
    const { data: inv } = await this.db.from("friend_invites").select("kind").eq("token_hash", hash).single();
    return { kind: inv!.kind, owner: (await this.people([data as string])).get(data as string)! };
  }

  /** Uses a code: an in-person code makes the two friends now; a share link
   *  sends its owner a friend request. Every code that doesn't work, for
   *  whatever reason, gets the same answer. */
  async redeemInvite(token: unknown): Promise<RedeemResult> {
    await this.requireUsername();
    return this.atLeastFloor(() => this.redeemNow(token));
  }
  private async redeemNow(token: unknown): Promise<RedeemResult> {
    const hash = tokenHash(token);
    if (!hash) throw new BrainError(INVITE_INVALID, 404);
    const { data: inv } = await this.db.from("friend_invites").select("owner_id").eq("token_hash", hash).maybeSingle();
    const { data, error } = await this.db.rpc("friend_invite_redeem", {
      p_user: this.ownerId, p_token_hash: hash, p_daily: FRIEND_ATTEMPTS_PER_DAY, p_pending_cap: FRIEND_PENDING_CAP,
    });
    fail("use code", error);
    switch (data as string) {
      case "friends": case "requested":
        return { result: data as "friends" | "requested", with: (await this.people([inv!.owner_id])).get(inv!.owner_id)! };
      case "invalid": throw new BrainError(INVITE_INVALID, 404);
      case "self": throw new BrainError("That's your own code. Show it to a friend to scan.", 400);
      default: this.requestOutcome(data as string); throw new Error("unreachable");
    }
  }
}

/** The hash a code is kept under, or null for anything that can't be one. */
function tokenHash(token: unknown): string | null {
  const t = typeof token === "string" ? token.trim() : "";
  return /^[A-Za-z0-9_-]{43}$/.test(t) ? hashToken(t) : null;
}
