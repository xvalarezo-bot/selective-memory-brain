import type { ReactNode } from "react";
import { ApiError, type Api, type Memory, type Seen } from "./api";
import { useT } from "./i18n";

/** The version of a memory on this page, sent with a decision about it so the
 *  server makes it only if that is still what the memory says. */
export const seenOf = (m: Seen): Seen => ({ id: m.id, version: m.version, status: m.status });

const CODES = ["memory_changed", "memory_replaced", "memory_exists"] as const;
/** When `err` says a memory isn't as this page showed it (nothing was saved),
 *  that memory as it is now. Null for any other failure, or when it is gone.
 *  `code`: it was changed, another one took its place (`m`), or a new memory
 *  would write over the details of this one. */
export async function changedMemory(err: unknown, api: Api): Promise<{ m: Memory; code: typeof CODES[number] } | null> {
  if (!(err instanceof ApiError) || !err.memoryId) return null;
  const code = CODES.find(c => c === err.code);
  if (!code) return null;
  const m = await api<Memory>(`/memories/${err.memoryId}`).catch(() => null);
  return m && { m, code };
}

/** Says a memory changed meanwhile and shows all it says now, cues too. `children` are the ways on. */
export function ChangedNote({ says, m, children }: { says: string; m: Memory; children?: ReactNode }) {
  const { t } = useT();
  const cues = m.cues.filter(c => c.kind === "semantic" && !c.auto);
  return (
    <div className="notice warn stack" role="alert" data-testid="memory-changed">
      <p>{says}</p>
      <div className="review-dup">
        <span className="row-title">{m.summary}</span>
        <span className="row-meta">{t.types[m.type]} · {t.editor.importance(Math.round(m.salience * 100))}
          {m.status !== "staged" && <> · {m.status === "active" ? t.memories.activeNow : t.memories.reasons[m.archive_reason ?? "FORGOTTEN"]}</>}</span>
        {m.body && <p className="review-body changed-body">{m.body}</p>}
        {cues.length > 0 && <span className="chips">{cues.map(c => <span className="chip" key={c.id}>{c.cue_text}</span>)}</span>}
      </div>
      {children}
    </div>
  );
}
