// The no-account demo at /demo: a page of its own, outside the app, with no
// server calls, no sign-in code and no AI. What a person types is only ever
// written as text, and is gone when the page closes.
import "./demo.css";
import { LOGO_BOX, LOGO_DOT, LOGO_NAME, LOGO_PATHS } from "../../../src/logo";
import { APPS, cuesFor, hasWords, isQuestion, reply, seeds, visible, wake, type AppName, type Mem } from "./core";
import { WORDS, type DemoLang } from "./text";

type Line = { kind: "me" | "ai" | "sys" | "go"; text: string };
interface State { app: AppName; same: boolean; mems: Mem[]; woken: string[]; next: number; logs: Record<string, Line[]> }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]) {
  const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e;
}
// The app's own choices (web/src/i18n.ts, web/src/theme.ts), read without loading the app.
const kept = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const theme = kept("theme");
if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
const chosen = kept("lang");
let lang: DemoLang = chosen === "en" || chosen === "es" ? chosen : navigator.language?.toLowerCase().startsWith("es") ? "es" : "en";

function fresh(): State {
  const t = WORDS[lang], mems = seeds(lang), first = mems[0];
  const logs: State["logs"] = Object.fromEntries(APPS.map(a => [a, [{ kind: "ai", text: t.hello(a) }]]));
  logs[first.from] = [{ kind: "me", text: first.text }, { kind: "ai", text: t.got }, { kind: "sys", text: t.savedCues(first.cues.join(", ")) }, { kind: "go", text: t.go("ChatGPT") }];
  return { app: first.from, same: true, mems, woken: [], next: 1, logs };
}
let s = fresh();

function send(raw: string) {
  const text = raw.trim(), t = WORDS[lang], log = s.logs[s.app];
  if (!hasWords(text)) return;
  log.push({ kind: "me", text });
  if (isQuestion(text, lang)) {
    const seen = visible(s.mems, s.app, s.same), hits = wake(seen, text);
    s.woken = hits.map(h => h.mem.id);
    log.push({ kind: "sys", text: hits.length ? t.woke(hits.length, [...new Set(hits.map(h => h.cue))].join(", "), seen.length - hits.length) : t.none(seen.length) },
      { kind: "ai", text: reply(text, hits, lang) });
  } else {
    const mem = { id: `typed-${s.next++}`, text, cues: cuesFor(text, lang), from: s.app };
    s.mems = [mem, ...s.mems]; s.woken = [mem.id];
    log.push({ kind: "ai", text: t.got }, { kind: "sys", text: t.savedCues(mem.cues.join(", ")) });
  }
  draw();
}
function swap(app: AppName) { s.app = app; s.woken = []; draw(); drawChips(); }

const appButtons = APPS.map(a => el("button", { type: "button", textContent: a, onclick: () => swap(a) }));

function drawChips() {
  const t = WORDS[lang], from = seeds(lang)[0].from;
  $("chips").replaceChildren(...(s.app === from ? t.tell : t.questions.map(q => q.ask)).map(x => el("button", { type: "button", textContent: x, onclick: () => send(x) })));
}
function draw() {
  const t = WORDS[lang], log = $("log"), list = $("mems"), seen = visible(s.mems, s.app, s.same);
  appButtons.forEach(b => b.setAttribute("aria-pressed", String(b.textContent === s.app)));
  log.replaceChildren(...s.logs[s.app].map(l => l.kind === "go"
    ? el("button", { type: "button", className: "go", textContent: l.text, onclick: () => { swap("ChatGPT"); log.focus({ preventScroll: true }); } })
    : el("div", { className: l.kind, textContent: l.text })));
  log.scrollTop = log.scrollHeight;
  $("same").setAttribute("aria-pressed", String(s.same));
  $("same").textContent = t.same(s.same);
  const awake = s.mems.filter(m => s.woken.includes(m.id));
  $("count").textContent = `${t.sees(s.same, s.app, seen.length, s.mems.length)} ${t.awake(awake.length)}`;
  list.replaceChildren(...[...awake, ...s.mems.filter(m => !awake.includes(m))].map(m => {
    const forget = el("button", { type: "button", textContent: t.forget, onclick: () => { s.mems = s.mems.filter(x => x !== m); draw(); list.focus({ preventScroll: true }); } });
    forget.setAttribute("aria-label", t.forgetThis(m.text));
    return el("li", { className: awake.includes(m) ? "on" : seen.includes(m) ? "" : "off" }, el("b", { textContent: m.text }), forget, el("small", { textContent: t.from(m.from, m.cues.join(", ")) }));
  }));
  list.scrollTop = 0;
}
function words() {
  const t = WORDS[lang].page;
  document.documentElement.lang = lang; document.title = t.docTitle;
  document.querySelectorAll<HTMLElement>("[data-t]").forEach(e => { e.textContent = t[e.dataset.t as keyof typeof t]; });
  document.querySelectorAll<HTMLElement>("[data-label]").forEach(e => e.setAttribute("aria-label", t[e.dataset.label as keyof typeof t]));
  $<HTMLInputElement>("msg").placeholder = t.placeholder;
  document.querySelectorAll<HTMLElement>("[data-lang]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.lang === lang)));
}
function restart() { s = fresh(); words(); draw(); drawChips(); }

$("logo").innerHTML = `<svg viewBox="${LOGO_BOX}" role="img" aria-label="${LOGO_NAME}"><path fill="currentColor" d="${LOGO_PATHS[0]}"/><circle cx="${LOGO_DOT.cx}" cy="${LOGO_DOT.cy}" r="${LOGO_DOT.r}" fill="${LOGO_DOT.fill}"/><path fill="currentColor" d="${LOGO_PATHS[1]}"/></svg>`;
$("apps").append(...appButtons);
$("same").onclick = () => { s.same = !s.same; s.woken = []; draw(); };
$("reset").onclick = () => { $<HTMLInputElement>("msg").value = ""; restart(); };
$("form").onsubmit = e => { e.preventDefault(); const box = $<HTMLInputElement>("msg"); send(box.value); box.value = ""; };
document.querySelectorAll<HTMLElement>("[data-lang]").forEach(b => { b.onclick = () => {
  const next = b.dataset.lang as DemoLang;
  try { localStorage.setItem("lang", next); } catch { /* this visit only */ }
  // A new language brings its own memories and chats, so it starts over; what is typed but not sent stays in the box.
  if (next !== lang) { lang = next; restart(); }
}; });
restart();
