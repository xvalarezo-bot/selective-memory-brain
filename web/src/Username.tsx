import { useState, type FormEvent } from "react";
import { useApi, type Profile } from "./api";
import { ErrorNote } from "./ui";
import { useT } from "./i18n";

/** Picks or changes the handle friends find you by. Calls onSaved with the new profile. */
export function UsernameForm({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const api = useApi();
  const { t } = useT();
  const [name, setName] = useState(profile.username ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = name.trim().replace(/^@/, "").toLowerCase();
  const fits = /^[a-z][a-z0-9_]{2,19}$/.test(clean);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("/profile/username", { method: "PUT", body: { username: clean } });
      onSaved(await api<Profile>("/profile"));
    } catch (err: any) { setError(err?.message ?? t.failed); } finally { setBusy(false); }
  }

  return (
    <form className="stack" onSubmit={save} data-testid="username-form">
      <label>{t.username.label}
        <span className="handle-input"><span aria-hidden="true">@</span>
          <input value={name} onChange={e => setName(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false}
            maxLength={21} inputMode="text" aria-describedby="username-rule" data-testid="username-input" />
        </span>
      </label>
      <p className="muted small" id="username-rule">{t.username.rule}</p>
      {profile.username && <p className="muted small">{t.username.renameNote}</p>}
      <ErrorNote error={error} />
      <button className="btn primary" disabled={busy || !fits || clean === profile.username} type="submit">
        {profile.username ? t.username.change : t.username.save}
      </button>
    </form>
  );
}
