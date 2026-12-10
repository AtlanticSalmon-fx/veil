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
//   VEIL_REGISTRATION       optional, "invite": only people with an invite may register (default: anyone)
//   VEIL_REGISTER_PER_HOUR  optional, accounts one IP may create per hour (default 10, 0 = no limit)
//   VEIL_TURNSTILE          optional, "off" = no human check on registration. Default "auto": find or
//                           create a Turnstile widget for the Worker's address (needs the API token to
//                           have Account > Turnstile > Edit; skipped with a note if it does not)
//   VEIL_TURNSTILE_SITE_KEY / VEIL_TURNSTILE_SECRET  optional, use this widget instead of "auto"
//   VEIL_TURNSTILE_DOMAINS  optional, extra hostnames for the widget (custom domains), comma separated
//   VEIL_DEMO               optional, "on" = a public demo: a notice on the page, everything wiped daily, no admin,
//                           no backups, small attachments (docs/demo.md)
//   VEIL_BACKUP             optional, "off" = no daily D1 backup into the R2 bucket (docs/backup.md)
//   VEIL_BACKUP_KEEP_DAYS   optional, days to keep backups (default 30)
//   VEIL_ALERT_WEBHOOK      optional (a secret), where alerts go: Slack / Discord / Feishu / WeCom / DingTalk /
//                           Telegram / ntfy or any URL that takes JSON (docs/monitoring.md). "off" removes it
//   VEIL_ALERT_ERRORS       optional, failed requests within 30 minutes that raise an alert (default 20, 0 = never)
//   VEIL_ALERT_AI_PER_DAY   optional, Workers AI calls within 24 hours that raise an alert (default 500, 0 = never)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cmp, currentVersion, parseChangelog, SEMVER, upgradeNotes } from "./release-notes.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "wrangler.deploy.jsonc";
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }; // non-interactive: no prompts

const fail = (msg) => {
  console.error(`\n失败：${msg}`);
  process.exit(1);
};
const step = (msg) => console.log(`\n▶ ${msg}`);

function run(cmd, args, { quiet = false, allowFail = false, input = undefined } = {}) {
  const r = spawnSync(cmd, args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 << 20, input });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (!quiet) process.stdout.write(out);
  if (r.status !== 0 && !allowFail) {
    if (quiet) process.stdout.write(out);
    fail(`命令失败：${cmd} ${args.join(" ")}\n${hint(out)}`);
  }
  return { ok: r.status === 0, out, stdout: r.stdout ?? "" };
}
/** A Worker secret, never printed. */
const putSecret = (name, value) => run("npx", ["--no-install", "wrangler", "secret", "put", name, "-c", OUT], { quiet: true, input: `${value}\n` });
const wrangler = (args, opts) => run("npx", ["--no-install", "wrangler", ...args], opts);

