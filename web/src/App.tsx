import { SkyCameras, newCameras } from "./skyCamera";
import { useMemo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { aboutSignIn, api, configured, followIfChanged, hearSignIn, order, storedSession, storedSignIn, switchSettings, whenTold, press, showing, forgetSignInEnded, rereadSignInWith, showAccount, linkProblem, openaiConsentVersion, readSession, sameSignInId, signInEnded, signInIdOf, signInKey, signOut, supabase, withTimeout, type Me, type Profile, type Session } from "./api";
import { ErrorBoundary, CrashNote, CrashPage } from "./ErrorBoundary";
import { LinkProblemNote, NewPasswordPage } from "./pages/Password";
import { ConfirmPage } from "./pages/Confirm";
import { isConfirmPath } from "./confirm-link";
import { onResetElsewhere, resetOnOpening, resetPending, resetSaved, resetStarted } from "./recovery";
import type { LinkProblem } from "./auth-url";
import { Brand, LangToggle, Link, ThemeButton, initials, navigate, under, usePath } from "./ui";
import { Icon, type IconName } from "./icons";
import { MorePage } from "./pages/More";
import { ProfilePage } from "./pages/Profile";
import { LangProvider, useT } from "./i18n";
import { AuthPage } from "./pages/Auth";
import { accountDeleted, checkDeletionAgain, deletionUnchecked, observeDeletionSession, subscribeDeletion } from "./goodbye";
import { MemoriesPage, type CountTicket } from "./pages/Memories";
import { RecallPage } from "./pages/Recall";
import { RoomsPage } from "./pages/Rooms";
import { ReviewPage } from "./pages/Review";
import { AdminPage } from "./pages/Admin";
import { StatusPage } from "./pages/Status";
import { TodosPage } from "./pages/Todos";
import { ProjectsPage } from "./pages/Projects";
import { ConnectPage } from "./pages/Connect";
import { PlanPage } from "./pages/Plan";
import { PrivacyPage, WaysOut } from "./pages/Privacy";
import { OnboardingPage } from "./pages/Onboarding";
import { ConsentPage } from "./pages/Consent";
import { AddFriendPage } from "./pages/AddFriend";
import { FriendsPage } from "./pages/Friends";
import { SharedPage } from "./pages/Shared";
import { clearInvite, pendingInvite } from "./invite";
import { nobodyHere, otherKept, subscribeKept, tellKept } from "./late-signin";
import { DisclaimerText, acceptOnMain, sendPendingAccept } from "./disclaimer";
import { LegalBoxes, LegalNote, NO_TICKS, acceptLegal, expireSignupLegal, forgetSignupLegal, sendSignupLegal } from "./legal-accept";
import { forgetTour, keepSavingTour } from "./tour";
import { AnswerNotSaved, OpenAIQuestion, useConsent, useSettled, type AnswerAs } from "./openai";
import { cameBack, readConsentWith, readFailed, readFinished, readStarted, startConsent } from "./openai-state";

type NavKey = "memories" | "todos" | "projects" | "friends" | "shared" | "review" | "status" | "recall" | "rooms" | "connect" | "plan" | "privacy" | "admin";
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
  { to: "/plan", key: "plan", group: "settings", icon: "plan" },
  { to: "/privacy", key: "privacy", group: "settings", icon: "privacy" },
  { to: "/admin", key: "admin", group: "settings", icon: "lock" },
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

function expireWaiting() { expireSignupLegal(); pendingInvite(); }

export function App() {
  useState(startConsent);
  // What waits in this browser for a sign-in waits a day at most, whether or not anyone signs in.
  useState(expireWaiting);
  useEffect(() => {
    // Another window may write it, change it or take it away: this one then counts the day anew,
    // so it still ends when the window that wrote it is long closed.
    const elsewhere = (e: StorageEvent) => { if (e.key === null || e.key.startsWith("pending-")) expireWaiting(); };
    window.addEventListener("storage", elsewhere);
    window.addEventListener("pageshow", expireWaiting);
    document.addEventListener("visibilitychange", expireWaiting);
    return () => {
      window.removeEventListener("storage", elsewhere);
      window.removeEventListener("pageshow", expireWaiting);
      document.removeEventListener("visibilitychange", expireWaiting);
    };
  }, []);
  return <LangProvider><ErrorBoundary fallback={reset => <CrashPage onRetry={reset} />}><DeletionCheck /><OtherKept /><AnswerNotSaved /><Shell /></ErrorBoundary></LangProvider>;
}

/** The account was deleted, but this browser's sign-in couldn't be read to make
 *  sure it was still that account, so nothing was signed out. Shown over every
 *  screen until the check goes through. Checking again never deletes anything
 *  again, and it signs out only the deleted account. */
function DeletionCheck() {
  const { t } = useT();
  const owed = useSyncExternalStore(subscribeDeletion, deletionUnchecked);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!owed) { setFailed(false); return; }
    // Any change to the sign-in is a good moment to check again by itself.
    const { data } = supabase.auth.onAuthStateChange(() => { void checkDeletionAgain(); });
    return () => data.subscription.unsubscribe();
  }, [owed]);
  if (!owed) return null;
  async function check() {
    setBusy(true);
    try { setFailed(await checkDeletionAgain() === "unreadable"); }
    finally { setBusy(false); }
  }
  return <div className="notice warn deletion-check" role="alert" data-testid="deletion-unchecked">
    <p>{t.privacy.deletedUnchecked}</p>
    {failed && <p>{t.privacy.deletedStillUnchecked}</p>}
    <div className="actions"><button className="btn small" disabled={busy} onClick={() => void check()} data-testid="deletion-check-again">{t.privacy.checkAgain}</button></div>
  </div>;
}

