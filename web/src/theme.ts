// Light, dark, or whatever the device uses. The choice is saved in this
// browser and set on <html data-theme>, which the stylesheet reads; with no
// choice the page follows prefers-color-scheme.
import { useEffect, useState } from "react";

export type Theme = "system" | "light" | "dark";
export const THEMES: Theme[] = ["system", "light", "dark"];
const KEY = "theme";
const EVENT = "themechange";

export function savedTheme(): Theme {
  try { const v = localStorage.getItem(KEY) as Theme; return THEMES.includes(v) ? v : "system"; } catch { return "system"; }
}

export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", theme);
}

export function setTheme(theme: Theme) {
  try { if (theme === "system") localStorage.removeItem(KEY); else localStorage.setItem(KEY, theme); } catch { /* this visit only */ }
  applyTheme(theme);
  window.dispatchEvent(new Event(EVENT));
}

/** The saved choice, kept in step across every control that shows it. */
export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, set] = useState<Theme>(savedTheme);
  useEffect(() => {
    const on = () => set(savedTheme());
    window.addEventListener(EVENT, on);
    window.addEventListener("storage", on);
    return () => { window.removeEventListener(EVENT, on); window.removeEventListener("storage", on); };
  }, []);
  return [theme, setTheme];
}
