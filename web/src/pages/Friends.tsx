import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useApi, type Friend, type FriendListing, type HeldRequest, type Invite, type Me, type Person, type Profile } from "../api";
import { UsernameForm } from "../Username";
import { Qr } from "../Qr";
import { CodeLine, Empty, ErrorNote, Loading } from "../ui";
import { useT, type Lang } from "../i18n";

/** How a person shows on screen: the user's own name for them, with the
 *  @handle always beside it, so nobody can pass for someone else. */
export function useHandle() {
  const { t } = useT();
  return (p: Person, nickname?: string | null) => {
    const h = p.username ? `@${p.username}` : t.friends.deleted;
    return nickname ? `${nickname} (${h})` : h;
  };
}

export const day = (iso: string, lang: Lang) => new Date(iso).toLocaleDateString(lang, { month: "short", day: "numeric", year: "numeric" });
const clock = (iso: string, lang: Lang) => new Date(iso).toLocaleTimeString(lang, { hour: "numeric", minute: "2-digit" });

/** Starts a read and gives a check that it is still the newest one. A read that
 *  answers after a newer read began is dropped, errors included, so an old
 *  answer never puts back a blocked friend or a setting that was changed since. */
export function useNewestRead() {
  const newest = useRef(0);
  return useCallback(() => { const mine = ++newest.current; return () => mine === newest.current; }, []);
}

/** What the last block or unblock did, shown at the top of the screen so the
 *  result is in view wherever the button was. */
export type SocialDone = { kind: "blocked" | "unblocked"; who: string; username: string | null };
export type Act = (f: () => Promise<unknown>, done?: SocialDone) => Promise<void>;

/** Runs one friend action at a time: every action button is off while it runs,
 *  the screen reads its lists again afterwards, and a block or unblock leaves
 *  a note at the top that scrolls into view. A failure shows there too. */
export function useSocialActs(reload: () => Promise<void>, setError: (e: string | null) => void) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [done, setDone] = useState<SocialDone | null>(null);
  const top = useRef<HTMLDivElement>(null);
  // After the lists have redrawn, bring the note into view (on a phone the button was far below it).
  const show = () => { setTimeout(() => top.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), 0); };
  const act: Act = async (f, after) => {
    if (running.current) return;
    running.current = true; setBusy(true); setDone(null); setError(null);
    try {
      try { await f(); } catch (e: any) { setError(e.message); show(); return; }
      if (after) setDone(after);
      await reload();
      if (after) show();
    } finally { running.current = false; setBusy(false); }
  };
  const block = (who: string, username: string | null, path: string) =>
    act(() => api(path, { body: {} }), { kind: "blocked", who, username });
  const unblock = (who: string, username: string) =>
    act(() => api(`/blocks/${encodeURIComponent(username)}`, { method: "DELETE" }), { kind: "unblocked", who, username });
  return { busy, done, top, act, block, unblock };
}

/** The note a block or unblock leaves, with Unblock right there after a block. */
export function SocialDoneNote({ done, busy, top, unblock }: {
  done: SocialDone | null; busy: boolean; top: RefObject<HTMLDivElement | null>; unblock: (who: string, username: string) => Promise<void>;
}) {
  const { t } = useT();
  return <div ref={top} className="action-done" aria-live="polite">
    {done && <div className="notice stack" role="status" data-testid={`social-${done.kind}`}>
      <p>{done.kind === "blocked" ? t.friends.blockedDone(done.who) : t.friends.unblockedDone(done.who)}</p>
      {done.kind === "blocked" && done.username && <div className="actions">
        <button className="btn small" disabled={busy} data-testid="social-undo-block"
          onClick={() => void unblock(done.who, done.username!)}>{t.friends.unblockWho(done.who)}</button>
      </div>}
    </div>}
  </div>;
}

/** Everyone this account blocked, each with an Unblock button. Shown even when
 *  empty, so the place to unblock someone is always on the screen. */
