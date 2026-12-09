import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

// The web app lives in web/ and is built into dist/, which the Worker serves
// as static assets (wrangler.jsonc). Run `npm run build` before `npm run dev`.
export default defineConfig({
  root: "web",
  plugins: [vue()],
  build: { outDir: "../dist", emptyOutDir: true, sourcemap: true, target: "es2022" },
});