// Turn the usual Cloudflare errors into something a first-time deployer can act on.
function hint(out) {
  if (/enable R2|10042/i.test(out)) return "这个账号还没开通 R2：到 Cloudflare 控制台 → R2 对象存储 → 开通（免费额度内不收费，但需要绑定付款方式），然后重新运行。";
  if (/workers\.dev subdomain|register a workers\.dev/i.test(out))
    return "这个账号还没有 workers.dev 子域：到 Cloudflare 控制台 → Workers 和 Pages 打开一次（会让你选一个子域），然后重新运行。";
  if (/Authentication error|10000|Invalid access token|9109/i.test(out))
    return "API 令牌无效或权限不够：检查令牌是否包含 Workers 脚本、D1、Workers R2 存储（编辑）、帐户设置（读取）和用户详细信息（读取）权限（docs/deploy.md 有预填链接），并且「账户资源」选的是要部署的账号。";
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
// Demo mode wipes everything daily, so it must never land on the instance a team
// uses: all three resources need "demo" in their names.
const demo = ["on", "1", "true"].includes((process.env.VEIL_DEMO ?? "").trim().toLowerCase());
if (demo && ![workerName, d1Name, bucket].every((n) => n.includes("demo"))) {
  fail(`VEIL_DEMO=on 会每天清空所有数据，只能用在单独的演示实例上：Worker、D1、R2 的名字都要带 demo（现在是「${workerName}」「${d1Name}」「${bucket}」）。例如 VEIL_WORKER_NAME=veil-demo、VEIL_D1_NAME=veil-demo、VEIL_R2_BUCKET=veil-demo-files；用 GitHub Actions 部署时勾选「演示站」即可。见 docs/demo.md。`);
}
// The workflow's "demo" box: the repository's variables describe the main
// instance, so the demo takes none of them, only the demo defaults.
const demoRun = demo && process.env.VEIL_DEMO_RUN === "true";
const DEMO_DEFAULTS = { VEIL_REGISTER_PER_HOUR: "5", VEIL_AI_NEW_USERS: "on", VEIL_AI_PER_DAY: "10", VEIL_ALERT_AI_PER_DAY: "200" };
/** A deploy setting: the environment variable, or on a demo its demo default. */
const setting = (name) => (demoRun ? "" : process.env[name]?.trim()) || (demo ? DEMO_DEFAULTS[name] : "") || "";
const version = currentVersion();
console.log(`Veil ${version}，账号 ${accountId.slice(0, 6)}…，Worker「${workerName}」，D1「${d1Name}」，R2「${bucket}」`);

step("检查登录");
wrangler(["whoami"], { quiet: true });

step("现在线上的版本");
const upgrade = await upgradeInfo();
console.log(upgrade.line);
if (upgrade.notes) console.log(`\n升级须知（这次升级跨过的版本）：\n\n${upgrade.notes}\n`);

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
    VEIL_VERSION: version, // read back on the next deploy (upgradeInfo)
    ...(setting("VEIL_WORKERS_AI") ? { WORKERS_AI: setting("VEIL_WORKERS_AI") } : {}),
    ...(setting("VEIL_AI_MODEL") ? { AI_MODEL: setting("VEIL_AI_MODEL") } : {}),
    ...(setting("VEIL_RETENTION_DAYS") ? { RETENTION_DAYS: setting("VEIL_RETENTION_DAYS") } : {}),
    ...(setting("VEIL_REGISTRATION") ? { REGISTRATION: setting("VEIL_REGISTRATION") } : {}),
    ...(setting("VEIL_REGISTER_PER_HOUR") ? { REGISTER_PER_HOUR: setting("VEIL_REGISTER_PER_HOUR") } : {}),
    ...(setting("VEIL_AI_NEW_USERS") ? { AI_NEW_USERS: setting("VEIL_AI_NEW_USERS") } : {}),
    ...(setting("VEIL_ADD_POLICY") ? { ADD_POLICY: setting("VEIL_ADD_POLICY") } : {}),
    ...(setting("VEIL_ADMINS") ? { ADMINS: setting("VEIL_ADMINS") } : {}),
    ...(setting("VEIL_AI_PER_DAY") ? { AI_PER_DAY: setting("VEIL_AI_PER_DAY") } : {}),
    ...(demo ? { DEMO: "on" } : {}),
    ...(setting("VEIL_BACKUP") ? { BACKUP: setting("VEIL_BACKUP") } : {}),
    ...(setting("VEIL_BACKUP_KEEP_DAYS") ? { BACKUP_KEEP_DAYS: setting("VEIL_BACKUP_KEEP_DAYS") } : {}),
    ...(setting("VEIL_ALERT_ERRORS") ? { ALERT_ERRORS: setting("VEIL_ALERT_ERRORS") } : {}),
    ...(setting("VEIL_ALERT_AI_PER_DAY") ? { ALERT_AI_PER_DAY: setting("VEIL_ALERT_AI_PER_DAY") } : {}),
    ...(setting("VEIL_LANG") ? { VEIL_LANG: setting("VEIL_LANG") } : {}),
    SITE_NAME: workerName,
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

step("人机验证（Turnstile）");
const turnstileState = await setUpTurnstile(url);
console.log(turnstileState.note);

step("故障报警");
const alertState = setUpAlerts();
console.log(alertState.note);

console.log(`\n部署完成${url ? `：${url}` : ""}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `## Veil ${version} 已部署`,
      "",
      upgrade.line,
      "",
      ...(upgrade.notes ? ["### 升级须知", "", "这次升级跨过的版本里，有需要你留意或动手的地方：", "", upgrade.notes, ""] : []),
      ...(demo ? ["**演示模式**：这是公开演示站，页面顶部有提示，**所有数据每天清空**，没有管理员（docs/demo.md）。", ""] : []),
      demo
        ? url
          ? `演示站地址：**${url}**`
          : "在 Cloudflare 控制台 → Workers 和 Pages 里找到这个 Worker 的地址。"
        : url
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
      `| 注册 | ${deployCfg.vars?.REGISTRATION?.toLowerCase() === "invite" ? "只限邀请" : "任何人都能注册"} |`,
      `| 注册人机验证（Turnstile） | ${turnstileState.on ? "开" : "关"} |`,
      ...(demo ? [`| 演示模式 | 开：每天清空，附件单个 5 MB、每人 20 MB，每人每天用站点 AI ${deployCfg.vars?.AI_PER_DAY ?? 100} 次 |`] : []),
      `| 数据库每日备份到 R2 | ${demo ? "关（演示模式不备份）" : deployCfg.vars?.BACKUP?.toLowerCase() === "off" ? "关" : `开，保留 ${deployCfg.vars?.BACKUP_KEEP_DAYS ?? 30} 天`} |`,
      `| 故障报警 | ${alertState.on ? "开（Webhook）" : "只在管理面板里显示"} |`,
      ...(turnstileState.on ? [] : ["", `> ${turnstileState.note}`]),
      ...(alertState.on ? [] : ["", `> ${alertState.note}`]),
      "",
    ].join("\n"),
  );
}
if (process.env.GITHUB_OUTPUT && url) appendFileSync(process.env.GITHUB_OUTPUT, `url=${url}\n`);

