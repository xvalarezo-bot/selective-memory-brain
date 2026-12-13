import { useCallback, useEffect, useRef, useState } from "react";
import { api, configured, supabase, type Me, type Session } from "./api";
import { Brand, LangToggle, Link, navigate, usePath } from "./ui";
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

const NAV = [
  { to: "/memories", key: "memories" },
  { to: "/todos", key: "todos" },
  { to: "/projects", key: "projects" },
  { to: "/friends", key: "friends" },
  { to: "/shared", key: "shared" },
  { to: "/review", key: "review" },
  { to: "/status", key: "status" },
  { to: "/recall", key: "recall" },
  { to: "/rooms", key: "rooms" },
  { to: "/connect-apps", key: "connect" },
  { to: "/privacy", key: "privacy" },
] as const;

export function App() {
  return <LangProvider><Shell /></LangProvider>;
}

function Shell() {
  const { t } = useT();
  const path = usePath();
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);
  const nav = useRef<HTMLElement>(null);
  // On a phone the screens are a row along the bottom: keep the current one in view.
  useEffect(() => { nav.current?.querySelector<HTMLElement>("a.active")?.scrollIntoView?.({ inline: "center", block: "nearest" }); }, [path, me]);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  const refreshMe = useCallback(async () => {
    try { setMe(await api<Me>("/me")); } catch { setMe(null); }
  }, []);
  useEffect(() => { if (session) void refreshMe(); else setMe(null); }, [session, refreshMe]);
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

  // The OAuth consent screen works signed in or out.
  if (path === "/connect") return <ConsentPage session={session} />;

  if (!session) return <AuthPage note={pendingInvite() ? t.add.signInFirst : undefined} />;
  if (!me) return <main className="center-page"><p className="muted">{t.shell.loadingBrain}</p></main>;

  if (!me.settings.onboarded && path !== "/welcome") { navigate("/welcome"); return null; }
  if (path === "/welcome") return <OnboardingPage me={me} onDone={async () => { await refreshMe(); navigate(pendingInvite() ? "/add" : "/memories"); }} />;
  // A friend's code scanned before signing in waits on this device until now.
  if (path !== "/add" && pendingInvite()) { navigate("/add"); return null; }
  if (path !== "/add" && (path === "/" || !NAV.some(n => path.startsWith(n.to)))) { navigate("/memories"); return null; }

  const waiting = me.staged_count + me.todo_staged_count + me.project_staged_count + (me.link_staged_count ?? 0) + (me.dream_pending_count ?? 0);
  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />
        <nav ref={nav} aria-label={t.shell.screens}>
          {NAV.filter(n => n.key !== "shared" || me.sharing).map(n => <Link key={n.to} to={n.to} className={path.startsWith(n.to) ? "active" : ""}>
            {t.shell.nav[n.key]}
            {n.key === "review" && waiting > 0 && <span className="badge" aria-label={t.shell.waiting(waiting)} data-testid="review-badge">{waiting}</span>}
            {n.key === "todos" && me.todo_open_count > 0 && <span className="badge" aria-label={t.shell.openTodos(me.todo_open_count)} data-testid="todos-badge">{me.todo_open_count}</span>}
            {n.key === "friends" && (me.friend_request_count ?? 0) > 0 && <span className="badge" aria-label={t.shell.friendsWaiting(me.friend_request_count!)} data-testid="friends-badge">{me.friend_request_count}</span>}
            {n.key === "shared" && (me.share_waiting_count ?? 0) > 0 && <span className="badge" aria-label={t.shell.sharesWaiting(me.share_waiting_count!)} data-testid="shared-badge">{me.share_waiting_count}</span>}
            {n.key === "projects" && me.project_active_count > 0 && <span className="badge" aria-label={t.shell.activeProjects(me.project_active_count)} data-testid="projects-badge">{me.project_active_count}</span>}
          </Link>)}
        </nav>
        <div className="sidebar-foot">
          <div className="sidebar-meta">
            {me.settings.paused && <p className="pill warn">{t.shell.paused}</p>}
            <p className="muted small">{t.shell.count(me.memory_count, me.memory_limit)}</p>
            <p className="muted small" title={me.email ?? ""}>{me.email}</p>
          </div>
          <div className="sidebar-actions">
            <button className="btn ghost small" onClick={() => supabase.auth.signOut()}>{t.shell.signOut}</button>
            <LangToggle />
          </div>
        </div>
      </aside>
      <main className="content">
        {path === "/add" && <AddFriendPage />}
        {path.startsWith("/memories") && <MemoriesPage onChange={refreshMe} sharing={!!me.sharing} />}
        {path.startsWith("/friends") && <FriendsPage me={me} onChange={refreshMe} />}
        {path.startsWith("/shared") && <SharedPage me={me} onChange={refreshMe} />}
        {path.startsWith("/todos") && <TodosPage me={me} onChange={refreshMe} />}
        {path.startsWith("/projects") && <ProjectsPage me={me} onChange={refreshMe} />}
        {path.startsWith("/review") && <ReviewPage me={me} onChange={refreshMe} />}
        {path.startsWith("/status") && <StatusPage me={me} onChange={refreshMe} />}
        {path.startsWith("/recall") && <RecallPage />}
        {path.startsWith("/rooms") && <RoomsPage />}
        {path.startsWith("/connect-apps") && <ConnectPage me={me} />}
        {path.startsWith("/privacy") && <PrivacyPage me={me} onChange={refreshMe} />}
      </main>
    </div>
  );
}