export function BlockedList({ blocked, busy, unblock }: { blocked: Person[]; busy: boolean; unblock: (who: string, username: string) => Promise<void> }) {
  const { t } = useT();
  return <section className="stack blocked-section" aria-labelledby="blocked" data-testid="blocked-section">
    <h2 id="blocked">{blocked.length ? t.friends.blockedCount(blocked.length) : t.friends.blockedTitle}</h2>
    <p className="muted small">{t.friends.blockedLead}</p>
    {blocked.length === 0
      ? <p className="muted" data-testid="friends-blocked-none">{t.friends.blockedNone}</p>
      : <div className="list compact" data-testid="friends-blocked">
          {blocked.map((p, i) => {
            const who = handleOf(p, t.friends.deleted);
            return <article key={p.username ?? `gone-${i}`} className="row static row-with-action" data-testid="blocked-person">
              <div className="row"><span className="row-title">{who}</span></div>
              {p.username && <button className="btn small" disabled={busy} aria-label={t.friends.unblockWho(who)} data-testid="unblock"
                onClick={() => void unblock(who, p.username!)}>{t.friends.unblock}</button>}
            </article>;
          })}
        </div>}
  </section>;
}

/** Friends: requests (accepted here and nowhere else), adding by username,
 *  email, QR code or link, nicknames, and blocks. */
export function FriendsPage({ onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t } = useT();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [list, setList] = useState<FriendListing | null>(null);
  const [blocked, setBlocked] = useState<Person[]>([]);
  const [error, setError] = useState<string | null>(null);
  // A failed read offers Try again, also when the lists are already on screen.
  const [readFailed, setReadFailed] = useState(false);

  const newestRead = useNewestRead();
  const load = useCallback(async () => {
    const current = newestRead();
    try {
      const p = await api<Profile>("/profile");
      if (!current()) return;
      setProfile(p);
      if (p.username) {
        const [l, b] = await Promise.all([api<FriendListing>("/friends"), api<{ blocked: Person[] }>("/blocks")]);
        if (!current()) return;
        setList(l); setBlocked(b.blocked);
      }
      setError(null); setReadFailed(false);
    } catch (e: any) { if (current()) { setError(e.message); setReadFailed(true); } }
  }, [newestRead]);
  useEffect(() => { void load(); }, [load]);
  const changed = async () => { await load(); onChange(); };
  const { busy, done, top, act, block, unblock } = useSocialActs(changed, setError);
  // After a failed read the lists may be out of date, so their buttons wait for Try again.
  const listBusy = busy || readFailed;

  return (
    <section data-testid="friends-page" aria-busy={busy}>
      <header className="page-head"><div>
        <h1>{t.friends.title}</h1>
        <p className="muted">{t.friends.lead}</p>
        {blocked.length > 0 && <button type="button" className="btn small ghost" data-testid="jump-blocked"
          onClick={() => document.getElementById("blocked")?.scrollIntoView?.({ block: "start", behavior: "smooth" })}>{t.friends.jumpBlocked(blocked.length)}</button>}
      </div></header>
      <ErrorNote error={error} onRetry={readFailed ? () => { setError(null); void load(); } : undefined} />
      <SocialDoneNote done={done} busy={busy} top={top} unblock={unblock} />
      {!profile && !error && <Loading />}
      {profile && !profile.username && <div className="card narrow-col stack">
        <p>{t.friends.pickFirst}</p>
        <UsernameForm profile={profile} onSaved={() => void changed()} />
      </div>}
      {profile?.username && list && <>
        <HeldRequests held={list.held ?? []} act={act} busy={listBusy} />
        <Requests list={list} act={act} busy={listBusy} block={block} />
        <AddFriend />
        <FriendList friends={list.friends} act={act} busy={listBusy} block={block} />
        <BlockedList blocked={blocked} busy={listBusy} unblock={unblock} />
        {list.outgoing.length > 0 && <>
          <h2>{t.friends.sentTitle}</h2>
          <div className="list compact" data-testid="friends-sent">
            {list.outgoing.map(r => <article key={r.id} className="row static row-with-action">
              <div className="row"><span className="row-title">{handleOf(r.to, t.friends.deleted)}</span>
                <span className="row-meta">{t.friends.waiting}</span></div>
              <button className="btn small ghost" disabled={listBusy} onClick={() => act(() => api(`/friends/requests/${r.id}/cancel`, { body: {} }))}>{t.friends.cancel}</button>
            </article>)}
          </div>
        </>}
        <Settings profile={profile} onSaved={p => { setProfile(p); void changed(); }} />
      </>}
    </section>
  );
}

