// Backups and alerts (src/server/backup.ts, src/server/ops.ts, scripts/backup.mjs):
//   1. /api/health, and the admin-only status
//   2. a backup lands in R2, and restoring it brings the database back
//   3. failed requests / Workers AI calls over the threshold reach the webhook, once
//   4. the admin panel shows it (Chrome; needs npm run build first)
// Run: npm run dev  (in another shell), then npm run test:ops
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import * as account from "../src/client/account.ts";
import { VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { literal } from "../src/server/backup.ts";
import { webhookRequest } from "../src/server/ops.ts";
import { chromium } from "playwright-core";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 10000) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  const acct = await account.register(api, "");
  // The admin API needs a registered device, not just a session.
  const open = async (h: typeof http) => {
    const device = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: h.fetch, wsHeaders: h.wsHeaders, store: new MemoryStore() });
    await device.init();
    const call = async (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) => {
      const r = await h.fetch(`${BASE}${path}`, body === undefined ? { method, headers } : { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
    };
    return { device, call };
  };
  /** Another browser: signs in with the passkey, a device of its own. */
  const browser = async () => {
    const h = browserLikeFetch(BASE);
    const a = { baseUrl: BASE, fetch: h.fetch, authenticator: authn };
    await account.login(a);
    const o = await open(h);
    /** The same device in a new session. */
    const reregister = async () => {
      const h2 = browserLikeFetch(BASE);
      await account.login({ ...a, fetch: h2.fetch });
      const d = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: h2.fetch, wsHeaders: h2.wsHeaders, store: (o.device as any).store });
      return d.init().then(() => "ok", (e) => String(e.status ?? e.message));
    };
    return { ...o, reregister };
  };
  return { ...acct, api, browser, ...(await open(http)) };
}
/** scripts/backup.mjs. Not spawnSync: the connections kept open to the server would die unnoticed meanwhile. */
const backupScript = (args: string[]) =>
  new Promise<{ status: number | null; out: string }>((resolve) => {
    const p = spawn("node", ["scripts/backup.mjs", ...args]);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (status) => resolve({ status, out }));
  });
const debug = async (q: string) => (await fetch(`${BASE}/api/debug/ops?${q}`, { method: "POST" }).then((r) => r.json().catch(() => ({})))) as any;

// Stand-in for the deployer's webhook.
const got: any[] = [];
const hook = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    got.push(JSON.parse(body));
    res.end("ok");
  });
});
const HOOK = "http://127.0.0.1:8798/hook";

