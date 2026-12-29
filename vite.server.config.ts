import { defineConfig } from "vite";

// The server in one file, for a quicker start: the same server as many files
// (dist/server/index.js) opens over 400 of them before it can listen, and on a host that sleeps
// between requests that wait is part of the first answer. Same code, not
// minified, so names in the logs stay readable.
//
// The embedding library stays outside: it loads native files of its own, and
// only when the built-in model is first used (src/embeddings.ts).
export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true, external: ["@huggingface/transformers"], target: "node" },
  build: {
    ssr: "src/index.ts", outDir: "dist/start", emptyOutDir: true, target: "node20", minify: false,
    rolldownOptions: { output: { entryFileNames: "server.js", codeSplitting: false } },
  },
});
