import { useCallback, useEffect, useState } from "react";
import { press, useApi, signOut, type FriendListing, type Me, type Person, type Profile } from "../api";
import { useT } from "../i18n";
import { UsernameForm } from "../Username";
import { ErrorNote, LangToggle, Link, Loading, ThemeChoice, initials, navigate } from "../ui";
import { BlockedList, FriendList, InPersonCode, Settings, SocialDoneNote, useNewestRead, useSocialActs } from "./Friends";
import { DeleteCard } from "./Privacy";
import { PasswordCard } from "./Password";

/** Who you are here: username, the in-person code, friends' names, how the app
 *  looks, your data, and the way out. Every part works as it does on its own screen. */
export function ProfilePage({ me, onChange }: { me: Me; onChange: () => void }) {
  const api = useApi();
  const { t } = useT();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [friends, setFriends] = useState<FriendListing | null>(null);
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
        const [f, b] = await Promise.all([api<FriendListing>("/friends"), api<{ blocked: Person[] }>("/blocks")]);
        if (!current()) return;
        setFriends(f); setBlocked(b.blocked);
      }
      setError(null); setReadFailed(false);
    } catch (e: any) { if (current()) { setError(e.message); setReadFailed(true); } }
  }, [newestRead]);
  useEffect(() => { void load(); }, [load]);
  // Blocking a friend here reads the lists again and says so at the top, with Unblock beside it.
  const { busy, done, top, act, block, unblock } = useSocialActs(async () => { await load(); onChange(); }, setError);
  const saved = (p: Profile) => { setProfile(p); void load(); onChange(); };
  // After a failed read the lists may be out of date, so their buttons wait for Try again.
  const listBusy = busy || readFailed;

  return (
    <section data-testid="profile-page">
      <header className="page-head"><div>
        <h1>{t.profile.title}</h1>
        <p className="muted">{t.profile.lead}</p>
      </div></header>
      <ErrorNote error={error} onRetry={readFailed ? () => { setError(null); void load(); } : undefined} />
      <SocialDoneNote done={done} busy={busy} top={top} unblock={unblock} />
      {!profile && !error && <Loading />}
      {profile && <>
        <div className="card profile-head">
          <span className="avatar" aria-hidden="true">{initials(profile.username, me.email)}</span>
          <div className="stack" style={{ gap: ".15rem", minWidth: 0 }}>
            <p className="handle-big">{profile.username ? `@${profile.username}` : t.profile.noUsername}</p>
            <p className="muted small">{me.email} · {t.shell.personal}</p>
          </div>
          <button className="btn" onClick={() => { const p = press(); void signOut().then(() => { if (!p.other()) navigate("/"); }); }}>{t.shell.signOut}</button>
        </div>

        <div className="profile-grid">
          <div className="card stack" data-testid="profile-settings">
            <h2>{t.profile.settingsTitle}</h2>
            <div className="setting-row"><span>{t.profile.language}</span><LangToggle /></div>
            <div className="setting-row"><span>{t.shell.theme}</span><ThemeChoice /></div>
          </div>
          {profile.username
            ? <Settings profile={profile} onSaved={saved} />
            : <div className="card stack" data-testid="profile-username">
                <h2>{t.profile.usernameTitle}</h2>
                <p>{t.friends.pickFirst}</p>
                <UsernameForm profile={profile} onSaved={saved} />
              </div>}
          {profile.username && <div className="card stack"><InPersonCode /></div>}

          {profile.username && friends && <div className="card stack" data-testid="profile-friends">
            <p className="muted">{t.profile.friendsLead}</p>
            <FriendList friends={friends.friends} act={act} busy={listBusy} block={block} />
            <div><Link to="/friends" className="btn">{t.profile.manageFriends}</Link></div>
          </div>}

          {profile.username && friends && <div className="card stack" data-testid="profile-blocked">
            <BlockedList blocked={blocked} busy={listBusy} unblock={unblock} />
          </div>}

        </div>

        <h2 style={{ margin: "1.5rem 0 .75rem" }}>{t.profile.dataTitle}</h2>
        <div className="profile-grid">
          {me.email && <PasswordCard email={me.email} />}
          <div className="card stack" data-testid="profile-data-elsewhere">
            <p>{t.profile.dataElsewhere}</p>
            <div><Link to="/privacy" className="btn">{t.profile.openPrivacy}</Link></div>
          </div>
          <DeleteCard email={me.email} />
        </div>
      </>}
    </section>
  );
}
