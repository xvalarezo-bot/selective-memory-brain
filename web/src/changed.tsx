import type { ReactNode } from "react";
import { ApiError, api, type Memory, type MemoryType } from "./api";
import { useT } from "./i18n";

/** A memory's words as this page shows them, sent with a decision about it so
 *  the server saves it only if they are still the current ones. */
export interface Seen { summary: string; body: string | null; type: MemoryType; salience: number }
export const seenOf = (m: Seen): Seen => ({ summary: m.summary, body: m.body ?? null, type: m.type, salience: m.salience });

/** When `err` says a memory was edited meanwhile (nothing was saved), that
 *  memory as it is now. Null for any other failure, or when it is gone. */
export async function changedMemory(err: unknown): Promise<Memory | null> {
  if (!(err instanceof ApiError) || err.code !== "memory_changed" || !err.memoryId) return null;
  return api<Memory>(`/memories/${err.memoryId}`).catch(() => null);
}

/** Says a memory changed meanwhile and shows what it says now. `children` are the ways on. */
export function ChangedNote({ says, m, children }: { says: string; m: Seen; children?: ReactNode }) {
  const { t } = useT();
  return (
    <div className="notice warn stack" role="alert" data-testid="memory-changed">
      <p>{says}</p>
      <div className="review-dup">
        <span className="row-title">{m.summary}</span>
        <span className="row-meta">{t.types[m.type]} · {t.editor.importance(Math.round(m.salience * 100))}</span>
        {m.body && <p className="review-body changed-body">{m.body}</p>}
      </div>
      {children}
    </div>
  );
}
