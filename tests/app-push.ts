// Push notifications in the Android app, from the web page's side (web/appPush.ts,
// web/notify.ts), in real Chrome:
//   - the app's message channel (window.VeilNative, faked here the way
//     VeilPush.java answers) is used instead of Web Push
//   - turning notifications on gets an FCM subscription from the app and gives
//     it to the server; a message then goes server -> relay -> FCM, encrypted
//     to the app's keys, saying only which room
//   - on every start the page sends the app's current token again
//   - a tapped notification opens its room, also when it started the app
//   - a server that turned the relay off says so
// The relay runs in this process (tests/fake-relay.ts). The Android side is
// unit tested by app.yml (WebPushCryptoTest) and has to be tried on a phone.
// Run: npm run build && npm run dev, then npm run test:app-push
import { chromium, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";
import { startRelay } from "./fake-relay.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const te = new TextEncoder();
const b64url = (u8: Uint8Array) => Buffer.from(u8).toString("base64url");
const debugRelay = (url: string) => fetch(`${BASE}/api/debug/push-relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) });

// The app's push keys (what VeilPush.java makes).
const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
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

const TOKEN = "app-fcm-token:" + "t".repeat(150);
const APP_UA = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36 VeilApp/0.2.0";

/**
 * window.VeilNative as VeilPush.java offers it. State lives in localStorage
 * (as the app keeps it across starts); a room in localStorage "nativeRoom" is
 * what a tapped notification started the app with.
 */
const FAKE_NATIVE = `(() => {
  const sub = ${JSON.stringify({ endpoint: `fcm:${TOKEN}`, keys: { p256dh: b64url(uaPub), auth: b64url(authSecret) } })};
  const listeners = [];
  const send = (m) => setTimeout(() => listeners.forEach((f) => f({ data: JSON.stringify(m) })), 5);
  const log = (op) => localStorage.setItem("nativeLog", (localStorage.getItem("nativeLog") || "") + op + ",");
  window.VeilNative = {
    addEventListener: (t, f) => t === "message" && listeners.push(f),
    postMessage: (raw) => {
      const m = JSON.parse(raw);
      log(m.op);
      if (m.op === "hello") {
        const room = localStorage.getItem("nativeRoom");
        localStorage.removeItem("nativeRoom");
        send({ id: m.id, ok: true, result: { available: true, permission: localStorage.getItem("nativePerm") || "default", subscribed: !!localStorage.getItem("nativeSub"), ...(room ? { room } : {}) } });
      } else if (m.op === "subscribe") {
        localStorage.setItem("nativePerm", "granted");
        localStorage.setItem("nativeSub", "1");
        send({ id: m.id, ok: true, result: sub });
      } else if (m.op === "unsubscribe") {
        localStorage.removeItem("nativeSub");
        send({ id: m.id, ok: true, result: {} });
      } else {
        // As an app from before that op (VeilPush.java's default case).
        send({ id: m.id, ok: false, error: "unknown op" });
      }
    },
  };
  window.__nativeOpen = (room) => send({ event: "open", room });
})();`;

async function main() {
  const R = await startRelay();
  await debugRelay(R.url);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

  async function user(label: string, displayName: string, inApp = false) {
    const ctx = await browser.newContext({ locale: "zh-CN", ...(inApp ? { userAgent: APP_UA, viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true } : {}) });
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

  // A room with both.
  await a.click("#newRoom");
  await a.fill("#newRoomName", "App 推送群");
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

  // 1. Turning notifications on uses the app, not Web Push.
  const openPanel = async () => {
    await b.evaluate(() => document.querySelector<HTMLElement>("#notifyBtn")?.click());
    await b.waitForSelector("#notifyPanel");
  };
  await openPanel();
  const canTurnOn = !(await b.isDisabled("#notifyOn"));
  await b.click("#notifyOn");
  await b.waitForSelector("#notifyOff", { timeout: 10000 });
  const state = (await b.textContent("#notifyState"))?.trim() ?? "";
  const log1 = await b.evaluate(() => localStorage.getItem("nativeLog"));
  await b.click("#notifyPanel button:has-text('关闭')");
  check("App 里：通知可以打开，向 App 要推送订阅（不用 Web Push）", canTurnOn && state.includes("推送") && log1?.replace(/passkey,/g, "") === "hello,subscribe,", `${state} · ${log1}`);

  // 2. Bob leaves the app: Alice's message goes through the relay to FCM.
  await b.goto("about:blank");
  await sleep(500);
  const n = R.state.fcmGot.length;
  const SECRET = "这句话不经过推送";
  await a.fill("#text", SECRET);
  await a.press("#text", "Enter");
  for (let i = 0; i < 100 && R.state.fcmGot.length === n; i++) await sleep(50);
  const got = R.state.fcmGot.slice(n);
  const m = got[0]?.msg.message;
  const data = m ? await decrypt(new Uint8Array(Buffer.from(m.data.v, "base64url"))).catch((e) => String(e)) : "";
  check("离开 App 后：经中转发到 FCM，只有 App 解得开，内容只有群编号",
    got.length === 1 && m?.token === TOKEN && data === JSON.stringify({ r: room }) && !JSON.stringify(m).includes(SECRET) && !JSON.stringify(m).includes(room),
    `${got.length} 个 · ${data}`);

  // 3. Started from that notification: the page re-sends the token and opens the room.
  await bob.ctx.addInitScript(`localStorage.getItem("nativeRoomSet") || (localStorage.setItem("nativeRoom", ${JSON.stringify(room)}), localStorage.setItem("nativeRoomSet", "1"), localStorage.setItem("nativeLog", ""));`);
  await b.goto(`${BASE}/`);
  await ready(b, "chat");
  const opened = await b.waitForFunction((r) => (window as any).veilApp.ui.activeId === r, room, { timeout: 10000 }).then(() => true, () => false);
  await sleep(500);
  const log2 = await b.evaluate(() => localStorage.getItem("nativeLog"));
  check("点通知启动 App：打开那个群，并把当前令牌再交给服务器", opened && log2 === "hello,subscribe,", `${opened} · ${log2}`);

  // 4. A notification tapped while the page is open: opens its room.
  await b.evaluate(() => ((window as any).veilApp.ui.activeId = ""));
  await b.evaluate((r) => (window as any).__nativeOpen(r), room);
  const reopened = await b.waitForFunction((r) => (window as any).veilApp.ui.activeId === r, room, { timeout: 10000 }).then(() => true, () => false);
  check("App 开着时点通知：切到那个群", reopened);

  // 5. Turning off tells the app (keys dropped) and the server.
  await openPanel();
  await b.click("#notifyOff");
  await b.waitForSelector("#notifyOn", { timeout: 10000 });
  const log3 = await b.evaluate(() => localStorage.getItem("nativeLog"));
  check("关闭通知：App 删掉推送密钥", (log3 ?? "").endsWith("unsubscribe,"), log3 ?? "");

  // 6. The server turned the relay off.
  await debugRelay("off");
  await b.click("#notifyOn");
  await b.waitForFunction(() => document.body.innerText.includes("这台服务器关闭了 App 推送"), null, { timeout: 10000 }).catch(() => {});
  const said = await b.evaluate(() => document.body.innerText.includes("这台服务器关闭了 App 推送"));
  check("服务器关了中转：说明原因", said);
  await debugRelay("");

  check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  R.close();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
