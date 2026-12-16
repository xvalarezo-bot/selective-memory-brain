import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Friend, type FriendListing, type HeldRequest, type Invite, type Me, type Person, type Profile } from "../api";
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

/** Friends: requests (accepted here and nowhere else), adding by username,
 *  email, QR code or link, nicknames, and blocks. */
export function FriendsPage({ onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [list, setList] = useState<FriendListing | null>(null);
  const [blocked, setBlocked] = useState<Person[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await api<Profile>("/profile");
      setProfile(p);
      if (p.username) {
        setList(await api<FriendListing>("/friends"));
        setBlocked((await api<{ blocked: Person[] }>("/blocks")).blocked);
      }
      setError(null);
    } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const changed = async () => { await load(); onChange(); };
  /** Runs one action and reloads; a failure shows at the top of the page. */
  const act = async (f: () => Promise<unknown>) => {
    try { await f(); await changed(); } catch (e: any) { setError(e.message); }
  };

  return (
    <section data-testid="friends-page">
      <header className="page-head"><div>
        <h1>{t.friends.title}</h1>
        <p className="muted">{t.friends.lead}</p>
      </div></header>
      <ErrorNote error={error} onRetry={!profile || (profile.username && !list) ? () => { setError(null); void load(); } : undefined} />
      {!profile && !error && <Loading />}
      {profile && !profile.username && <div className="card narrow-col stack">
        <p>{t.friends.pickFirst}</p>
        <UsernameForm profile={profile} onSaved={() => void changed()} />
      </div>}
      {profile?.username && list && <>
        <HeldRequests held={list.held ?? []} act={act} />
        <Requests list={list} act={act} />
        <AddFriend />
        <FriendList friends={list.friends} act={act} />
        {list.outgoing.length > 0 && <>
          <h2>{t.friends.sentTitle}</h2>
          <div className="list compact" data-testid="friends-sent">
            {list.outgoing.map(r => <article key={r.id} className="row static row-with-action">
              <div className="row"><span className="row-title">{handleOf(r.to, t.friends.deleted)}</span>
                <span className="row-meta">{t.friends.waiting}</span></div>
              <button className="btn small ghost" onClick={() => act(() => api(`/friends/requests/${r.id}/cancel`, { body: {} }))}>{t.friends.cancel}</button>
            </article>)}
          </div>
        </>}
        {blocked.length > 0 && <>
          <h2>{t.friends.blockedTitle}</h2>
          <div className="list compact" data-testid="friends-blocked">
            {blocked.map((p, i) => <article key={p.username ?? `gone-${i}`} className="row static row-with-action">
              <div className="row"><span className="row-title">{handleOf(p, t.friends.deleted)}</span></div>
              {p.username && <button className="btn small" onClick={() => act(() => api(`/blocks/${encodeURIComponent(p.username!)}`, { method: "DELETE" }))}>{t.friends.unblock}</button>}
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
function Requests({ list, act }: { list: FriendListing; act: (f: () => Promise<unknown>) => Promise<void> }) {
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
                  <button className="btn primary" data-testid="friend-accept-confirm"
                    onClick={() => { setConfirming(null); void act(() => api(`/friends/requests/${r.id}/accept`, { body: {} })); }}>{t.friends.confirmAccept(who)}</button>
                  <button className="btn ghost" onClick={() => setConfirming(null)}>{t.friends.cancel}</button>
                </div>
              </div>
            : <div className="actions">
                <button className="btn primary small" data-testid="friend-accept" onClick={() => setConfirming(r.id)}>{t.friends.accept}</button>
                <button className="btn small" onClick={() => act(() => api(`/friends/requests/${r.id}/decline`, { body: {} }))}>{t.friends.decline}</button>
                <button className="btn small danger" onClick={() => confirm(t.friends.blockConfirm(who)) && act(() => api(`/friends/requests/${r.id}/block`, { body: {} }))}>{t.friends.block}</button>
              </div>}
        </article>;
      })}
    </div>
  </>;
}

/** Friend requests an app asked to send. Nothing has gone: each one goes
 *  only when the owner approves it here, once. There is no always-allow. */
function HeldRequests({ held, act }: { held: HeldRequest[]; act: (f: () => Promise<unknown>) => Promise<void> }) {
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
          <button className="btn primary small" data-testid="friend-held-approve"
            onClick={() => act(() => api(`/friends/held/${h.id}/approve`, { body: {} }))}>{t.friends.approveOnce}</button>
          <button className="btn small" data-testid="friend-held-deny"
            onClick={() => act(() => api(`/friends/held/${h.id}/deny`, { body: {} }))}>{t.friends.deny}</button>
        </div>
      </article>)}
    </div>
  </>;
}

/** Add by username or email (the answer is the same whether or not the
 *  account exists), by in-person QR code, or by share link. */
function AddFriend() {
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
          autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={320} data-testid="friend-add-input" />
        <button className="btn primary" type="submit" disabled={busy || !who.trim()}>{t.friends.send}</button>
      </form>
      {note && <p className="ok" role="status" data-testid="friend-add-note">{note}</p>}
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

export function FriendList({ friends, act }: { friends: Friend[]; act: (f: () => Promise<unknown>) => Promise<void> }) {
  const { t } = useT();
  return <>
    <h2>{t.friends.listTitle}</h2>
    {friends.length === 0
      ? <p className="muted" data-testid="friends-none">{t.friends.none}</p>
      : <div className="list" data-testid="friends-list">{friends.map(f => <FriendRow key={f.username ?? ""} f={f} act={act} />)}</div>}
  </>;
}

function FriendRow({ f, act }: { f: Friend; act: (f: () => Promise<unknown>) => Promise<void> }) {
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
        <button className="btn small" type="submit" disabled={nick === (f.nickname ?? "")}>{t.friends.saveNickname}</button>
      </form>
      <div className="actions">
        <button className="btn small ghost" onClick={() => confirm(t.friends.removeConfirm(who)) && act(() => api(`/friends/${encodeURIComponent(f.username ?? "")}`, { method: "DELETE" }))}>{t.friends.remove}</button>
        <button className="btn small danger" onClick={() => confirm(t.friends.blockConfirm(who)) && act(() => api(`/friends/${encodeURIComponent(f.username ?? "")}/block`, { body: {} }))}>{t.friends.block}</button>
      </div>
      <span id={`nickname-hint-${f.username ?? ""}`} className="hint">{t.friends.nicknameHint}</span>
    </article>
  );
}

export function Settings({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const { t } = useT();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="card stack narrow-col" data-testid="friends-settings">
      <h2>{t.friends.you}</h2>
      <p className="handle-big" data-testid="my-handle">@{profile.username}</p>
      <details><summary>{t.username.change}</summary><UsernameForm profile={profile} onSaved={onSaved} /></details>
      <label className="check">
        <input type="checkbox" checked={profile.requests_qr_only} data-testid="qr-only" onChange={async e => {
          try { onSaved(await api<Profile>("/profile", { method: "PATCH", body: { requests_qr_only: e.target.checked } })); setError(null); }
          catch (err: any) { setError(err.message); }
        }} />
        <span>{t.friends.qrOnly}<span className="hint"> {t.friends.qrOnlyHint}</span></span>
      </label>
      <ErrorNote error={error} />
    </div>
  );
}
