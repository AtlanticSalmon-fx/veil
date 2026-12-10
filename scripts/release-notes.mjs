#!/usr/bin/env node
// Print the CHANGELOG.md section of one version (default: the version in package.json).
// Used by the release workflow for the GitHub Release text, by CI to make sure the
// version being merged has an entry, and by scripts/deploy.mjs for upgrade notes.
//
//   node scripts/release-notes.mjs            notes of the package.json version
//   node scripts/release-notes.mjs 0.2.0      notes of that version
//   node scripts/release-notes.mjs --check    also fail when the entry is missing, empty or undated
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SEMVER = /^\d+\.\d+\.\d+$/;

export function currentVersion() {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
}

/** [{ version, date, body }] in file order (newest first). "未发布" (unreleased) is skipped. */
export function parseChangelog(text = readFileSync(join(root, "CHANGELOG.md"), "utf8")) {
  const out = [];
  const re = /^## \[?([^\]\s]+)\]?(?:\s*[-–—]\s*(\S+))?[^\n]*$/gm;
  const heads = [...text.matchAll(re)];
  heads.forEach((m, i) => {
    if (!SEMVER.test(m[1])) return;
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const body = text
      .slice(m.index + m[0].length, end)
      .replace(/^\[[^\]]+\]:\s+\S+\s*$/gm, "") // link definitions at the end of the file
      .trim();
    out.push({ version: m[1], date: m[2] ?? "", body });
  });
  return out;
}

/** The "### 升级须知" or "### Upgrade notes" part of a section ("" when there is none). */
export function upgradeNotes(body) {
  const m = body.match(/^### (?:升级须知|upgrade notes)[^\n]*\n([\s\S]*?)(?=^### |(?![\s\S]))/im);
  return m ? m[1].trim() : "";
}

export function cmp(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const version = args.find((a) => !a.startsWith("--")) ?? currentVersion();
  const die = (msg) => (console.error(`失败：${msg}`), process.exit(1));
  if (!SEMVER.test(version)) die(`版本号「${version}」不是 主.次.修订 的格式（例如 0.2.0）`);
  const all = parseChangelog();
  const entry = all.find((e) => e.version === version);
  if (!entry) die(`CHANGELOG.md 里没有「## [${version}] - 日期」这一节：发布新版本要先把「未发布」下面的内容归到这个版本号下`);
  if (check) {
    if (!entry.body) die(`CHANGELOG.md 里 ${version} 这一节是空的`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) die(`CHANGELOG.md 里 ${version} 的标题要带日期：## [${version}] - 2026-01-31`);
    if (all[0].version !== version) die(`CHANGELOG.md 里最新的一节是 ${all[0].version}，但 package.json 的版本是 ${version}`);
    for (let i = 1; i < all.length; i++) if (cmp(all[i - 1].version, all[i].version) <= 0) die(`CHANGELOG.md 的版本顺序不对：${all[i - 1].version} 应该排在 ${all[i].version} 后面（新的在上）`);
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
    if (lock.version !== version) die(`package-lock.json 的版本（${lock.version}）和 package.json（${version}）不一致：跑一次 npm install --package-lock-only`);
  }
  console.log(entry.body);
}
