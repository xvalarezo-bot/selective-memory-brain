import type { AppConfig } from "../../src/config.js";

export function testConfig(over: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3999, publicUrl: "http://localhost:3999",
    supabaseUrl: "http://127.0.0.1:9", supabaseAnonKey: "anon", supabaseServiceKey: "service",
    embedProvider: "hash", semanticThreshold: 0.45, sweepLimit: 5,
    accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 86400, maxMemories: 0, maxOpenTodos: 500, maxActiveProjects: 20, maxLinks: 5000, webDir: "/nonexistent", trustProxy: 0,
    ...over,
  };
}
