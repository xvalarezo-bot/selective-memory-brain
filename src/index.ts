// Entry point: `npm start` (built) or `npm run dev`.
import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

// Read .env if there is one. Real environment variables always win.
if (existsSync(".env") && typeof process.loadEnvFile === "function") process.loadEnvFile(".env");

const cfg = loadConfig();
const app = createApp({ cfg });
const server = app.listen(cfg.port, () => {
  console.log(`selective-memory-brain listening on :${cfg.port}`);
  console.log(`  web app:  ${cfg.publicUrl}/`);
  console.log(`  MCP URL:  ${cfg.publicUrl}/mcp`);
  console.log(`  embeddings: ${cfg.embedProvider}`);
  console.log(`  recall:   ${cfg.recall ? `${cfg.recall.provider}, top ${cfg.recall.top || "no cap"} + floor ${cfg.recall.floor}` : "384-number vectors"}`);
});
// Drain the last partial batch after in-flight responses have been counted.
const stop = () => server.close(async () => {
  await app.flushCounters();
  process.exit(0);
});
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