/** Someone pressed Sign in or opened an email link, and another account signed in here before it was answered. */
function OtherKept() {
  const { t } = useT();
  const other = useSyncExternalStore(subscribeKept, otherKept);
  if (!other) return null;
  return <div className="notice warn deletion-check" role="alert" data-testid="other-kept">
    <p>{other === "left" ? t.auth.otherLeft : t.auth.otherKept}</p>
    <div className="actions"><button className="btn small" onClick={() => tellKept(false)}>{t.openai.understood}</button></div>
  </div>;
}

/** The beta notice, or a new account's Terms and Privacy Policy, still waits: until then the server refuses all but the accept screen's own requests. */
const mustAccept = (me: Me) => (!!me.disclaimer && !me.disclaimer.accepted) || !!me.legal?.blocked;

function Shell() {
  const { t, lang } = useT();
  // Read as a store, so the sign-in screen redraws when a deletion finishes after it is already showing.
  const showDeleted = useSyncExternalStore(subscribeDeletion, accountDeleted);
  const path = usePath();
  const [signedIn, setSessionState] = useState<Session | null | undefined>(undefined);
  // Another window changed the sign-in, and this page can't read the change yet: nobody is shown until it can,
  // so nothing goes out as the account before, or fails as the next one.
  const [switching, setSwitching] = useState(false);
  // It has taken long: the page says so, and offers to reload.
  const [stalled, setStalled] = useState(false);
  /** Set while the page waits until it can read the sign-in that came last: which one, and when to say so. */
  const awaiting = useRef<{ target: string | null; heard: number; until: number } | null>(null);
  const session = switching ? undefined : signedIn;
  // The brain is read again only when the account or its sign-in session changes:
  // a refreshed token (TOKEN_REFRESHED) is the same sign-in and reloads nothing.
  const signedInAs = signInKey(session);
  // A password reset link made this sign-in: it is only for choosing a new password, in every window, until that is
  // saved or the sign-in is gone (recovery.ts). Read while drawing, so that no window draws the app for it.
  const [, drawAgain] = useState(0);
  useState(() => resetOnOpening(storedSignIn()));
  const resetting = !!signedInAs && resetPending() === signedInAs;
  // The message that it is saved stays until it is read.
  const [savedFor, setSavedFor] = useState<string | null>(null);
  // The sign-in couldn't be read (offline, no answer): say so, with a way to try again.
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [startTry, setStartTry] = useState(0);
  // Whether this page has had a session, so a sign-out (not a stale one at start) clears what waits on this device.
  const hadSession = useRef(false);
  const lastUser = useRef<string | null>(null);
  const setSession = useCallback((s: Session | null) => {
    observeDeletionSession(s?.user.id ?? null);
    // The account that was here is gone: what this page said to it goes too, and what waited on this
    // device for it, also when another one comes straight after it with no sign-out between.
    if (lastUser.current && lastUser.current !== s?.user.id) { setProblem(null); if (s) clearInvite(); }
    lastUser.current = s?.user.id ?? null;
    if (s) { hadSession.current = true; forgetSignInEnded(); }
    awaiting.current = null; setStalled(false); setSwitching(false); setSessionState(s);
  }, []);
  /** Goes by what is stored now, unless the page waits for that to change. */
  const reread = useCallback(() => {
    const turn = news.current;
    if (awaiting.current) return;
    // Read before newer news came: that news shows what is here now.
    void readSession().then(s => { if (news.current === turn) { order.heard(signInKey(s) ?? null, true); setSession(s); } }, () => {});
  }, [setSession]);
  useEffect(() => { nobodyHere(session === null); }, [session === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const cameras = useMemo(() => newCameras(session?.user.id), [session?.user.id]);
  // /me for the account signed in now: never another account's, after a switch.
  const [meOf, setMeOf] = useState<{ uid: string; me: Me } | null>(null);
  const me = meOf && meOf.uid === session?.user.id ? meOf.me : null;
  const [meError, setMeError] = useState<string | null>(null);
  const [profileOf, setProfileOf] = useState<{ uid: string; profile: Profile } | null>(null);
  const profile = profileOf && profileOf.uid === session?.user.id ? profileOf.profile : null;
  // A friend's code was set aside on the sign-in form: draw again.
  const [, setInviteTick] = useState(0);

  // A link the page was opened from that didn't work, shown to a signed-in person too.
  const [problem, setProblem] = useState<LinkProblem | null>(null);
  // Counts the news of the sign-in: only the newest is shown.
  const news = useRef(0);
  useEffect(() => {
    let live = true;
    const turn = news.current;
    setSessionError(null);
    // The reset link is exchanged while the client starts; wait for it, so the app never shows before the new-password screen.
    // Reading the sign-in can fail or hang (offline, the auth server down): then say so, never wait forever.
    void Promise.all([readSession(), withTimeout(linkProblem).catch(() => null)]).then(([session, p]) => {
      if (!live) return;
      // Signed out, the sign-in form says it; signed in, the app does (and only for this page load).
      if (session) setProblem(p);
      if (news.current === turn) setSession(session);
    }, (e: unknown) => { if (live) setSessionError(e instanceof Error ? e.message : t.failed); });
    return () => { live = false; };
  }, [startTry, setSession]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // The page has just opened: what is stored now is all it knows of.
    order.restart(storedSignIn() ?? null);
    /** What the auth client said last of the sign-in that counts. */
    let said: { key: string | null; e: string; s: Session | null } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (e: string, s: Session | null) => {
      // Marked already by the window that used the link, unless its app is from before that, or the browser keeps nothing.
      if (e === "PASSWORD_RECOVERY" && s) resetStarted(signInKey(s)!);
      // Signed out (here or in another tab): a friend's code waiting on this device goes too.
      if (e === "SIGNED_OUT" && hadSession.current) clearInvite();
      if (s) setSessionError(null);
      setSession(s);
    };
    /** Shows the sign-in that came last once the storage has it, and nobody until then. */
    const follow = () => {
      clearTimeout(timer);
      const target = order.last(), held = storedSignIn(), now = Date.now();
      const about = said?.key === target ? said : null;
      if (awaiting.current?.target !== target) {
        if (!awaiting.current && signInKey(signedInNow.current) === target && !about) return;   // on the page already
        news.current++;
      }
      // The auth client's own news says what kind of sign-in it is (a reset link asks for a new password), and comes with this.
      // Each sign-in has its own moment for that: one that comes while another is waited for doesn't take over what is left of it.
      if (held === undefined ? about : held === target && (about || (awaiting.current?.target === target && now >= awaiting.current.heard + switchSettings.newsMs))) {
        said = null;
        return show(about?.e ?? (target ? "SIGNED_IN" : "SIGNED_OUT"), about ? about.s : storedSession());
      }
      if (!awaiting.current) {
        // From here on nothing goes out as the account that was on the page, also before it is drawn again.
        uid.current = null; showAccount(undefined); setSwitching(true);
        awaiting.current = { target, heard: now, until: now + switchSettings.waitMs };
      } else if (awaiting.current.target !== target) awaiting.current = { target, heard: now, until: awaiting.current.until };
      const late = now >= awaiting.current.until;
      if (late) setStalled(true);
      timer = setTimeout(follow, late ? switchSettings.laterMs : switchSettings.everyMs);
    };
    // A change that the page waits for may have just come.
    const changedLate = (e: StorageEvent) => { if (awaiting.current && aboutSignIn(e)) follow(); };
    window.addEventListener("storage", changedLate);
    whenTold(follow);
    const { data } = supabase.auth.onAuthStateChange((e, s) => {
      // The first session comes through the line above, together with what the link was.
      if (e === "INITIAL_SESSION") return;
      const key = signInKey(s) ?? null, held = storedSignIn();
      // A new token is for a sign-in that was here already, never news of another one.
      if (e === "TOKEN_REFRESHED" && held !== undefined && held !== key) return;
      order.heard(key, !awaiting.current && held === key);
      // An older one, said again or heard late.
      if (order.last() !== key) return;
      // The one on the page, said again: no reason to wait for it if the storage has another one, whose own news is on its way.
      if (!awaiting.current && held !== undefined && held !== key && signInKey(signedInNow.current) === key) return;
      // Told late: another account signed in here since, so that is the one to show.
      if (s && !hearSignIn(s)) return reread();
      if (said?.key !== key || said.e !== "PASSWORD_RECOVERY") said = { key, e, s };
      follow();
    });
    // The new password was saved in another window: this one stops asking for it.
    const stop = onResetElsewhere(key => { if (signInKey(signedInNow.current) === key) drawAgain(n => n + 1); });
    return () => { news.current++; clearTimeout(timer); whenTold(() => {}); data.subscription.unsubscribe(); window.removeEventListener("storage", changedLate); stop(); };
  }, [setSession, reread]);

  // What was ticked on the sign-in form is sent a while after the session starts. Only an
  // account that still has something to accept waits for it: /me is read again after it. True if anything was sent.
  const accepting = useRef<Promise<boolean>>(Promise.resolve(false));
  const uid = useRef<string | null>(null);
  uid.current = session?.user.id ?? null;
  const signedInNow = useRef(session);
  signedInNow.current = session;
  const loaded = useRef(false);
  loaded.current = !!me;
  // Active memories, as the menu shows them: the count from the newest read,
  // whether /me's or the Memories screen's list, so the two never disagree.
  const countTurn = useRef(0);
  const [activeCount, setActiveCount] = useState<{ uid: string; n: number; turn: number } | null>(null);
  const countRead = useCallback((): CountTicket => ({ turn: ++countTurn.current, uid: uid.current }), []);
  const countReadDone = useCallback((n: number, ticket: CountTicket) => {
    const asked = ticket.uid;
    if (!asked || asked !== uid.current) return;
    setActiveCount(c => (c && c.uid === asked && c.turn > ticket.turn ? c : { uid: asked, n, turn: ticket.turn }));
  }, []);
  /** Reads /me again. With `rethrow`, a failure is also thrown to the caller, so a
   *  screen waiting on the new /me (the beta notice) can say so and offer its buttons again. */
  const refreshMe = useCallback(async (opts?: { rethrow?: boolean }) => {
    const asked = uid.current;
    // Nothing but the new password's own screen reads or sends anything until it is saved.
    if (!asked || resetPending() === signInKey(signedInNow.current)) return;
    // About whoever it was read as, and never over anything newer (openai-state.ts).
    const readMe = async () => {
      const read = readStarted(asked), ticket = countRead();
      try { const me = await api<Me>("/me"); readFinished(read, me.id, me.openai); return { me, ticket }; }
      catch (e) { readFailed(read); throw e; }
    };
    let waits = false;
    try {
      let { me: fresh, ticket } = await readMe();
      // Something has to be accepted, and may have been ticked on the form already: then its screen isn't shown.
      if (mustAccept(fresh)) {
        const sent = await accepting.current;
        if (asked !== uid.current) return;   // another account is here by now, with its own /me
        if (sent) ({ me: fresh, ticket } = await readMe());
      }
      waits = mustAccept(fresh);
      if (asked && asked === uid.current) { setMeOf({ uid: asked, me: fresh }); setMeError(null); countReadDone(fresh.memory_count, ticket); }
    } catch (e: any) {
      // A screen already showing keeps its counts; only a first load that fails says so, with a way out.
      // Another account is here by now, before this one's brain ever loaded: the page goes on to it, with no error that Try again can't end.
      if (asked === uid.current && !loaded.current) followIfChanged(e);
      const held = storedSignIn(), left = e?.kind === "changed" && held !== undefined && held !== signInKey(signedInNow.current);
      if (asked === uid.current && !left) setMeError(e?.message ?? t.failed);
      if (opts?.rethrow === true) throw e;
    }
    // Refused before that, when no screen shows it either: read once it is accepted.
    if (asked !== uid.current || waits) return;
    // The username names the account at the foot of the sidebar; it is not needed to show the app.
    api<Profile>("/profile").then(p => { if (asked && asked === uid.current) setProfileOf({ uid: asked, profile: p }); }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // An answer about OpenAI is bound to the sign-in this page shows (openai.tsx).
  const shown = useRef(signInIdOf(session));
  shown.current = signInIdOf(session);
  // Set while drawing, so that no request of this screen can start before it.
  showAccount(session === undefined ? undefined : session?.user.id ?? null, shown.current);
  useEffect(() => {
    rereadSignInWith(reread);
    return () => { rereadSignInWith(() => {}); showAccount(undefined); };
  }, [reread]);
  const answerAs = useMemo<AnswerAs | null>(() => {
    const as = resetting ? null : signInIdOf(session);
    return as && { as, live: () => sameSignInId(shown.current, as) };
  }, [signedInAs, resetting]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setMeError(null);
    if (!signedInAs || resetting) { setMeOf(null); setProfileOf(null); return; }
    // So is what was ticked on the sign-up form, for that same address only.
    // Neither goes out before another window's sign-in had the time to be heard of here: nothing is accepted for an account that lost its place.
    let moment: Promise<unknown> | undefined;
    const id = session!.user.id, stays = async () => {
      await (moment ??= new Promise(r => setTimeout(r, switchSettings.waitMs)));
      if (gone || uid.current !== id) return false;
      if ((storedSignIn() ?? signedInAs) === signedInAs) return true;
      reread();   // another account's by now, and no news of it came
      return false;
    };
    let gone = false;
    accepting.current = Promise.all([sendPendingAccept(session!.user.email, stays), sendSignupLegal(id, session!.user.email, undefined, stays)]).then(sent => sent.some(Boolean));
    void refreshMe();
    return () => { gone = true; };
  }, [signedInAs, resetting, refreshMe]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!openaiConsentVersion) return;
    const again = () => { if (uid.current) void refreshMe(); };
    readConsentWith(again);
    // Back to this tab: the answer may have changed in another one, or on another device.
    const seen = () => { if (document.visibilityState === "visible" && uid.current) { cameBack(uid.current); again(); } };
    document.addEventListener("visibilitychange", seen);
    return () => { readConsentWith(() => {}); document.removeEventListener("visibilitychange", seen); };
  }, [refreshMe]);
  const consent = useConsent(session?.user.id);
  useSettled(answerAs, false);
  // Friends and their shares arrive from outside: read the counts again on each screen change.
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } if (session) void refreshMe(); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  /** What a screen calls once something changed. A screen of an account that has left the page changes nothing here. */
  const changed = useMemo(() => {
    const whose = session?.user.id;
    return async (opts?: { rethrow?: boolean }) => { if (whose === uid.current) await refreshMe(opts); };
  }, [session?.user.id, refreshMe]);

  const tourDone = useCallback((id: string) => setMeOf(m => m && m.uid === id ? { ...m, me: { ...m.me, tour_done: true } } : m), []);
  // The tour was finished or skipped while it couldn't be saved: sent again until it is, for as long as its account
  // is on the page. `tourKept` tells it of a skip that couldn't be saved just now.
  const tourKept = useRef(() => {});
  // Finishing the introduction doesn't save the tour: only the server having it ends the wait.
  const tourOf = me && !mustAccept(me) ? me.id : undefined, tourOver = !!me?.tour_done;
  useEffect(() => {
    if (!tourOf) return;
    if (tourOver) return forgetTour(tourOf);
    const retry = keepSavingTour(tourOf, () => tourDone(tourOf));
    tourKept.current = retry.later;
    return () => { tourKept.current = () => {}; retry.stop(); };
  }, [tourOf, tourOver, tourDone]);

  // Everything a screen holds (what was typed or ticked, a half-done step, a secret shown once) belongs to the
  // account it was drawn for. `me` is null from the moment another account signs in, so every screen below that
  // needs it goes then. One that doesn't wait for it, or that agrees to something, is keyed by the sign-in.
  if (!configured) {
    return <main className="center-page"><div className="card narrow">
      <div className="card-top"><h1>{t.setup.title}</h1><LangToggle /></div>
      <p>{t.setup.before} <code>SUPABASE_URL</code>, <code>SUPABASE_ANON_KEY</code>,
        <code> SUPABASE_SERVICE_ROLE_KEY</code>; {t.setup.after}</p>
    </div></main>;
  }
  // An email's link stays on the page through a switch: it may be on its way already.
  if (switching && isConfirmPath(path)) return <ConfirmPage session={signedIn ?? null} />;
  if (session === undefined) {
    if (sessionError && !switching) return <StartProblem title={t.errors.sessionTitle} error={sessionError}
      onRetry={() => setStartTry(n => n + 1)} onSignOut={() => { void signOut("local").then(() => setStartTry(n => n + 1)); }} />;
    if (stalled) return <main className="center-page"><div className="card narrow stack" data-testid="catching-up">
      <div className="card-top"><Brand /><LangToggle /></div>
      <p role="status">{t.shell.catchingUp}</p>
      <div className="actions"><button className="btn" onClick={() => window.location.reload()}>{t.errors.reload}</button></div>
    </div></main>;
    return <main className="center-page"><p className="muted" role="status">{t.shell.loading}</p></main>;
  }

  // An email's confirm or reset link: a page with one button, signed in or out, in any browser.
  // It comes first, so a link opened where another account is signed in (or mid-reset) is still shown.
  if (isConfirmPath(path)) return <ConfirmPage session={session} />;

  // A reset link signed the person in: a new password comes before anything else, the consent screen included.
  if (session && signedInAs && (resetting || savedFor === signedInAs)) return <NewPasswordPage key={signedInAs} email={session.user.email ?? ""}
    onSaved={() => { if (signInKey(signedInNow.current) === signedInAs) setSavedFor(signedInAs); resetSaved(signedInAs); }} onDone={() => setSavedFor(null)} />;

  // The OAuth consent screen works signed in or out.
  // A new account that hasn't accepted the Terms and the Privacy Policy does that first. Until /me says whether it
  // has (what was ticked on the sign-up form is still on its way), nothing here can be allowed: the server would refuse.
  if (path === "/connect" && (!session || me)) return session && me?.legal?.blocked
    ? <AcceptGate key={signedInAs} me={me} beta={false} onAccepted={() => changed({ rethrow: true })} /> : <ConsentPage key={signedInAs ?? "signed out"} session={session} note={showDeleted ? t.privacy.accountDeleted : undefined} />;

  if (!session) {
    const invite = !!pendingInvite();
    return <AuthPage note={invite ? t.add.signInFirst : showDeleted ? t.privacy.accountDeleted : signInEnded() ? t.errors.sessionEnded : undefined}
      onDismissNote={invite ? () => { clearInvite(); setInviteTick(n => n + 1); } : undefined} />;
  }
  if (!me) {
    if (meError) return <StartProblem title={t.errors.brainTitle} lead={t.errors.brainLead} error={meError} email={session.user.email}
      onRetry={() => { setMeError(null); void refreshMe(); }} onSignOut={() => { void signOut(); }} />;
    return <main className="center-page"><p className="muted" role="status">{t.shell.loadingBrain}</p></main>;
  }

  // Nothing in the app opens until the current beta notice is accepted and, for
  // a new account, the Terms and the Privacy Policy: one screen for both.
  if (mustAccept(me)) return <AcceptGate key={signedInAs} me={me} beta={!!me.disclaimer && !me.disclaimer.accepted} onAccepted={() => changed({ rethrow: true })} />;

  if (!me.settings.onboarded && path !== "/welcome") { navigate("/welcome", { replace: true }); return null; }
  // A new account is asked about OpenAI on its first screen. It can go on without answering; the app then asks.
  const question = (inside = false) => answerAs && <OpenAIQuestion key={signedInAs} as={answerAs} onChange={changed} inside={inside} />;
  // The introduction, and the tour in it, shows once: an old link to it opens the app.
  if (me.settings.onboarded && path === "/welcome") { navigate(pendingInvite() ? "/add" : "/memories", { replace: true }); return null; }
  if (path === "/welcome") return <OnboardingPage key={me.id} me={me} question={question(true)} onTour={saved => { if (saved) tourDone(me.id); else tourKept.current(); }} onDone={async () => {
    // Saved on the server: the app opens now, even if reading /me again fails.
    setMeOf(m => m && m.uid === me.id ? { ...m, me: { ...m.me, settings: { ...m.me.settings, onboarded: true } } } : m);
    await changed(); if (showing(me.id)) navigate(pendingInvite() ? "/add" : "/memories", { replace: true });
  }} />;
  // A friend's code scanned before signing in waits on this device until now.
  if (path !== "/add" && pendingInvite()) { navigate("/add", { replace: true }); return null; }
  if (under(path, "/admin") && (!me.is_admin || path !== "/admin")) {
    navigate("/memories", { replace: true }); return null;
  }
  if (path !== "/add" && (path === "/" || !(NAV.some(n => under(path, n.to)) || EXTRA.includes(path)))) { navigate("/memories", { replace: true }); return null; }

  const liveCount = activeCount && activeCount.uid === session.user.id ? activeCount : null;
  const waiting = me.staged_count + me.todo_staged_count + me.project_staged_count + (me.link_staged_count ?? 0) + (me.dream_pending_count ?? 0) + (me.library_waiting_count ?? 0);
  const screens = NAV.filter(n => (n.key !== "shared" || me.sharing) && (n.key !== "admin" || me.is_admin) && (n.key !== "plan" || !!me.plan));
  const here = screens.find(n => under(path, n.to));
  const who = path === "/admin" ? t.shell.profile : profile?.username ? `@${profile.username}` : me.email ?? "";
  const avatar = <span className="avatar" aria-hidden="true">{path === "/admin" ? <Icon name="profile" /> : initials(profile?.username, me.email)}</span>;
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
  const tabOn = (to: string) => to === "/more" ? !TABS.some(x => x.to !== "/more" && under(path, x.to)) && path !== "/add" : under(path, to);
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
                  const on = under(path, n.to);
                  return <li key={n.to}><Link to={n.to} className={on ? "active" : ""} aria-current={on ? "page" : undefined}>
                    <Icon name={n.icon} />{t.shell.nav[n.key]}{badge(n.key)}
                  </Link></li>;
                })}
              </ul>
            </div>
          ))}
        </nav>
        <Link to="/profile" className={`account${path === "/profile" ? " active" : ""}`} aria-current={path === "/profile" ? "page" : undefined}
          data-testid="account-link">
          {avatar}<span className="sr-only">{t.shell.profile}: </span>
          <span className="account-text"><strong title={who}>{who}</strong>{path !== "/admin" && <span data-testid="account-count">{t.shell.count(liveCount ? liveCount.n : me.memory_count, me.memory_limit)}</span>}</span>
        </Link>
      </aside>
      <div className="main-col">
        <header className="topbar">
          <Link to="/memories" className="topbar-brand"><Brand /><span className="sr-only">{t.shell.nav.memories}</span></Link>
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
            <Link to="/profile" className="avatar-link">{avatar}<span className="sr-only">{t.shell.openProfile(who)}</span></Link>
          </div>
        </header>
        <SkyCameras.Provider key={session.user.id} value={cameras}>
        <main className="content">
          <ErrorBoundary resetKey={path} fallback={reset => <CrashNote onRetry={reset} />}>
          <p className="beta-banner" data-testid="beta-main"><DisclaimerText text={t.beta.main} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
          {me.recall_notice && consent?.openai.allowed && !consent.busy && !consent.unsure && <p className="beta-banner" role="note" data-testid="recall-notice"><DisclaimerText
            text={t.beta.recall(new Date(me.recall_notice.from).toLocaleString(lang, { dateStyle: "long", timeStyle: "short", timeZone: "UTC" }) + " UTC",
              Date.parse(me.recall_notice.from) <= Date.now())}
            privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>}
          {path !== "/admin" && me.legal?.ask && <LegalNote key={`legal ${signedInAs}`} account={me.id} onAccepted={() => changed()} />}
          {path !== "/admin" && question()}
          {path !== "/admin" && problem && me.email && <LinkProblemNote problem={problem} email={me.email} onDismiss={() => setProblem(null)} />}
          {path !== "/plan" && me.plan?.kind === "free" && me.plan.limit !== null && me.plan.used >= me.plan.limit &&
            <p className="notice warn" role="note" data-testid="brain-full">{t.plan.fullNote} <Link to="/plan">{t.plan.fullLink}</Link></p>}
          {path === "/add" && <AddFriendPage />}
          {under(path, "/memories") && <MemoriesPage onChange={changed} review={{ on: me.settings.review_writes, waiting: me.staged_count }} sharing={!!me.sharing}
            count={liveCount} onCountRead={countRead} onCountReadDone={countReadDone} />}
          {under(path, "/friends") && <FriendsPage me={me} onChange={changed} />}
          {under(path, "/shared") && <SharedPage me={me} onChange={changed} />}
          {under(path, "/todos") && <TodosPage key={session.user.id} me={me} onChange={changed} />}
          {under(path, "/projects") && <ProjectsPage me={me} onChange={changed} />}
          {under(path, "/review") && <ReviewPage me={me} onChange={changed} />}
          {under(path, "/status") && <StatusPage me={me} onChange={changed} />}
          {under(path, "/recall") && <RecallPage />}
          {under(path, "/rooms") && <RoomsPage appBlocked={me.settings.paused || me.settings.review_writes} />}
          {under(path, "/connect-apps") && <ConnectPage me={me} />}
          {under(path, "/plan") && <PlanPage key={me.id} me={me} onChange={changed} />}
          {under(path, "/privacy") && <PrivacyPage me={me} as={answerAs} onChange={changed} />}
          {path === "/admin" && me.is_admin && <AdminPage />}
          {path === "/profile" && <ProfilePage me={me} onChange={changed} />}
          {path === "/more" && <MorePage screens={screens.filter(n => !TABS.some(x => x.to === n.to)).map(n => ({ to: n.to, icon: n.icon, name: t.shell.nav[n.key], badge: badge(n.key, true) }))} />}
          </ErrorBoundary>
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
 *  accepted yet (a sign-in from another tab, a magic link, or a new wording),
 *  or when a new account has no acceptance of the Terms and the Privacy Policy. */
