// Small, pure helpers shared by the server, the tests and the meeting room.

/** Lowercase, strip punctuation and collapse spaces, so "Salt-Water Taffy!"
 *  and "salt water taffy" compare equal. Cue matching and duplicate checks use it. */
export function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function clampUnit(n: unknown, fallback: number): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(1, v));
}

/** Strength fades with time since a memory last fired (half-life in days),
 *  so old, unused memories rank below fresh ones without being deleted. */
export function effectiveStrength(strength: number, lastActive: Date, now: Date, halfLifeDays = 90): number {
  const days = Math.max(0, (now.getTime() - lastActive.getTime()) / 86_400_000);
  return strength * Math.pow(0.5, days / halfLifeDays);
}

export function humanGap(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} seconds`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${Math.round(minutes)} minutes`;
  const hours = minutes / 60;
  if (hours < 48) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}

export interface ParsedTurn {
  ready: boolean;
  handoff: string;
}

/** A TURN must carry the plain lines "My turn" and "Input", plus
 *  "Ready: yes|no" and "Handoff: <actor|none>". Returns an error string when
 *  the format is wrong so the AI can fix it and post again. */
export function parseTurn(content: string): ParsedTurn | { error: string } {
  const lines = content.split(/\r?\n/).map(l => l.trim());
  const missing: string[] = [];
  if (!lines.some(l => /^my turn:?$/i.test(l))) missing.push('a line "My turn"');
  if (!lines.some(l => /^input:?$/i.test(l))) missing.push('a line "Input"');
  const readyLine = lines.find(l => /^ready\s*:/i.test(l));
  const handoffLine = lines.find(l => /^handoff\s*:/i.test(l));
  if (!readyLine) missing.push('a line "Ready: yes" or "Ready: no"');
  if (!handoffLine) missing.push('a line "Handoff: <actor or none>"');
  if (missing.length) return { error: `TURN rejected: content needs ${missing.join(", ")} (plain lines, no markdown).` };
  const readyValue = readyLine!.replace(/^ready\s*:/i, "").trim().toLowerCase();
  if (readyValue !== "yes" && readyValue !== "no")
    return { error: 'TURN rejected: "Ready:" must be exactly yes or no.' };
  const handoff = handoffLine!.replace(/^handoff\s*:/i, "").trim();
  if (!handoff) return { error: 'TURN rejected: "Handoff:" needs an actor name or none.' };
  return { ready: readyValue === "yes", handoff: handoff.slice(0, 64) };
}

/** Actor names identify which AI app wrote something. Keep them short and tidy. */
export function cleanActor(actor: string | undefined | null, fallback: string): string {
  const v = (actor ?? "").trim().replace(/\s+/g, " ").slice(0, 64);
  return v || fallback;
}
