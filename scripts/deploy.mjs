#!/usr/bin/env node
// One-command deploy to a Cloudflare account, used by .github/workflows/deploy.yml
// and runnable locally (npm run deploy:auto).
//
// It finds or creates the D1 database and the R2 bucket, writes a
// wrangler.deploy.jsonc with this account's database_id (wrangler.jsonc keeps
// the original author's id and is not touched), applies D1 migrations,
// builds the web app and deploys the Worker. Safe to run again: existing
// resources are reused, so this is also how you upgrade.
//
// Environment:
//   CLOUDFLARE_ACCOUNT_ID   required: which account to deploy to
//   CLOUDFLARE_API_TOKEN    required in CI (locally `wrangler login` also works)
//   VEIL_WORKER_NAME        optional, default: "name" in wrangler.jsonc
//   VEIL_D1_NAME            optional, default: database_name in wrangler.jsonc
//   VEIL_R2_BUCKET          optional, default: bucket_name in wrangler.jsonc
//   VEIL_WORKERS_AI         optional, "off" turns off the built-in Workers AI for @AI
//   VEIL_AI_MODEL           optional, Workers AI model id for @AI
//   VEIL_RETENTION_DAYS     optional, days the server keeps messages and attachments (default 30, 0 = forever)
//   VEIL_REGISTRATION       optional, "open" lets anyone register (default: invite only)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "wrangler.deploy.jsonc";
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }; // non-interactive: no prompts

const fail = (msg) => {
  console.error(`\n失败：${msg}`);
  process.exit(1);
};
const step = (msg) => console.log(`\n▶ ${msg}`);

function run(cmd, args, { quiet = false, allowFail = false } = {}) {
  const r = spawnSync(cmd, args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 << 20 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (!quiet) process.stdout.write(out);
  if (r.status !== 0 && !allowFail) {
    if (quiet) process.stdout.write(out);
    fail(`命令失败：${cmd} ${args.join(" ")}\n${hint(out)}`);
  }
  return { ok: r.status === 0, out, stdout: r.stdout ?? "" };
}
const wrangler = (args, opts) => run("npx", ["--no-install", "wrangler", ...args], opts);

// Turn the usual Cloudflare errors into something a first-time deployer can act on.
function hint(out) {
  if (/enable R2|10042/i.test(out)) return "这个账号还没开通 R2：到 Cloudflare 控制台 → R2 对象存储 → 开通（免费额度内不收费，但需要绑定付款方式），然后重新运行。";
  if (/workers\.dev subdomain|register a workers\.dev/i.test(out))
    return "这个账号还没有 workers.dev 子域：到 Cloudflare 控制台 → Workers 和 Pages 打开一次（会让你选一个子域），然后重新运行。";
  if (/Authentication error|10000|Invalid access token|9109/i.test(out))
    return "API 令牌无效或权限不够：检查令牌是否包含 Workers 脚本、D1、Workers R2 存储（编辑）以及账户设置（读取）权限，并且「账户资源」选的是要部署的账号。";
  if (/more than one account|multiple accounts/i.test(out)) return "令牌能访问多个账号：请设置 CLOUDFLARE_ACCOUNT_ID。";
  return "";
}

// wrangler.jsonc: strip // and /* */ comments (outside strings) and trailing commas.
function parseJsonc(text) {
  let s = "";
  for (let i = 0, inStr = false; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      s += ch;
      if (ch === "\\") s += text[++i];
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      s += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      s += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1 || text.length;
    } else s += ch;
  }
  return JSON.parse(s.replace(/,(\s*[}\]])/g, "$1"));
}

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
function checkName(kind, v) {
  if (!NAME_RE.test(v)) fail(`${kind}「${v}」不合法：只能用小写字母、数字和连字符，不能以连字符开头或结尾，最长 63 个字符。`);
  return v;
}

