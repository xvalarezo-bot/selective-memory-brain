import type { ReactNode } from "react";
import { Icon, type IconName } from "../icons";
import { useT } from "../i18n";
import { LangToggle, Link, ThemeChoice } from "../ui";

/** On a phone, the screens that don't have a tab of their own, then language and theme. */
export function MorePage({ screens }: { screens: { to: string; icon: IconName; name: string; badge: ReactNode }[] }) {
  const { t } = useT();
  return (
    <section data-testid="more-page">
      <header className="page-head"><div>
        <h1>{t.more.title}</h1>
        <p className="muted">{t.more.lead}</p>
      </div></header>
      <ul className="place-list">
        {[...screens, { to: "/profile", icon: "profile" as IconName, name: t.shell.profile, badge: null }].map(s => (
          <li key={s.to}><Link to={s.to}><Icon name={s.icon} />{s.name}{s.badge}</Link></li>
        ))}
      </ul>
      <div className="card stack">
        <div className="setting-row"><h2>{t.profile.language}</h2><LangToggle /></div>
        <div className="setting-row"><h2>{t.shell.theme}</h2><ThemeChoice /></div>
      </div>
    </section>
  );
}
