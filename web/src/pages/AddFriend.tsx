import { useEffect, useState } from "react";
import { useApi, ApiError, type Person, type Profile } from "../api";
import { clearInvite, pendingInvite } from "../invite";
import { UsernameForm } from "../Username";
import { ErrorNote, Link, Loading } from "../ui";
import { useT } from "../i18n";

type Peek = { kind: "in_person" | "link"; owner: Person };

/** Where a friend's QR code or share link lands, once signed in. Nothing is
 *  used until the person presses the button. */
export function AddFriendPage() {
  const api = useApi();
  const { t } = useT();
  const [code] = useState(() => pendingInvite());
  const [profile, setProfile] = useState<Profile | null>(null);
  const [peek, setPeek] = useState<Peek | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ result: "friends" | "requested"; with: Person } | null>(null);
  const [busy, setBusy] = useState(false);
  // A failed read (offline, no answer) can be tried again; a code the server refused can't.
  const [attempt, setAttempt] = useState(0);
  const [canRetry, setCanRetry] = useState(false);

  useEffect(() => {
    setError(null); setCanRetry(false);
    void api<Profile>("/profile").then(setProfile).catch(e => { setError(e.message); setCanRetry(true); });
  }, [attempt]);
  useEffect(() => {
    if (!code || !profile?.username) return;
    api<Peek>("/invites/peek", { body: { token: code } }).then(setPeek).catch((e: ApiError) => {
      setError(e.message);
      if (e.status === 404 || e.status === 400) clearInvite(code);
      else setCanRetry(true);
    });
  }, [code, profile?.username, attempt]);

  async function use() {
    if (!code) return;
    setBusy(true); setError(null);
    try {
      setDone(await api("/invites/redeem", { body: { token: code } }));
      clearInvite(code);
    } catch (e: any) {
      setError(e.message);
      if (e instanceof ApiError && e.status !== 429 && e.kind !== "changed") clearInvite(code);
    } finally { setBusy(false); }
  }

  function notNow() { clearInvite(); window.history.pushState(null, "", "/memories"); window.dispatchEvent(new PopStateEvent("popstate")); }

  const handle = (p: Person) => p.username ? `@${p.username}` : t.add.deleted;
  return (
    <section className="stack narrow-col" data-testid="add-friend">
      <h1>{t.add.title}</h1>
      {!code && !done && <p>{t.add.none}</p>}
      {code && !profile && !error && <Loading />}
      {code && profile && !profile.username && <>
        <p>{t.add.pickFirst}</p>
        <UsernameForm profile={profile} onSaved={setProfile} />
      </>}
      {peek && !done && <div className="stack">
        <p className="handle-big" data-testid="add-owner">{handle(peek.owner)}
          {peek.owner.previous_username && <span className="muted small"> {t.add.formerly(peek.owner.previous_username)}</span>}</p>
        <p>{peek.kind === "in_person" ? t.add.inPerson : t.add.link}</p>
        <p className="notice warn" role="note">{t.add.stranger}</p>
        <div className="actions">
          <button className="btn primary" disabled={busy} onClick={use} data-testid="add-confirm">
            {peek.kind === "in_person" ? t.add.becomeFriends : t.add.sendRequest}
          </button>
          <button className="btn ghost" disabled={busy} onClick={notNow} data-testid="add-not-now">{t.add.notNow}</button>
        </div>
      </div>}
      <ErrorNote error={error} onRetry={canRetry && !peek ? () => setAttempt(n => n + 1) : undefined} />
      {/* Whatever happens with the code, there is always a way to set it aside. */}
      {code && !done && !peek && <div className="actions">
        <button className="btn ghost" disabled={busy} onClick={notNow} data-testid="add-not-now">{t.add.notNow}</button>
      </div>}
      {done && <div className="stack" role="status" data-testid="add-done">
        <p className="ok">{done.result === "friends" ? t.add.nowFriends(handle(done.with)) : t.add.requested(handle(done.with))}</p>
        <Link to="/memories" className="btn ghost">{t.add.back}</Link>
      </div>}
    </section>
  );
}
