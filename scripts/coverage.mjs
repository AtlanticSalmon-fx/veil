#!/usr/bin/env node
// Test coverage of the client code (npm run coverage).
//
//   node scripts/coverage.mjs                 run the Node-side suites (as test-all.mjs node), then report
//   node scripts/coverage.mjs e2e persist     only these suites
//   node scripts/coverage.mjs --report-only   report on what coverage/raw/ already has (CI merges shards this way)
//
// What is measured: src/client/ and src/shared/, as the Node-side test suites
// run them. Not measured (yet): the server (it runs in workerd, as a separate
// process) and the web page (web/, run by the Chrome suites). The report is
// in coverage/index.html; a summary is printed, and added to the GitHub job
// summary in CI. There is no threshold: the numbers are there to be looked at.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "coverage");
const raw = join(out, "raw");
const args = process.argv.slice(2);
let code = 0;

if (!args.includes("--report-only")) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(raw, { recursive: true });
  const picks = args.length ? args : ["node"];
  const r = spawnSync("node", [join(root, "scripts", "test-all.mjs"), ...picks], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VEIL_COVERAGE: raw },
  });
  code = r.status ?? 1;
}
if (!existsSync(raw)) {
  console.error("coverage/raw/ 不存在：先跑测试（不带 --report-only）");
  process.exit(2);
}

const c8 = spawnSync(
  join(root, "node_modules", ".bin", "c8"),
  [
    "report",
    "--temp-directory", raw,
    "--report-dir", out,
    "--all",
    "--src", root,
    "--include", "src/client/**",
    "--include", "src/shared/**",
    "--exclude", "**/*.d.ts",
    "--reporter", "html",
    "--reporter", "json-summary",
    "--reporter", "text-summary",
  ],
  { cwd: root, stdio: "inherit" },
);
if (c8.status !== 0) process.exit(c8.status ?? 1);

if (process.env.GITHUB_STEP_SUMMARY) {
  const sum = JSON.parse(readFileSync(join(out, "coverage-summary.json"), "utf8"));
  const pct = (m) => `${m.pct}%（${m.covered}/${m.total}）`;
  const rows = Object.entries(sum)
    .filter(([f]) => f !== "total")
    .map(([f, m]) => [f.slice(root.length + 1), m.lines.pct])
    .sort((a, b) => a[1] - b[1]);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "### 覆盖率（src/client、src/shared，Node 端测试）",
      "",
      `行 ${pct(sum.total.lines)} · 分支 ${pct(sum.total.branches)} · 函数 ${pct(sum.total.functions)}`,
      "",
      "<details><summary>每个文件（行覆盖率，从低到高）</summary>",
      "",
      "| 文件 | 行 |",
      "|---|---|",
      ...rows.map(([f, p]) => `| ${f} | ${p}% |`),
      "",
      "</details>",
      "",
    ].join("\n"),
  );
}
process.exit(code);
