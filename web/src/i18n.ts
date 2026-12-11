// English and Spanish for the landing page. The choice is kept in this browser,
// so the page opens in the same language next time.
import { useCallback, useEffect, useState } from "react";

export type Lang = "en" | "es";
export const LANGS: Lang[] = ["en", "es"];
const KEY = "lang";

/** A saved choice wins; otherwise Spanish for Spanish browsers, English for the rest. */
export function pickLang(saved: string | null | undefined, browser: string | undefined): Lang {
  if (saved === "en" || saved === "es") return saved;
  return browser?.toLowerCase().startsWith("es") ? "es" : "en";
}

function saved(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}

export function useLang(): [Lang, (l: Lang) => void] {
  const [lang, setLangState] = useState<Lang>(() => pickLang(saved(), typeof navigator === "undefined" ? undefined : navigator.language));
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem(KEY, l); } catch { /* private mode: still switches for this visit */ }
  }, []);
  return [lang, setLang];
}

const en = {
  lead: "A private memory for your AI apps. It stays quiet until something in the conversation reminds it.",
  signIn: "Sign in",
  createAccount: "Create account",
  email: "Email",
  password: "Password",
  magicLink: "Email me a sign-in link",
  checkEmail: "Check your email to confirm your address, then sign in.",
  linkSent: "We sent you a sign-in link.",
  emailFirst: "Enter your email first.",
  failed: "something went wrong",
  private: "Your memories are private to your account. Nobody else can read them.",
  language: "Language",
  cueTag: "cue",
  caption: "A cue in the conversation wakes the one memory it matches. The rest stay asleep.",
  scenes: [
    { cue: "Is this sauce safe to eat?", memory: "Peanut allergy" },
    { cue: "Book my flight home", memory: "Prefers aisle seats" },
    { cue: "What should I pack for Tokyo?", memory: "Tokyo trip in March" },
  ],
};

export type Strings = typeof en;

const es: Strings = {
  lead: "Una memoria privada para tus apps de IA. Se queda en silencio hasta que algo en la conversación se la recuerda.",
  signIn: "Iniciar sesión",
  createAccount: "Crear cuenta",
  email: "Correo electrónico",
  password: "Contraseña",
  magicLink: "Enviarme un enlace para iniciar sesión",
  checkEmail: "Revisa tu correo para confirmar tu dirección y luego inicia sesión.",
  linkSent: "Te enviamos un enlace para iniciar sesión.",
  emailFirst: "Primero escribe tu correo.",
  failed: "algo salió mal",
  private: "Tus recuerdos son privados para tu cuenta. Nadie más puede leerlos.",
  language: "Idioma",
  cueTag: "pista",
  caption: "Una pista en la conversación despierta el único recuerdo que coincide. Los demás siguen dormidos.",
  scenes: [
    { cue: "¿Esta salsa es segura para comer?", memory: "Alergia al maní" },
    { cue: "Reserva mi vuelo de regreso", memory: "Prefiere asiento de pasillo" },
    { cue: "¿Qué empaco para Tokio?", memory: "Viaje a Tokio en marzo" },
  ],
};

export const STRINGS: Record<Lang, Strings> = { en, es };
