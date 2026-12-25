#!/usr/bin/env node
// Run the test suites the way CI does (npm run test:all).
//
// Every suite that needs a server gets its own fresh local one (new D1 / Durable
// Object / R2 state in a temp folder), so suites cannot disturb each other: no
// leftover accounts, no shared login rate limit to wait out.
//
//   node scripts/test-all.mjs                run everything
//   node scripts/test-all.mjs node           only the Node-side suites
//   node scripts/test-all.mjs browser        only the suites that drive Chrome
//   node scripts/test-all.mjs e2e links      only these suites
//   --no-build                               skip `vite build` (dist/ is already current)
//   --shard 1/2                              split what was selected into 2 parts, run the 1st
//                                            (CI runs each group on several machines at once)
//   --runtime workerd                        run each server the self-hosted way (workerd, see
//                                            scripts/selfhost.mjs) instead of `wrangler dev`;
//                                            needs Python 3 with pycapnp
//
// Environment: CHROME_PATH (default /usr/bin/google-chrome), VEIL_TEST_PORT (default 8787),
// VEIL_TEST_RETRIES (default 1: a failed suite is run once more on a fresh server),
// VEIL_COVERAGE (a folder: the test processes write V8 coverage there; see scripts/coverage.mjs).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, appendFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// file: tests/<name>.ts. server: needs a local Worker. chrome: drives Chrome (needs dist/).
// only: runs on that runtime alone ("wrangler" or "workerd"); the default is both.
const SUITES = [
  { name: "ai", server: false, chrome: false },
  { name: "i18n", server: false, chrome: false },
  { name: "mls-vectors", server: false, chrome: false },
  { name: "fuzz", server: false, chrome: false },
  { name: "markdown", server: false, chrome: false },
  { name: "export", server: false, chrome: false },
  { name: "persist", server: false, chrome: false },
  { name: "search-index", server: false, chrome: false },
  { name: "chatlist", server: false, chrome: false },
  { name: "e2e", server: true, chrome: false },
  { name: "older", server: true, chrome: false },
  { name: "backlog", server: true, chrome: false },
  { name: "selfhost", server: true, chrome: false, only: "workerd" },
  { name: "devices", server: true, chrome: false },
  { name: "pq", server: true, chrome: false },
  { name: "pq-upgrade", server: true, chrome: false },
  { name: "admit", server: true, chrome: false },
  { name: "reinit-admit", server: true, chrome: false },
  { name: "roster", server: true, chrome: false },
  { name: "sync", server: true, chrome: false },
  { name: "lazy-rooms", server: true, chrome: false },
  { name: "ids", server: true, chrome: false },
  { name: "metadata", server: true, chrome: false },
  { name: "vanish", server: true, chrome: false },
  { name: "push", server: true, chrome: false },
  { name: "push-relay", server: true, chrome: false },
  { name: "security", server: true, chrome: false },
  { name: "audit", server: true, chrome: false },
  { name: "deep-auth", server: true, chrome: false },
  { name: "chat", server: true, chrome: false },
  { name: "threads", server: true, chrome: false },
  { name: "tasks", server: true, chrome: false },
  { name: "hooks", server: true, chrome: false },
  { name: "notify", server: true, chrome: false },
  { name: "moderation", server: true, chrome: false },
  { name: "edit", server: true, chrome: false },
  { name: "polls", server: true, chrome: false },
  { name: "avatar", server: true, chrome: false },
  { name: "resume", server: true, chrome: false },
  { name: "fuzz-server", server: true, chrome: false },
  { name: "browser", server: true, chrome: true },
  { name: "pwa", server: true, chrome: true },
  { name: "search", server: true, chrome: true },
  { name: "invites", server: true, chrome: true },
  { name: "sso", server: true, chrome: true },
  { name: "sso-recheck", server: true, chrome: true },
  { name: "abuse", server: true, chrome: true },
  { name: "safety", server: true, chrome: true },
  { name: "onboarding", server: true, chrome: true },
  { name: "links", server: true, chrome: true },
  { name: "chat-ui", server: true, chrome: true },
  { name: "threads-ui", server: true, chrome: true },
  { name: "chatlist-ui", server: true, chrome: true },
  { name: "older-ui", server: true, chrome: true },
  { name: "edit-ui", server: true, chrome: true },
  { name: "polls-ui", server: true, chrome: true },
  { name: "export-ui", server: true, chrome: true },
  { name: "ops", server: true, chrome: true },
  { name: "demo", server: true, chrome: true },
  { name: "share", server: true, chrome: true },
  { name: "i18n-ui", server: true, chrome: true },
  { name: "tasks-ui", server: true, chrome: true },
  { name: "media", server: true, chrome: true },
  { name: "device-request", server: true, chrome: true },
  { name: "device-join", server: true, chrome: true },
  { name: "avatar-ui", server: true, chrome: true },
  { name: "app", server: true, chrome: true },
  { name: "app-push", server: true, chrome: true },
  { name: "app-features", server: true, chrome: true },
  { name: "android", server: true, chrome: false },
  { name: "reproducible", server: true, chrome: false },
  { name: "mobile-ui", server: true, chrome: true },
  { name: "startup", server: true, chrome: true },
  { name: "a11y", server: true, chrome: true },
  { name: "sync-ui", server: true, chrome: true },
  { name: "moderation-ui", server: true, chrome: true },
  { name: "format-ui", server: true, chrome: true },
  { name: "hooks-ui", server: true, chrome: true },
];
// Not in test:all: latency and live measure or check a real deployment;
// interop needs Rust and has its own workflow (.github/workflows/interop.yml);
// real-idp needs a real Keycloak running (see the top of tests/real-idp.ts).
const MANUAL = ["latency", "live", "interop", "real-idp"];
// Same settings as `npm run dev`.
const DEV_VARS = ["VEIL_DEBUG:1", "AI_FAKE:1", "REGISTER_PER_HOUR:0", "AI_NEW_USERS:on", "ADD_POLICY:anyone"];

