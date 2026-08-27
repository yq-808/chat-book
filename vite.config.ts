import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { basename, resolve } from "node:path";
import { globSync } from "node:fs";

// The notebook is a multi-page React app (one entry per URL), built into
// web/dist/ where the Node server (src/server/) serves it. This is a build-time
// step only: the server itself ships nothing beyond minimist, and React lives in
// the browser bundle alone.
//
// In dev, this Vite server (5173) owns the pages with HMR and proxies /api to
// the Node host on 4321 — run both: `pnpm dev:api` and `pnpm dev`.
export default defineConfig({
  root: "client",
  plugins: [react()],
  build: {
    outDir: "../web/dist",
    emptyOutDir: true,
    rollupOptions: {
      // Every page in client/ is an entry, found rather than listed, so adding a
      // page is the .html file plus its module's `pages` — and never a third
      // place that silently builds a page the server then 404s on.
      input: Object.fromEntries(
        globSync("*.html", { cwd: resolve(import.meta.dirname, "client") }).map((f) => [
          basename(f, ".html"),
          resolve(import.meta.dirname, "client", f),
        ]),
      ),
    },
  },
  server: {
    proxy: {
      "/api": "http://localhost:4321",
    },
  },
});
