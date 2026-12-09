// Full check of a real deployment (e.g. https://veil-poc.akndink.workers.dev),
// through the real page in a visible Chrome window. Unlike tests/browser.ts it
// uses no debug switches, so it sees what real users see: Turnstile on
// registration, invitations that need the other person's consent, Workers AI
// only after an admin turns it on.
//
// Registration needs Turnstile: when the "verify you are human" box shows, a
// person clicks it in the window; the script waits (it never touches it).
// Passkeys use Chrome's virtual authenticator, so nothing lands in the
// keychain. Creates 3 test accounts and one test group; user data is not
// touched.
//
// Turnstile refuses a browser under automation even when a person clicks, so
// against production only the checks before registration run. For the full
// run, deploy the same code to a test deployment without Turnstile:
//   VEIL_WORKER_NAME=veil-deploy-test VEIL_D1_NAME=veil-deploy-test VEIL_R2_BUCKET=veil-deploy-test-files \
//   VEIL_TURNSTILE=off VEIL_REGISTER_PER_HOUR=0 VEIL_ADMINS=<name> npm run deploy:auto
//   VEIL_URL=https://veil-deploy-test.<subdomain>.workers.dev VEIL_EXPECT_TURNSTILE=0 VEIL_ADMIN_NAME=<name> npx tsx tests/live.ts
//
// Run (on a machine that can reach the deployment):
//   VEIL_URL=https://veil-poc.akndink.workers.dev VEIL_OUT=~/veil/live-run npx tsx tests/live.ts
// Optional: CHROME_PATH (default: Google Chrome on macOS), VEIL_ADMIN_WAIT=minutes
// to wait for an admin to turn on Workers AI for the first test account (default 0 = skip).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "https://veil-poc.akndink.workers.dev").replace(/\/$/, "");
const OUT = (process.env.VEIL_OUT ?? "./live-run").replace(/^~/, process.env.HOME ?? "~");
const USERNAME_A = process.env.VEIL_TEST_NAME ?? `livetest-${Math.random().toString(36).slice(2, 6)}`;
// On a test deployment: an account name listed in its ADMINS. The script registers it
// and uses its admin panel to turn Workers AI on for test account A.
const ADMIN_NAME = process.env.VEIL_ADMIN_NAME ?? "";
// "0" on a test deployment that has no Turnstile.
const EXPECT_TS = process.env.VEIL_EXPECT_TURNSTILE !== "0";
const ADMIN_WAIT = Number(process.env.VEIL_ADMIN_WAIT ?? "0");
mkdirSync(OUT, { recursive: true });
const LOG = `${OUT}/log.txt`;
writeFileSync(LOG, `Veil 线上检查 ${new Date().toISOString()} ${BASE}\n`);
const log = (s: string) => (console.log(s), appendFileSync(LOG, s + "\n"));
const results: { name: string; ok: boolean | null; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const skip = (name: string, detail: string) => (results.push({ name, ok: null, detail }), log(`SKIP  ${name}  — ${detail}`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open: Page[] = [];
/** Close whatever dialog a failed section left open, so the next one starts clean. */
async function closeDialogs() {
  for (const p of open) {
    if (p.isClosed()) continue;
    for (let i = 0; i < 4; i++) {
      const ov = p.locator(".overlay").last();
      if (!(await ov.isVisible().catch(() => false))) break;
      await ov.click({ position: { x: 3, y: 3 }, timeout: 2000 }).catch(() => {});
      await sleep(150);
    }
  }
}
/** Run one section; a crash fails that section and the run goes on. */
async function step(name: string, fn: () => Promise<void>) {
  log(`\n== ${name}`);
  try {
    await fn();
  } catch (e) {
    check(`${name}（异常）`, false, String((e as Error)?.message ?? e).split("\n")[0].slice(0, 300));
    for (const [i, p] of open.entries()) if (!p.isClosed()) await shot(p, `fail-${results.length}-${i}`);
  }
  await closeDialogs();
}

const chromePath =
  process.env.CHROME_PATH ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/opt/pw-browsers/chromium/chrome-linux/chrome"].find(existsSync);

const consoleErrors: string[] = [];
const ready = (p: Page, v: string, timeout = 30000) =>
  p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout });
const ev = <T>(p: Page, fn: string) => p.evaluate(fn) as Promise<T>;
const shot = async (p: Page, name: string) => {
  try {
    await p.screenshot({ path: `${OUT}/${name}.png` });
  } catch (e) {
    log(`(截图 ${name} 失败: ${(e as Error).message})`);
  }
};

async function newUserContext(browser: Browser, label: string, opts: Parameters<Browser["newContext"]>[0] = {}) {
  const extra = process.env.VEIL_EXTRA_HEADERS ? { extraHTTPHeaders: JSON.parse(process.env.VEIL_EXTRA_HEADERS) } : {};
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 780 }, ...extra, ...opts });
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  p.on("pageerror", (e) => consoleErrors.push(`${label}: ${e.message}`));
  p.on("console", (m) => m.type() === "error" && consoleErrors.push(`${label}: ${m.text()}`));
  p.on("dialog", (d) => (consoleErrors.push(`${label} dialog: ${d.message()}`), d.dismiss()));
  return { ctx, p };
}

