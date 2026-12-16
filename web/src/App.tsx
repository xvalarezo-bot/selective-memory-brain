import { SkyCameras, newCameras } from "./skyCamera";
import { useMemo, useCallback, useEffect, useRef, useState } from "react";
import { api, configured, linkProblem, recoveryLink, supabase, type Me, type Profile, type Session } from "./api";
import { LinkProblemNote, NewPasswordPage } from "./pages/Password";
import { clearRecovering, markRecovering, onRecoveryDoneElsewhere, recoveringAccount, recoveryDone } from "./recovery";
import type { LinkProblem } from "./auth-url";
import { Brand, LangToggle, Link, ThemeButton, initials, navigate, usePath } from "./ui";
import { Icon, type IconName } from "./icons";
import { MorePage } from "./pages/More";
import { ProfilePage } from "./pages/Profile";
import { LangProvider, useT } from "./i18n";
import { AuthPage } from "./pages/Auth";
import { MemoriesPage } from "./pages/Memories";
import { RecallPage } from "./pages/Recall";
import { RoomsPage } from "./pages/Rooms";
import { ReviewPage } from "./pages/Review";
import { StatusPage } from "./pages/Status";
import { TodosPage } from "./pages/Todos";
import { ProjectsPage } from "./pages/Projects";
import { ConnectPage } from "./pages/Connect";
import { PrivacyPage } from "./pages/Privacy";
import { OnboardingPage } from "./pages/Onboarding";
import { ConsentPage } from "./pages/Consent";
import { AddFriendPage } from "./pages/AddFriend";
import { FriendsPage } from "./pages/Friends";
import { SharedPage } from "./pages/Shared";
import { pendingInvite } from "./invite";
import { DisclaimerText, acceptOnMain, sendPendingAccept } from "./disclaimer";

type NavKey = "memories" | "todos" | "projects" | "friends" | "shared" | "review" | "status" | "recall" | "rooms" | "connect" | "privacy";
type Group = "brain" | "workspace" | "settings";
/** Every screen, in the sidebar's groups and order. */
const NAV: { to: string; key: NavKey; group: Group; icon: IconName }[] = [
  { to: "/memories", key: "memories", group: "brain", icon: "memories" },
  { to: "/recall", key: "recall", group: "brain", icon: "recall" },
  { to: "/review", key: "review", group: "brain", icon: "review" },
  { to: "/status", key: "status", group: "brain", icon: "status" },
  { to: "/todos", key: "todos", group: "workspace", icon: "todos" },
  { to: "/projects", key: "projects", group: "workspace", icon: "projects" },
  { to: "/rooms", key: "rooms", group: "workspace", icon: "rooms" },
  { to: "/friends", key: "friends", group: "workspace", icon: "friends" },
  { to: "/shared", key: "shared", group: "workspace", icon: "shared" },
  { to: "/connect-apps", key: "connect", group: "settings", icon: "connect" },
  { to: "/privacy", key: "privacy", group: "settings", icon: "privacy" },
];
const GROUPS: Group[] = ["brain", "workspace", "settings"];
/** On a phone, five fixed tabs; everything else is under More. */
const TABS: { to: string; key: "memories" | "recall" | "review" | "todos" | "more"; icon: IconName }[] = [
  { to: "/memories", key: "memories", icon: "memories" },
  { to: "/recall", key: "recall", icon: "recall" },
  { to: "/review", key: "review", icon: "review" },
  { to: "/todos", key: "todos", icon: "todos" },
  { to: "/more", key: "more", icon: "more" },
];
/** Screens that are not in the sidebar's list but open from the shell. */
const EXTRA = ["/profile", "/more"];

export function App() {
  return <LangProvider><Shell /></LangProvider>;
}

