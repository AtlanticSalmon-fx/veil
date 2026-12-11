// The Android app's other jobs, from the web page's side (web/appFeatures.ts,
// ShareDialog.vue, AppPanel.vue, OpenInApp.vue), in real Chrome. The app's
// channel (window.VeilNative) is faked the way VeilPush.java answers:
//   - a notification asks the page for its text (room name; no message text
//     unless previews are on)
//   - a reply typed into a notification is sent by the page, and the room is read
//   - "mark as read" from a notification, also one the app kept while closed
//   - a reply the app could not send comes back in the room's message box
//   - things shared into the app: pick a group, text and files arrive encrypted
//   - the App settings panel: lock (and its errors), update check
//   - a Veil link opened in an Android browser offers "open in the app"
// The native side is built by app.yml and has to be tried on a phone.
// Run: npm run build && npm run dev, then npm run test:app-features
import { chromium, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const APP_UA = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36 VeilApp/0.2.0";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";

// A small "photo" shared from the gallery, and what hello says (set per test in localStorage "nativeHello").
const PHOTO = Buffer.alloc(700 * 1024, 7); // more than one shareRead piece
PHOTO.write("PNGDATA", 0);
const FAKE_NATIVE = `(() => {
  const photo = ${JSON.stringify(PHOTO.toString("base64"))};
  const listeners = [];
  const send = (m) => setTimeout(() => listeners.forEach((f) => f({ data: JSON.stringify(m) })), 5);
  const log = (op) => localStorage.setItem("nativeLog", (localStorage.getItem("nativeLog") || "") + op + ",");
  const settings = () => JSON.parse(localStorage.getItem("nativeSettings") || '{"lock":false,"lockAfter":60,"hideRecents":false,"noScreenshots":false,"updates":true,"canLock":true,"canUpdate":true,"version":"0.2.0"}');
  const waiting = {};
  let ref = 0;
  window.VeilNative = {
    addEventListener: (t, f) => t === "message" && listeners.push(f),
    postMessage: (raw) => {
      const m = JSON.parse(raw);
      log(m.op);
      const ok = (result) => send({ id: m.id, ok: true, result });
      const no = (error) => send({ id: m.id, ok: false, error });
      if (m.op === "hello") {
        const extra = JSON.parse(localStorage.getItem("nativeHello") || "{}");
        localStorage.removeItem("nativeHello");
        ok({ available: false, permission: "default", subscribed: false, app: settings(), ...extra });
      } else if (m.op === "done") {
        const w = waiting[m.ref];
        delete waiting[m.ref];
        w && w(m.ok ? m.result : null);
      } else if (m.op === "shareGet") {
        ok({ text: "看看这张", files: [{ i: 0, name: "photo.png", type: "image/png", size: ${PHOTO.length} }], skipped: ["huge.mov"], maxMb: 25 });
      } else if (m.op === "shareRead") {
        const bin = atob(photo);
        const piece = bin.slice(m.at, m.at + 512 * 1024);
        ok({ data: btoa(piece), end: m.at + piece.length >= bin.length });
      } else if (m.op === "shareDone") {
        localStorage.setItem("nativeShareDone", "1");
        ok({});
      } else if (m.op === "settings") {
        ok(settings());
      } else if (m.op === "setSettings") {
        if (m.set.lock && localStorage.getItem("nativeNoLock")) return no("no-screen-lock");
        localStorage.setItem("nativeSettings", JSON.stringify({ ...settings(), ...m.set }));
        ok(settings());
      } else if (m.op === "passkey") {
        // As VeilPasskey.java: WebAuthn options JSON in, response JSON out (here through Chrome's own WebAuthn).
        log("passkey:" + m.kind);
        if (localStorage.getItem("nativePasskeyFail")) return no("The incoming request cannot be validated");
        const o = JSON.parse(m.options);
        const p = m.kind === "create"
          ? navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(o) })
          : navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(o) });
        p.then((c) => ok({ json: JSON.stringify(c.toJSON()) }), (e) => no(String(e && e.message)));
      } else if (m.op === "checkUpdate") {
        ok({ current: "0.2.0", latest: "0.3.0", newer: true, url: "https://github.com/x/y/releases/download/v0.3.0/veil-0.3.0.apk", page: "" });
      } else no("unknown op");
    },
  };
  /** The app asks the page (like VeilPush.ask); resolves with the answer or null. */
  window.__nativeAsk = (event, data) => new Promise((r) => {
    const id = "n" + ++ref;
    waiting[id] = r;
    send({ event, ref: id, ...data });
  });
  window.__nativeEvent = (m) => send(m);
})();`;

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const langLabels: Record<string, string> = {};
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

  async function user(label: string, displayName: string, inApp = false, passkeyFails = false) {
    const ctx = await browser.newContext({ locale: "zh-CN", ...(inApp ? { userAgent: APP_UA, viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true } : {}) });
    if (passkeyFails) await ctx.addInitScript(`localStorage.setItem("nativePasskeyFail", "1")`);
    if (inApp) await ctx.addInitScript(FAKE_NATIVE);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && !m.text().includes("Failed to fetch") && errors.push(`${label}: ${m.text()}`));
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    langLabels[label] = (await p.textContent('#langSelect option[value=""]'))?.trim() ?? "";
    await p.fill("#regDisplayName", displayName);
    await p.click("#register");
    await ready(p, "phrase");
    const id = (await p.textContent("#newId")) ?? "";
    await confirmPhrase(p);
    await ready(p, "chat");
    return { ctx, p, id };
  }

  const alice = await user("alice", "Alice");
  const bob = await user("bob", "Bob", true);
  const [a, b] = [alice.p, bob.p];

  // 0. In the app, the passkey was made through the app (Credential Manager), not the WebView.
  const log0 = await b.evaluate(() => localStorage.getItem("nativeLog") ?? "");
  check("App 里注册：passkey 经 App 的密钥管理器创建", log0.includes("passkey:create"), log0);
  check("语言选择：App 里默认项是「跟随系统」，浏览器里是「跟随浏览器」", langLabels.bob === "跟随系统" && langLabels.alice === "跟随浏览器", JSON.stringify(langLabels));
  // The phone's Credential Manager refuses the request: fall back to the WebView's WebAuthn.
  const carol = await user("carol", "Carol", true, true);
  const log1 = await carol.p.evaluate(() => localStorage.getItem("nativeLog") ?? "");
  check("App 的密钥管理器拒绝请求时，改用 WebView 自己的 passkey，注册照样成功", log1.includes("passkey:create") && !!carol.id, log1);
  await carol.ctx.close();

  await a.click("#newRoom");
  await a.fill("#newRoomName", "App 功能群");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = await a.evaluate(() => (window as any).veilApp.ui.activeId as string);
  await a.click("#toggleMembers");
  await a.fill("#addName", bob.id);
  await a.click("#add");
  await a.waitForSelector(`#members li[data-user="${bob.id}"]`, { timeout: 10000 });
  await a.click("#toggleMembers");
  await b.evaluate(() => (window as any).veilApp.refreshRooms());
  await b.waitForSelector(`#rooms li[data-room="${room}"]`, { timeout: 10000 });
  await b.waitForFunction((r) => !!(window as any).veilApp.client(r)?.state, room, { timeout: 10000 });

  const aliceSees = (text: string) => a.waitForFunction((t) => document.querySelector("#log")?.textContent?.includes(t), text, { timeout: 15000 }).then(() => true, () => false);

  // 1. A notification asks for its text: the room's name; the message only with previews on.
  const SECRET = "预览里不该有这句";
  await a.fill("#text", SECRET);
  await a.press("#text", "Enter");
  await b.waitForFunction(([r, t]) => (window as any).veilApp.client(r).messages.some((m: any) => m.text === t), [room, SECRET] as const, { timeout: 10000 });
  const desc = (await b.evaluate((r) => (window as any).__nativeAsk("describe", { room: r }), room)) as { title?: string; body?: string } | null;
  check("通知文字：群名，默认不带消息内容", desc?.title === "App 功能群" && !JSON.stringify(desc).includes(SECRET), JSON.stringify(desc));
  const unknown = await b.evaluate(() => (window as any).__nativeAsk("describe", { room: "nope" }));
  check("不认识的群：给空答复（App 显示「新消息」）", JSON.stringify(unknown) === "{}", JSON.stringify(unknown));

  // 2. "Mark as read" from the notification.
  await b.evaluate(() => (window as any).veilApp.ui.activeId = "");
  const unreadBefore = await b.evaluate((r) => (window as any).veilApp.ui.lastRead[r] ?? "", room);
  const read = await b.evaluate((r) => (window as any).__nativeAsk("read", { room: r }), room);
  const lastId = await b.evaluate((r) => (window as any).veilApp.client(r).messages.at(-1).id, room);
  const readAfter = await b.evaluate((r) => (window as any).veilApp.ui.lastRead[r], room);
  check("通知上点「标为已读」：这个群读到最新", read !== null && readAfter === lastId && unreadBefore !== lastId, `${unreadBefore} -> ${readAfter}`);

  // 3. A reply typed into the notification: sent, encrypted like any message.
  const REPLY = "从通知栏回复的";
  const replied = await b.evaluate(([r, t]) => (window as any).__nativeAsk("reply", { room: r, text: t }), [room, REPLY] as const);
  check("通知里回复：页面发出，对方收到", replied !== null && (await aliceSees(REPLY)));
  const bad = await b.evaluate(() => (window as any).__nativeAsk("reply", { room: "nope", text: "x" }));
  check("回复到不存在的群：告诉 App 没发出去", bad === null);

  // 4. A reply the app could not send: the room opens with it in the box.
  await b.evaluate(([r]) => (window as any).__nativeEvent({ event: "draft", room: r, text: "没发出去的回复" }), [room] as const);
  await b.waitForSelector("#text", { timeout: 10000 });
  const draft = await b.inputValue("#text").catch(() => "");
  check("没发出去的回复：打开那个群，放进输入框", draft === "没发出去的回复", draft);
  await b.fill("#text", "");

  // 5. Shared from the gallery: pick the group; text and the photo arrive.
  await b.evaluate(() => (window as any).veilApp.ui.activeId = "");
  await b.evaluate(() => (window as any).__nativeEvent({ event: "share" }));
  await b.waitForSelector("#shareDialog", { timeout: 10000 });
  const skipped = (await b.textContent("#shareSkipped")) ?? "";
  const files = (await b.textContent("#shareFiles")) ?? "";
  check("分享进 App：弹出选群，列出文件和发不了的", files.includes("photo.png") && skipped.includes("huge.mov"), `${files} · ${skipped}`);
  await b.click(`#shareRooms button[data-room="${room}"]`);
  await b.waitForSelector("#shareDialog", { state: "detached", timeout: 20000 });
  const textOk = await aliceSees("看看这张");
  const fileOk = await a.waitForFunction((r) => (window as any).veilApp.client(r).messages.some((m: any) => m.file?.name === "photo.png"), room, { timeout: 15000 }).then(() => true, () => false);
  const fileSize = await a.evaluate((r) => (window as any).veilApp.client(r).messages.find((m: any) => m.file?.name === "photo.png")?.file?.size, room);
  const done = await b.evaluate(() => localStorage.getItem("nativeShareDone"));
  const opened = await b.evaluate(() => (window as any).veilApp.ui.activeId);
  check("选了群：文字和图片加密发出，对方收到完整文件", textOk && fileOk && fileSize === PHOTO.length, `${textOk} ${fileOk} ${fileSize}`);
  check("发完：App 删掉临时文件，打开那个群", done === "1" && opened === room, `${done} ${opened}`);

  // 6. Started by the app with things it kept: a reply not sent, a "read".
  await a.fill("#text", "又一条");
  await a.press("#text", "Enter");
  await b.waitForFunction((r) => (window as any).veilApp.client(r).messages.some((m: any) => m.text === "又一条"), room, { timeout: 10000 });
  await b.evaluate((r) => localStorage.setItem("nativeHello", JSON.stringify({ read: [r], draft: { room: r, text: "重启后补发" } })), room);
  await b.reload();
  await ready(b, "chat");
  await b.waitForFunction((r) => (window as any).veilApp.ui.activeId === r, room, { timeout: 10000 });
  await b.waitForSelector("#text");
  await sleep(300);
  const draft2 = await b.inputValue("#text");
  const readNow = await b.evaluate((r) => (window as any).veilApp.ui.lastRead[r] === (window as any).veilApp.client(r).messages.at(-1)?.id, room);
  check("App 关着时的「已读」和没发出的回复：下次打开时补上", draft2 === "重启后补发" && readNow, `${draft2} ${readNow}`);
  await b.fill("#text", "");

  // 7. App settings.
  await b.evaluate(() => (window as any).veilApp.ui.activeId = "");
  await b.click("#profileBtn");
  await b.click("#menuApp");
  await b.waitForSelector("#appPanel #appLock");
  await b.evaluate(() => localStorage.setItem("nativeNoLock", "1"));
  await b.click("#appLock");
  const said = await b.waitForFunction(() => document.body.innerText.includes("这台手机还没设置锁屏"), null, { timeout: 5000 }).then(() => true, () => false);
  check("应用锁：手机没设锁屏时说明原因，开关不动", said && !(await b.isChecked("#appLock")));
  await b.evaluate(() => localStorage.removeItem("nativeNoLock"));
  await b.click("#appLock");
  await b.waitForSelector("#appLockAfter", { timeout: 5000 });
  await b.selectOption("#appLockAfter", "0");
  await sleep(200);
  const saved = await b.evaluate(() => JSON.parse(localStorage.getItem("nativeSettings") || "{}"));
  const hideForced = (await b.isChecked("#appHideRecents")) && (await b.isDisabled("#appHideRecents"));
  check("应用锁打开、选「每次」：存进 App；最近任务总是隐藏", saved.lock === true && saved.lockAfter === 0 && hideForced, JSON.stringify(saved));
  await b.click("#appCheckUpdate");
  await b.waitForFunction(() => document.querySelector("#appUpdateState")?.textContent?.includes("0.3.0"), null, { timeout: 5000 }).catch(() => {});
  check("检查更新：显示新版本", ((await b.textContent("#appUpdateState")) ?? "").includes("0.3.0"));
  await bob.ctx.close();

  // 8. A group link opened in an Android browser (not the app): offers the app.
  const c = await browser.newContext({ locale: "zh-CN", userAgent: ANDROID_UA, viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
  const cp = await c.newPage();
  const LINK = `${BASE}/#g=${"A".repeat(22)}&n=test`;
  await cp.goto(LINK);
  await cp.waitForSelector("#openInAppBtn", { timeout: 10000 });
  const href = (await cp.getAttribute("#openInAppBtn", "href")) ?? "";
  check("安卓浏览器打开群链接：提供「在 App 里打开」，带着原链接",
    href.startsWith("intent://open?url=" + encodeURIComponent(LINK) + "#Intent;scheme=veilapp;package=chat.veil.app;") && href.includes("S.browser_fallback_url="), href);
  const dl = await cp.waitForSelector("#androidApp a", { timeout: 10000 }).then((e) => e.getAttribute("href"), () => null);
  check("安卓浏览器的登录页：有「下载安卓 App」，指向最新版本", dl === "https://github.com/AtlanticSalmon-fx/veil/releases/latest/download/veil.apk", String(dl));
  await cp.goto(`${BASE}/`);
  await cp.reload();
  await sleep(500);
  check("不是链接：不打扰", (await cp.locator("#openInApp").count()) === 0);
  await c.close();
  const d = await browser.newContext({ locale: "zh-CN" });
  const dp = await d.newPage();
  await dp.goto(LINK);
  await sleep(1000);
  check("电脑浏览器：不显示", (await dp.locator("#openInApp").count()) === 0 && (await dp.locator("#androidApp").count()) === 0);
  await d.close();

  check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