const cfg = parseJsonc(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
if (!accountId) fail("没有设置 CLOUDFLARE_ACCOUNT_ID（要部署到的 Cloudflare 账号 ID）。在 GitHub 里是仓库的 Actions secret。");
if (!/^[0-9a-f]{32}$/.test(accountId)) fail("CLOUDFLARE_ACCOUNT_ID 格式不对：应该是 32 位十六进制，在 Cloudflare 控制台首页右侧或 Workers 页面能找到。");
if (process.env.GITHUB_ACTIONS && !process.env.CLOUDFLARE_API_TOKEN) fail("没有设置 CLOUDFLARE_API_TOKEN（仓库的 Actions secret）。");

const workerName = checkName("Worker 名", process.env.VEIL_WORKER_NAME?.trim() || cfg.name);
const d1Name = checkName("D1 数据库名", process.env.VEIL_D1_NAME?.trim() || cfg.d1_databases[0].database_name);
const bucket = checkName("R2 桶名", process.env.VEIL_R2_BUCKET?.trim() || cfg.r2_buckets[0].bucket_name);
console.log(`账号 ${accountId.slice(0, 6)}…，Worker「${workerName}」，D1「${d1Name}」，R2「${bucket}」`);

step("检查登录");
wrangler(["whoami"], { quiet: true });

step(`D1 数据库「${d1Name}」`);
const findD1 = () => {
  const { stdout } = wrangler(["d1", "list", "--json"], { quiet: true });
  const list = JSON.parse(stdout.slice(stdout.search(/^\s*\[/m)));
  return list.find((d) => d.name === d1Name)?.uuid;
};
let databaseId = findD1();
if (databaseId) console.log(`已存在，复用（${databaseId}）`);
else {
  wrangler(["d1", "create", d1Name]);
  databaseId = findD1() ?? fail("D1 数据库创建后没找到，请重新运行一次。");
  console.log(`已创建（${databaseId}）`);
}

step(`R2 桶「${bucket}」`);
if (wrangler(["r2", "bucket", "info", bucket], { quiet: true, allowFail: true }).ok) console.log("已存在，复用");
else {
  const r = wrangler(["r2", "bucket", "create", bucket], { quiet: true, allowFail: true });
  if (r.ok) console.log("已创建");
  else if (/already exists|10004/i.test(r.out)) console.log("已存在，复用");
  else {
    process.stdout.write(r.out);
    fail(`R2 桶创建失败。\n${hint(r.out)}`);
  }
}

step(`生成 ${OUT}`);
const deployCfg = {
  ...cfg,
  name: workerName,
  workers_dev: true,
  d1_databases: cfg.d1_databases.map((d, i) => (i === 0 ? { ...d, database_name: d1Name, database_id: databaseId } : d)),
  r2_buckets: cfg.r2_buckets.map((b, i) => (i === 0 ? { ...b, bucket_name: bucket } : b)),
  vars: {
    ...cfg.vars,
    ...(process.env.VEIL_WORKERS_AI?.trim() ? { WORKERS_AI: process.env.VEIL_WORKERS_AI.trim() } : {}),
    ...(process.env.VEIL_AI_MODEL?.trim() ? { AI_MODEL: process.env.VEIL_AI_MODEL.trim() } : {}),
    ...(process.env.VEIL_RETENTION_DAYS?.trim() ? { RETENTION_DAYS: process.env.VEIL_RETENTION_DAYS.trim() } : {}),
    ...(process.env.VEIL_REGISTRATION?.trim() ? { REGISTRATION: process.env.VEIL_REGISTRATION.trim() } : {}),
  },
};
if (!Object.keys(deployCfg.vars).length) delete deployCfg.vars;
writeFileSync(join(root, OUT), `// Generated by scripts/deploy.mjs — do not edit, do not commit.\n${JSON.stringify(deployCfg, null, 2)}\n`);
console.log("好了");

step("D1 迁移");
wrangler(["d1", "migrations", "apply", d1Name, "--remote", "-c", OUT]);

step("构建网页");
run("npx", ["--no-install", "vite", "build"]);

step("部署 Worker");
const { out } = wrangler(["deploy", "-c", OUT]);
const url = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/)?.[0];

console.log(`\n部署完成${url ? `：${url}` : ""}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "## Veil 已部署",
      "",
      url
        ? `打开 **${url}** ，马上注册第一个账号（passkey + 24 词恢复密钥）：第一个账号不需要邀请，之后的人要用已有账号生成的邀请链接注册。`
        : "在 Cloudflare 控制台 → Workers 和 Pages 里找到这个 Worker 的地址。",
      "",
      `| | |`,
      `|---|---|`,
      `| Worker | \`${workerName}\` |`,
      `| D1 | \`${d1Name}\` (\`${databaseId}\`) |`,
      `| R2 | \`${bucket}\` |`,
      `| 服务器保留消息 | ${deployCfg.vars?.RETENTION_DAYS === "0" ? "永久" : `${deployCfg.vars?.RETENTION_DAYS ?? 30} 天`} |`,
      `| @AI 内置 Workers AI | ${deployCfg.vars?.WORKERS_AI === "off" ? "关" : "开"} |`,
      `| 注册 | ${deployCfg.vars?.REGISTRATION?.toLowerCase() === "open" ? "任何人都能注册" : "只限邀请"} |`,
      "",
    ].join("\n"),
  );
}
if (process.env.GITHUB_OUTPUT && url) appendFileSync(process.env.GITHUB_OUTPUT, `url=${url}\n`);
