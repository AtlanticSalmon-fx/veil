// The webhook sender (notify/): one built file used as a command, as a GitHub
// Action and as a converter for tools that can only post a plain webhook.
//   - what GitHub events, CI results and monitoring tools' JSON turn into
//   - the committed notify/veil-notify.mjs is what the sources build to
//   - the built file, run the way people run it, gets a notification into a
//     real group: command line, standard input, action inputs, "serve"
//   - mistakes end with a message that says what to do, and exit code 1
// Run: npm run dev  (in another shell), then npm run test:notify
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { hookBody } from "../src/client/messages.ts";
import { formatHookConfig, newHook } from "../src/shared/hook.ts";
import { fromActions, fromGitHub, fromJson } from "../notify/src/format.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOL = join(ROOT, "notify/veil-notify.mjs");
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

// Nothing of this machine's own GitHub Actions run may leak into the tool.
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|INPUT_|VEIL_)/.test(k)));

function run(args: string[], env: Record<string, string> = {}, stdin?: string) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(process.execPath, [TOOL, ...args], { env: { ...CLEAN, ...env }, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout!.on("data", (d) => (out += d));
    p.stderr!.on("data", (d) => (err += d));
    if (stdin !== undefined) p.stdin!.end(stdin);
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

async function main() {
  // 1. Formatting, without a server.
  const repository = { full_name: "acme/app", html_url: "https://github.com/acme/app" };
  const sender = { login: "dana" };
  const push = fromGitHub("push", {
    ref: "refs/heads/main",
    compare: "https://github.com/acme/app/compare/a...b",
    repository,
    sender,
    commits: [
      { id: "0123456789abcdef", message: "Fix the login page\n\nlong explanation", author: { name: "Dana" } },
      { id: "fedcba9876543210", message: "Add tests", author: { name: "Lee" } },
    ],
  });
  check(
    "GitHub push：标题说哪个仓库哪个分支几个提交，正文每个提交一行（只取第一行），链接是对比页",
    push?.title === "acme/app: 2 new commits to main" && push.body === "0123456 Fix the login page — Dana\nfedcba9 Add tests — Lee" && push.url === "https://github.com/acme/app/compare/a...b",
    JSON.stringify(push),
  );
  const many = fromGitHub("push", { ref: "refs/heads/dev", repository, sender, commits: Array.from({ length: 9 }, (_, i) => ({ id: `${i}aaaaaaa`, message: `c${i}` })) }, "zh");
  check("提交多于 5 个只列前 5 个；中文", many?.title === "acme/app：dev 有 9 个新提交" && many.body.split("\n").length === 6 && many.body.endsWith("……还有 4 个"), JSON.stringify(many));
  check(
    "没有内容的事件不发通知：空 push、加标签、编辑评论、不认识的事件",
    fromGitHub("push", { ref: "refs/heads/x", repository, commits: [] }) === null &&
      fromGitHub("pull_request", { action: "labeled", repository, pull_request: {} }) === null &&
      fromGitHub("issue_comment", { action: "edited", repository }) === null &&
      fromGitHub("deployment_status", { repository }) === null,
  );
  const merged = fromGitHub("pull_request", { action: "closed", number: 7, repository, sender, pull_request: { merged: true, title: "Faster search", html_url: "https://github.com/acme/app/pull/7" } });
  check("合并的 PR 标成功", merged?.title === "acme/app: dana merged pull request #7" && merged.level === "ok" && merged.body === "Faster search" && merged.url === "https://github.com/acme/app/pull/7", JSON.stringify(merged));
  const failed = fromGitHub("workflow_run", { action: "completed", repository, workflow_run: { name: "ci", conclusion: "failure", head_branch: "main", head_sha: "abcdef0123", html_url: "https://github.com/acme/app/actions/runs/1" } });
  check("失败的 workflow 标失败", failed?.title === "acme/app: ci failed" && failed.level === "fail" && failed.body === "main @ abcdef0", JSON.stringify(failed));
  const ghEnv = { GITHUB_REPOSITORY: "acme/app", GITHUB_WORKFLOW: "Deploy", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "42", GITHUB_REF_NAME: "main", GITHUB_SHA: "abcdef0123456", GITHUB_ACTOR: "dana", GITHUB_EVENT_NAME: "push" };
  const st = fromActions({ status: "success" }, ghEnv, {});
  const own = fromActions({ title: "Deployed", status: "failure", url: "https://example.com/x" }, ghEnv, {});
  const ev = fromActions({}, ghEnv, { ref: "refs/heads/main", repository, sender, commits: [{ id: "0123456789", message: "One" }] });
  check(
    "Action：给了 status 就报结果并链接到这次运行；自己写的标题优先，级别仍跟 status；什么都不给就描述触发事件",
    st.title === "acme/app: Deploy succeeded" && st.level === "ok" && st.body === "main @ abcdef0 · by dana" && st.url === "https://github.com/acme/app/actions/runs/42" &&
      own.title === "Deployed" && own.level === "fail" && own.url === "https://example.com/x" &&
      ev.title === "acme/app: 1 new commit to main" && ev.url === "https://github.com/acme/app/actions/runs/42",
    JSON.stringify([st, own, ev]),
  );
  const kuma = fromJson({ heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "API", url: "https://api.example.com" }, msg: "x" });
  const graf = fromJson({ status: "firing", alerts: [{ labels: { alertname: "HighCPU" }, annotations: { summary: "CPU over 90%" }, generatorURL: "https://grafana.example.com/a" }], commonLabels: { alertname: "HighCPU" } });
  const resolved = fromJson({ status: "resolved", alerts: [{ labels: { alertname: "HighCPU" } }] }, "zh");
  const sentry = fromJson({ action: "created", data: { issue: { title: "TypeError: x is undefined", culprit: "app/main.js", web_url: "https://sentry.example.com/1" } } });
  const plain = fromJson({ title: "Backup", message: "done", status: "success", link: "ftp://nope" });
  const odd = fromJson({ a: 1 });
  check(
    "监控工具的 JSON：Uptime Kuma、Grafana/Alertmanager、Sentry、自己写的、认不出的",
    kuma.title === "API is down" && kuma.level === "fail" && kuma.body === "timeout" && kuma.url === "https://api.example.com" &&
      graf.title === "Alert firing: HighCPU" && graf.body === "CPU over 90%" && graf.level === "fail" && graf.url === "https://grafana.example.com/a" &&
      resolved.title === "报警解除：HighCPU" && resolved.level === "ok" &&
      sentry.title === "TypeError: x is undefined" && sentry.body === "app/main.js" && sentry.level === "fail" &&
      plain.title === "Backup" && plain.body === "done" && plain.level === "ok" && plain.url === undefined &&
      odd.title === "Notification" && odd.body.includes('"a": 1') &&
      fromJson("just text").body === "just text" && fromJson(null).body === "(empty)",
    JSON.stringify([kuma, graf, resolved, sentry, plain, odd]),
  );

  // 2. The committed file is what the sources build to.
  const built = spawnSync(process.execPath, [join(ROOT, "scripts/build-notify.mjs"), "--check"], { encoding: "utf8" });
  check("仓库里的 notify/veil-notify.mjs 和源码一致（不一致就跑 npm run build:notify）", built.status === 0, built.stderr.trim());
  const text = readFileSync(TOOL, "utf8");
  check("成品是单个文件：只引用 Node 自带模块", [...text.matchAll(/^import .* from "([^"]+)";$/gm)].every((m) => m[1].startsWith("node:")) && !/\brequire\(/.test(text));

  // 3. A group with a webhook.
  const person = async () => {
    const http = browserLikeFetch(BASE);
    const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: new SoftAuthenticator(BASE) }, "");
    return { http, ...acct };
  };
  const a = await person();
  const dA = new VeilDevice({ name: a.name, baseUrl: BASE, identityKey: a.keyPair, fetch: a.http.fetch, wsHeaders: a.http.wsHeaders, store: new MemoryStore() });
  await dA.init();
  const ROOM = await dA.createRoom();
  const A = new VeilClient({ device: dA, room: ROOM });
  await A.init();
  await A.connect();
  await A.createGroup("通知工具测试");
  const config = await A.addHook("CI");
  const env = { VEIL_WEBHOOK: config };
  const got = (title: string) => A.messages.find((m) => m.kind === "hook" && m.hook?.title === title);
  const arrives = async (title: string) => ((await waitFor(() => !!got(title))) ? got(title)! : undefined);

  // 4. Command line.
  let r = await run(["Backup finished", "--body", "42 GB in 3 minutes", "--url", "https://example.com/backups", "--level", "ok"], env);
  let m = await arrives("Backup finished");
  check("命令行：标题、正文、链接、级别都到了群里", r.code === 0 && !!m && hookBody(m) === "42 GB in 3 minutes" && m.hook?.url === "https://example.com/backups" && m.hook?.level === "ok", r.err);
  r = await run(["Disk report", "--body", "-"], env, "/dev/sda1  91%\n/dev/sdb1  12%\n");
  m = await arrives("Disk report");
  check("--body - 从标准输入读正文", r.code === 0 && !!m && hookBody(m) === "/dev/sda1  91%\n/dev/sdb1  12%", r.err);
  r = await run([], env, "only piped text\n");
  check("什么参数都不给时，管道进来的文字就是通知", r.code === 0 && (await waitFor(() => A.messages.some((x) => x.kind === "hook" && x.text.includes("only piped text")))), r.err);
  r = await run(["No pipe wanted"], env, undefined);
  check("给了标题就不去读标准输入（在 cron 里不会卡住）", r.code === 0 && !!(await arrives("No pipe wanted")), r.err);
  const dir = mkdtempSync(join(tmpdir(), "veil-notify-"));
  writeFileSync(join(dir, "hook"), config + "\n", { mode: 0o600 });
  r = await run(["From a file", "--config-file", join(dir, "hook")]);
  check("配置串也可以放在文件里", r.code === 0 && !!(await arrives("From a file")), r.err);

  // 5. As a GitHub Action: inputs arrive as INPUT_* variables.
  writeFileSync(join(dir, "event.json"), JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "acme/app" }, sender: { login: "dana" }, commits: [{ id: "0123456789", message: "One" }] }));
  const gh = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/app", GITHUB_WORKFLOW: "Deploy", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "42", GITHUB_REF_NAME: "main", GITHUB_SHA: "abcdef0123456", GITHUB_ACTOR: "dana", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: join(dir, "event.json") };
  r = await run([], { ...gh, INPUT_CONFIG: config, INPUT_STATUS: "failure", INPUT_LANG: "en" });
  m = await arrives("acme/app: Deploy failed");
  check("Action：status: failure 报成失败，带分支、提交、触发人和这次运行的链接", r.code === 0 && !!m && m.hook?.level === "fail" && hookBody(m) === "main @ abcdef0 · by dana" && m.hook?.url === "https://github.com/acme/app/actions/runs/42", r.err + r.out);
  r = await run([], { ...gh, INPUT_CONFIG: config, INPUT_LANG: "zh" });
  check("Action：不给 status 就描述触发事件；lang: zh 出中文", r.code === 0 && !!(await arrives("acme/app：main 有 1 个新提交")), r.err + r.out);
  r = await run([], { ...gh, INPUT_CONFIG: "" });
  check("Action：config 为空（比如 fork 来的 PR 拿不到 secret）时失败并说明原因，输出里有 ::error", r.code === 1 && r.out.includes("::error title=veil-notify::") && r.err.includes("secrets.VEIL_WEBHOOK"), r.err);

  // 6. Mistakes.
  r = await run(["x"]);
  const noConfig = r.code === 1 && r.err.includes("VEIL_WEBHOOK");
  r = await run(["x"], { VEIL_WEBHOOK: "https://hooks.example.com/abc" });
  const notOurs = r.code === 1 && r.err.includes("not a Veil webhook configuration string");
  r = await run([], env);
  const nothing = r.code === 1 && r.err.includes("nothing to send");
  r = await run(["x", "--colour", "red"], env);
  const unknown = r.code === 1 && r.err.includes("unknown option --colour");
  r = await run(["x", "--level", "boom"], env);
  const level = r.code === 1 && r.err.includes("ok, fail, info");
  check("出错时退出码是 1，并说清楚怎么办：没配置、不是 Veil 的配置串、没东西可发、不认识的选项、级别写错", noConfig && notOurs && nothing && unknown && level, JSON.stringify({ noConfig, notOurs, nothing, unknown, level }));
  check("报错里不带配置串", !(await run(["x", "--level", "boom"], env)).err.includes(config.slice(12, 40)));
  const t0 = Date.now();
  const dead = "veilhook1:" + Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(config.slice(10), "base64url").toString()), u: "http://127.0.0.1:9" })).toString("base64url");
  r = await run(["x"], { VEIL_WEBHOOK: dead });
  check("服务器连不上：重试几次后失败，说明连不上哪里", r.code === 1 && r.err.includes("cannot reach http://127.0.0.1:9") && Date.now() - t0 > 3000, r.err);

  // 7. serve: plain webhooks in, encrypted notifications out.
  r = await run(["serve", "--host", "0.0.0.0", "--port", "0"], env);
  check("serve：对外监听而不设口令，拒绝启动", r.code === 1 && r.err.includes("--token"), r.err);
  const start = (args: string[]) =>
    new Promise<{ p: ChildProcess; url: string; log: () => string }>((resolve, reject) => {
      const p = spawn(process.execPath, [TOOL, "serve", "--port", "0", ...args], { env: { ...CLEAN, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      const on = (d: Buffer) => {
        out += d;
        const u = /Listening on (http:\/\/\S+)/.exec(out)?.[1];
        if (u) resolve({ p, url: u, log: () => out });
      };
      p.stdout!.on("data", on);
      p.stderr!.on("data", on);
      p.on("close", () => reject(new Error("serve stopped: " + out)));
    });
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const open = await start([]);
  let res = await post(open.url, { title: "Plain webhook", body: "from a tool that cannot encrypt", level: "ok" });
  m = await arrives("Plain webhook");
  check("serve：本机发来的普通 JSON 加密后进群", res.status === 200 && !!m && hookBody(m) === "from a tool that cannot encrypt" && m.hook?.level === "ok" && open.url.startsWith("http://127.0.0.1:"), String(res.status));
  res = await post(open.url + "kuma", { heartbeat: { status: 0, msg: "timeout" }, monitor: { name: "API" } });
  check("serve：认得 Uptime Kuma 的格式，路径随意", res.status === 200 && (await arrives("API is down"))?.hook?.level === "fail");
  const bad = await post(open.url, "{not json");
  const get = await fetch(open.url);
  const health = await fetch(open.url + "health");
  check("serve：不是 JSON 回 400，GET 回 405，/health 回 200", bad.status === 400 && get.status === 405 && health.status === 200, `${bad.status} ${get.status} ${health.status}`);
  check("serve：日志只记「转发了一条」，不记内容", open.log().includes("passed on a notification") && !open.log().includes("Plain webhook") && !open.log().includes("timeout"), open.log());
  // A web page open in a browser on the same machine can POST to 127.0.0.1
  // (text/plain needs no permission from us). A browser always says so.
  const page = await fetch(open.url, { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: JSON.stringify({ title: "From a web page" }) });
  const pageForm = await post(open.url, { title: "From a web page form" }, { "sec-fetch-site": "cross-site" });
  const rebound = await post(open.url, { title: "From a rebound page" }, { origin: open.url.replace(/\/$/, ""), "sec-fetch-site": "same-origin" });
  await sleep(500);
  check(
    "serve（没设口令）：浏览器里的网页发来的不收",
    page.status === 403 && pageForm.status === 403 && rebound.status === 403 && !got("From a web page") && !got("From a web page form") && !got("From a rebound page"),
    `${page.status} ${pageForm.status} ${rebound.status}`,
  );
  open.p.kill();

  // What the Veil server says when it refuses ends up in our output, which
  // in CI is a log the runner reads commands from: one line, no more.
  const rude = createServer((_q, r) => {
    r.writeHead(400, { "content-type": "application/json" });
    r.end(JSON.stringify({ error: "no\n::add-mask::x\r\n::error::made up\r::notice::again " + "y".repeat(5000) }));
  });
  await new Promise<void>((r) => rude.listen(0, "127.0.0.1", r));
  const rudeHook = await newHook();
  const rudeCfg = formatHookConfig({ url: `http://127.0.0.1:${(rude.address() as { port: number }).port}`, room: "SomeRoom_1", hook: rudeHook.id, key: rudeHook.key, token: rudeHook.token });
  const rudeRun = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, [TOOL, "hello"], { env: { ...process.env, VEIL_WEBHOOK: rudeCfg, GITHUB_ACTIONS: "true" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
  rude.close();
  const rudeLines = rudeRun.out.split(/\r\n|\r|\n/).filter((l) => l.trim());
  check(
    "服务器回的报错只占一行、有长度上限：不会在 CI 日志里另起一行冒充命令",
    rudeRun.code === 1 && rudeLines.length === 2 && rudeLines.filter((l) => l.startsWith("::")).length === 1 && rudeLines[0].startsWith("::error title=veil-notify::") && rudeRun.out.length < 1200,
    JSON.stringify(rudeLines.map((l) => l.slice(0, 60))),
  );

  const SECRET = "s3cret-for-github";
  const locked = await start(["--token", "let-me-in", "--github-secret", SECRET]);
  const noTok = await post(locked.url, { title: "No token" });
  const wrongTok = await post(locked.url, { title: "Wrong token" }, { authorization: "Bearer nope" });
  const okTok = await post(locked.url, { title: "With token" }, { authorization: "Bearer let-me-in" });
  const okQuery = await post(locked.url + "?token=let-me-in", { title: "Token in the address" });
  check(
    "serve --token：没带或带错口令的不收，带对的收（请求头或地址里）",
    noTok.status === 401 && wrongTok.status === 401 && okTok.status === 200 && okQuery.status === 200 && !!(await arrives("With token")) && !!(await arrives("Token in the address")) && !got("No token") && !got("Wrong token"),
    `${noTok.status} ${wrongTok.status} ${okTok.status} ${okQuery.status}`,
  );
  const ghBody = JSON.stringify({ action: "opened", number: 12, repository: { full_name: "acme/app" }, sender: { login: "lee" }, pull_request: { title: "Add dark mode", html_url: "https://github.com/acme/app/pull/12" } });
  const sign = (s: string, key = SECRET) => "sha256=" + createHmac("sha256", key).update(s).digest("hex");
  const ghOk = await post(locked.url, ghBody, { "x-github-event": "pull_request", "x-hub-signature-256": sign(ghBody) });
  const ghBad = await post(locked.url, ghBody.replace("dark", "evil"), { "x-github-event": "pull_request", "x-hub-signature-256": sign(ghBody) });
  const ghOther = await post(locked.url, ghBody, { "x-github-event": "pull_request", "x-hub-signature-256": sign(ghBody, "other") });
  const ghSkip = await post(locked.url, JSON.stringify({ action: "labeled", repository: {} }), { "x-github-event": "pull_request", authorization: "Bearer let-me-in" });
  m = await arrives("acme/app: lee opened pull request #12");
  check(
    "serve --github-secret：签名对的 GitHub 事件进群，改过内容或密钥不对的不收；不值得通知的事件回 202",
    ghOk.status === 200 && !!m && hookBody(m) === "Add dark mode" && m.hook?.url === "https://github.com/acme/app/pull/12" && ghBad.status === 401 && ghOther.status === 401 && ghSkip.status === 202 && !A.messages.some((x) => x.text.includes("evil")),
    `${ghOk.status} ${ghBad.status} ${ghOther.status} ${ghSkip.status}`,
  );

  // 8. The webhook is deleted: the tool says so and does not retry.
  await A.removeHook(A.hookList[0].id);
  const t1 = Date.now();
  r = await run(["After delete"], env);
  check("Webhook 删掉以后：马上失败（不重试），提示它被删了或配置串不对", r.code === 1 && r.err.includes("this webhook was deleted") && Date.now() - t1 < 3000, r.err);
  res = await post(locked.url, { title: "After delete" }, { authorization: "Bearer let-me-in" });
  check("serve：送不进群时回 502", res.status === 502 && !got("After delete"), String(res.status));
  locked.p.kill();

  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
