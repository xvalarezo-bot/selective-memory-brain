import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.BRAIN_DEV_API ?? "http://localhost:3000";

export default defineConfig({
  root: "web",
  plugins: [react()],
  // Two pages: the app, and the no-account demo at /demo, which loads none of the app.
  build: { outDir: "../dist/web", emptyOutDir: true, rollupOptions: { input: ["web/index.html", "web/demo.html"] } },
  server: {
    port: 5173,
    proxy: Object.fromEntries(["/api", "/mcp", "/oauth", "/.well-known", "/config.js", "/health", "/legal"].map(p => [p, api])),
  },
});
