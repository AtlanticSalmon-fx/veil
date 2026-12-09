import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { readFileSync } from "node:fs";

// Shown in the admin panel, so a deployer can tell which release is running.
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// The web app lives in web/ and is built into dist/, which the Worker serves
// as static assets (wrangler.jsonc). Run `npm run build` before `npm run dev`.
export default defineConfig({
  root: "web",
  plugins: [vue()],
  define: { __VEIL_VERSION__: JSON.stringify(version) },
  build: { outDir: "../dist", emptyOutDir: true, sourcemap: true, target: "es2022" },
});