const handleOf = (p: { username: string | null }, deleted: string) => p.username ? `@${p.username}` : deleted;

/** Waiting requests. Accepting asks again, with the stranger warning in view. */
function Requests({ list, act, busy, block }: { list: FriendListing; act: Act; busy: boolean; block: BlockFn }) {
  const api = useApi();
  const { t, lang } = useT();
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!list.incoming.length) return null;
  return <>
    <h2>{t.friends.requestsTitle}</h2>
    <div className="list" data-testid="friend-requests">
      {list.incoming.map(r => {
        const who = handleOf(r.from, t.friends.deleted);
        return <article key={r.id} className="row static" data-testid="friend-request">
          <span className="row-title handle-big">{who}
            {r.from.previous_username && <span className="muted small"> {t.friends.formerly(r.from.previous_username)}</span>}</span>
          <span className="row-meta">{t.friends.via[r.via]} · {t.friends.until(day(r.expires_at, lang))}</span>
          {confirming === r.id
            ? <div className="notice warn stack" role="alert" data-testid="stranger-warning">
                <strong>{t.friends.strangerTitle}</strong>
                <p>{t.friends.strangerBody}</p>
                <div className="actions">
                  <button className="btn primary" data-testid="friend-accept-confirm" disabled={busy}
                    onClick={() => { setConfirming(null); void act(() => api(`/friends/requests/${r.id}/accept`, { body: {} })); }}>{t.friends.confirmAccept(who)}</button>
                  <button className="btn ghost" onClick={() => setConfirming(null)}>{t.friends.cancel}</button>
                </div>
              </div>
            : <div className="actions">
                <button className="btn primary small" data-testid="friend-accept" disabled={busy} onClick={() => setConfirming(r.id)}>{t.friends.accept}</button>
                <button className="btn small" disabled={busy} onClick={() => act(() => api(`/friends/requests/${r.id}/decline`, { body: {} }))}>{t.friends.decline}</button>
                <button className="btn small danger" disabled={busy} data-testid="request-block"
                  onClick={() => confirm(t.friends.blockConfirm(who)) && block(who, r.from.username, `/friends/requests/${r.id}/block`)}>{t.friends.block}</button>
              </div>}
        </article>;
      })}
    </div>
  </>;
}

/** Friend requests an app asked to send. Nothing has gone: each one goes
 *  only when the owner approves it here, once. There is no always-allow. */
function HeldRequests({ held, act, busy }: { held: HeldRequest[]; act: Act; busy: boolean }) {
  const api = useApi();
  const { t, lang } = useT();
  if (!held.length) return null;
  return <>
    <h2>{t.friends.heldTitle}</h2>
    <p className="notice warn">{t.friends.heldNote}</p>
    <div className="list" data-testid="friends-held">
      {held.map(h => <article key={h.id} className="row static" data-testid="friend-held">
        <span className="row-title handle-big">@{h.to.username}</span>
        <span className="row-meta">{t.friends.heldBy(h.asked_by)} · {t.friends.until(day(h.expires_at, lang))}</span>
        <div className="actions">
          <button className="btn primary small" data-testid="friend-held-approve" disabled={busy}
            onClick={() => act(() => api(`/friends/held/${h.id}/approve`, { body: {} }))}>{t.friends.approveOnce}</button>
          <button className="btn small" data-testid="friend-held-deny" disabled={busy}
            onClick={() => act(() => api(`/friends/held/${h.id}/deny`, { body: {} }))}>{t.friends.deny}</button>
        </div>
      </article>)}
    </div>
  </>;
}

/** Add by username or email (the answer is the same whether or not the
 *  account exists), by in-person QR code, or by share link. */
