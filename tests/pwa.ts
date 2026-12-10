// The installable app and notifications, in real Chrome tabs:
//   - manifest and icons; service worker takes over; the app opens offline
//   - notifications end to end: the page subscribes (push subscription
//     faked: headless Chrome has no push service), the server encrypts a
//     push to it, this script plays the push service and hands the push to
//     the service worker, which asks the open page what to show
//   - previews only when turned on; muting a room
// Run: npm run build && npm run dev, then npm run test:pwa
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const te = new TextEncoder();

// ---- fake push service: receives the server's encrypted pushes ----------------------
const pushes: Uint8Array[] = [];
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => (pushes.push(new Uint8Array(Buffer.concat(chunks))), res.writeHead(201).end()));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/bob`;

// The browser's push keys (what Chrome would make for a real subscription).
const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));
const b64url = (u8: Uint8Array) => Buffer.from(u8).toString("base64url");
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
/** What Chrome does with a push before the service worker sees it. */
async function decrypt(body: Uint8Array): Promise<string> {
  const salt = body.subarray(0, 16);
  const asPub = body.subarray(21, 21 + body[20]);
  const as = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: as }, ua.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, new Uint8Array(Buffer.concat([te.encode("WebPush: info\0"), uaPub, asPub])), 32);
  const key = await crypto.subtle.importKey("raw", await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["decrypt"]);
  const iv = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, body.subarray(21 + body[20])));
  let end = plain.length - 1;
  while (plain[end] === 0) end--;
  return new TextDecoder().decode(plain.subarray(0, end));
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

  async function user(label: string, displayName: string, opts: { fakePush?: boolean; iphone?: boolean } = {}) {
    const ctx = await browser.newContext({
      locale: "zh-CN",
      ...(opts.iphone
        ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1" }
        : SHOTS ? { viewport: { width: 1100, height: 720 }, deviceScaleFactor: 2 } : {}),
    });
    // Safari on iOS has no push in a browser tab, only in the home-screen app.
    if (opts.iphone) await ctx.addInitScript(`delete window.PushManager;`);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    if (opts.fakePush) {
      await ctx.grantPermissions(["notifications"], { origin: BASE });
      // Headless Chrome cannot reach a real push service: hand out a
      // subscription that points at this script instead.
      // (A string, not a function: tsx would wrap a function with helpers the page does not have.)
      const cfg = JSON.stringify({ endpoint: ENDPOINT, keys: { p256dh: b64url(uaPub), auth: b64url(authSecret) } });
      await ctx.addInitScript(`(() => {
        if (typeof PushManager === "undefined") return;
        const cfg = ${cfg};
        const fake = {
          endpoint: cfg.endpoint,
          options: { applicationServerKey: null },
          toJSON: () => cfg,
          unsubscribe: async () => (localStorage.removeItem("fakePush"), true),
        };
        PushManager.prototype.subscribe = async function () { localStorage.setItem("fakePush", "1"); return fake; };
        PushManager.prototype.getSubscription = async function () { return localStorage.getItem("fakePush") ? fake : null; };
      })();`);
    }
    p.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && !m.text().includes("ERR_INTERNET_DISCONNECTED") && !m.text().includes("Failed to fetch") && errors.push(`${label}: ${m.text()}`));
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.fill("#regDisplayName", displayName);
    await p.click("#register");
    await ready(p, "phrase");
    const id = (await p.textContent("#newId")) ?? "";
    await confirmPhrase(p);
    await ready(p, "chat");
    return { ctx, p, cdp, id };
  }

  const alice = await user("alice", "Alice");
  const bob = await user("bob", "Bob", { fakePush: true });
  const [a, b] = [alice.p, bob.p];

  // 1. Installable: manifest, icons, service worker.
  const manifestHref = await a.getAttribute("link[rel=manifest]", "href");
  const manifest = await a.evaluate((h) => fetch(h!).then((r) => r.json()), manifestHref);
  const icons = await a.evaluate(
    (list: { src: string }[]) => Promise.all(list.map((i) => fetch(i.src).then((r) => r.ok && r.headers.get("content-type")?.includes("png")))),
    manifest.icons,
  );
  check(
    "manifest：独立窗口、图标齐全（含 maskable）",
    manifest.display === "standalone" && manifest.start_url === "/" && icons.length === 3 && icons.every(Boolean) && manifest.icons.some((i: any) => i.purpose === "maskable"),
    `${manifest.name} · ${icons.length} 个图标`,
  );
  const sw = await a.evaluate(() => navigator.serviceWorker.ready.then((r) => r.active?.scriptURL ?? ""));
  check("Service Worker 已启用", sw.endsWith("/sw.js"), sw);

  // 2. Offline: the app shell still opens.
  await a.reload();
  await ready(a, "chat");
  await alice.ctx.setOffline(true);
  await a.reload().catch(() => {});
  await a.waitForFunction(() => !!document.querySelector("#app")?.children.length, null, { timeout: 8000 }).catch(() => {});
  const offline = await a.evaluate(() => ({ title: document.title, app: !!document.querySelector("#app")?.children.length }));
  await alice.ctx.setOffline(false);
  check("断网也能打开应用界面（缓存的页面和资源）", offline.title === "Veil" && offline.app, JSON.stringify(offline));
  await a.reload();
  await ready(a, "chat");

  // 3. A room with both.
  await a.click("#newRoom");
  await a.fill("#newRoomName", "PWA 测试群");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = await a.evaluate(() => (window as any).veilApp.ui.activeId as string);
  await a.click("#toggleMembers");
  await a.fill("#addName", bob.id);
  await a.click("#add");
  await a.waitForSelector(`#members li[data-user="${bob.id}"]`, { timeout: 10000 });
  await a.click("#toggleMembers");
  await b.evaluate(() => (window as any).veilApp.refreshRooms());
  await b.click(`#rooms li[data-room="${room}"]`);
  await b.waitForFunction((r) => !!(window as any).veilApp.client(r)?.state, room, { timeout: 15000 });

  // 4. Bob turns notifications on.
  await b.click("#notifyBtn");
  await b.waitForSelector("#notifyPanel");
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/notify-panel-off.png` });
  await b.click("#notifyOn");
  await b.waitForSelector("#notifyOff", { timeout: 10000 });
  const state = (await b.textContent("#notifyState"))?.trim() ?? "";
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/notify-panel-on.png` });
  await b.click("#notifyPanel button:has-text('关闭')");
  check("打开通知：申请权限、登记推送订阅", state.includes("推送"), state);

  // The service worker's registration id, to hand it pushes.
  const swCdp: CDPSession = bob.cdp;
  const regs: { registrationId: string; scopeURL: string }[] = [];
  swCdp.on("ServiceWorker.workerRegistrationUpdated", (e: any) => regs.push(...e.registrations));
  await swCdp.send("ServiceWorker.enable");
  await sleep(300);
  const regId = regs.find((r) => r.scopeURL.startsWith(BASE))?.registrationId;

  /** Alice sends; the server pushes to "us"; we give it to Bob's service worker. */
  async function roundTrip(text: string) {
    await b.evaluate((r) => (window as any).veilApp.client(r).setAway(false), room);
    await sleep(150);
    // Bob's page goes to the background (on a phone: the app is closed or switched away).
    await b.evaluate((r) => (window as any).veilApp.client(r).setAway(true), room);
    await sleep(150);
    const n = pushes.length;
    await a.fill("#text", text);
    await a.press("#text", "Enter");
    const t0 = Date.now();
    while (pushes.length === n && Date.now() - t0 < 5000) await sleep(50);
    if (pushes.length === n) return { raw: null, data: "", note: null };
    const raw = pushes.at(-1)!;
    const data = await decrypt(raw);
    await b.waitForFunction(([r, t]) => (window as any).veilApp.client(r).messages.some((m: any) => m.text === t), [room, text] as const, { timeout: 10000 });
    await b.evaluate(() => navigator.serviceWorker.ready.then((r) => r.getNotifications()).then((l) => l.forEach((n) => n.close())));
    await swCdp.send("ServiceWorker.deliverPushMessage", { origin: BASE, registrationId: regId!, data });
    let note: { title: string; body: string; tag: string } | null = null;
    for (let i = 0; i < 50 && !note; i++, await sleep(100)) {
      note = await b.evaluate(() =>
        navigator.serviceWorker.ready.then((r) => r.getNotifications()).then((l) => l.map((n) => ({ title: n.title, body: n.body, tag: n.tag }))[0] ?? null),
      );
    }
    return { raw, data, note };
  }

  const SECRET = "周五下午三点开会";
  const r1 = await roundTrip(SECRET);
  check("服务器推送：只带加密的群编号，消息内容不经过推送服务", !!r1.raw && r1.data === JSON.stringify({ r: room }) && !Buffer.from(r1.raw).includes(Buffer.from(SECRET)), r1.data);
  check(
    "通知由设备生成：显示群名和「有新消息」，默认不显示内容",
    r1.note?.title === "PWA 测试群" && r1.note.body === "有新消息" && r1.note.tag === `room:${room}`,
    JSON.stringify(r1.note),
  );

  // 5. Previews on.
  await b.click("#notifyBtn");
  await b.check("#notifyPreview");
  await b.click("#notifyPanel button:has-text('关闭')");
  // Bob reads the room in between, so the count starts again.
  const r2 = await roundTrip("预览打开后的消息");
  check("打开预览：通知显示发送者和内容（在设备上生成）", r2.note?.body === "Alice：预览打开后的消息", JSON.stringify(r2.note));

  // 6. Mute.
  await b.click("#muteRoom");
  await b.waitForSelector("#muteRoom.on");
  const listIcon = await b.isVisible(`#rooms li[data-room="${room}"] svg.lucide-bell-off`);
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/room-muted.png` });
  const r3 = await roundTrip("免打扰时的消息");
  check("群设为免打扰：不再推送，群列表有标记", r3.raw === null && listIcon, `推送=${!!r3.raw} 标记=${listIcon}`);
  await b.click("#muteRoom");
  await b.waitForSelector("#muteRoom:not(.on)");

  // 7. Turn off.
  await b.click("#notifyBtn");
  await b.click("#notifyOff");
  await b.waitForSelector("#notifyOn", { timeout: 10000 });
  await b.click("#notifyPanel button:has-text('关闭')");
  const r4 = await roundTrip("关闭通知后的消息");
  check("关闭通知：不再推送", r4.raw === null, `推送=${!!r4.raw}`);

  // iPhone in a Safari tab: push needs the home-screen app, and the page says so.
  const ios = (await user("ios", "Ivy", { iphone: true })).p;
  const hint = await ios.isVisible("#iosInstallHint");
  const hintH = Math.round((await ios.locator("#iosInstallHint").boundingBox())?.height ?? 0);
  check("iPhone 上「添加到主屏幕」提示只占一行", hint && hintH <= 52, `${hintH}px`);
  await ios.click("#iosInstallHow");
  await ios.waitForSelector("#iosInstall");
  const steps = await ios.locator("#iosInstall .ios-steps li").count();
  const blocked = await ios.isDisabled("#notifyOn");
  if (SHOTS) await sleep(500), await ios.screenshot({ path: `${SHOTS}/ios-install.png` });
  await ios.click("#notifyPanel header .icon-btn");
  await ios.click("#iosInstallHint .icon-btn");
  check("iPhone 浏览器里：提示添加到主屏幕才能收通知，给出步骤，可关掉", hint && steps === 3 && blocked && !(await ios.isVisible("#iosInstallHint")), `提示=${hint} 步骤=${steps} 打开按钮禁用=${blocked}`);
  check("电脑上不显示 iPhone 的提示", !(await a.isVisible("#iosInstallHint")));

  check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  server.close();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
