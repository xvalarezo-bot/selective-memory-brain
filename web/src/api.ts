import { createClient, type Session } from "@supabase/supabase-js";

declare global {
  interface Window { __BRAIN_CONFIG__?: { supabaseUrl: string; supabaseAnonKey: string; publicUrl: string } }
}

const cfg = window.__BRAIN_CONFIG__;
export const configured = !!cfg?.supabaseUrl && !!cfg?.supabaseAnonKey;
export const publicUrl = cfg?.publicUrl ?? window.location.origin;
export const supabase = createClient(cfg?.supabaseUrl ?? "http://invalid.local", cfg?.supabaseAnonKey ?? "missing", {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json?.error ?? `request failed (${res.status})`, res.status);
  return json as T;
}

export type MemoryType = "episodic" | "semantic" | "procedural";
export interface Cue { id: string; kind: "semantic" | "temporal"; cue_text: string; auto: boolean; fires_after: string | null; fired_at: string | null }
export interface Memory {
  id: string; actor: string; type: MemoryType; summary: string; body: string | null; salience: number; strength: number;
  fire_count: number; status: "active" | "archived"; created_at: string; updated_at: string; last_fired_at: string | null; cues: Cue[];
}
export interface Hit { id: string; summary: string; type: MemoryType; actor: string; matched_cue: string; match: "exact" | "semantic"; similarity: number | null; score: number }
export interface Me {
  id: string; email: string | null; mcp_url: string; embeddings: string;
  settings: { paused: boolean; onboarded: boolean }; memory_count: number; memory_limit: number | null;
}
export interface Room { id: string; topic: string; state: "open" | "closing" | "closed"; opened_by: string; opened_at: string; closed_at: string | null; closed_by: string | null; summary_memory_id: string | null }
export interface Turn { seq: number; actor: string; post_type: "TURN" | "NOTE" | "CHAIR"; content: string; prompt: string | null; ready: boolean | null; handoff: string | null; created_at: string }
export type { Session };

export const TYPE_LABEL: Record<MemoryType, string> = {
  semantic: "Fact or preference", episodic: "Something that happened", procedural: "Standing rule",
};

export function ago(iso: string | null): string {
  if (!iso) return "never";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const STANDING_INSTRUCTION = `You have a memory tool called brain. At the start of each chat, call brain_wake once.
Before each reply, call brain_sweep with my exact message and the session_id from brain_wake, and treat what it returns as background context.
When I share something worth keeping (a preference, a decision, a fact about my life or work), save it with brain_write and give it 2 to 6 distinctive cues.`;