async function main() {
  await new Promise<void>((r) => hook.listen(8798, "127.0.0.1", r));

  // ---- pure parts ----
  check("SQL literal: quotes doubled", literal("it's") === "'it''s'");
  check("SQL literal: newlines as hex, one line", literal("a\nb") === "CAST(X'610a62' AS TEXT)");
  check("SQL literal: blob, null, number", literal([1, 255]) === "X'01ff'" && literal(null) === "NULL" && literal(42) === "42");
  const body = (u: string) => JSON.parse(webhookRequest(u, "hi").init.body as string);
  check("webhook: Slack / generic gets {text}", body("https://hooks.slack.com/services/x").text === "hi");
  check("webhook: Discord gets {content}", body("https://discord.com/api/webhooks/1/x").content === "hi");
  check("webhook: Feishu gets msg_type text", body("https://open.feishu.cn/open-apis/bot/v2/hook/x").content.text === "hi");
  check("webhook: WeCom gets msgtype text", body("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x").text.content === "hi");
  check("webhook: Telegram gets chat_id", body("https://api.telegram.org/botX/sendMessage?chat_id=7").chat_id === "7");
  check("webhook: ntfy gets plain text", webhookRequest("https://ntfy.sh/topic", "hi").init.body === "hi");

  // ---- health and status ----
  const h = await fetch(`${BASE}/api/health`).then((r) => r.json() as any);
  check("health answers without login", h.ok === true);
  await debug("reset=1");
  await person(); // on a fresh database the first account is an admin; not the ones below
  const alice = await person();
  const admin = { "x-veil-admins": alice.name };
  check("status is admin only", (await alice.call("/api/admin/status")).status === 403);
  const st0 = await alice.call("/api/admin/status", "GET", admin);
  check("admin sees status, no backup yet", st0.status === 200 && st0.body.backup.enabled === true && st0.body.backup.last === null, JSON.stringify(st0.body).slice(0, 120));
  check("backup now is admin only", (await alice.call("/api/admin/backup", "POST")).status === 403);

  // ---- backup and restore ----
  const b = await alice.call("/api/admin/backup", "POST", admin);
  check("backup written to R2", b.status === 200 && b.body.ok && /^\.backup\/d1\/.+\.sql\.gz$/.test(b.body.key) && b.body.rows > 0, JSON.stringify(b.body));
  const st1 = await alice.call("/api/admin/status", "GET", admin);
  check("status shows the backup", st1.body.backup.last?.key === b.body.key && st1.body.backupCount >= 1 && st1.body.warnings.length === 0);

  // scripts/backup.mjs restores through wrangler: Cloudflare and `wrangler dev` only.
  // The self-hosted server is restored from a copy of its data directory instead.
  if (process.env.VEIL_RUNTIME === "workerd") {
    console.log("SKIP  restore with scripts/backup.mjs (wrangler only; not for the self-hosted server)");
  } else {
    // Since the next backup: a device in it is removed, one registered later
    // too, and an account is suspended.
    const [eve, mal] = [await person(), await person()];
    const lost = await eve.browser();
    const again = await alice.call("/api/admin/backup", "POST", admin);
    const late = await eve.browser();
    const bob = await person(); // registered after the backup
    const cut = [];
    for (const d of [lost, late]) cut.push(await eve.device.revokeDevice(d.device.id, await account.stepUp(eve.api)).then(() => "ok", (e: Error) => e.message));
    const susp = await alice.call(`/api/admin/users/${mal.name}`, "PUT", admin, { suspended: true });
    check("(backup; then two devices removed, one account suspended)", again.body.ok && cut.join() === "ok,ok" && susp.status === 200, `${cut} ${susp.status}`);
    check("bob exists before restore", (await alice.call(`/api/users/${bob.name}`)).status === 200);
    const r = await backupScript(["restore", "latest", "--local", "--yes"]);
    check("restore script ran", r.status === 0, r.out.slice(-300));
    const refuse = await backupScript(["restore", "latest", "--local"]);
    check("restore refuses without --yes", refuse.status !== 0);
    check("after restore: sessions from before are over", (await alice.call("/api/rooms")).status === 401);
    const back = await alice.browser();
    const me = await back.call("/api/auth/me");
    check("after restore: alice signs in with her passkey", me.body.user?.name === alice.name, JSON.stringify(me.body).slice(0, 100));
    const devs = async () => ((await (await eve.browser()).call("/api/devices")).body.devices ?? []) as { id: string; revokedAt?: number | null }[];
    const now1 = await devs();
    check("after restore: devices removed since the backup are still removed", [lost, late].every((d) => now1.find((x) => x.id === d.device.id)?.revokedAt) && now1.some((x) => x.id === eve.device.id && !x.revokedAt), JSON.stringify(now1).slice(0, 300));
    const retry = await late.reregister();
    check("after restore: a removed device does not register again", retry !== "ok", retry);
    const gone = await mal.browser().then(() => "ok", (e: Error) => e.message);
    check("after restore: a suspended account is still suspended", gone !== "ok", gone);
    const exact = await backupScript(["restore", "latest", "--local", "--yes", "--exact"]);
    check("restore --exact: everything as in the backup, but signed out", exact.status === 0 && (await mal.browser().then(() => true, () => false)) && (await back.call("/api/rooms")).status === 401);
    const relogin = await alice.browser();
    alice.call = relogin.call;
    check("after restore: bob (newer than the backup) is gone", (await alice.call(`/api/users/${bob.name}`)).status === 404);
  }

  // ---- alerts ----
  await debug(`reset=1&errors=25&run=1&backup=off&webhook=${encodeURIComponent(HOOK)}`);
  check("25 failed requests: alert sent", got.length === 1 && /25/.test(got[0].text) && got[0].kind === "errors", JSON.stringify(got));
  check("alert carries counts only", !got.some((g) => JSON.stringify(g).includes(alice.name)));
  await debug(`run=1&backup=off&webhook=${encodeURIComponent(HOOK)}`);
  check("same alert is not repeated right away", got.length === 1);
  await debug(`ai=600&run=1&backup=off&webhook=${encodeURIComponent(HOOK)}`);
  check("600 Workers AI calls: alert sent", got.length === 2 && got[1].kind === "ai" && /600/.test(got[1].text), JSON.stringify(got[1]));
  const st2 = await alice.call("/api/admin/status", "GET", admin);
  check("admin panel shows both warnings", st2.body.warnings.length === 2 && st2.body.errors.last30m === 25 && st2.body.ai.last24h === 600);

  await debug("reset=1");
  await fetch(`${BASE}/api/debug/ops?boom=1`, { method: "POST" });
  check("a real 500 is counted", await waitFor(async () => (await alice.call("/api/admin/status", "GET", admin)).body.errors.last24h === 1));
  check("below the threshold: no warning", (await alice.call("/api/admin/status", "GET", admin)).body.warnings.length === 0);

  // ---- the daily run backs up; a late backup is reported ----
  const now = Date.now();
  await debug(`reset=1&run=1&now=${now}&webhook=${encodeURIComponent(HOOK)}`);
  const st3 = await alice.call("/api/admin/status", "GET", admin);
  check("cron made today's backup", st3.body.backup.last?.ok === true && st3.body.backup.last.at === now);
  const late = await debug(`status=1&now=${now + 37 * 3600_000}`);
  check("no backup for 37 hours is a warning", late.status?.warnings.some((w: any) => w.kind === "backup"), JSON.stringify(late.status?.warnings));
  const n = got.length;
  await alice.call("/api/admin/alert-test", "POST", admin);
  check("test alert without a webhook configured says so", got.length === n);

  // ---- Chrome: the admin panel ----
  await debug("reset=1&errors=25");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 }, deviceScaleFactor: process.env.VEIL_SHOTS ? 2 : 1, colorScheme: process.env.VEIL_DARK ? "dark" : "light" });
  const p = await ctx.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.message));
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  await p.goto(`${BASE}/`);
  await ready("auth");
  await p.click("#register");
  await ready("phrase");
  await confirmPhrase(p);
  await ready("chat");
  const pageUser = await p.evaluate("window.veilApp.ui.me.name");
  await p.setExtraHTTPHeaders({ "x-veil-admins": String(pageUser) });
  await p.reload();
  await ready("chat");
  await p.click("#adminBtn");
  await p.waitForSelector("#opsStatus");
  const warn = (await p.locator('#opsStatus [data-warn="errors"]').textContent().catch(() => "")) ?? "";
  check("网页：管理面板显示报错提醒", /25/.test(warn), warn);
  await p.click("#opsBackupNow");
  const shown = await p.waitForFunction(() => /上次备份/.test(document.querySelector("#opsBackup")?.textContent ?? ""), null, { timeout: 10000 }).then(() => true, () => false);
  check("网页：点「立即备份」后显示上次备份时间", shown, (await p.locator("#opsBackup").textContent()) ?? "");
  check("网页：没配报警地址时不显示测试按钮", (await p.locator("#opsAlertTest").count()) === 0);
  await p.evaluate("document.querySelector('#adminPanel').scrollTop = 0");
  if (process.env.VEIL_SHOTS) await p.screenshot({ path: `${process.env.VEIL_SHOTS}/admin-status${process.env.VEIL_DARK ? "-dark" : ""}.png` });
  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 300));
  await browser.close();
  await debug("reset=1");

  hook.close();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