/** The alert webhook is a Worker secret (the URL is the credential). */
function setUpAlerts() {
  const v = process.env.VEIL_ALERT_WEBHOOK?.trim();
  if (!v) return { on: false, note: "没有配置报警地址：出问题时只会显示在「管理」面板里。想收到提醒：把 Webhook 地址填进仓库 secret VEIL_ALERT_WEBHOOK 再部署（docs/monitoring.md）。" };
  if (v.toLowerCase() === "off") {
    run("npx", ["--no-install", "wrangler", "secret", "delete", "ALERT_WEBHOOK", "-c", OUT], { quiet: true, allowFail: true, input: "y\n" });
    return { on: false, note: "已关闭报警地址（VEIL_ALERT_WEBHOOK=off）。" };
  }
  if (!/^https:\/\//i.test(v)) return { on: false, note: "VEIL_ALERT_WEBHOOK 要是 https:// 开头的地址，已忽略。" };
  const r = putSecret("ALERT_WEBHOOK", v);
  if (!r.ok) return { on: false, note: `写入报警地址失败。\n${hint(r.out)}` };
  return { on: true, note: "已开启：出问题时会发到你配置的 Webhook。部署后可以在「管理」面板里点「发送测试报警」。" };
}

/**
 * What this deploy replaces: the Worker's current VEIL_VERSION variable (set by
 * an earlier run of this script), and the "升级须知" parts of every CHANGELOG
 * section in between. Only informs, never stops a deploy; any failure here
 * (no token, first deploy, API change) just means no notes.
 */
async function upgradeInfo() {
  const none = (line) => ({ line, notes: "" });
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return none("没有 CLOUDFLARE_API_TOKEN，查不到线上的版本（不影响部署）。升级前请看 CHANGELOG.md 里的「升级须知」。");
  let prev;
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${workerName}/settings`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) return none("第一次部署这个 Worker。");
    const j = await res.json();
    if (!res.ok || !j.success) throw new Error(`${res.status}`);
    prev = (j.result?.bindings ?? []).find((b) => b.name === "VEIL_VERSION" && b.type === "plain_text")?.text ?? "";
  } catch (e) {
    return none(`查不到线上的版本（${e.message}，不影响部署）。升级前请看 CHANGELOG.md 里的「升级须知」。`);
  }
  try {
    const log = parseChangelog();
    // Deployments from before versions were recorded count as older than everything.
    const from = SEMVER.test(prev) ? prev : "0.0.0";
    if (cmp(from, version) === 0) return none(`线上已经是 ${version}，重新部署。`);
    if (cmp(from, version) > 0) {
      const skipped = log.filter((e) => cmp(e.version, version) > 0 && cmp(e.version, from) <= 0 && upgradeNotes(e.body));
      return {
        line: `**降级**：线上是 ${from}，这次部署的是更旧的 ${version}。数据库迁移不会回退，见 docs/upgrade.md 的「退回旧版本」。`,
        notes: skipped.map((e) => `**${e.version}**（线上已经做过这些改动，旧代码未必认识）\n\n${upgradeNotes(e.body)}`).join("\n\n"),
      };
    }
    const between = log.filter((e) => cmp(e.version, from) > 0 && cmp(e.version, version) <= 0 && upgradeNotes(e.body)).reverse();
    return {
      line: prev ? `从 ${from} 升级到 ${version}。` : `线上是没有版本号的旧部署，升级到 ${version}。`,
      notes: between.map((e) => `**${e.version}**\n\n${upgradeNotes(e.body)}`).join("\n\n"),
    };
  } catch (e) {
    return none(`读不了 CHANGELOG.md（${e.message}），升级须知请到仓库里看。`);
  }
}

/**
 * Turnstile for the register page. Keys given: use them. Otherwise find or
 * make a widget named veil-<worker> for this address through the Cloudflare
 * API. Both keys go in as Worker secrets (secrets apply without a redeploy).
 */
async function setUpTurnstile(url) {
  const mode = (process.env.VEIL_TURNSTILE ?? "auto").trim().toLowerCase() || "auto";
  const given = { siteKey: process.env.VEIL_TURNSTILE_SITE_KEY?.trim(), secret: process.env.VEIL_TURNSTILE_SECRET?.trim() };
  const install = (siteKey, secret) => {
    const a = putSecret("TURNSTILE_SITE_KEY", siteKey);
    const b = putSecret("TURNSTILE_SECRET", secret);
    if (!a.ok || !b.ok) return { on: false, note: `写入 Turnstile 密钥失败，注册暂时没有人机验证。\n${hint(a.out + b.out)}` };
    return { on: true, note: "已开启：注册时要先通过 Cloudflare Turnstile 人机验证。" };
  };
  if (mode === "off") {
    for (const n of ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET"]) run("npx", ["--no-install", "wrangler", "secret", "delete", n, "-c", OUT], { quiet: true, allowFail: true, input: "y\n" });
    return { on: false, note: "已关闭（VEIL_TURNSTILE=off）：注册没有人机验证，只有按 IP 的频率限制。" };
  }
  if (given.siteKey && given.secret) return install(given.siteKey, given.secret);
  const manual = "要开启：给 API 令牌加上「账户 → Turnstile → 编辑」权限后重新部署；或者在 Cloudflare 控制台 → Turnstile 里自己添加一个小组件（主机名填这个 Worker 的地址），把站点密钥和密钥填到仓库的 VEIL_TURNSTILE_SITE_KEY（变量）和 VEIL_TURNSTILE_SECRET（Secret）。";
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return { on: false, note: `注册没有人机验证：自动设置需要 CLOUDFLARE_API_TOKEN。${manual}` };
  const host = url ? new URL(url).hostname : "";
  const domains = [host, ...(process.env.VEIL_TURNSTILE_DOMAINS ?? "").split(",").map((d) => d.trim()).filter(Boolean)].filter(Boolean);
  if (!domains.length) return { on: false, note: `注册没有人机验证：不知道这个 Worker 的地址。${manual}` };
  const api = async (method, path, body) => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error(`${res.status} ${(j.errors ?? []).map((e) => e.message).join("; ")}`);
    return j.result;
  };
  try {
    const name = `veil-${workerName}`;
    const list = await api("GET", "?per_page=100");
    let w = list.find((x) => x.name === name);
    if (!w) {
      w = await api("POST", "", { name, domains, mode: "managed" });
      console.log(`已创建 Turnstile 小组件「${name}」`);
    } else {
      const missing = domains.filter((d) => !w.domains?.includes(d));
      if (missing.length) await api("PUT", `/${w.sitekey}`, { name, domains: [...new Set([...(w.domains ?? []), ...domains])], mode: w.mode ?? "managed" });
      w = await api("GET", `/${w.sitekey}`);
      console.log(`复用 Turnstile 小组件「${name}」`);
    }
    if (!w.secret) throw new Error("没拿到小组件的密钥");
    return install(w.sitekey, w.secret);
  } catch (e) {
    return { on: false, note: `注册没有人机验证：自动设置 Turnstile 失败（${e.message}）。${manual}` };
  }
}