// A test added to package.json but not listed above would silently never run in CI.
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
const unlisted = Object.entries(scripts)
  .map(([k, v]) => (k === "test" || k.startsWith("test:")) && /^tsx tests\/([\w-]+)\.ts$/.exec(v)?.[1])
  .filter((n) => n && !MANUAL.includes(n) && !SUITES.some((s) => s.name === n));
if (unlisted.length) {
  console.error(`package.json 里的测试没有登记到 scripts/test-all.mjs 的 SUITES：${unlisted.join(", ")}（登记后 CI 才会跑）`);
  process.exit(2);
}

const args = process.argv.slice(2);
const noBuild = args.includes("--no-build");
const runtimeAt = args.indexOf("--runtime");
const RUNTIME = runtimeAt < 0 ? "wrangler" : args[runtimeAt + 1];
if (RUNTIME !== "wrangler" && RUNTIME !== "workerd") {
  console.error("--runtime 只能是 wrangler 或 workerd");
  process.exit(2);
}
const shardAt = args.indexOf("--shard");
const shard = shardAt < 0 ? null : /^(\d+)\/(\d+)$/.exec(args[shardAt + 1] ?? "");
if (shardAt >= 0 && (!shard || +shard[1] < 1 || +shard[1] > +shard[2])) {
  console.error("--shard 要写成 1/2 这样（第几份/共几份）");
  process.exit(2);
}
const picks = args.filter((a, i) => !a.startsWith("--") && (shardAt < 0 || i !== shardAt + 1) && (runtimeAt < 0 || i !== runtimeAt + 1));
const unknown = picks.filter((p) => p !== "node" && p !== "browser" && !SUITES.some((s) => s.name === p));
if (unknown.length) {
  console.error(`没有这个测试：${unknown.join(", ")}\n可选：node, browser, ${SUITES.map((s) => s.name).join(", ")}`);
  process.exit(2);
}
const chosen = (
  picks.length ? SUITES.filter((s) => picks.includes(s.name) || (picks.includes("node") && !s.chrome) || (picks.includes("browser") && s.chrome)) : SUITES
).filter((s) => !s.only || s.only === RUNTIME);
// Every n-th suite, so long and short ones spread over the parts.
const selected = shard ? chosen.filter((_, i) => i % +shard[2] === +shard[1] - 1) : chosen;

