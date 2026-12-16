import { useCallback, useEffect, useState } from "react";
import { api, signOut, type FriendListing, type Me, type Profile } from "../api";
import { useT } from "../i18n";
import { UsernameForm } from "../Username";
import { ErrorNote, LangToggle, Link, Loading, ThemeChoice, initials, navigate } from "../ui";
import { FriendList, InPersonCode, Settings } from "./Friends";
import { DataCard, DeleteCard, PauseCard } from "./Privacy";
import { PasswordCard } from "./Password";

/** Who you are here: username, the in-person code, friends' names, how the app
 *  looks, your data, and the way out. Every part works as it does on its own screen. */
export function ProfilePage({ me, onChange }: { me: Me; onChange: () => void }) {
  const { t } = useT();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [friends, setFriends] = useState<FriendListing | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await api<Profile>("/profile");
      setProfile(p);
      if (p.username) setFriends(await api<FriendListing>("/friends"));
      setError(null);
    } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const act = async (f: () => Promise<unknown>) => {
    try { await f(); await load(); onChange(); } catch (e: any) { setError(e.message); }
  };
  const saved = (p: Profile) => { setProfile(p); void load(); onChange(); };

  return (
    <section data-testid="profile-page">
      <header className="page-head"><div>
        <h1>{t.profile.title}</h1>
        <p className="muted">{t.profile.lead}</p>
      </div></header>
      <ErrorNote error={error} onRetry={!profile ? () => { setError(null); void load(); } : undefined} />
      {!profile && !error && <Loading />}
      {profile && <>
        <div className="card profile-head">
          <span className="avatar" aria-hidden="true">{initials(profile.username, me.email)}</span>
          <div className="stack" style={{ gap: ".15rem", minWidth: 0 }}>
            <p className="handle-big">{profile.username ? `@${profile.username}` : t.profile.noUsername}</p>
            <p className="muted small">{me.email} · {t.shell.personal}</p>
          </div>
          <button className="btn" onClick={() => { void signOut().then(() => navigate("/")); }}>{t.shell.signOut}</button>
        </div>

        <div className="profile-grid">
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
            <FriendList friends={friends.friends} act={act} />
            <div><Link to="/friends" className="btn">{t.profile.manageFriends}</Link></div>
          </div>}

          {me.email && <PasswordCard email={me.email} />}

          <div className="card stack" data-testid="profile-settings">
            <h2>{t.profile.settingsTitle}</h2>
            <div className="setting-row"><span>{t.profile.language}</span><LangToggle /></div>
            <div className="setting-row"><span>{t.shell.theme}</span><ThemeChoice /></div>
          </div>
        </div>

        <h2 style={{ margin: "1.5rem 0 .75rem" }}>{t.profile.dataTitle}</h2>
        <div className="profile-grid">
          <PauseCard me={me} onChange={onChange} />
          <DataCard onChange={onChange} />
          <DeleteCard />
        </div>
      </>}
    </section>
  );
}