function AddFriend() {
  const api = useApi();
  const { t, lang } = useT();
  const [who, setWho] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ url: string; expires_at: string } | null>(null);
  const [days, setDays] = useState(7);
  const [links, setLinks] = useState<Invite[]>([]);

  const loadLinks = useCallback(async () => {
    try { setLinks((await api<{ invites: Invite[] }>("/invites")).invites.filter(i => i.kind === "link")); } catch { /* shown on use */ }
  }, []);
  useEffect(() => { void loadLinks(); }, [loadLinks]);
  async function send(e: FormEvent) {
    e.preventDefault();
    const v = who.trim();
    if (!v) return;
    setBusy(true); setError(null); setNote(null);
    try {
      await api("/friends/requests", { body: v.includes("@") && !v.startsWith("@") ? { email: v } : { username: v.replace(/^@/, "") } });
      setWho(""); setNote(t.friends.sent);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }
  const run = async (f: () => Promise<void>) => {
    setError(null);
    try { await f(); } catch (err: any) { setError(err.message); }
  };

  return (
    <div className="card stack" data-testid="friends-add">
      <h2>{t.friends.addTitle}</h2>
      <form className="row-form" onSubmit={send}>
        <input value={who} onChange={e => setWho(e.target.value)} aria-label={t.friends.addLabel} placeholder={t.friends.addPlaceholder}
          autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={320} data-testid="friend-add-input" aria-describedby="add-qr-only-hint" />
        <button className="btn primary" type="submit" disabled={busy || !who.trim()}>{t.friends.send}</button>
      </form>
      <p className="hint" id="add-qr-only-hint" data-testid="add-qr-only-hint">{t.friends.addQrOnlyHint}</p>
      {note && <div role="status" data-testid="friend-add-note">
        <p className="ok">{note}</p>
        <p className="small">{t.friends.sentQrOnly}</p>
      </div>}
      <ErrorNote error={error} />

      <InPersonCode />

      <h2>{t.friends.linkTitle}</h2>
      <p className="muted">{t.friends.linkLead}</p>
      {link && <div className="stack" data-testid="share-link">
        <CodeLine text={link.url} />
        <p className="small muted">{t.friends.linkUntil(day(link.expires_at, lang))}. {t.friends.linkShown}</p>
      </div>}
      <div className="actions">
        <label className="row-form">{t.friends.linkFor}
          <select value={days} onChange={e => setDays(Number(e.target.value))}>
            {[1, 3, 7].map(n => <option key={n} value={n}>{t.friends.days(n)}</option>)}
          </select>
        </label>
        <button className="btn" data-testid="make-link" onClick={() => run(async () => {
          setLink(await api("/invites", { body: { kind: "link", days } })); await loadLinks();
        })}>{t.friends.makeLink}</button>
      </div>
      {links.length > 0 && <div className="actions">
        <span className="muted small">{t.friends.liveLinks(links.length)}</span>
        <button className="btn small ghost" data-testid="links-off" onClick={() => run(async () => {
          await api("/invites/revoke", { body: { kind: "link" } }); setLink(null); await loadLinks();
        })}>{t.friends.turnOffLinks}</button>
      </div>}
    </div>
  );
}

