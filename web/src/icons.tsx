// Small line icons, drawn here so the page loads nothing from elsewhere.
// Each one is decoration: the words beside it (or the button's label) say what it is.
import type { ReactNode } from "react";

export type IconName =
  | "memories" | "recall" | "review" | "status" | "todos" | "projects" | "rooms" | "friends" | "shared"
  | "connect" | "plan" | "privacy" | "more" | "profile" | "search" | "link" | "lock" | "sun" | "moon" | "auto"
  | "back" | "expand" | "dots" | "open" | "chevron" | "plus"
  | "step_todo" | "step_in_progress" | "step_done";

const PATHS: Record<IconName, ReactNode> = {
  memories: <><circle cx="6" cy="7" r="2.2" /><circle cx="17" cy="6" r="2.2" /><circle cx="12" cy="17" r="2.2" /><path d="M8 7.6 15 6.4M7.2 9 11 15.2M16.2 8 13 15.1" /></>,
  recall: <><circle cx="11" cy="11" r="6.5" /><path d="M11 7.5v3.5l2.5 1.5M16 16l4 4" /></>,
  review: <><path d="M5 4h14v16H5z" /><path d="m8.5 12 2.2 2.2L15.5 9.5" /></>,
  status: <><path d="M4 19V5M4 19h16" /><path d="m7 15 3.5-4 3 2.5L19 7" /></>,
  todos: <><path d="M9 6h11M9 12h11M9 18h11" /><path d="m3.5 6 1.2 1.2L6.8 5M3.5 12l1.2 1.2L6.8 11M3.5 18l1.2 1.2L6.8 17" /></>,
  projects: <><rect x="3.5" y="4" width="17" height="16" rx="2" /><path d="M9 4v16M15 4v9" /></>,
  rooms: <><path d="M4 6.5a2.5 2.5 0 0 1 2.5-2.5h7A2.5 2.5 0 0 1 16 6.5v4a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5z" /><path d="M18 9.5a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2v2.5l-3-2.5h-3" /></>,
  friends: <><circle cx="9" cy="8" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><circle cx="17" cy="9" r="2.3" /><path d="M15.5 14.2A4.5 4.5 0 0 1 21 18.5" /></>,
  shared: <><path d="M12 15V4M8 8l4-4 4 4" /><path d="M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" /></>,
  connect: <><path d="M9 7V3M15 7V3" /><path d="M6 7h12v3a6 6 0 0 1-12 0z" /><path d="M12 16v5" /></>,
  plan: <><rect x="3.5" y="6" width="17" height="12" rx="2" /><path d="M3.5 10h17M7 14.5h4" /></>,
  privacy: <><path d="M12 3 5 6v5.5c0 4.2 3 7.8 7 9.5 4-1.7 7-5.3 7-9.5V6z" /><path d="m9 12 2.2 2.2L15.5 10" /></>,
  more: <><circle cx="5.5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="18.5" cy="12" r="1.4" /></>,
  profile: <><circle cx="12" cy="8.5" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /></>,
  search: <><circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 5 5" /></>,
  link: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>,
  lock: <><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8" /></>,
  moon: <path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z" />,
  auto: <><circle cx="12" cy="12" r="8" /><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" /></>,
  back: <path d="M15 5l-7 7 7 7" />,
  expand: <path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />,
  dots: <><circle cx="5.5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="18.5" cy="12" r="1.4" /></>,
  open: <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />,
  chevron: <path d="m9 5 7 7-7 7" />,
  plus: <path d="M12 5v14M5 12h14" />,
  // A step's state: empty, half full, full with a tick, so they differ without their colors.
  step_todo: <circle cx="12" cy="12" r="8.5" />,
  step_in_progress: <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" /></>,
  step_done: <><circle cx="12" cy="12" r="8.5" fill="currentColor" /><path className="tick" d="m8 12.4 2.8 2.8L16 9.6" /></>,
};

export function Icon({ name, className = "nav-icon" }: { name: IconName; className?: string }) {
  return (
    <svg className={className} width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true" focusable="false">{PATHS[name]}</svg>
  );
}