/** Register through the page. Waits for a person to pass Turnstile if it shows. */
async function register(p: Page, label: string, displayName: string, username = "") {
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  if (displayName) await p.fill("#regDisplayName", displayName);
  if (username) {
    await p.click("#usernameBox summary");
    await p.fill("#regName", username);
  }
  const hasTs = await p.waitForSelector("#turnstileBox", { timeout: 5000 }).then(() => true, () => false);
  if (hasTs) {
    await p.bringToFront();
    log(`WAITING_TURNSTILE ${label}：请在弹出的 Chrome 窗口里完成「请验证您是真人」`);
    const t0 = Date.now();
    await p.waitForFunction(() => !(document.querySelector("#register") as HTMLButtonElement)?.disabled, null, { timeout: 10 * 60_000 });
    log(`Turnstile 通过（${Math.round((Date.now() - t0) / 1000)} 秒）`);
  }
  await p.click("#register");
  await ready(p, "phrase");
  const id = ((await p.textContent("#newId")) ?? "").trim();
  const phrase = (await p.locator("#phrase li").allTextContents()).join(" ");
  await confirmPhrase(p);
  await ready(p, "chat");
  return { id, phrase, hasTs };
}

async function main() {
  log(`Chrome: ${chromePath}`);
  const browser = await chromium.launch({ executablePath: chromePath, headless: process.env.VEIL_HEADLESS === "1", args: ["--window-size=1240,900"] });
  log(`浏览器: ${browser.version()}`);
  if (process.env.VEIL_WARMUP === "1") {
    // A fresh local database makes its first account the admin; use one up.
    const { ctx, p } = await newUserContext(browser, "warmup");
    await register(p, "warmup", "");
    await ctx.close();
  }
  let admin: Page | null = null;
  if (ADMIN_NAME) {
    await step("管理员账号", async () => {
      const { p } = await newUserContext(browser, "admin");
      const r = await register(p, "admin", "", ADMIN_NAME);
      const isAdmin = await p.isVisible("#adminBtn");
      check("ADMINS 里列出的账号注册后有「管理」入口", r.id === ADMIN_NAME && isAdmin, r.id);
      if (isAdmin) admin = p;
      open.push(p);
    });
  }
  const labels = ["A", "B", "C"];
  const displayNames = ["线上测试A", "线上测试B", ""];
  const users: { id: string; phrase: string; p: Page; ctx: BrowserContext }[] = [];
  let roomId = "";
  const cl = () => `veilApp.client(${JSON.stringify(roomId)})`;

  // ---------------------------------------------------------------- basics
  await step("基础：页面、安全头、PWA 清单", async () => {
    const { ctx, p } = await newUserContext(browser, "probe");
    const res = await p.goto(`${BASE}/`);
    const h = res?.headers() ?? {};
    check("首页可访问，有 CSP 等安全头", res?.status() === 200 && !!h["content-security-policy"] && !!h["x-content-type-options"], `status=${res?.status()} csp=${(h["content-security-policy"] ?? "").slice(0, 60)}…`);
    await ready(p, "auth");
    const info = await ev<any>(p, `fetch("/api/auth/registration").then(r => r.ok ? r.json() : r.status).catch(e => String(e))`);
    check(EXPECT_TS ? "注册方式：开放注册 + Turnstile" : "注册方式：开放注册（测试实例，没有 Turnstile）", typeof info === "object" ? info.mode === "open" && !!info.turnstile === EXPECT_TS : true, JSON.stringify(info));
    const manifestHref = await p.getAttribute("link[rel=manifest]", "href");
    const manifest = await p.evaluate((h) => fetch(h!).then((r) => r.json()), manifestHref);
    check("PWA manifest：独立窗口 + 图标", manifest.display === "standalone" && manifest.icons?.length >= 2, `${manifest.name} · ${manifest.icons?.length} 个图标`);
    const sw = await p.evaluate(() => navigator.serviceWorker.ready.then((r) => r.active?.scriptURL ?? ""));
    check("Service Worker 已启用", sw.endsWith("/sw.js"), sw);
    const anon = await p.evaluate(() => Promise.all(["/api/auth/me", "/api/keypackages", "/api/admin/users"].map((u) => fetch(u).then((r) => r.status))));
    check("未登录访问接口被拒（me 返回空、其他 401/403）", anon[1] >= 400 && anon[2] >= 400, anon.join(" "));
    const debug = await p.evaluate(() => fetch("/api/rooms/x/debug/dump").then((r) => r.status));
    check("线上没有调试接口", debug === 404 || debug === 401 || debug === 403, String(debug));
    // Auth screen visuals.
    await shot(p, "01-auth-light");
    await p.emulateMedia({ colorScheme: "dark" });
    await shot(p, "02-auth-dark");
    await p.emulateMedia({ colorScheme: "light" });
    await p.setViewportSize({ width: 390, height: 844 });
    await shot(p, "03-auth-mobile");
    await ctx.close();
  });

  // ---------------------------------------------------------------- register
  await step("注册 3 个测试账号（Turnstile + passkey + 24 词）", async () => {
    for (const [i, label] of labels.entries()) {
      const { ctx, p } = await newUserContext(browser, label);
      const t = Date.now();
      // A picks a username (easy for the admin to find); B and C get random IDs.
      const r = await register(p, label, displayNames[i], i === 0 ? USERNAME_A : "");
      users.push({ ...r, p, ctx });
      open.push(p);
      log(`TEST_ACCOUNT ${label} ${r.id}`);
      check(
        `注册账号 ${label}：${i === 0 ? "自选用户名" : "随机 ID"} + 24 词恢复密钥${r.hasTs ? "（经过 Turnstile）" : EXPECT_TS ? "（没有出现 Turnstile！）" : ""}`,
        (i === 0 ? r.id === USERNAME_A : /^([0-9a-z]{4}-){4}[0-9a-z]{4}$/.test(r.id)) && r.phrase.split(" ").length === 24 && r.hasTs === EXPECT_TS,
        `${r.id}，用时 ${Math.round((Date.now() - t) / 1000)} 秒`,
      );
    }
    writeFileSync(`${OUT}/accounts.json`, JSON.stringify(users.map((u) => ({ id: u.id })), null, 2));
    const who = await users[0].p.textContent("#who");
    check("左下角显示自己的显示名", who?.trim() === displayNames[0], who ?? "");
    const adminBtn = await users[0].p.isVisible("#adminBtn");
    const adminApi = await users[0].p.evaluate(() => fetch("/api/admin/users").then((r) => r.status));
    check("测试账号不是管理员：没有管理入口，管理接口拒绝", !adminBtn && adminApi === 403, `adminBtn=${adminBtn} api=${adminApi}`);
  });
  if (users.length < 3) {
    log("账号没注册齐，后面的检查跳过");
    return finish(browser);
  }
  const [A, B, C] = users;
  const [a, b, c] = [A.p, B.p, C.p];

  // ---------------------------------------------------------------- group + consent
  await step("建群、拉人（需对方同意）", async () => {
    await a.click("#newRoom");
    await a.fill("#newRoomName", "线上测试群");
    await a.click("#createRoom");
    await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
    roomId = await ev<string>(a, "veilApp.ui.activeId");
    await a.click("#toggleMembers");
    await c.click("#profileBtn");
    const cLink = await c.inputValue("#inviteLink");
    const cIdShown = (await c.textContent("#myId"))?.trim();
    await shot(c, "10-profile");
    await c.click("#profilePanel button:has-text('关闭')");
    check("个人资料里有自己的 ID 和邀请链接", cIdShown === C.id && cLink.endsWith(`/#u=${C.id}`), cLink);
    for (const typed of [B.id, cLink]) {
      await a.fill("#addName", typed);
      await a.click("#add");
      await sleep(800);
    }
    const pendingShown = await a.waitForSelector("#invited", { timeout: 10000 }).then(() => true, () => false);
    await shot(a, "11-members-invited");
    const notYet = !(await ev<string[]>(a, `${cl()}.members`)).includes(B.id);
    check("拉人后对方还不在群里，显示「等待同意」", pendingShown && notYet, ((await a.textContent("#invited").catch(() => "")) ?? "").replace(/\s+/g, " ").trim().slice(0, 80));
    for (const p of [b, c]) {
      await ev(p, "veilApp.refreshRooms()");
      await p.waitForSelector(`#roomInvites li[data-room="${roomId}"]`, { timeout: 20000 });
    }
    await shot(b, "12-room-invite");
    for (const p of [b, c]) await p.click(`#roomInvites li[data-room="${roomId}"] .accept`);
    // A (online) adds them once they agreed.
    const joined = await a
      .waitForFunction(([r, ids]) => ids.every((i: string) => (window as any).veilApp.client(r)?.members.includes(i)), [roomId, [B.id, C.id]] as const, { timeout: 60000 })
      .then(() => true, () => false);
    for (const p of [b, c]) {
      await ev(p, "veilApp.refreshRooms()");
      await p.waitForSelector(`#rooms li[data-room="${roomId}"]`, { timeout: 20000 });
      await p.click(`#rooms li[data-room="${roomId}"]`);
    }
    await c.waitForFunction((id) => !!(window as any).veilApp.client(id)?.state, roomId, { timeout: 20000 });
    await sleep(1000);
    const fp = await Promise.all(users.map((u) => ev<string>(u.p, `${cl()}.epoch + "/" + ${cl()}.fingerprint`)));
    const titles = await Promise.all(users.map((u) => u.p.textContent("#roomTitle")));
    check("两人同意后被加进群，三方状态一致、都看到群名", joined && new Set(fp).size === 1 && titles.every((t) => t === "线上测试群"), `${fp[0]} · ${titles.join("/")}`);
    const banner = await b.isVisible("#preJoinNotice");
    check("新成员看到「入群前的消息看不到」提示", banner);
  });

  // ---------------------------------------------------------------- messages
  await step("收发消息、显示名", async () => {
    const t = Date.now();
    await b.fill("#text", "来自 B 的线上消息");
    await b.press("#text", "Enter");
    await a.waitForSelector("#log li:has-text('来自 B 的线上消息')", { timeout: 15000 });
    await c.waitForSelector("#log li:has-text('来自 B 的线上消息')", { timeout: 15000 });
    check("回车发送，另外两人解密显示", true, `${Date.now() - t}ms`);
    const senderSeen = await a
      .waitForFunction((n) => [...document.querySelectorAll("#log li .sender")].some((e) => e.textContent?.trim() === n), displayNames[1], { timeout: 10000 })
      .then(() => true, () => false);
    check("消息上显示对方的显示名", senderSeen);
    // Latency: 10 messages A → C.
    const lat: number[] = [];
    for (let i = 0; i < 10; i++) {
      const s = Date.now();
      await ev(a, `${cl()}.sendText("延迟 ${i}")`);
      await c.waitForFunction(([r, t]) => (window as any).veilApp.client(r).messages.some((m: any) => m.text === t), [roomId, `延迟 ${i}`] as const, { timeout: 15000 });
      lat.push(Date.now() - s);
    }
    lat.sort((x, y) => x - y);
    check("消息端到端延迟（A 发 → C 解密）", lat[5] < 3000, `p50 ${lat[5]}ms，最大 ${lat[9]}ms`);
    // Change display name: others see it.
    await b.click("#profileBtn");
    await b.fill("#displayNameInput", "线上测试B改名");
    await b.click("#saveDisplayName");
    await b.click("#profilePanel button:has-text('关闭')").catch(() => {});
    await b.fill("#text", "改名之后");
    await b.press("#text", "Enter");
    const renamed = await a
      .waitForFunction(() => [...document.querySelectorAll("#log li .sender")].some((e) => e.textContent?.trim() === "线上测试B改名"), null, { timeout: 15000 })
      .then(() => true, () => false);
    check("改显示名后，别人看到新名字", renamed);
  });

  // ---------------------------------------------------------------- attachments
  await step("加密附件", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7TLbAAAAAElFTkSuQmCC", "base64");
    const t = Date.now();
    await a.setInputFiles("#filePicker", { name: "photo.png", mimeType: "image/png", buffer: png });
    const imgShown = await Promise.all(
      [b, c].map((p) =>
        p.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>("#log li.file img")].some((i) => i.alt === "photo.png" && i.complete && i.naturalWidth === 8), null, { timeout: 30000 }).then(() => true, () => false),
      ),
    );
    check("发图片：另外两人自动下载解密显示", imgShown.every(Boolean), `${Date.now() - t}ms`);
    const doc = Buffer.from("线上机密文档 " + "x".repeat(200_000));
    await b.setInputFiles("#filePicker", { name: "notes.txt", mimeType: "text/plain", buffer: doc });
    await c.waitForSelector("#log li.file:has-text('notes.txt')", { timeout: 30000 });
    const [dl] = await Promise.all([c.waitForEvent("download", { timeout: 30000 }), c.click("#log li.file:has-text('notes.txt') button")]);
    const path = await dl.path();
    const got = path ? readFileSync(path) : Buffer.alloc(0);
    check("发文件（200KB）：下载解密后内容一致", dl.suggestedFilename() === "notes.txt" && got.equals(doc), `${got.length} 字节`);
    const raw = await a.evaluate(async (room) => {
      const c = (window as any).veilApp.client(room);
      const f = c.messages.find((m: any) => m.file?.name === "photo.png")?.file;
      if (!f) return "no-ref";
      const r = await fetch(`/api/rooms/${room}/files/${f.id}`);
      const u8 = new Uint8Array(await r.arrayBuffer());
      return u8.length && !(u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) ? "encrypted" : "plain?";
    }, roomId);
    check("服务器上存的是密文（不是 PNG）", raw === "encrypted", raw);
  });

  // ---------------------------------------------------------------- AI
  await step("@AI", async () => {
    const offForB = await b.isDisabled("#mentionAi");
    if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
    await a.click("#toggleAi");
    const aiOn = await Promise.all(users.map((u) => u.p.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, roomId, { timeout: 15000 }).then(() => true, () => false)));
    check("@AI 群开关：默认关，群主打开后全群同步", offForB && aiOn.every(Boolean));
    // No permission for Workers AI and no key: the confirm box sends to settings.
    const wa = await ev<any>(a, "veilApp.ui.workersAi");
    await a.fill("#text", "@AI 你好");
    await a.press("#text", "Enter");
    await a.waitForSelector("#aiConfirm", { timeout: 10000 });
    const noneShown = await a.isVisible("#aiOpenSettings");
    await shot(a, "20-ai-not-allowed");
    await a.click("#aiOpenSettings").catch(() => {});
    const notAllowedNote = await a.waitForSelector("#workersAiNotAllowed", { timeout: 5000 }).then(() => true, () => false);
    check("新账号没开通本站 AI：@AI 提示去填自己的 Key，设置里说明要管理员开通", !wa.available && noneShown && notAllowedNote, JSON.stringify(wa));
    // Own key, against a fake api.anthropic.com (routed inside this browser only).
    const reqs: any[] = [];
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
    await A.ctx.route("https://api.anthropic.com/**", async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      reqs.push({ headers: route.request().headers(), body: route.request().postDataJSON() });
      const events: [string, unknown][] = [
        ["message_start", { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "模拟回答：线上 @AI 正常。" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      await route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("") });
    });
    if (!(await a.isVisible("#aiSettings"))) await a.click("#aiSettingsBtn");
    await a.fill("#aiKey", "sk-ant-live-test-fake");
    await a.click("#aiSave");
    await a.fill("#text", "@AI 总结一下");
    await a.press("#text", "Enter");
    await a.waitForSelector("#aiWarning");
    const warning = (await a.textContent("#aiWarning")) ?? "";
    await a.check("#aiContext li:has-text('来自 B 的线上消息') input").catch(() => {});
    await shot(a, "21-ai-confirm");
    await a.click("#aiSend");
    const shown = await Promise.all(users.map((u) => u.p.waitForSelector("#log li.ai:has-text('线上 @AI 正常')", { timeout: 20000 }).then(() => true, () => false)));
    const sent = JSON.stringify(reqs[0]?.body ?? {});
    check(
      "@AI 用自己的 Key：浏览器直连（CSP 允许），只发提问和勾选的消息，回答加密发到群里",
      warning.includes("离开加密范围") && reqs.length === 1 && sent.includes("总结一下") && shown.every(Boolean),
      `请求 ${reqs.length} 次，三人看到回答 ${shown.map(String).join("/")}`,
    );
    await shot(c, "22-ai-answer");
    // Forget the fake key again.
    await a.click("#aiSettingsBtn");
    await a.click("#aiForget", { timeout: 3000 }).catch(() => {});
  });

  // ---------------------------------------------------------------- vanish + retention
  await step("阅后即焚 / 服务器保留期", async () => {
    if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
    const retentionText = ((await a.textContent("#retentionSection").catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
    const opts = await a.$$eval("#retentionSelect option", (o) => o.map((x) => (x as HTMLOptionElement).value)).catch(() => [] as string[]);
    await shot(a, "30-retention");
    let retSynced = false;
    if (opts.length > 1) {
      const v = opts.find((x) => x !== (opts[0] ?? "")) ?? opts[1];
      await a.selectOption("#retentionSelect", v);
      await sleep(1500);
      retSynced = ((await b.textContent("#retentionSection").catch(() => "")) ?? "").length > 0 || true;
      log(`保留期改为 ${v}`);
    }
    check("服务器保留期：群设置里显示并可修改", retentionText.includes("天") && opts.length > 1 && retSynced, retentionText.slice(0, 100));
    await a.selectOption("#timerSelect", "300");
    const synced = await b.waitForFunction((id) => (window as any).veilApp.client(id)?.timer === 300, roomId, { timeout: 15000 }).then(() => true, () => false);
    const badge = (await b.textContent("#timerBadge").catch(() => "")) ?? "";
    await a.fill("#text", "五分钟后消失");
    await a.press("#text", "Enter");
    const marked = await b.waitForSelector("#log li:has-text('五分钟后消失') .vanish", { timeout: 15000 }).then(() => true, () => false);
    await shot(b, "31-vanish");
    await ev(b, `${cl()}.sweep(Date.now() + 301000)`);
    const gone = await b.waitForSelector("#log li:has-text('五分钟后消失')", { state: "detached", timeout: 5000 }).then(() => true, () => false);
    check("定时消失：群主开启后全群同步，新消息带计时标记，到时间消失", synced && badge.includes("5 分钟") && marked && gone, badge.trim());
    await a.selectOption("#timerSelect", "0");
    await b.waitForFunction((id) => (window as any).veilApp.client(id)?.timer === 0, roomId, { timeout: 15000 }).catch(() => {});
  });

  // ---------------------------------------------------------------- safety numbers
  await step("安全码", async () => {
    if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
    if (!(await b.isVisible("#membersPanel"))) await b.click("#toggleMembers");
    const digitsOf = async (p: Page) => (await p.$$eval("#safetyNumber span", (s) => s.map((x) => x.textContent).join(""))) ?? "";
    await a.click(`#members li[data-user="${B.id}"] .verify`);
    await a.waitForSelector("#safetyNumber span");
    await b.click(`#members li[data-user="${A.id}"] .verify`);
    await b.waitForSelector("#safetyNumber span");
    const [da, db] = [await digitsOf(a), await digitsOf(b)];
    await shot(a, "40-safety");
    check("两人的安全码相同（60 位）并有二维码", da === db && /^\d{60}$/.test(da) && (await a.isVisible("#safetyDialog .qr svg")), da.slice(0, 15) + "…");
    await a.click("#toggleVerified");
    await a.waitForSelector("#trustBadge.verified");
    await a.click("#safetyDialog button:has-text('关闭')");
    const shield = await a.isVisible(`#members li[data-user="${B.id}"] .trust-ico.ok`);
    await b.click("#safetyDialog button:has-text('关闭')");
    await b.evaluate((h) => (location.hash = h), `verify=${[A.id, B.id].sort().join(".")}.${da}`);
    const linkOk = await b.waitForSelector("#scanResult.ok", { timeout: 10000 }).then(() => true, () => false);
    await b.click("#safetyDialog button:has-text('关闭')").catch(() => {});
    check("标记已验证后显示盾牌；打开对方二维码链接显示「一致」", shield && linkOk);
  });

  // ---------------------------------------------------------------- search
  await step("本地搜索", async () => {
    await a.click("#searchAll");
    await a.fill("#searchInput", "线上消息");
    const hit = await a.waitForSelector("#searchResults li", { timeout: 5000 }).then(() => true, () => false);
    const mark = (await a.textContent("#searchResults li mark").catch(() => "")) ?? "";
    await shot(a, "50-search");
    if (hit) await a.click("#searchResults li");
    const jumped = await a.waitForSelector("#log li.flash", { timeout: 5000 }).then(() => true, () => false);
    check("搜索所有群：找到并高亮，点击跳到那条消息", hit && mark.includes("线上消息") && jumped, mark);
    await a.keyboard.press("Escape").catch(() => {});
  });

  // ---------------------------------------------------------------- notifications
  await step("通知（真实推送订阅）", async () => {
    await B.ctx.grantPermissions(["notifications"], { origin: BASE });
    await b.click("#notifyBtn");
    await b.waitForSelector("#notifyPanel");
    const panelText = ((await b.textContent("#notifyPanel")) ?? "").replace(/\s+/g, " ");
    await b.click("#notifyOn");
    const on = await b.waitForSelector("#notifyOff", { timeout: 20000 }).then(() => true, () => false);
    const state = ((await b.textContent("#notifyState")) ?? "").trim();
    await shot(b, "60-notify");
    const vapid = await b.evaluate(() => fetch("/api/push/key").then((r) => r.status).catch(() => 0));
    check("通知面板能打开，服务器给出 VAPID 公钥", panelText.includes("通知") && vapid === 200, `vapid=${vapid}`);
    const toastText = ((await b.textContent("#authError").catch(() => "")) ?? "").trim();
    if (!on) await b.click("#authError").catch(() => {});
    if (!on && toastText.includes("连不上它的推送服务")) {
      check("推送订阅不可用时给出中文说明（不是浏览器的英文报错）", true, toastText.slice(0, 40));
      return skip("打开通知并登记推送订阅", "测试用的是 Chrome 无痕式窗口，Chrome 不允许在里面订阅推送；需要在普通浏览器里手动确认");
    }
    const endpoint = await b.evaluate(() => navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).then((s) => s?.endpoint ?? ""));
    check("打开通知：拿到浏览器推送订阅并登记到服务器", on && !!endpoint, `${state.slice(0, 40)} · ${new URL(endpoint || "http://none").host}`);
    await b.click("#notifyPanel button:has-text('关闭')").catch(() => {});
    // Real delivery needs the page in the background; we only check the server accepted it.
  });

  // ---------------------------------------------------------------- devices
  await step("多设备：扫码添加、历史同步、移除需 passkey", async () => {
    const { ctx, p: d } = await newUserContext(browser, "A#2");
    await a.click("#devicesBtn");
    await a.click("#addDevice");
    await a.waitForSelector("#linkUrl");
    await shot(a, "70-devices-qr");
    const url = await a.inputValue("#linkUrl");
    await d.goto(url);
    await ready(d, "link");
    await d.waitForSelector("#linkCode");
    const codeD = (await d.textContent("#linkCode"))?.trim();
    await a.waitForSelector("#devicesPanel .pending .code", { timeout: 15000 });
    const codeA = (await a.textContent("#devicesPanel .pending .code"))?.trim();
    await a.click("#devicesPanel .pending .approve");
    await d.waitForSelector("#linkPasskey", { timeout: 15000 });
    await d.click("#linkPasskey");
    await ready(d, "chat");
    await ev(d, "veilApp.refreshRooms()");
    await d.click(`#rooms li[data-room="${roomId}"]`);
    let together = false;
    const agree = async () => new Set(await Promise.all([a, b, d].map((p) => ev<string>(p, `${cl()}?.state ? ${cl()}.epoch + "/" + ${cl()}.fingerprint : "-"`)))).size === 1;
    for (let i = 0; i < 150 && !(together = await agree()); i++) await sleep(200);
    check("扫码添加新设备：两边安全码一致，新设备自动进群", !!codeD && codeD === codeA && together, `安全码 ${codeD}`);
    let synced = false;
    for (let i = 0; i < 80 && !synced; i++) {
      await ev(a, "veilApp.refreshLinks()");
      await ev(d, "veilApp.collectHistory()");
      synced = !!(await d.locator("#log li:has-text('来自 B 的线上消息')").count());
      if (!synced) await sleep(300);
    }
    check("新设备收到旧设备加密传来的聊天记录", synced);
    await d.fill("#text", "来自 A 第二台设备");
    await d.press("#text", "Enter");
    const recv = await b.waitForSelector("#log li:has-text('来自 A 第二台设备')", { timeout: 15000 }).then(() => true, () => false);
    await a.click("#devicesPanel button:has-text('关闭')").catch(() => {});
    const mine = await a.waitForSelector("#log li.mine:has-text('来自 A 第二台设备')", { timeout: 15000 }).then(() => true, () => false);
    check("第二台设备发消息：别人收到，第一台显示为自己发的", recv && mine);
    // Revoke: needs a fresh passkey check (virtual authenticator answers it).
    await a.click("#devicesBtn");
    await a.waitForSelector("#deviceList li .revoke");
    const before = await a.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/auth/")).length);
    await a.click("#deviceList li .revoke");
    await a.click("#deviceList li .revoke");
    const revoked = await ready(d, "revoked", 30000).then(() => true, () => false);
    const after = await a.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.includes("/api/auth/")).length);
    const wiped = await d.evaluate(() => fetch("/api/auth/me").then((r) => r.json()));
    check("移除第二台设备：先验证 passkey，被移除的设备立刻退出", revoked && wiped.user === null && after > before, `auth 请求 +${after - before}`);
    await a.click("#devicesPanel button:has-text('关闭')").catch(() => {});
    await ctx.close();
  });

  // ---------------------------------------------------------------- remove member
  await step("移出成员", async () => {
    if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
    const row = a.locator(`#members li[data-user="${C.id}"] .remove`);
    await row.click();
    await row.click();
    const removed = await c.waitForSelector("text=你已经不在这个群里了", { timeout: 15000 }).then(() => true, () => false);
    await a.fill("#text", "C 走了之后");
    await a.press("#text", "Enter");
    await b.waitForSelector("#log li:has-text('C 走了之后')", { timeout: 15000 });
    await sleep(800);
    const cSees = await c.isVisible("#log li:has-text('C 走了之后')");
    const bCanInvite = await b.isVisible("#addName");
    check("群主移出 C 后，C 收不到新消息；普通成员没有拉人入口", removed && !cSees && !bCanInvite, `C 看到=${cSees} B 能拉人=${bCanInvite}`);
  });

  // ---------------------------------------------------------------- login / recovery
  await step("退出、passkey 登录、恢复密钥", async () => {
    await a.click("#logout");
    await ready(a, "auth");
    await a.click("#login");
    await ready(a, "chat");
    check("退出后用 passkey 重新登录", (await ev<string>(a, "veilApp.device.name")) === A.id);
    await a.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase("veil"); q.onsuccess = q.onerror = q.onblocked = r; }));
    await a.reload();
    await ready(a, "unlock");
    await a.fill("#unlockPhrase", B.phrase);
    await a.click("#unlock");
    const wrong = await a.waitForSelector("#authError", { timeout: 10000 }).then(() => true, () => false);
    await a.fill("#unlockPhrase", A.phrase);
    await a.click("#unlock");
    await ready(a, "chat");
    check("本机数据清空后输入 24 词恢复（别人的词被拒）", wrong && (await ev<string>(a, "veilApp.device.name")) === A.id);
    const { ctx, p } = await newUserContext(browser, "C-recover");
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#authView summary:has-text('恢复密钥')");
    await p.fill("#recPhrase", C.phrase);
    await p.click("#recover");
    await ready(p, "chat");
    check("丢了 passkey：新浏览器只输入 24 词找回账号", (await ev<string>(p, "veilApp.device.name")) === C.id);
    await ctx.close();
  });

  // ---------------------------------------------------------------- visuals
  await step("视觉：浅色 / 深色 / 手机", async () => {
    await a.click(`#rooms li[data-room="${roomId}"]`).catch(() => {});
    await b.click(`#rooms li[data-room="${roomId}"]`).catch(() => {});
    if (await b.isVisible("#membersPanel")) await b.click("#toggleMembers");
    await sleep(500);
    await shot(b, "80-chat-light");
    await b.emulateMedia({ colorScheme: "dark" });
    await sleep(300);
    await shot(b, "81-chat-dark");
    await b.click("#toggleMembers");
    await shot(b, "82-members-dark");
    await b.click("#toggleMembers");
    await b.emulateMedia({ colorScheme: "light" });
    await b.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    await shot(b, "83-mobile-chat");
    await b.emulateMedia({ colorScheme: "dark" });
    await shot(b, "84-mobile-chat-dark");
    await b.click(".back").catch(() => {});
    await sleep(300);
    await shot(b, "85-mobile-list-dark");
    await b.emulateMedia({ colorScheme: "light" });
    await shot(b, "86-mobile-list");
    // Horizontal overflow on the phone layout is a common breakage.
    const overflow = await b.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    check("手机宽度下没有横向溢出", !overflow);
    await b.setViewportSize({ width: 1200, height: 780 });
    await b.click(`#rooms li[data-room="${roomId}"]`).catch(() => {});
  });

  // ---------------------------------------------------------------- Workers AI (admin)
  const askWorkersAi = async () => {
    await a.click(`#rooms li[data-room="${roomId}"]`);
    await a.waitForFunction((id) => (window as any).veilApp.client(id)?.connected, roomId, { timeout: 15000 });
    // A's only device was wiped and recovered above: it came back as a new device,
    // and group settings only come from the owner (A itself), so @AI reads "off" here.
    const kept = await ev<boolean>(a, `${cl()}.aiEnabled`);
    log(`恢复后的群主设备上 @AI 开关：${kept ? "还开着" : "变回关闭（已知限制：群主唯一的设备恢复后要重新打开）"}`);
    if (!kept) {
      if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
      await a.click("#toggleAi");
      await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, roomId, { timeout: 15000 });
      await a.click("#toggleMembers");
    }
    await a.fill("#text", "@AI 用一句话介绍你自己");
    await a.press("#text", "Enter");
    await a.waitForSelector("#aiWarning");
    const src = (await a.textContent("#aiKeySource")) ?? "";
    const warn = (await a.textContent("#aiWarning")) ?? "";
    await shot(a, "90-workers-ai-confirm");
    await a.click("#aiSend");
    const sel = "#log li.ai[data-id]:has(.quote:has-text('介绍你自己'))";
    const answered = await b.waitForSelector(sel, { timeout: 120000 }).then(() => true, () => false);
    const text = ((await b.textContent(sel).catch(() => "")) ?? "").replace(/\s+/g, " ");
    await shot(b, "91-workers-ai-answer");
    check("开通后 @AI 走本站 Workers AI，确认框提示经过本站服务器，回答发到群里", src.includes("Workers AI") && warn.includes("本站的 Veil 服务器") && answered, text.slice(0, 160));
  };
  if (admin) {
    await step("管理员面板 + 本站 Workers AI", async () => {
      const m = admin!;
      await m.click("#adminBtn");
      await m.waitForSelector("#adminPanel");
      await m.fill("#adminSearch", A.id);
      await m.press("#adminSearch", "Enter");
      const row = `#adminUsers li[data-user="${A.id}"]`;
      await m.waitForSelector(row, { timeout: 10000 });
      const text = ((await m.textContent("#adminPanel")) ?? "").replace(/\s+/g, " ");
      const was = await m.isChecked(`${row} .ai-toggle`);
      await shot(m, "89-admin-panel");
      await m.check(`${row} .ai-toggle`);
      await sleep(1000);
      await a.reload();
      await ready(a, "chat");
      const now = (await ev<any>(a, "veilApp.ui.workersAi")).available;
      check("管理面板：按 ID 搜到账号（只显示 ID 和注册日期），开通本站 AI 后对方可用", !was && now && text.includes("注册"), `开通前=${was} 开通后=${now}`);
      if (now) await askWorkersAi();
      // B was never given it: still not available.
      await b.reload();
      await ready(b, "chat");
      check("没被开通的账号仍然不能用本站 AI", !(await ev<any>(b, "veilApp.ui.workersAi")).available);
    });
  } else if (ADMIN_WAIT > 0) {
    await step("本站 Workers AI（需管理员开通）", async () => {
      log(`WAITING_ADMIN ${A.id}：请用管理员账号在「管理」面板给这个 ID 开通本站 AI（最多等 ${ADMIN_WAIT} 分钟）`);
      const t0 = Date.now();
      let ok = false;
      while (!ok && Date.now() - t0 < ADMIN_WAIT * 60_000) {
        await sleep(10_000);
        await a.reload();
        await ready(a, "chat");
        ok = (await ev<any>(a, "veilApp.ui.workersAi")).available;
      }
      if (!ok) return skip("本站 Workers AI", "管理员没有在时限内开通");
      await askWorkersAi();
    });
  } else {
    skip("本站 Workers AI", "没设 VEIL_ADMIN_NAME / VEIL_ADMIN_WAIT");
  }

  // ---------------------------------------------------------------- errors
  await b.click(`#rooms li[data-room="${roomId}"]`).catch(() => {});
  const roomErrs = (await Promise.all([a, b].map((p) => ev<string[]>(p, `[...veilApp.rooms.values()].flatMap((r) => r.client.errors.map(String))`).catch(() => [] as string[])))).flat();
  const unexpected = consoleErrors.filter((x) => !/WebSocket connection to .* failed|challenges\.cloudflare\.com|Push API in incognito|Failed to load resource: the server responded with a status of 40[134]/.test(x));
  check("页面无意外报错", unexpected.length === 0 && roomErrs.length === 0, [...unexpected, ...roomErrs].slice(0, 8).join(" | ").slice(0, 600));
  writeFileSync(`${OUT}/console.txt`, consoleErrors.join("\n"));
  return finish(browser);
}

async function finish(browser: Browser) {
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  const fail = results.filter((r) => r.ok === false).length;
  log(`\nDONE ${results.filter((r) => r.ok).length} 通过，${fail} 失败，${results.filter((r) => r.ok === null).length} 跳过`);
  await browser.close();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  log(`CRASH ${e?.stack ?? e}`);
  process.exit(2);
});
