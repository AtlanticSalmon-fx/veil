#!/usr/bin/env node
// Backups of the D1 database from the command line (docs/backup.md).
//
//   node scripts/backup.mjs export                 full SQL dump of the live database into backups/ (keep it off Cloudflare)
//   node scripts/backup.mjs get [latest|<key>]     download one of the Worker's daily backups from R2 into backups/
//   node scripts/backup.mjs restore <what> --yes   run a backup into the database: "latest", an R2 key
//                                                  (.backup/d1/2026-12-09T0317Z.sql.gz) or a local .sql / .sql.gz file
//   node scripts/backup.mjs time-travel <when> --yes   D1 Time Travel: put the database back to how it was at
//                                                  <when> (2026-12-09T03:00:00Z or unix seconds)
//
// Restoring replaces what is in the database, so it needs --yes. Either way
// can be undone with Time Travel (the command prints how).
//
// Environment: CLOUDFLARE_ACCOUNT_ID (required), CLOUDFLARE_API_TOKEN (or `wrangler login`),
// VEIL_D1_NAME / VEIL_R2_BUCKET if you changed the names. --local works on the
// `npm run dev` database instead (tests).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const [cmd, what] = args.filter((a) => !a.startsWith("--"));
const local = flag("--local");

const fail = (msg) => {
  console.error(`\n失败：${msg}`);
  process.exit(1);
};
function wrangler(a, { quiet = false, allowFail = false } = {}) {
  const r = spawnSync("npx", ["--no-install", "wrangler", ...a], { cwd: root, env, encoding: "utf8", maxBuffer: 256 << 20 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (!quiet || r.status !== 0) process.stdout.write(out);
  if (r.status !== 0 && !allowFail) fail(`命令失败：wrangler ${a.join(" ")}`);
  return { ok: r.status === 0, out, stdout: r.stdout ?? "" };
}

// Names as in wrangler.jsonc unless overridden (same rule as scripts/deploy.mjs).
const cfgText = readFileSync(join(root, "wrangler.jsonc"), "utf8");
const d1Name = process.env.VEIL_D1_NAME?.trim() || cfgText.match(/"database_name":\s*"([^"]+)"/)[1];
const bucket = process.env.VEIL_R2_BUCKET?.trim() || cfgText.match(/"bucket_name":\s*"([^"]+)"/)[1];
const where = local ? "--local" : "--remote";
// --local: where the dev server keeps its state. VEIL_PERSIST_TO when it was started with --persist-to (scripts/test-all.mjs).
const persist = local && process.env.VEIL_PERSIST_TO ? ["--persist-to", process.env.VEIL_PERSIST_TO] : [];
const outDir = join(root, "backups");
const stamp = () => new Date().toISOString().slice(0, 16).replace(":", "") + "Z";

/** A config that points at this account's database (wrangler.jsonc has the original author's id). */
function config() {
  if (local) return join(root, "wrangler.jsonc");
  if (!process.env.CLOUDFLARE_ACCOUNT_ID?.trim()) fail("没有设置 CLOUDFLARE_ACCOUNT_ID（要操作的 Cloudflare 账号 ID）。");
  const { stdout } = wrangler(["d1", "list", "--json"], { quiet: true });
  const id = JSON.parse(stdout.slice(stdout.search(/^\s*\[/m))).find((d) => d.name === d1Name)?.uuid;
  if (!id) fail(`这个账号里没有名为「${d1Name}」的 D1 数据库。名字改过的话设置 VEIL_D1_NAME。`);
  const dir = join(root, ".wrangler");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "veil-backup.jsonc");
  writeFileSync(file, JSON.stringify({ name: "veil-backup", compatibility_date: "2026-12-01", d1_databases: [{ binding: "DB", database_name: d1Name, database_id: id }] }));
  return file;
}

function fromR2(key, to) {
  wrangler(["r2", "object", "get", `${bucket}/${key}`, "--file", to, where, ...(local ? (persist.length ? persist : ["--persist-to", join(root, ".wrangler/state")]) : [])], { quiet: true });
  return to;
}
function download(which) {
  mkdirSync(outDir, { recursive: true });
  let key = which;
  if (!key || key === "latest") {
    const tmp = fromR2(".backup/d1/latest.json", join(outDir, "latest.json"));
    key = JSON.parse(readFileSync(tmp, "utf8")).key;
    if (!key) fail("R2 里还没有备份。");
  }
  const file = fromR2(key, join(outDir, basename(key)));
  console.log(`已下载 ${key} → backups/${basename(key)}`);
  return file;
}

const needYes = (doing) => {
  if (!flag("--yes")) fail(`${doing}会覆盖数据库「${d1Name}」现在的内容。确认要做就加上 --yes。`);
};

if (cmd === "export") {
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${d1Name}-${stamp()}.sql`);
  wrangler(["d1", "export", d1Name, where, ...persist, "--output", out, "-c", config()]);
  console.log(`\n已导出到 backups/${basename(out)}（含表结构和数据）。里面有账号和公钥，没有聊天内容；请放在 Cloudflare 以外的地方。`);
} else if (cmd === "get") {
  download(what);
} else if (cmd === "restore") {
  if (!what) fail("要恢复哪个备份？latest、R2 里的 key，或本地的 .sql / .sql.gz 文件。");
  needYes("恢复");
  const c = config();
  let file = existsSync(what) ? what : download(what);
  if (file.endsWith(".gz")) {
    const sql = file.slice(0, -3);
    writeFileSync(sql, gunzipSync(readFileSync(file)));
    file = sql;
  }
  if (!local) {
    const info = wrangler(["d1", "time-travel", "info", d1Name, "-c", c], { quiet: true, allowFail: true });
    const mark = info.out.match(/[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}/)?.[0];
    if (mark) console.log(`恢复前的状态（想撤销就运行）：\n  npx wrangler d1 time-travel restore ${d1Name} --bookmark=${mark}\n`);
  }
  wrangler(["d1", "execute", d1Name, where, ...persist, "--file", file, "--yes", "-c", c]);
  console.log(`\n已把 ${basename(file)} 恢复到「${d1Name}」。备份之后才注册的账号、才建的群不在里面。`);
} else if (cmd === "time-travel") {
  if (!what) fail("要回到什么时候？例如 2026-12-09T03:00:00Z。");
  needYes("回到过去的时间点");
  wrangler(["d1", "time-travel", "restore", d1Name, `--timestamp=${what}`, "-c", config()]);
  console.log(`\n「${d1Name}」已回到 ${what}。上面输出里的 bookmark 可以用来撤销这次操作。`);
} else {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 17).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(cmd ? 1 : 0);
}
