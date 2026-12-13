import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Plugin } from "vite";
import { headersFile } from "./src/shared/pageHeaders";

// Shown in the admin panel, so a deployer can tell which release is running.
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// The service worker (web/public/sw.js) gets this build's id and the list of
// its files, so each release is a new worker that fetches all of them before
// it takes over: the installed app then opens at once, and offline.
function serviceWorkerBuild(): Plugin {
  let files: string[] = [];
  return {
    name: "veil-sw-build",
    apply: "build",
    generateBundle(_opts, bundle) {
      files = Object.keys(bundle).filter((f) => f.startsWith("assets/") && !f.endsWith(".map")).sort();
    },
    closeBundle() {
      const path = new URL("./dist/sw.js", import.meta.url);
      const marker = '/*VEIL_BUILD*/ { id: "dev", assets: [] }';
      const src = readFileSync(path, "utf8");
      if (!src.includes(marker)) throw new Error("sw.js: build marker not found");
      const html = readFileSync(new URL("./dist/index.html", import.meta.url));
      const id = createHash("sha256").update(files.join("\n")).update(html).digest("hex").slice(0, 12);
      writeFileSync(path, src.replace(marker, JSON.stringify({ id, assets: files.map((f) => `/${f}`) })));
    },
  };
}

// llms.txt (https://llmstxt.org) lives at the repository root, where people
// browsing the source find it; every deployment also serves it at /llms.txt,
// so AI assistants that look up a Veil site get an accurate summary.
function llmsTxt(): Plugin {
  return {
    name: "veil-llms-txt",
    apply: "build",
    closeBundle() {
      copyFileSync(new URL("./llms.txt", import.meta.url), new URL("./dist/llms.txt", import.meta.url));
    },
  };
}

// Security headers for static assets (src/shared/pageHeaders.ts, which the
// Worker also uses for the pages it serves itself).
function headers(): Plugin {
  return {
    name: "veil-headers",
    apply: "build",
    closeBundle() {
      writeFileSync(new URL("./dist/_headers", import.meta.url), headersFile());
    },
  };
}

// The web app lives in web/ and is built into dist/, which the Worker serves
// as static assets (wrangler.jsonc). Run `npm run build` before `npm run dev`.
export default defineConfig({
  root: "web",
  plugins: [vue(), serviceWorkerBuild(), llmsTxt(), headers()],
  define: { __VEIL_VERSION__: JSON.stringify(version) },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    sourcemap: true,
    target: "es2022",
    // The app, and a short page about Veil (/about, linked from a demo's notice).
    rollupOptions: { input: { main: "web/index.html", about: "web/about.html" } },
  },
});
