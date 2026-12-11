// Builds notify/veil-notify.mjs: the webhook sender as one file with no
// dependencies. The file is committed, because GitHub runs an action straight
// from the repository and people download it on its own. tests/notify.ts fails
// when it is out of date.  --check: compare only, write nothing.
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";

const out = new URL("../notify/veil-notify.mjs", import.meta.url);
const r = await build({
  entryPoints: [new URL("../notify/src/cli.ts", import.meta.url).pathname],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  write: false,
  legalComments: "none",
  banner: {
    js: "#!/usr/bin/env node\n// Veil webhook sender (AGPL-3.0-only). Generated from notify/src by `npm run build:notify`: do not edit.\n// https://github.com/AtlanticSalmon-fx/veil/blob/main/docs/webhooks.md",
  },
});
const text = r.outputFiles[0].text;
if (process.argv.includes("--check")) {
  let have = "";
  try {
    have = readFileSync(out, "utf8");
  } catch {}
  if (have !== text) {
    console.error("notify/veil-notify.mjs is out of date: run `npm run build:notify` and commit the result");
    process.exit(1);
  }
} else {
  writeFileSync(out, text, { mode: 0o755 });
  console.log(`notify/veil-notify.mjs  ${(text.length / 1024).toFixed(1)} KB`);
}