function Shell() {
  const { t, lang } = useT();
  const path = usePath();
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const cameras = useMemo(newCameras, [session?.user.id]);
  const [me, setMe] = useState<Me | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);

  // Opened from a password reset link: the session is only for choosing a new
  // password. Kept for this tab and this account, so a reload still asks for it
  // until the new password is saved, and another account here is never asked.
  const [recoveringFor, setRecoveringForState] = useState<string | null>(() => recoveringAccount());
  const setRecoveringFor = useCallback((userId: string | null) => {
    if (userId) markRecovering(userId); else clearRecovering();
    setRecoveringForState(userId);
  }, []);
  // A link the page was opened from that didn't work, shown to a signed-in person too.
  const [problem, setProblem] = useState<LinkProblem | null>(null);
  useEffect(() => {
    // The reset link is exchanged while the client starts; wait for it, so the app never shows before the new-password screen.
    void Promise.all([supabase.auth.getSession(), recoveryLink, linkProblem]).then(([{ data }, recovery, p]) => {
      const id = data.session?.user.id ?? null;
      if (recovery && id) setRecoveringFor(id);
      // A mark left for another account (or none signed in) doesn't apply here.
      else if (recoveringAccount() && recoveringAccount() !== id) setRecoveringFor(null);
      // Signed out, the sign-in form says it; signed in, the app does (and only for this page load).
      if (data.session) setProblem(p);
      setSession(data.session);
    });
    const { data } = supabase.auth.onAuthStateChange((e, s) => {
      // The first session comes through the line above, together with what the link was.
      if (e === "INITIAL_SESSION") return;
      if (e === "PASSWORD_RECOVERY" && s) setRecoveringFor(s.user.id);
      else if (e === "SIGNED_OUT" || (s && recoveringAccount() && recoveringAccount() !== s.user.id)) setRecoveringFor(null);
      setSession(s);
    });
    // The new password was saved in another tab: this one stops asking for it.
    const stop = onRecoveryDoneElsewhere(() => setRecoveringForState(null));
    return () => { data.subscription.unsubscribe(); stop(); };
  }, [setRecoveringFor]);

  // A beta-notice accept ticked on the sign-in form is sent once the session
  // starts; /me is read only after it, so it shows the accept.
  const accepting = useRef<Promise<unknown>>(Promise.resolve());
  const refreshMe = useCallback(async () => {
    await accepting.current;
    try { setMe(await api<Me>("/me")); } catch { setMe(null); }
    // The username names the account at the foot of the sidebar; it is not needed to show the app.
    api<Profile>("/profile").then(setProfile).catch(() => {});
  }, []);
  useEffect(() => {
    if (!session) { setMe(null); return; }
    accepting.current = sendPendingAccept();
    void refreshMe();
  }, [session, refreshMe]);
  // Friends and their shares arrive from outside: read the counts again on each screen change.
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } if (session) void refreshMe(); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!configured) {
    return <main className="center-page"><div className="card narrow">
      <div className="card-top"><h1>{t.setup.title}</h1><LangToggle /></div>
      <p>{t.setup.before} <code>SUPABASE_URL</code>, <code>SUPABASE_ANON_KEY</code>,
        <code> SUPABASE_SERVICE_ROLE_KEY</code>; {t.setup.after}</p>
    </div></main>;
  }
  if (session === undefined) return <main className="center-page"><p className="muted">{t.shell.loading}</p></main>;

  // A reset link signed the person in: a new password comes before anything else, the consent screen included.
  if (session && recoveringFor === session.user.id) return <NewPasswordPage email={session.user.email ?? ""}
    onSaved={() => recoveryDone(session.user.id)} onDone={() => setRecoveringForState(null)} />;

  // The OAuth consent screen works signed in or out.
  if (path === "/connect") return <ConsentPage session={session} />;

  if (!session) return <AuthPage note={pendingInvite() ? t.add.signInFirst : undefined} />;
  if (!me) return <main className="center-page"><p className="muted">{t.shell.loadingBrain}</p></main>;

  // Nothing in the app opens until the current beta notice is accepted.
  if (me.disclaimer && !me.disclaimer.accepted) return <AcceptGate version={me.disclaimer.version} onAccepted={refreshMe} />;

  if (!me.settings.onboarded && path !== "/welcome") { navigate("/welcome"); return null; }
  if (path === "/welcome") return <OnboardingPage me={me} onDone={async () => { await refreshMe(); navigate(pendingInvite() ? "/add" : "/memories"); }} />;
  // A friend's code scanned before signing in waits on this device until now.
  if (path !== "/add" && pendingInvite()) { navigate("/add"); return null; }
  if (path !== "/add" && (path === "/" || !(NAV.some(n => path.startsWith(n.to)) || EXTRA.includes(path)))) { navigate("/memories"); return null; }

  const waiting = me.staged_count + me.todo_staged_count + me.project_staged_count + (me.link_staged_count ?? 0) + (me.dream_pending_count ?? 0);
  const screens = NAV.filter(n => n.key !== "shared" || me.sharing);
  const here = screens.find(n => path.startsWith(n.to));
  const who = profile?.username ? `@${profile.username}` : me.email ?? "";
  const avatar = <span className="avatar" aria-hidden="true">{initials(profile?.username, me.email)}</span>;
  // A count waiting on a screen, said in words for a screen reader. `tab` marks the phone's copy.
  const badge = (key: NavKey, tab = false) => {
    const id = (name: string) => tab ? undefined : name;
    if (key === "review" && waiting > 0) return <span className="badge" aria-label={t.shell.waiting(waiting)} data-testid={id("review-badge")}>{waiting}</span>;
    if (key === "todos" && me.todo_open_count > 0) return <span className="badge" aria-label={t.shell.openTodos(me.todo_open_count)} data-testid={id("todos-badge")}>{me.todo_open_count}</span>;
    const friendsN = (me.friend_request_count ?? 0) + (me.friend_held_count ?? 0);
    const sharedN = (me.share_waiting_count ?? 0) + (me.share_held_count ?? 0);
    if (key === "friends" && friendsN > 0) return <span className="badge" aria-label={t.shell.friendsWaiting(friendsN)} data-testid={id("friends-badge")}>{friendsN}</span>;
    if (key === "shared" && sharedN > 0) return <span className="badge" aria-label={t.shell.sharesWaiting(sharedN)} data-testid={id("shared-badge")}>{sharedN}</span>;
    if (key === "projects" && me.project_active_count > 0) return <span className="badge" aria-label={t.shell.activeProjects(me.project_active_count)} data-testid={id("projects-badge")}>{me.project_active_count}</span>;
    return null;
  };
  const crumb = path === "/profile" ? [t.shell.groups.settings, t.shell.profile]
    : path === "/more" ? [t.shell.home, t.shell.more]
    : here ? [here.group === "brain" ? t.shell.home : t.shell.groups[here.group], t.shell.nav[here.key]]
    : [t.shell.home];
  // A phone tab is current on its own screen; every other screen sits under More.
  const tabOn = (to: string) => to === "/more" ? !TABS.some(x => x.to !== "/more" && path.startsWith(x.to)) && path !== "/add" : path.startsWith(to);
  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />
        <nav className="side-nav" aria-label={t.shell.screens}>
          {GROUPS.map(g => (
            <div key={g} className="nav-group">
              <h2 className="nav-head" id={`nav-${g}`}>{t.shell.groups[g]}</h2>
              <ul aria-labelledby={`nav-${g}`}>
                {screens.filter(n => n.group === g).map(n => {
                  const on = path.startsWith(n.to);
                  return <li key={n.to}><Link to={n.to} className={on ? "active" : ""} aria-current={on ? "page" : undefined}>
                    <Icon name={n.icon} />{t.shell.nav[n.key]}{badge(n.key)}
                  </Link></li>;
                })}
              </ul>
            </div>
          ))}
        </nav>
        <Link to="/profile" className={`account${path === "/profile" ? " active" : ""}`} aria-current={path === "/profile" ? "page" : undefined}
          aria-label={t.shell.openProfile(who)} data-testid="account-link">
          {avatar}
          <span className="account-text"><strong title={who}>{who}</strong><span>{t.shell.count(me.memory_count, me.memory_limit)}</span></span>
        </Link>
      </aside>
      <div className="main-col">
        <header className="topbar">
          <Link to="/memories" className="topbar-brand" aria-label={t.shell.nav.memories}><Brand /></Link>
          <nav className="crumbs" aria-label={t.shell.breadcrumb}>
            <ol>{crumb.map((c, i) => <li key={i} aria-current={i === crumb.length - 1 ? "page" : undefined}>{c}</li>)}</ol>
          </nav>
          <div className="topbar-tools">
            <Link to="/privacy" className={`state-pill${me.settings.paused ? " paused" : ""}`} data-testid="memory-state"
              aria-label={me.settings.paused ? t.shell.memoryPausedLabel : t.shell.memoryOnLabel}>
              <i aria-hidden="true" />{me.settings.paused ? t.shell.paused : t.shell.memoryOn}
            </Link>
            <LangToggle />
            <ThemeButton />
            <Link to="/profile" className="avatar-link" aria-label={t.shell.openProfile(who)}>{avatar}</Link>
          </div>
        </header>
        <SkyCameras.Provider key={session.user.id} value={cameras}>
        <main className="content">
          <p className="beta-banner" data-testid="beta-main"><DisclaimerText text={t.beta.main} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
          {problem && problem !== "refused" && me.email && <LinkProblemNote problem={problem} email={me.email} onDismiss={() => setProblem(null)} />}
          {path === "/add" && <AddFriendPage />}
          {path.startsWith("/memories") && <MemoriesPage onChange={refreshMe} sharing={!!me.sharing} />}
          {path.startsWith("/friends") && <FriendsPage me={me} onChange={refreshMe} />}
          {path.startsWith("/shared") && <SharedPage me={me} onChange={refreshMe} />}
          {path.startsWith("/todos") && <TodosPage key={session.user.id} me={me} onChange={refreshMe} />}
          {path.startsWith("/projects") && <ProjectsPage me={me} onChange={refreshMe} />}
          {path.startsWith("/review") && <ReviewPage me={me} onChange={refreshMe} />}
          {path.startsWith("/status") && <StatusPage me={me} onChange={refreshMe} />}
          {path.startsWith("/recall") && <RecallPage />}
          {path.startsWith("/rooms") && <RoomsPage appBlocked={me.settings.paused || me.settings.review_writes} />}
          {path.startsWith("/connect-apps") && <ConnectPage me={me} />}
          {path.startsWith("/privacy") && <PrivacyPage me={me} onChange={refreshMe} />}
          {path === "/profile" && <ProfilePage me={me} onChange={refreshMe} />}
          {path === "/more" && <MorePage screens={screens.filter(n => !TABS.some(x => x.to === n.to)).map(n => ({ to: n.to, icon: n.icon, name: t.shell.nav[n.key], badge: badge(n.key, true) }))} />}
        </main>
        </SkyCameras.Provider>
      </div>
      <nav className="tabbar" aria-label={t.shell.tabsLabel}>
        {TABS.map(x => {
          const on = tabOn(x.to);
          return <Link key={x.to} to={x.to} className={on ? "active" : ""} aria-current={on ? "page" : undefined}>
            <Icon name={x.icon} /><span className="tab-name">{t.shell.tabs[x.key]}</span>{x.key !== "more" && badge(x.key, true)}
          </Link>;
        })}
      </nav>
    </div>
  );
}

/** Shown once after sign-in when the current beta notice hasn't been
 *  accepted yet (a sign-in from another tab, a magic link, or a new wording). */
function AcceptGate({ version, onAccepted }: { version: string; onAccepted: () => Promise<void> }) {
  const { t, lang } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="beta-gate">
        <div className="card-top"><Brand /><LangToggle /></div>
        <h1>{t.beta.gateTitle}</h1>
        <p className="lead">{t.beta.gateLead}</p>
        <section className="beta-note" aria-label={t.beta.region}>
          <p><DisclaimerText text={t.beta.main} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
        </section>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button className="btn primary" disabled={busy} data-testid="beta-accept" onClick={async () => {
            setBusy(true); setError(null);
            try { await acceptOnMain(lang, version); await onAccepted(); } catch (e: any) { setError(e?.message ?? t.failed); setBusy(false); }
          }}>{t.beta.accept}</button>
          <button className="btn ghost" disabled={busy} onClick={() => supabase.auth.signOut()}>{t.shell.signOut}</button>
        </div>
      </div>
    </main>
  );
}
