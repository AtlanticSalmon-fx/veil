#!/usr/bin/env node
// Checks that a Veil server serves the web app built from this source, unchanged
// (docs/reproducible-builds.md). Build the same version first, then point this at the server:
//
//   git checkout v0.6.0 && npm ci && npm run build
//   node scripts/web-verify.mjs https://chat.example.com
//
// The build is reproducible (the same source gives the same dist/, byte for byte), so every
// file the server sends must be the one in dist/:
//   - every file in dist/ (scripts, styles, the service worker, icons, ...) is fetched from
//     the server and compared byte for byte;
//   - the two pages, / and /about, are changed by the server on purpose (language, the site's
//     own address in the link-preview tags: src/server/page.ts), so for them only what can run
//     code is compared: every <script> (and the code inside it), <link>, <base>, <iframe>,
//     <object>, <embed>, <form>, <meta http-equiv>, every on...= attribute and javascript: link.
//
// What this cannot tell you: what the server sends to other people, or at other times. See
// the document for what to do about that.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

/** The parts of an HTML page that can run code or load it, as comparable strings. */
export function activeParts(html) {
  const parts = [];
  // Comments cannot run anything, and the server's rewriter keeps them; drop them so
  // that a commented-out tag does not count.
  const src = html.replace(/<!--[\s\S]*?-->/g, "");
  const tag = /<(script|link|base|iframe|object|embed|form|meta)\b([^>]*)>/gi;
  for (const m of src.matchAll(tag)) {
    const name = m[1].toLowerCase();
    const attrs = m[2].replace(/\s*\/$/, "").trim().replace(/\s+/g, " ");
    if (name === "meta" && !/http-equiv/i.test(attrs)) continue;
    if (name === "script") {
      const end = src.indexOf("</script>", m.index + m[0].length);
      parts.push(`<script ${attrs}>${end < 0 ? "" : src.slice(m.index + m[0].length, end)}</script>`);
    } else parts.push(`<${name} ${attrs}>`);
  }
  for (const m of src.matchAll(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi)) parts.push(`handler ${m[0].trim()}`);
  for (const m of src.matchAll(/(href|src|action)\s*=\s*["']?\s*javascript:/gi)) parts.push(`javascript-url ${m[0]}`);
  return parts;
}

function filesIn(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesIn(p).map((f) => `${name}/${f}`));
    else out.push(name);
  }
  return out;
}

/** Compares the server at `base` with the build in `dist`; returns { problems, checked }. */
export async function verifyWeb(base, dist, { log = () => {} } = {}) {
  const origin = new URL(base).origin;
  const problems = [];
  const files = filesIn(dist);
  const pages = { "index.html": "/", "about.html": "/about" };
  // Not served as files: _headers is the static host's settings.
  const skip = new Set(["_headers", ...Object.keys(pages)]);
  let checked = 0;

  const get = async (path) => {
    const res = await fetch(origin + path, { redirect: "manual", headers: { "accept-language": "en" } });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  };

  for (const [file, path] of Object.entries(pages)) {
    if (!files.includes(file)) continue;
    const { res, body } = await get(path);
    if (!res.ok) {
      problems.push(`${path}: HTTP ${res.status}`);
      continue;
    }
    const want = activeParts(readFileSync(join(dist, file), "utf8"));
    const got = activeParts(body.toString("utf8"));
    const missing = want.filter((p) => !got.includes(p));
    const extra = got.filter((p) => !want.includes(p));
    for (const p of extra) problems.push(`${path}: not in the build: ${p.slice(0, 200)}`);
    for (const p of missing) problems.push(`${path}: missing from the server's page: ${p.slice(0, 200)}`);
    if (!extra.length && !missing.length && want.join("\n") !== got.join("\n")) problems.push(`${path}: the same tags, in another order`);
    checked++;
    log(`${path}: ${extra.length || missing.length ? "DIFFERENT" : "same scripts and links"}`);
  }

  for (const file of files) {
    if (skip.has(file)) continue;
    // Encoded the way the page asks for them (Cloudflare redirects /a@2.png to /a%402.png).
    const { res, body } = await get(`/${file.split("/").map(encodeURIComponent).join("/")}`);
    checked++;
    if (!res.ok) problems.push(`/${file}: HTTP ${res.status}`);
    else if (!body.equals(readFileSync(join(dist, file)))) problems.push(`/${file}: different from the build`);
  }
  log(`${files.length - skip.size} files compared byte for byte`);
  return { problems, checked };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const base = args.find((a) => !a.startsWith("--"));
  const distArg = args.find((a) => a.startsWith("--dist="));
  const dist = distArg ? distArg.slice(7) : new URL("../dist", import.meta.url).pathname;
  if (!base) {
    console.error("usage: node scripts/web-verify.mjs <https://your-veil-server> [--dist=dist]");
    process.exit(2);
  }
  if (!existsSync(join(dist, "index.html"))) {
    console.error(`${dist} has no build: run npm ci && npm run build first (at the same version as the server)`);
    process.exit(2);
  }
  const { version: local } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  console.log(`this build: Veil ${local}`);
  const { problems } = await verifyWeb(base, dist, { log: (l) => console.log(l) });
  if (problems.length) {
    console.log(`\nDIFFERENT (${problems.length}):`);
    for (const p of problems.slice(0, 50)) console.log(`  ${p}`);
    // A server on another version has other file names (each has its content's hash).
    if (problems.some((p) => /^\/assets\/.*HTTP 404/.test(p)))
      console.log(`\nThe server is missing files of this build: it probably runs another version. Its version is at the bottom of the admin panel; check out that tag, build, and run this again.`);
    process.exit(1);
  }
  console.log("\nMATCH: the server sends exactly the web app this source builds.");
}