const PORT = Number(process.env.VEIL_TEST_PORT ?? 8787);
const RETRIES = Number(process.env.VEIL_TEST_RETRIES ?? 1);
const BASE = `http://localhost:${PORT}`;
const bin = (name) => join(root, "node_modules", ".bin", name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (selected.some((s) => s.chrome)) {
  const chrome = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
  if (!existsSync(chrome)) {
    console.error(`找不到 Chrome：${chrome}。用 CHROME_PATH 指定路径，或只跑 Node 端测试：npm run test:all -- node`);
    process.exit(2);
  }
}
// The local Worker serves dist/ (wrangler refuses to start without it), so Node-side suites need it too.
if (selected.some((s) => s.server) && !noBuild) {
  console.log("▶ 构建网页（vite build）");
  const r = spawnSync(bin("vite"), ["build"], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
// The self-hosted build, once; each server then gets a config with its own data directory.
const SELFHOST = RUNTIME === "workerd" ? mkdtempSync(join(tmpdir(), "veil-selfhost-")) : null;
if (SELFHOST && selected.some((s) => s.server)) {
  console.log("▶ 构建自托管版（scripts/selfhost.mjs）");
  const r = spawnSync("node", ["scripts/selfhost.mjs", "build", "--out", SELFHOST, "--data-dir", join(SELFHOST, "unused"), "--listen", `127.0.0.1:${PORT}`], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

async function up() {
  try {
    return (await fetch(`${BASE}/`, { signal: AbortSignal.timeout(2000) })).status > 0;
  } catch {
    return false;
  }
}

/** workerd with the self-hosted build: migrations run inside, settings come from VEIL_* variables. */
function spawnWorkerd(state) {
  const cfg = join(state, "veil.bin");
  const r = spawnSync("node", ["scripts/selfhost.mjs", "config", cfg, "--out", SELFHOST, "--data-dir", state, "--listen", `127.0.0.1:${PORT}`], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`自托管配置生成失败：\n${r.stdout}${r.stderr}`);
  const vars = Object.fromEntries(DEV_VARS.map((v) => v.split(/:(.*)/s)).map(([k, v]) => [k.startsWith("VEIL_") ? k : `VEIL_${k}`, v]));
  return spawn(bin("workerd"), ["serve", "-b", cfg, "--experimental"], {
    cwd: root,
    env: { ...process.env, ...vars, VEIL_TRUST_PROXY: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
}

async function startServer() {
  if (await up()) throw new Error(`端口 ${PORT} 上已经有服务在跑（先停掉 npm run dev，或用 VEIL_TEST_PORT 换端口）`);
  const state = mkdtempSync(join(tmpdir(), "veil-test-"));
  if (SELFHOST) return watch(spawnWorkerd(state), state);
  const mig = spawnSync(bin("wrangler"), ["d1", "migrations", "apply", "veil", "--local", "--persist-to", state], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  });
  if (mig.status !== 0) throw new Error(`D1 迁移失败：\n${mig.stdout}${mig.stderr}`);
  const child = spawn(
    bin("wrangler"),
    ["dev", "--local", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", state, ...DEV_VARS.flatMap((v) => ["--var", v])],
    { cwd: root, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  return watch(child, state);
}

async function watch(child, state) {
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  let exited = false;
  child.on("exit", () => (exited = true));
  const stop = async () => {
    if (!exited) {
      try {
        process.kill(-child.pid, "SIGTERM"); // the whole group: wrangler + workerd
      } catch {}
      for (let i = 0; i < 50 && !exited; i++) await sleep(100);
      if (!exited)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    }
    for (let i = 0; i < 50 && (await up()); i++) await sleep(100);
    rmSync(state, { recursive: true, force: true });
  };
  for (let i = 0; i < 300; i++) {
    if (exited) break;
    if (await up()) return { stop, state, log: () => log };
    await sleep(200);
  }
  await stop();
  throw new Error(`本地服务没起来：\n${log.slice(-4000)}`);
}

function runTest(name, state) {
  return new Promise((resolve) => {
    // VEIL_PERSIST_TO: for scripts a test runs against the local server's state (scripts/backup.mjs --local).
    // Coverage is of the test process only (the client code), not of the local server.
    const cov = process.env.VEIL_COVERAGE ? { NODE_V8_COVERAGE: process.env.VEIL_COVERAGE } : {};
    const env = { ...process.env, VEIL_URL: BASE, VEIL_RUNTIME: RUNTIME, ...(state ? { VEIL_PERSIST_TO: state } : {}), ...cov };
    const child = spawn(bin("tsx"), [`tests/${name}.ts`], { cwd: root, env, stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function runSuite(s) {
  const t0 = Date.now();
  let server;
  try {
    if (s.server) server = await startServer();
    const code = await runTest(s.name, server?.state);
    if (code !== 0 && server) console.log(`\n--- 服务端日志（最后一段）---\n${server.log().slice(-3000)}\n---`);
    return { ok: code === 0, s: (Date.now() - t0) / 1000 };
  } catch (e) {
    console.error(e.message);
    return { ok: false, s: (Date.now() - t0) / 1000 };
  } finally {
    await server?.stop();
  }
}

const results = [];
for (const s of selected) {
  let r;
  let tries = 0;
  for (; tries <= RETRIES; tries++) {
    console.log(`\n━━━ ${s.name}${tries ? `（第 ${tries + 1} 次）` : ""} ━━━`);
    r = await runSuite(s);
    if (r.ok) break;
  }
  results.push({ name: s.name, ...r, retried: Math.min(tries, RETRIES) });
}

if (SELFHOST) rmSync(SELFHOST, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n━━━ 汇总（${RUNTIME === "workerd" ? "自托管 workerd" : "wrangler"}）━━━`);
for (const r of results) console.log(`${r.ok ? "通过" : "失败"}  ${r.name.padEnd(11)} ${r.s.toFixed(0)}s${r.retried && r.ok ? "（重试后通过）" : ""}`);
console.log(failed.length ? `\n${failed.length} 个失败：${failed.map((r) => r.name).join(", ")}` : `\n${results.length} 个全部通过`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    ["| 测试 | 结果 | 用时 |", "|---|---|---|", ...results.map((r) => `| ${r.name} | ${r.ok ? (r.retried ? "通过（重试后）" : "通过") : "**失败**"} | ${r.s.toFixed(0)}s |`), ""].join("\n"),
  );
}
process.exit(failed.length ? 1 : 0);