/** A code to show someone next to you: when they scan it, you are friends at once. */
export function InPersonCode() {
  const api = useApi();
  const { t, lang } = useT();
  const [code, setCode] = useState<{ id: string; url: string; expires_at: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // An in-person code stops working after 15 minutes: stop showing it then too.
  useEffect(() => {
    if (!code) return;
    const left = Date.parse(code.expires_at) - Date.now();
    const id = setTimeout(() => setCode(null), Math.max(0, left));
    return () => clearTimeout(id);
  }, [code]);
  const run = async (f: () => Promise<void>) => {
    setError(null);
    try { await f(); } catch (err: any) { setError(err.message); }
  };
  return <>
    <h2>{t.friends.inPersonTitle}</h2>
    <p className="muted">{t.friends.inPersonLead}</p>
    {code && <div className="qr-box stack" data-testid="in-person-code">
      <Qr text={code.url} label={t.friends.codeLabel} />
      <p className="small">{t.friends.codeUntil(clock(code.expires_at, lang))}</p>
    </div>}
    <div className="actions">
      <button className="btn" data-testid="show-code" onClick={() => run(async () => {
        setCode(await api("/invites", { body: { kind: "in_person" } }));
      })}>{code ? t.friends.newCode : t.friends.showCode}</button>
      {code && <button className="btn ghost" onClick={() => run(async () => {
        await api(`/invites/${code.id}`, { method: "DELETE" }); setCode(null);
      })}>{t.friends.hideCode}</button>}
    </div>
    <ErrorNote error={error} />
  </>;
}

/** Blocks someone by the given path and leaves the "blocked" note at the top. */
export type BlockFn = (who: string, username: string | null, path: string) => Promise<void>;

export function FriendList({ friends, act, busy, block }: { friends: Friend[]; act: Act; busy: boolean; block: BlockFn }) {
  const { t } = useT();
  return <>
    <h2>{t.friends.listTitle}</h2>
    {friends.length === 0
      ? <p className="muted" data-testid="friends-none">{t.friends.none}</p>
      : <div className="list" data-testid="friends-list">{friends.map(f => <FriendRow key={f.username ?? ""} f={f} act={act} busy={busy} block={block} />)}</div>}
  </>;
}

function FriendRow({ f, act, busy, block }: { f: Friend; act: Act; busy: boolean; block: BlockFn }) {
  const api = useApi();
  const { t, lang } = useT();
  const show = useHandle();
  const [nick, setNick] = useState(f.nickname ?? "");
  const who = show(f, f.nickname);
  return (
    <article className="row static" data-testid="friend">
      <span className="row-title" data-testid="friend-name">{who}
        {f.previous_username && <span className="muted small"> {t.friends.formerly(f.previous_username)}</span>}</span>
      <span className="row-meta">{t.friends.since(day(f.since, lang))}</span>
      <form className="row-form" onSubmit={e => { e.preventDefault(); void act(() => api(`/friends/${encodeURIComponent(f.username ?? "")}`, { method: "PATCH", body: { nickname: nick } })); }}>
        <input value={nick} maxLength={24} onChange={e => setNick(e.target.value)} aria-label={`${t.friends.nickname}: ${handleOf(f, t.friends.deleted)}`}
          placeholder={t.friends.nickname} aria-describedby={`nickname-hint-${f.username ?? ""}`} data-testid="friend-nickname" />
        <button className="btn small" type="submit" disabled={busy || nick === (f.nickname ?? "")}>{t.friends.saveNickname}</button>
      </form>
      <div className="actions">
        <button className="btn small ghost" disabled={busy} onClick={() => confirm(t.friends.removeConfirm(who)) && act(() => api(`/friends/${encodeURIComponent(f.username ?? "")}`, { method: "DELETE" }))}>{t.friends.remove}</button>
        <button className="btn small danger" disabled={busy} data-testid="friend-block"
          onClick={() => confirm(t.friends.blockConfirm(who)) && block(who, f.username, `/friends/${encodeURIComponent(f.username ?? "")}/block`)}>{t.friends.block}</button>
      </div>
      <span id={`nickname-hint-${f.username ?? ""}`} className="hint">{t.friends.nicknameHint}</span>
    </article>
  );
}

export function Settings({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const api = useApi();
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  // One save at a time, so an older answer can't land after a newer one.
  const [saving, setSaving] = useState(false);
  return (
    <div className="card stack narrow-col" data-testid="friends-settings">
      <h2>{t.friends.you}</h2>
      <p className="handle-big" data-testid="my-handle">@{profile.username}</p>
      <details><summary>{t.username.change}</summary><UsernameForm profile={profile} onSaved={onSaved} /></details>
      <label className="check">
        <input type="checkbox" checked={profile.requests_qr_only} disabled={saving} data-testid="qr-only" onChange={async e => {
          setSaving(true);
          try { onSaved(await api<Profile>("/profile", { method: "PATCH", body: { requests_qr_only: e.target.checked } })); setError(null); }
          catch (err: any) { setError(err.message); }
          finally { setSaving(false); }
        }} />
        <span>{t.friends.qrOnly}<span className="hint"> {t.friends.qrOnlyHint}</span></span>
      </label>
      {profile.requests_qr_only && <p className="notice" role="note" data-testid="qr-only-on">{t.friends.qrOnlyOn}</p>}
      <ErrorNote error={error} />
    </div>
  );
}
