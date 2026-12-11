import { useCallback, useEffect, useState } from "react";
import { api, configured, supabase, type Me, type Session } from "./api";
import { Link, navigate, usePath } from "./ui";
import { AuthPage } from "./pages/Auth";
import { MemoriesPage } from "./pages/Memories";
import { RecallPage } from "./pages/Recall";
import { RoomsPage } from "./pages/Rooms";
import { ConnectPage } from "./pages/Connect";
import { PrivacyPage } from "./pages/Privacy";
import { OnboardingPage } from "./pages/Onboarding";
import { ConsentPage } from "./pages/Consent";

const NAV = [
  { to: "/memories", label: "Memories" },
  { to: "/recall", label: "Try recall" },
  { to: "/rooms", label: "Meeting room" },
  { to: "/connect-apps", label: "Connect apps" },
  { to: "/privacy", label: "Privacy & data" },
];

export function App() {
  const path = usePath();
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  const refreshMe = useCallback(async () => {
    try { setMe(await api<Me>("/me")); } catch { setMe(null); }
  }, []);
  useEffect(() => { if (session) void refreshMe(); else setMe(null); }, [session, refreshMe]);

  if (!configured) {
    return <main className="center-page"><div className="card narrow">
      <h1>Almost there</h1>
      <p>This server has no Supabase settings yet. Set <code>SUPABASE_URL</code>, <code>SUPABASE_ANON_KEY</code> and
        <code> SUPABASE_SERVICE_ROLE_KEY</code>, then restart it. The README walks through it.</p>
    </div></main>;
  }
  if (session === undefined) return <main className="center-page"><p className="muted">Loading…</p></main>;

  // The OAuth consent screen works signed in or out.
  if (path === "/connect") return <ConsentPage session={session} />;

  if (!session) return <AuthPage />;
  if (!me) return <main className="center-page"><p className="muted">Loading your brain…</p></main>;

  if (!me.settings.onboarded && path !== "/welcome") { navigate("/welcome"); return null; }
  if (path === "/welcome") return <OnboardingPage me={me} onDone={async () => { await refreshMe(); navigate("/memories"); }} />;
  if (path === "/" || !NAV.some(n => path.startsWith(n.to))) { navigate("/memories"); return null; }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="logo" aria-hidden>◉</span> Selective Memory</div>
        <nav>
          {NAV.map(n => <Link key={n.to} to={n.to} className={path.startsWith(n.to) ? "active" : ""}>{n.label}</Link>)}
        </nav>
        <div className="sidebar-foot">
          {me.settings.paused && <p className="pill warn">Memory paused</p>}
          <p className="muted small">{me.memory_count} memories{me.memory_limit ? ` of ${me.memory_limit}` : ""}</p>
          <p className="muted small" title={me.email ?? ""}>{me.email}</p>
          <button className="btn ghost small" onClick={() => supabase.auth.signOut()}>Sign out</button>
        </div>
      </aside>
      <main className="content">
        {path.startsWith("/memories") && <MemoriesPage onChange={refreshMe} />}
        {path.startsWith("/recall") && <RecallPage />}
        {path.startsWith("/rooms") && <RoomsPage />}
        {path.startsWith("/connect-apps") && <ConnectPage me={me} />}
        {path.startsWith("/privacy") && <PrivacyPage me={me} onChange={refreshMe} />}
      </main>
    </div>
  );
}
