// The installable app and notifications, in real Chrome tabs:
//   - manifest and icons; service worker takes over; the app opens offline
//   - notifications end to end: the page subscribes (push subscription
//     faked: headless Chrome has no push service), the server encrypts a
//     push to it, this script plays the push service and hands the push to
//     the service worker, which asks the open page what to show
//   - previews only when turned on; muting a room
//   - each release is cached whole before it takes over; startup images and
//     the drawn-before-scripts logo; the unread badge counts on with no page
//   - a lost push subscription is made again without asking (the browser
//     lost it, or the push service told the server it is gone), and the
//     muted rooms stay; read rooms take their notifications away
//   - the hints at the top of the list (iPhone tab, home-screen app)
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
/** Answer 410 Gone, as a push service does for a subscription it dropped. */
let gone = false;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => (pushes.push(new Uint8Array(Buffer.concat(chunks))), res.writeHead(gone ? 410 : 201).end()));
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
  /** While looking at a page of the site that is not the app (its missing favicon is no error). */
  let elsewhere = false;
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

  async function user(label: string, displayName: string, opts: { fakePush?: boolean; iphone?: boolean; homeScreen?: boolean } = {}) {
    const ctx = await browser.newContext({
      locale: "zh-CN",
      ...(opts.iphone
        ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1" }
        : SHOTS ? { viewport: { width: 1100, height: 720 }, deviceScaleFactor: 2 } : {}),
    });
    // Safari on iOS has no push in a browser tab, only in the home-screen app.
    if (opts.iphone && !opts.homeScreen) await ctx.addInitScript(`delete window.PushManager;`);
    // Opened from the home screen (Safari says so with navigator.standalone).
    if (opts.homeScreen) await ctx.addInitScript(`Object.defineProperty(navigator, "standalone", { get: () => true });`);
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
        PushManager.prototype.subscribe = async function () {
          if (localStorage.getItem("failPush")) throw new Error("push service unreachable");
          localStorage.setItem("fakePushMade", String(Number(localStorage.getItem("fakePushMade") || 0) + 1));
          localStorage.setItem("fakePush", "1");
          return fake;
        };
        PushManager.prototype.getSubscription = async function () { return localStorage.getItem("fakePush") ? fake : null; };
      })();`);
    }
    p.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && !elsewhere && !m.text().includes("ERR_INTERNET_DISCONNECTED") && !m.text().includes("Failed to fetch") && errors.push(`${label}: ${m.text()}`));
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
  // Bob's sockets to each group that are open now: one each (a second one,
  // left behind, kept telling the server he was looking, so no push came).
  const open = new Map<string, number>();
  b.on("websocket", (ws) => {
    const u = ws.url();
    if (!u.includes("/api/rooms/")) return;
    open.set(u, (open.get(u) ?? 0) + 1);
    ws.on("close", () => open.set(u, (open.get(u) ?? 1) - 1));
  });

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

  // Each release is cached whole when its worker installs: the app then
  // opens from the cache at once, and offline, with every file it may need.
  const swSrc = await (await fetch(`${BASE}/sw.js`)).text();
  const build = JSON.parse(swSrc.match(/const BUILD = (\{.*?\});/)?.[1] ?? "null") as { id: string; assets: string[] } | null;
  const cached = await a.evaluate(async (id) => {
    const c = await caches.open(`veil-shell-${id}`);
    return (await c.keys()).map((r) => new URL(r.url).pathname);
  }, build?.id ?? "");
  const missing = (build?.assets ?? []).filter((f) => !cached.includes(f));
  check(
    "新版本整体预先缓存（页面和全部脚本、样式）",
    !!build && build.id !== "dev" && build.assets.some((f) => f.includes("ChatScreen")) && cached.includes("/") && missing.length === 0,
    `${build?.assets.length ?? 0} 个文件，缺 ${missing.length}`,
  );
  const sendsNoCache = (await fetch(`${BASE}/sw.js`)).headers.get("cache-control") ?? "";
  check("sw.js 不让浏览器缓存（新版本能及时发现）", sendsNoCache.includes("no-cache"), sendsNoCache);

  // iPhone startup images (light and dark for each screen size), and the logo drawn before any script.
  const html = await (await fetch(`${BASE}/`)).text();
  const splash = [...html.matchAll(/rel="apple-touch-startup-image" media="([^"]+)" href="([^"]+)"/g)].map((m) => ({ media: m[1], href: m[2] }));
  const splashOk = await Promise.all(
    splash.map(async ({ media, href }) => {
      const r = await fetch(`${BASE}${href}`);
      const buf = Buffer.from(await r.arrayBuffer());
      const [w, h, ratio] = [/device-width: (\d+)/, /device-height: (\d+)/, /pixel-ratio: (\d+)/].map((re) => Number(media.match(re)?.[1]));
      // PNG header: width and height of the image, in pixels.
      return r.ok && buf.readUInt32BE(16) === w * ratio && buf.readUInt32BE(20) === h * ratio;
    }),
  );
  const themes = new Set(splash.map((x) => x.media.match(/prefers-color-scheme: (\w+)/)?.[1]));
  check(
    "iPhone 启动画面：每种屏幕一张浅色一张深色，尺寸对得上；脚本前就画出 Logo",
    splash.length >= 20 && splashOk.every(Boolean) && themes.has("light") && themes.has("dark") && html.includes('id="boot"'),
    `${splash.length} 张，${splashOk.filter((x) => !x).length} 张不对`,
  );

  // 2. Offline: the app shell still opens.
  await a.reload();
  await ready(a, "chat");
  await alice.ctx.setOffline(true);
  await a.reload().catch(() => {});
  await a.waitForFunction(() => !!document.querySelector("#app")?.children.length, null, { timeout: 8000 }).catch(() => {});
  await a.waitForSelector(".shell", { timeout: 8000 }).catch(() => {});
  const offline = await a.evaluate(() => ({ title: document.title, app: !!document.querySelector("#app")?.children.length, chat: !!document.querySelector(".shell") }));
  await alice.ctx.setOffline(false);
  check("断网也能打开，直接显示群列表（缓存的页面和资源、本机的数据）", offline.title === "Veil" && offline.app && offline.chat, JSON.stringify(offline));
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
    // Away, then back (the server forgets when it last pushed), then away again.
    await b.evaluate(() => (window as any).veilApp.setAway(true));
    await sleep(100);
    await b.evaluate(() => (window as any).veilApp.setAway(false));
    await sleep(150);
    // Bob's page goes to the background (on a phone: the app is closed or switched away).
    await b.evaluate(() => (window as any).veilApp.setAway(true));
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

  await sleep(500);
  check("每个群只连一条线（多出的会挡住推送）", [...open.values()].every((n) => n <= 1), JSON.stringify([...open.values()]));
  const SECRET = "周五下午三点开会";
  const r1 = await roundTrip(SECRET);
  const d1 = (() => {
    try {
      return JSON.parse(r1.data);
    } catch {
      return null;
    }
  })();
  check(
    "服务器推送：declarative 格式，只带加密的群编号和通用文字，消息内容不经过推送服务",
    !!r1.raw && d1?.web_push === 8030 && d1.mutable === true && d1.r === room && d1.notification?.body === "你有新消息" &&
      d1.notification?.navigate === `${BASE}/#${room}` && !r1.data.includes(SECRET) && !Buffer.from(r1.raw).includes(Buffer.from(SECRET)),
    r1.data,
  );
  check(
    "通知由设备生成：显示群名和「有新消息」，默认不显示内容",
    r1.note?.title === "PWA 测试群" && r1.note.body === "有新消息" && r1.note.tag === `room:${room}`,
    JSON.stringify(r1.note),
  );

  // 4b. Safari with a declarative push hands the worker the proposed
  // notification (its data says the room) and maybe no data; the worker
  // finds the room in each shape a push can have.
  const bobSw = bob.ctx.serviceWorkers().find((w) => w.url().startsWith(BASE));
  const shapes = bobSw
    ? // A string, so the test runner adds nothing to it that the worker lacks.
      await bobSw.evaluate(`(() => {
        const r = ${JSON.stringify(room)};
        const data = (v) => ({ json: () => v });
        const f = self.roomOfPush;
        return [
          f({ notification: { data: { r } }, data: null }),
          f({ notification: { data: JSON.stringify({ r }) } }),
          f({ data: data({ web_push: 8030, notification: { data: { r } } }) }),
          f({ data: data({ r }) }),
          f({ data: data({ r: "../x" }) }),
          f({ data: { json: () => { throw new Error("not JSON"); } } }),
        ];
      })()`)
    : [];
  check("Safari 的 declarative 推送（mutable）：service worker 从预备通知里拿到群编号", JSON.stringify(shapes) === JSON.stringify([room, room, room, room, "", ""]), JSON.stringify(shapes));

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

  const badgeNow = () => b.evaluate(() => caches.open("veil-prefs").then((c) => c.match("/badge")).then((r) => (r ? r.text() : "")));
  const endpointNow = () => b.evaluate(() => fetch("/api/push/subscription").then((r) => r.json()).then((j) => j.endpoint as string | null));
  const made = () => b.evaluate(() => Number(localStorage.getItem("fakePushMade") || 0));

  // 6b. No page open: the push still shows something, and the icon's count goes up by one each time.
  const before = Number(await badgeNow()) || 0;
  await b.goto("about:blank");
  for (const _ of [1, 2]) await swCdp.send("ServiceWorker.deliverPushMessage", { origin: BASE, registrationId: regId!, data: JSON.stringify({ r: room }) });
  // Read it from a page of the site that is not the app (the app would set the real count at once).
  elsewhere = true;
  await b.goto(`${BASE}/api/health`);
  let counted = 0;
  // A page just left may still be asked (and not answer) for a moment.
  for (let i = 0; i < 50 && counted < before + 2; i++, await sleep(100)) counted = Number(await badgeNow()) || 0;
  await b.goto(`${BASE}/`);
  elsewhere = false;
  await ready(b, "chat");
  check("没打开页面时：每条推送图标角标加一", counted === before + 2, `${before} → ${counted}`);
  await sleep(500);
  check("打开后角标换成真实的未读数", Number(await badgeNow()) === 0, await badgeNow());

  // 6c. Opening the room takes its notifications off the lock screen.
  await b.evaluate((r) => navigator.serviceWorker.ready.then((g) => g.showNotification("PWA 测试群", { tag: `room:${r}`, body: "x" })), room);
  await b.click(`#rooms li[data-room="${room}"]`);
  await sleep(400);
  const left = await b.evaluate(() => navigator.serviceWorker.ready.then((g) => g.getNotifications()).then((l) => l.length));
  check("打开群后，这个群的通知自动收起", left === 0, `剩 ${left} 条`);

  // 6d. The browser lost the subscription (Safari does, without a word): the next start makes a new one.
  const n0 = await made();
  await b.evaluate(() => localStorage.removeItem("fakePush"));
  await b.reload();
  await ready(b, "chat");
  await b.waitForFunction(() => (window as any).veilApp && localStorage.getItem("fakePush"), null, { timeout: 8000 }).catch(() => {});
  await sleep(300);
  check("浏览器丢了推送订阅：下次打开自动重新订阅，不用再点", (await made()) === n0 + 1 && (await endpointNow()) === ENDPOINT, `新订阅 ${(await made()) - n0} 次`);

  // 6e. The push service says the subscription is gone (410): the server drops
  // it, keeps the muted rooms; the page makes a new one when it starts.
  await b.click("#newRoom");
  await b.fill("#newRoomName", "静音的群");
  await b.click("#createRoom");
  await b.waitForFunction((r) => { const id = (window as any).veilApp.ui.activeId; return id && id !== r; }, room, { timeout: 15000 });
  const quiet = await b.evaluate(() => (window as any).veilApp.ui.activeId as string);
  await b.click("#muteRoom");
  await b.waitForSelector("#muteRoom.on");
  await b.click(`#rooms li[data-room="${room}"]`);
  gone = true;
  const g = await roundTrip("推送服务说订阅没了");
  gone = false;
  let dropped = false;
  for (let i = 0; i < 30 && !dropped; i++, await sleep(100)) dropped = (await endpointNow()) === null;
  const n1 = await made();
  await b.reload();
  await ready(b, "chat");
  await b.waitForFunction((n) => Number(localStorage.getItem("fakePushMade") || 0) > n, n1, { timeout: 8000 }).catch(() => {});
  await sleep(300);
  const mutes = (await b.evaluate(() => fetch("/api/push/mutes").then((r) => r.json()))) as { rooms: string[] };
  check(
    "推送服务回 410：服务器删掉订阅，页面下次打开重新订阅，免打扰设置还在",
    !!g.raw && dropped && (await made()) === n1 + 1 && (await endpointNow()) === ENDPOINT && mutes.rooms.includes(quiet),
    `删除=${dropped} 重订=${(await made()) - n1} 免打扰=${mutes.rooms.includes(quiet)}`,
  );

  // 6f. Making it again fails (no push service): one line says so, and a tap tries again.
  await b.evaluate(() => (localStorage.removeItem("fakePush"), localStorage.setItem("failPush", "1")));
  await b.reload();
  await ready(b, "chat");
  const lost = await b.waitForSelector('#notifyHint[data-kind="lost"]', { timeout: 8000 }).then(() => true, () => false);
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/notify-lost.png` });
  await b.evaluate(() => localStorage.removeItem("failPush"));
  await b.click("#notifyHintGo");
  const back = await b.waitForSelector("#notifyHint", { state: "detached", timeout: 8000 }).then(() => true, () => false);
  check("重新订阅失败：列表顶部提示通知断开，点一下重新打开", lost && back && (await endpointNow()) === ENDPOINT, `提示=${lost} 恢复=${back}`);
  await b.click(`#rooms li[data-room="${room}"]`);

  // 7. Turn off.
  await b.click("#notifyBtn");
  await b.click("#notifyOff");
  await b.waitForSelector("#notifyOn", { timeout: 10000 });
  await b.click("#notifyPanel button:has-text('关闭')");
  const r4 = await roundTrip("关闭通知后的消息");
  check("关闭通知：不再推送", r4.raw === null, `推送=${!!r4.raw}`);
  const n2 = await made();
  await b.reload();
  await ready(b, "chat");
  await sleep(800);
  check("自己关掉的通知，下次打开不会自动重新订阅", (await made()) === n2 && (await endpointNow()) === null && !(await b.isVisible("#notifyHint")));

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

  // iPhone, opened from the home screen, notifications not on yet: after the
  // first-run guide, one line turns them on (the tap iOS wants for the prompt).
  const home = (await user("home", "Hana", { iphone: true, homeScreen: true })).p;
  const noInstallHint = !(await home.isVisible("#iosInstallHint"));
  const hiddenDuringGuide = !(await home.isVisible("#notifyHint"));
  await home.click("#guideSkip");
  const enable = await home.waitForSelector('#notifyHint[data-kind="enable"]', { timeout: 5000 }).then(() => true, () => false);
  if (SHOTS) await home.screenshot({ path: `${SHOTS}/notify-enable-iphone.png` });
  await home.click("#notifyHint .icon-btn");
  await home.reload();
  await ready(home, "chat");
  await sleep(500);
  check(
    "主屏幕版 iPhone：引导结束后提示打开通知，可关掉且不再出现",
    noInstallHint && hiddenDuringGuide && enable && !(await home.isVisible("#notifyHint")),
    `无安装提示=${noInstallHint} 引导时不显示=${hiddenDuringGuide} 提示=${enable}`,
  );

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
