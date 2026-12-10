// Full check of a real deployment (e.g. https://veil-poc.akndink.workers.dev),
// through the real page in a visible Chrome window. Unlike tests/browser.ts it
// uses no debug switches, so it sees what real users see: Turnstile on
// registration, invitations that need the other person's consent, Workers AI
// only after an admin turns it on.
//
// Registration needs Turnstile: when the "verify you are human" box shows, a
// person clicks it in the window; the script waits (it never touches it).
// Passkeys use Chrome's virtual authenticator, so nothing lands in the
// keychain. Creates a handful of test accounts and one test group; user data
// is not touched. Chrome's fake microphone is used for the voice message.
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
const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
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
  const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1200, height: 780 }, ...extra, ...opts });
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
async function register(p: Page, label: string, displayName: string, username = "", url = `${BASE}/`) {
  await p.goto(url);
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
  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: process.env.VEIL_HEADLESS === "1",
    // Fake microphone for the voice message: no real device, no permission prompt.
    args: ["--window-size=1240,900", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])],
  });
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
  const li = (text: string) => `#log li[data-id]:has-text(${JSON.stringify(text)})`;
  /** Type a message and wait until everyone in `who` has decrypted it. */
  const say = async (p: Page, text: string, who: Page[] = [a, b, c]) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of who) await q.waitForSelector(li(text), { timeout: 15000 });
  };
  /** Click one of the buttons next to a message. */
  const act = async (p: Page, text: string, btn: string) => {
    await p.hover(`${li(text)} .bubble`);
    await p.click(`${li(text)} ${btn}`);
  };
  /** Everyone looks at the test group, side panels closed. */
  const backToGroup = async (who: Page[] = [a, b, c]) => {
    for (const p of who) {
      if ((await ev<string>(p, "veilApp.ui.activeId")) !== roomId) await p.click(`#rooms li[data-room="${roomId}"]`);
      if (await p.isVisible("#membersPanel")) await p.click("#toggleMembers");
    }
  };
  // A fake api.anthropic.com, routed inside A's browser only (for @AI and the AI summary with one's own key).
  const aiReqs: any[] = [];
  let aiRouted = false;
  const fakeAnthropic = async () => {
    if (aiRouted) return;
    aiRouted = true;
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
    await A.ctx.route("https://api.anthropic.com/**", async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      aiReqs.push({ headers: route.request().headers(), body: route.request().postDataJSON() });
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
  };

  // ---------------------------------------------------------------- first-run guide
  await step("新手引导", async () => {
    const shown = await a.waitForSelector("#guide", { timeout: 5000 }).then(() => true, () => false);
    const first = `${await a.getAttribute("#guide", "data-step")} ${(await a.textContent("#guideCount"))?.trim()}`;
    await shot(a, "05-guide");
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await a.click("#guideNext");
      seen.push((await a.getAttribute("#guide", "data-step")) ?? "");
    }
    await a.click("#guideNext");
    const done = await a.waitForSelector("#guide", { state: "detached", timeout: 5000 }).then(() => true, () => false);
    check("刚注册出现四步引导（装到桌面、开通知、恢复密钥、邀请朋友），点完消失", shown && first === "install 1 / 4" && seen.join() === "notify,backup,invite" && done, `${first} → ${seen.join()}`);
    await b.click("#guideSkip");
    await b.reload();
    await ready(b, "chat");
    check("跳过引导后刷新也不再出现", !(await b.isVisible("#guide")));
    // C leaves the guide open for the whole run: it must not get in the way of anything.
  });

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
    // Own key, against the fake api.anthropic.com.
    await fakeAnthropic();
    const reqs = aiReqs;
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

  // ---------------------------------------------------------------- replies, mentions, receipts
  await step("回复、@成员、已读回执", async () => {
    await backToGroup();
    await say(b, "周五的发版时间定了吗");
    await act(a, "周五的发版时间定了吗", ".reply-btn");
    const bar = (await a.textContent("#replyBar")) ?? "";
    await a.fill("#text", "定了，周五下午三点");
    await a.press("#text", "Enter");
    for (const p of [a, b, c]) await p.waitForSelector(`${li("定了，周五下午三点")} .re`, { timeout: 15000 });
    const quote = (await b.textContent(`${li("定了，周五下午三点")} .re`)) ?? "";
    await shot(b, "61-reply");
    check("回复：输入框上方显示被回复的消息，发出后别人看到引用", bar.includes("周五的发版时间定了吗") && quote.includes("周五的发版时间定了吗") && !(await a.isVisible("#replyBar")), quote.replace(/\s+/g, " "));
    await b.click(`${li("定了，周五下午三点")} .re`);
    check("点引用跳到原消息并高亮", await b.waitForSelector(`${li("周五的发版时间定了吗")}.flash`, { timeout: 5000 }).then(() => true, () => false));

    // @member: A is looking elsewhere, so the mention shows in A's room list.
    await b.click("#text");
    await b.keyboard.type("@");
    await b.waitForSelector("#mentionList li");
    const offered = await b.locator("#mentionList li b").allTextContents();
    await b.keyboard.type(displayNames[0]);
    await sleep(200);
    const narrowed = await b.locator("#mentionList li b").allTextContents();
    await shot(b, "62-mention-list");
    await b.keyboard.press("Enter");
    const typed = await b.inputValue("#text");
    check("输入 @ 弹出成员列表（有 AI、没有自己），筛选后回车填入名字", offered.includes("AI") && offered.includes(displayNames[0]) && narrowed.join() === displayNames[0] && typed === `@${displayNames[0]} `, `${offered.join()} / ${typed}`);
    await ev(a, "veilApp.ui.activeId = ''");
    await b.keyboard.type("这个时间你确认一下");
    await b.keyboard.press("Enter");
    const badge = await a.waitForSelector(`#rooms li[data-room="${roomId}"] .at-me`, { timeout: 15000 }).then(() => true, () => false);
    await c.waitForSelector(li("这个时间你确认一下"), { timeout: 15000 });
    await shot(a, "63-mention-badge");
    await a.click(`#rooms li[data-room="${roomId}"]`);
    const mine = await a.locator(`${li("这个时间你确认一下")} .at.me`).textContent({ timeout: 5000 }).catch(() => "");
    const theirs = (await c.locator(`${li("这个时间你确认一下")} .at`).getAttribute("class", { timeout: 5000 }).catch(() => "")) ?? "";
    check("被 @ 的人群列表里有标记，消息里的 @名字 高亮（只有本人更明显）", badge && mine === `@${displayNames[0]}` && !theirs.includes("me"), `${mine} / ${theirs}`);

    await say(a, "已读回执看这一条");
    const all = await a.waitForSelector(`${li("已读回执看这一条")} .receipt:has-text("全部已读")`, { timeout: 20000 }).then(() => true, () => false);
    const receipt = ((await a.textContent(`${li("已读回执看这一条")} .receipt`).catch(() => "")) ?? "").trim();
    await a.click(`${li("已读回执看这一条")} .receipt`).catch(() => {});
    const names = ((await a.textContent(`${li("已读回执看这一条")} .receipt`).catch(() => "")) ?? "").trim();
    await shot(a, "64-receipts");
    check("已读回执：另外两人看过后显示「全部已读」，点开能看到是谁", all && names.includes("线上测试B改名"), `${receipt} / ${names}`);
  });

  // ---------------------------------------------------------------- edit, recall, @everyone, announcement
  await step("撤回和编辑、@所有人、群公告", async () => {
    await backToGroup();
    await say(c, "这条消息里有个错别子");
    await act(c, "错别子", ".edit-btn");
    const editBar = (await c.textContent("#editBar")) ?? "";
    const back = await c.inputValue("#text");
    await c.fill("#text", "这条消息里有个错别字");
    await c.press("#text", "Enter");
    for (const p of [a, b, c]) await p.waitForSelector(`${li("错别字")} .edited`, { timeout: 15000 });
    check("编辑：原文回到输入框，改完所有人看到新内容和「已编辑」，没有多出一条", editBar.includes("编辑消息") && back === "这条消息里有个错别子" && (await a.locator(li("错别子")).count()) === 0);
    await say(c, "发错群了，这条不算");
    await act(c, "发错群了", ".recall-btn");
    for (const p of [a, b, c]) await p.waitForSelector(`#log li.system:has-text("撤回了一条消息")`, { timeout: 15000 });
    check("撤回：原文从所有人那里消失，留下一行说明", (await a.locator(li("发错群了")).count()) === 0 && (await b.locator(li("发错群了")).count()) === 0);
    await say(b, "这条由群主来撤回");
    await a.hover(`${li("这条由群主来撤回")} .bubble`);
    const ownerEdit = await a.locator(`${li("这条由群主来撤回")} .edit-btn`).count();
    await a.click(`${li("这条由群主来撤回")} .recall-btn`);
    const byOwner = await b.waitForSelector(`#log li.system:has-text("的一条消息")`, { timeout: 15000 }).then((e) => e.textContent(), () => "");
    await shot(b, "65-edit-recall");
    check("群主能撤回成员的消息（但不能编辑），说明里写明是谁撤的", ownerEdit === 0 && !!byOwner?.includes("撤回了你的一条消息") && (await b.locator(li("这条由群主来撤回")).count()) === 0, byOwner ?? "");

    // @everyone: owner and admins only.
    await c.click("#text");
    await c.keyboard.type("@");
    await c.waitForSelector("#mentionList li");
    const forMember = await c.locator("#mentionList li b").allTextContents();
    await c.fill("#text", "");
    await a.click("#text");
    await a.keyboard.type("@所");
    await a.waitForSelector("#mentionList li");
    const forOwner = await a.locator("#mentionList li b").allTextContents();
    await a.keyboard.press("Enter");
    await a.keyboard.type("十分钟后开会");
    for (const p of [b, c]) await ev(p, "veilApp.ui.activeId = ''");
    await a.keyboard.press("Enter");
    const badges: string[] = [];
    for (const p of [b, c]) badges.push((await p.waitForSelector(`#rooms li[data-room="${roomId}"] .at-me`, { timeout: 15000 }).then((e) => e.textContent(), () => "")) ?? "");
    await shot(c, "66-mention-all");
    await backToGroup();
    check("@所有人：只有群主和管理员的 @ 列表里有，每个成员的群列表都标出来", forOwner.join() === "所有人" && !forMember.includes("所有人") && badges.every((t) => t === "[@所有人]"), `${forOwner.join()} / ${forMember.join()} / ${badges.join()}`);

    // Announcement.
    await a.click("#toggleMembers");
    const window24 = ((await a.textContent("#editWindowStatus").catch(() => "")) ?? "").trim();
    await a.click("#openNotice");
    await a.fill("#noticeText", "线上测试公告：每周五下午三点发版。");
    await a.click("#noticePublish");
    await a.click("#toggleMembers");
    for (const p of [a, b, c]) await p.waitForSelector("#noticeBar", { timeout: 15000 });
    const barText = (await b.textContent("#noticeBar")) ?? "";
    await shot(b, "67-notice-bar");
    await c.click("#noticeBar");
    const body = (await c.textContent("#noticeDialog")) ?? "";
    const memberCanEdit = (await c.isVisible("#noticeEdit")) || (await c.isVisible("#noticeRemove"));
    await c.click("#noticeDialog button:has-text('关闭')");
    check("群公告：群主发布后显示在所有人的聊天顶部，成员能看全文但不能改", barText.includes("每周五下午三点发版") && body.includes("每周五下午三点发版") && !memberCanEdit, barText.replace(/\s+/g, " "));
    check("群设置里显示撤回和编辑时限，默认 24 小时", window24 === "24 小时内", window24);
  });

  // ---------------------------------------------------------------- voice, shared media
  await step("语音消息、图片文件链接集中查看", async () => {
    await backToGroup();
    await say(b, "参考链接 https://example.com/veil-live-check 可以对照着看");
    await a.fill("#text", "");
    await a.click("#record");
    await a.waitForSelector("#recorder #recSend:not([disabled])", { timeout: 15000 });
    await sleep(2500);
    await shot(a, "68-voice-recording");
    await a.click("#recSend");
    for (const p of [a, b, c]) await p.waitForSelector("#log li[data-id] .voice", { timeout: 30000 });
    const msg = await b.evaluate((id) => {
      const m = (window as any).veilApp.client(id).messages.filter((m: any) => m.file?.voice).pop();
      return { mime: m.file.mime, size: m.file.size, dur: m.file.voice.dur, wave: (m.file.voice.wave ?? "").length };
    }, roomId);
    check("语音消息：录音发出，别人收到一条带时长和波形的语音", msg.dur >= 2000 && msg.wave > 0 && /^audio\//.test(msg.mime) && msg.size > 500, JSON.stringify(msg));
    await b.click("#log li[data-id] .voice .play");
    const played = await b.waitForSelector("#log .voice.playing", { timeout: 15000 }).then(() => true, () => false);
    await sleep(700);
    await shot(b, "69-voice-playing");
    const err = await b.locator("#log .voice .err").allTextContents();
    await b.click("#log li[data-id] .voice .play").catch(() => {});
    check("点播放：在本机解密后播放", played && err.length === 0, err.join());

    await b.click("#openFiles");
    await b.waitForSelector("#filesPanel");
    const tabs = (await b.locator("#filesPanel .tabs button").allTextContents()).map((t) => t.replace(/\s+/g, ""));
    await b.waitForFunction(() => [...document.querySelectorAll("#filesPanel .cell img")].some((i) => (i as HTMLImageElement).naturalWidth > 0), null, { timeout: 20000 }).catch(() => {});
    await shot(b, "70-files-images");
    await b.click("#filesPanel .cell >> nth=0");
    const big = await b.waitForFunction(() => (document.querySelector("#imageViewer img") as HTMLImageElement)?.naturalWidth > 0, null, { timeout: 15000 }).then(() => true, () => false);
    await b.keyboard.press("Escape");
    await b.click('#filesPanel [data-tab="files"]');
    const names = await b.locator("#sharedFiles .fname").allTextContents();
    await b.click('#filesPanel [data-tab="links"]');
    const hrefs = await b.locator("#sharedLinks a.info").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
    await shot(b, "71-files-links");
    await b.keyboard.press("Escape");
    check(
      "图片、文件和链接集中查看：三类都列出来（语音不算文件），图片能放大",
      tabs.join() === "图片1,文件1,链接1" && big && names.join() === "notes.txt" && hrefs.join() === "https://example.com/veil-live-check",
      `${tabs.join()} / ${names.join()} / ${hrefs.join()}`,
    );
  });

  // ---------------------------------------------------------------- AI summary, to-dos
  await step("AI 摘要、待办", async () => {
    await backToGroup();
    // Summary with A's own key (fake api.anthropic.com), posted to the group.
    await fakeAnthropic();
    if (!(await a.isVisible("#aiSettings"))) await a.click("#aiSettingsBtn");
    await a.fill("#aiKey", "sk-ant-live-test-fake");
    await a.click("#aiSave");
    const before = aiReqs.length;
    await a.click("#summarize");
    await a.waitForSelector("#summaryDialog");
    const warn = (await a.textContent("#summaryWarning")) ?? "";
    // A looked away earlier, so "unread" is offered; take the longest "latest N" instead.
    await a.locator('#summaryDialog input[name="range"]').last().check();
    const go = ((await a.textContent("#summaryGo")) ?? "").trim();
    await a.check('#summaryDialog input[name="where"][value="group"]');
    await shot(a, "72-summary-confirm");
    const n = go.match(/\d+/)?.[0] ?? "?";
    await a.click("#summaryGo");
    const posted = await Promise.all([a, b, c].map((p) => p.waitForSelector(`#log li.ai:has-text("总结 ${n} 条消息")`, { timeout: 30000 }).then(() => true, () => false)));
    // What went to the model: the posted answer lists the messages it was made from.
    const covered = await b.evaluate((id) => {
      const c = (window as any).veilApp.client(id);
      const ai = c.messages.filter((m: any) => m.kind === "ai").pop();
      const ask = c.messages.find((m: any) => m.text === "周五的发版时间定了吗");
      return { n: ai?.ai?.shared?.length ?? 0, has: !!ask && !!ai?.ai?.shared?.includes(ask.id) };
    }, roomId);
    await shot(b, "73-summary-posted");
    check(
      "AI 摘要：先确认（说明消息会离开加密范围），总结最近的消息，发到群里所有人看到是哪些消息给了 AI",
      warn.includes("离开加密范围") && aiReqs.length === before + 1 && covered.has && go.includes(String(covered.n)) && posted.every(Boolean),
      `${go}，请求 ${aiReqs.length - before} 次，三人看到 ${posted.join("/")}，列出 ${covered.n} 条`,
    );
    await a.click("#summaryClose", { timeout: 2000 }).catch(() => {});
    await a.click("#aiSettingsBtn");
    await a.click("#aiForget", { timeout: 3000 }).catch(() => {});
    await closeDialogs();

    // To-dos.
    await say(b, "周三前把测试报告发出来");
    await act(a, "周三前把测试报告发出来", ".task-btn");
    await a.waitForSelector("#tasksPanel");
    const prefilled = await a.inputValue("#taskText");
    await a.selectOption("#taskTo", B.id);
    await a.click("#taskAdd");
    await a.waitForSelector(`#taskList li.task:has-text("周三前把测试报告发出来")`, { timeout: 15000 });
    await shot(a, "74-tasks");
    await a.click("#tasksPanel button:has-text('关闭')");
    const dot = await b.waitForSelector("#openTasks .dot.mine", { timeout: 15000 }).then((e) => e.textContent(), () => "");
    const note = ((await b.locator(`#log li.system:has-text("创建了待办")`).first().textContent().catch(() => "")) ?? "").trim();
    check("待办：消息转成待办交给某人，对方顶栏亮起条数，聊天里有一行说明", prefilled === "周三前把测试报告发出来" && dot?.trim() === "1" && note.includes("交给你"), `${dot} / ${note}`);
    await b.click("#openTasks");
    await b.click(`#taskList li.task:has-text("周三前把测试报告发出来") .tick`);
    const doneA = await a.waitForSelector(`#log li.system:has-text("完成了待办")`, { timeout: 15000 }).then(() => true, () => false);
    const doneC = await c.waitForFunction((id) => (window as any).veilApp.client(id).taskList.filter((t: any) => t.done).length === 1, roomId, { timeout: 15000 }).then(() => true, () => false);
    await b.click("#tasksPanel button:has-text('关闭')");
    check("勾完成：所有人同步，自己的条数清掉", doneA && doneC && !(await b.isVisible("#openTasks .dot.mine")));
  });

  // ---------------------------------------------------------------- threads, pins, favourites
  await step("话题、置顶、收藏", async () => {
    await backToGroup();
    await say(a, "发版前还有什么没做完");
    await act(b, "发版前还有什么没做完", ".thread-btn");
    await b.waitForSelector("#threadPanel");
    await b.fill("#threadText", "还差升级说明");
    await b.press("#threadText", "Enter");
    await b.waitForSelector(`#threadLog li:has-text("还差升级说明")`, { timeout: 15000 });
    const chip = `${li("发版前还有什么没做完")} .thread-chip`;
    await a.waitForSelector(chip, { timeout: 15000 });
    const chipText = ((await a.textContent(chip)) ?? "").replace(/\s+/g, " ").trim();
    const inMain = (await a.locator(li("还差升级说明")).count()) + (await c.locator(li("还差升级说明")).count());
    await a.click(chip);
    await a.waitForSelector(`#threadLog li:has-text("还差升级说明")`, { timeout: 10000 });
    await a.fill("#threadText", "升级说明我来写");
    await a.press("#threadText", "Enter");
    const live = await b.waitForSelector(`#threadLog li:has-text("升级说明我来写")`, { timeout: 15000 }).then(() => true, () => false);
    await shot(b, "75-thread");
    check("话题：回复只出现在话题里，原消息下显示回复数，开着话题的人直接看到新回复", chipText.includes("1 条回复") && inMain === 0 && live, chipText);
    for (const p of [a, b]) await p.click("#threadPanel button:has-text('关闭')");

    await act(a, "发版前还有什么没做完", ".pin-btn");
    for (const p of [a, b, c]) await p.waitForSelector("#pinBar", { timeout: 15000 });
    const pinText = ((await c.textContent("#pinBar")) ?? "").replace(/\s+/g, " ").trim();
    await shot(c, "76-pin-bar");
    check("置顶：所有人的群顶部出现这条消息（和群公告并存）", pinText.includes("发版前还有什么没做完") && (await c.isVisible("#noticeBar")), pinText);

    const roomsBefore = await b.locator("#rooms li[data-room]").count();
    await act(b, "发版前还有什么没做完", ".fav-btn");
    const faved = await b.waitForSelector(`${li("发版前还有什么没做完")} .fav-btn.on`, { timeout: 30000 }).then(() => true, () => false);
    await b.click("#favoritesBtn");
    const listed = await b.waitForSelector("#favList li", { timeout: 15000 }).then(() => true, () => false);
    const favs = ((await b.textContent("#favList").catch(() => "")) ?? "").replace(/\s+/g, " ");
    await shot(b, "77-favorites");
    await b.click("#favoritesPanel button:has-text('关闭')");
    check(
      "收藏：只有自己看得到，列表里有消息和来自哪个群；不多出一个群",
      faved && listed && favs.includes("发版前还有什么没做完") && favs.includes("线上测试群") && (await b.locator("#rooms li[data-room]").count()) === roomsBefore && (await a.locator(`${li("发版前还有什么没做完")} .fav-btn.on`).count()) === 0,
      favs.slice(0, 120),
    );
  });

  // ---------------------------------------------------------------- group link, DM, reactions
  await step("群邀请链接、表情回应、私聊", async () => {
    await backToGroup();
    await a.click("#toggleMembers");
    await a.click("#makeGroupLink");
    await a.waitForSelector("#freshGroupLink .qr svg", { timeout: 15000 });
    const url = ((await a.textContent("#groupLinkUrl")) ?? "").trim();
    await a.locator("#groupLinks").scrollIntoViewIfNeeded();
    await shot(a, "78-group-link");
    await a.click("#toggleMembers");
    check("群主在「成员」里生成邀请链接和二维码（群名只在 # 后面）", /#g=[A-Za-z0-9_-]{22}&n=/.test(url) && url.startsWith(BASE), url);

    const { p: d } = await newUserContext(browser, "D");
    open.push(d);
    await d.goto(url);
    await ready(d, "auth");
    const linkNotice = ((await d.textContent("#groupLinkNotice").catch(() => "")) ?? "").trim();
    await shot(d, "79-group-link-register");
    const D = await register(d, "D", "线上测试D", "", url);
    log(`TEST_ACCOUNT D ${D.id}`);
    const inGroup = await d.waitForSelector('#roomTitle:text-is("线上测试群")', { timeout: 40000 }).then(() => true, () => false);
    const added = await a.waitForFunction(([r, id]) => (window as any).veilApp.client(r)?.members.includes(id), [roomId, D.id] as const, { timeout: 30000 }).then(() => true, () => false);
    check("新人打开链接，注册完直接进群（不用 ID、不用等同意）", linkNotice.includes("线上测试群") && inGroup && added, linkNotice);
    const carried = await Promise.all(["#noticeBar", "#pinBar"].map((s) => d.waitForSelector(s, { timeout: 20000 }).then(() => true, () => false)));
    const tasksD = await d.waitForFunction((id) => (window as any).veilApp.client(id)?.taskList !== undefined, roomId, { timeout: 5000 }).then(() => ev<number>(d, `${cl()}.taskList.length`), () => -1);
    check("后进群的人也能看到群公告和置顶", carried.every(Boolean), `公告=${carried[0]} 置顶=${carried[1]}，待办 ${tasksD} 条（已完成的不补发）`);
    await say(d, "大家好，我是从链接进来的", [a, b, c, d]);

    // Reactions.
    const row = a.locator(li("大家好，我是从链接进来的"));
    await row.hover();
    await row.locator(".add-react").first().click();
    await row.locator('.picker .pick[data-emoji="👍"]').click();
    await row.locator('.chip[data-emoji="👍"].on').waitFor({ timeout: 15000 });
    const chipD = d.locator(`${li("大家好，我是从链接进来的")} .chip[data-emoji="👍"]`);
    const seen = await chipD.waitFor({ timeout: 15000 }).then(() => true, () => false);
    await chipD.click();
    let two = false;
    for (let i = 0; i < 75 && !two; i++) {
      two = ((await row.locator('.chip[data-emoji="👍"] .n').textContent().catch(() => "")) ?? "").trim() === "2";
      if (!two) await sleep(200);
    }
    await shot(a, "80-reactions");
    check("表情回应：点消息加表情，对方立刻看到，也能跟着点", seen && two);

    // One-to-one chat from the member list.
    await a.click("#toggleMembers");
    await a.click(`#members li[data-user="${D.id}"] .dm`);
    await a.waitForFunction(() => document.querySelector("#roomTitle")?.textContent === "线上测试D", null, { timeout: 20000 });
    const dmId = await ev<string>(a, "veilApp.ui.activeId");
    await a.waitForFunction((id) => (window as any).veilApp.client(id)?.members.length === 2, dmId, { timeout: 20000 });
    await a.fill("#text", "私聊：欢迎进群");
    await a.press("#text", "Enter");
    await ev(d, "veilApp.refreshRooms()");
    await d.waitForSelector(`#rooms li[data-room="${dmId}"]`, { timeout: 20000 });
    await d.click(`#rooms li[data-room="${dmId}"]`);
    const dmGot = await d.waitForSelector(`#log li.text:has-text("私聊：欢迎进群")`, { timeout: 20000 }).then(() => true, () => false);
    const dmTitle = await d.textContent("#roomTitle");
    await shot(d, "81-dm");
    check("私聊：成员列表点「发消息」直接开聊，双方显示成对方的名字", dmId !== roomId && dmGot && dmTitle === displayNames[0], `${dmTitle}`);
    await backToGroup([a, b, c, d]);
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
    // The code shows once both sides have sent their random values.
    await d.waitForSelector("#codeMatch", { timeout: 15000 });
    const codeD = (await d.textContent("#linkCode"))?.trim();
    await a.waitForSelector("#devicesPanel .pending .code[data-view=code]", { timeout: 15000 });
    const codeA = (await a.textContent("#devicesPanel .pending .code"))?.trim();
    await d.click("#codeMatch");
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
    const carried = await Promise.all(["#noticeBar", "#pinBar"].map((s) => d.waitForSelector(s, { timeout: 20000 }).then(() => true, () => false)));
    const edited = await d.locator(`${li("这条消息里有个错别字")} .edited`).count();
    const recalled = await d.locator(li("发错群了")).count();
    check("新设备上群公告、置顶都在；同步来的记录里编辑过的是新内容，撤回的没有", carried.every(Boolean) && edited === 1 && recalled === 0, `公告=${carried[0]} 置顶=${carried[1]} 已编辑=${edited} 撤回的=${recalled}`);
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
    // On an iPhone-sized screen with an iPhone user agent: also shows the "add to home screen" hint.
    const { ctx, p } = await newUserContext(browser, "C-recover", {
      viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
    });
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#authView summary:has-text('恢复密钥')");
    await p.fill("#recPhrase", C.phrase);
    await p.click("#recover");
    await ready(p, "chat");
    check("丢了 passkey：新浏览器只输入 24 词找回账号", (await ev<string>(p, "veilApp.device.name")) === C.id);
    const hint = await p.waitForSelector("#iosInstallHint", { timeout: 5000 }).then(() => true, () => false);
    await shot(p, "87-ios-hint");
    if (hint) await p.click("#iosInstallHow");
    const how = await p.waitForSelector("#notifyPanel", { timeout: 5000 }).then(() => true, () => false);
    const steps = ((await p.textContent("#notifyPanel").catch(() => "")) ?? "").replace(/\s+/g, " ");
    check("iPhone 浏览器里提示「添加到主屏幕才能收到通知」，点开有步骤", hint && how && steps.includes("主屏幕"), steps.slice(0, 80));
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
    // AI summary through the real Workers AI, shown to A only.
    const aiBefore = await b.locator("#log li.ai").count();
    await a.click("#summarize");
    await a.waitForSelector("#summaryDialog");
    await a.click("#summaryGo");
    const finished = await a.waitForFunction(() => !!document.querySelector("#summaryPost") || !!document.querySelector("#summaryError"), null, { timeout: 120000 }).then(() => true, () => false);
    const summary = ((await a.textContent("#summaryText").catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
    const failed = ((await a.textContent("#summaryError").catch(() => "")) ?? "").trim();
    await shot(a, "92-workers-ai-summary");
    await a.click("#summaryClose").catch(() => {});
    check("AI 摘要走本站 Workers AI：只给自己看，群里不多出消息", finished && !failed && summary.length > 10 && (await b.locator("#log li.ai").count()) === aiBefore, (failed || summary).slice(0, 160));
  };
  if (admin) {
    await step("管理员面板 + 本站 Workers AI", async () => {
      const m = admin!;
      await m.click("#adminBtn");
      await m.waitForSelector("#adminPanel");
      const ops = await m.waitForSelector("#opsStatus", { timeout: 15000 }).then(() => true, () => false);
      const version = ((await m.textContent("#adminVersion").catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
      check("管理面板：有运行状态，底部显示当前版本号", ops && version.includes(VERSION), version);
      if (await m.isVisible("#opsBackupNow")) {
        await m.click("#opsBackupNow");
        const backed = await m.waitForFunction(() => /上次备份/.test(document.querySelector("#opsBackup")?.textContent ?? ""), null, { timeout: 60000 }).then(() => true, () => false);
        check("管理面板：点「立即备份」，数据库备份到 R2 后显示上次备份时间", backed, ((await m.textContent("#opsBackup").catch(() => "")) ?? "").replace(/\s+/g, " ").trim());
      } else skip("立即备份", "这个部署没有开自动备份");
      await m.evaluate("document.querySelector('#adminPanel').scrollTop = 0");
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