function AcceptGate({ me, beta, onAccepted }: { me: Me; beta: boolean; onAccepted: () => Promise<void> }) {
  const { t, lang } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The accept was saved but the app didn't load after it: the next press only loads the app again.
  const [saved, setSaved] = useState(false);
  // Only what is still missing: a half that was saved isn't asked again.
  const legal = !!me.legal?.blocked;
  const [ticks, setTicks] = useState(NO_TICKS);
  return (
    <main className="center-page">
      <div className="gate">
      <div className="card narrow stack" data-testid="beta-gate">
        <div className="card-top"><Brand /><LangToggle /></div>
        <h1>{t.beta.gateTitle}</h1>
        <p className="lead">{beta ? t.beta.gateLead : t.legal.gateLead}</p>
        {beta && <section className="beta-note" aria-label={t.beta.region}>
          <p><DisclaimerText text={t.beta.main} privacy={t.beta.privacy} terms={t.beta.terms} lang={lang} /></p>
        </section>}
        {legal && <LegalBoxes ticks={ticks} onChange={setTicks} />}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button className="btn primary" disabled={busy} data-testid="beta-accept" onClick={async () => {
            if (legal && !(ticks.terms && ticks.privacy)) { setError(t.legal.tickBoth); return; }
            // Both halves, and what follows them, are for the sign-in this was pressed on: when it goes, the rest stops.
            const p = press();
            setBusy(true); setError(null);
            try {
              if (!saved) {
                // Sending either again is safe: the first one saved stays.
                if (legal) { await acceptLegal(me.id, "gate", lang, p.api); forgetSignupLegal(me.email); }
                if (beta) await acceptOnMain(lang, me.disclaimer!.version, p.api);
                if (p.live()) setSaved(true);
              }
              if (p.live()) await onAccepted();
            } catch (e: any) { setError(e?.message ?? t.failed); followIfChanged(e); }
            // Whatever happened, Accept and Sign out work again; on success this screen closes.
            setBusy(false);
          }}>{t.beta.accept}</button>
          <button className="btn ghost" disabled={busy} onClick={() => { void signOut(); }}>{t.shell.signOut}</button>
        </div>
      </div>
      <WaysOut email={me.email} plan={!!me.plan?.subscription} />
      </div>
    </main>
  );
}

/** The app couldn't start: the sign-in couldn't be read, or the brain didn't load.
 *  Never a loading line that waits forever: what happened, Try again, and Sign out. */
function StartProblem({ title, lead, error, email, onRetry, onSignOut }: {
  title: string; lead?: string; error: string; email?: string | null; onRetry: () => void; onSignOut: () => void;
}) {
  const { t } = useT();
  return (
    <main className="center-page">
      <div className="card narrow stack" data-testid="start-problem">
        <div className="card-top"><Brand /><LangToggle /></div>
        <h1>{title}</h1>
        {lead && <p className="lead">{lead}</p>}
        <p className="error" role="alert">{error}</p>
        {email && <p className="muted small">{t.account.signedInAs} <strong>{email}</strong></p>}
        <div className="actions">
          <button className="btn primary" data-testid="start-retry" onClick={onRetry}>{t.errors.retry}</button>
          <button className="btn ghost" data-testid="start-sign-out" onClick={onSignOut}>{t.shell.signOut}</button>
        </div>
      </div>
    </main>
  );
}
