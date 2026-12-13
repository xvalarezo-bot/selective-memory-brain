import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.BRAIN_DEV_API ?? "http://localhost:3000";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    port: 5173,
    proxy: Object.fromEntries(["/api", "/mcp", "/oauth", "/.well-known", "/config.js", "/health", "/legal"].map(p => [p, api])),
  },
});
