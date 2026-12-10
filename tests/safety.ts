// Safety numbers (src/shared/safety.ts): two people compare 60 digits or scan
// a QR code, to check that the identity keys they use for each other are the
// real ones and not keys the server swapped in.
//   - the number is the same on both sides, and changes if either key does
//   - "verified" marks, kept on the device and handed to my new devices
//   - a key that differs from the pinned one (directory now says something
//     else, a group leaf carries another key, or my other device verified
//     another key) raises an alert and cannot be marked verified
//   - the page: members panel, the dialog, marking, opening a scanned link,
//     scanning with the camera (a canvas showing the QR code stands in for it)
// Run: npm run build && npm run dev, then npm run test:safety  (--unit: helpers only)
import { chromium, type Page } from "playwright-core";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { fingerprintDigits, parseSafetyLink, safetyGroups, safetyLink, safetyNumber } from "../src/shared/safety.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
async function waitFor(cond: () => boolean, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

const K1 = Buffer.alloc(32, 1).toString("base64");
const K2 = Buffer.alloc(32, 2).toString("base64");

function unit() {
  const ab = safetyNumber({ user: "alice", ik: K1 }, { user: "bob", ik: K2 });
  const ba = safetyNumber({ user: "bob", ik: K2 }, { user: "alice", ik: K1 });
  check("安全码两边相同，60 位数字，分 12 组", ab === ba && /^\d{60}$/.test(ab) && safetyGroups(ab).length === 12, safetyGroups(ab).join(" "));
  check(
    "任何一方的密钥或 ID 变了，安全码就变",
    safetyNumber({ user: "alice", ik: K2 }, { user: "bob", ik: K2 }) !== ab &&
      safetyNumber({ user: "alice", ik: K1 }, { user: "bob", ik: K1 }) !== ab &&
      fingerprintDigits("alice", K1) !== fingerprintDigits("alicf", K1),
  );
  const link = safetyLink("https://veil.example/", "bob", "alice", ab);
  const parsed = parseSafetyLink(link);
  check(
    "二维码里的链接能解析回两个 ID 和数字；乱码不认",
    link === `https://veil.example/#verify=alice.bob.${ab}` && parsed?.digits === ab && parsed.users.join() === "alice,bob" &&
      parseSafetyLink("https://veil.example/#verify=alice.alice." + ab) === null && parseSafetyLink("#verify=alice.bob.123") === null,
    link,
  );
}

async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, "");
  const identityKey = Buffer.from(await crypto.subtle.exportKey("raw", acct.keyPair.publicKey)).toString("base64");
  return { authn, http, identityKey, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person, store = new MemoryStore()) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store });

async function nodePart() {
  const [a, b, c, d, e] = [await person(), await person(), await person(), await person(), await person()];
  const dA = deviceFor(a);
  const dB = deviceFor(b);
  await dA.init();
  await dB.init();
  const sA = await dA.safetyNumberWith(b.name);
  const sB = await dB.safetyNumberWith(a.name);
  check("两个人各自算出的安全码相同", !!sA && sA === sB);
  check("默认未验证", dA.trustOf(b.name) === "unverified");
  await dA.setVerified(b.name, true);
  check("标记后为已验证；可以取消", dA.trustOf(b.name) === "verified" && (await dA.setVerified(b.name, false), dA.trustOf(b.name)) === "unverified");
  await dA.setVerified(b.name, true);
  const exported = await dA.exportHistory("x");
  check("已验证名单随聊天记录发给新设备", JSON.stringify(exported.verified) === JSON.stringify([[b.name, await dA.identityOf(b.name)]]));

  // A new device of A takes the marks (and pins those keys).
  const dA2 = deviceFor(a);
  await dA2.init();
  await dA2.importVerified(exported.verified!);
  check("新设备导入后，同样显示已验证", dA2.trustOf(b.name) === "verified");

  // The server once told this device a different key for B (simulated by a
  // store that pinned C's key under B's ID): asking again shows the change.
  const fake = new MemoryStore();
  await fake.put(`pin:${b.name}`, c.identityKey);
  const dA3 = deviceFor(a, fake);
  await dA3.init();
  await dA3.recheckDirectory([b.name]);
  check("目录现在给出的密钥和之前记下的不同：提醒", dA3.trustOf(b.name) === "changed" && dA3.keyAlerts.get(b.name)?.seen === (await dA.identityOf(b.name)));
  const refused = await dA3.setVerified(b.name, true).then(() => "ok", (e) => String(e.message));
  check("密钥异常的人不能标记为已验证", refused !== "ok", refused);
  check("安全码仍按之前记下的密钥算（和对方对不上）", (await dA3.safetyNumberWith(b.name)) !== sA);

  // My other device verified another key than this one pinned: alert.
  const dA4 = deviceFor(a);
  await dA4.init();
  await dA4.identityOf(b.name); // pins the real key
  await dA4.importVerified([[b.name, c.identityKey]]);
  check("另一台设备验证过的密钥和这台记下的不同：提醒", dA4.trustOf(b.name) === "changed");

  // In a group: a leaf carries a key other than the pinned one. (A fresh
  // person E creates it: A's extra devices above share one session.)
  const dE = deviceFor(e);
  await dE.init();
  const stD = new MemoryStore();
  await stD.put(`pin:${e.name}`, c.identityKey); // D was told a wrong key for E
  const dD = deviceFor(d, stD);
  await dD.init();
  const ROOM = await dE.createRoom();
  const A = new VeilClient({ device: dE, room: ROOM });
  const D = new VeilClient({ device: dD, room: ROOM });
  await A.init();
  await D.init();
  await A.connect();
  await A.createGroup("安全码测试");
  await A.add(d.name).catch(() => {});
  D.connect().catch(() => {});
  const alerted = await waitFor(() => dD.trustOf(e.name) === "changed", 15000);
  check("群里成员的身份密钥和记下的不同：拒绝并提醒", alerted && !D.state, `trust=${dD.trustOf(e.name)} joined=${!!D.state}`);
  A.disconnect();
  D.disconnect();
}

async function browserPart() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const open = async () => {
    const ctx = await browser.newContext({ locale: "zh-CN", ...(SHOTS ? { viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 } : {}) });
    await ctx.grantPermissions(["camera"], { origin: BASE });
    const p: Page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (m) => m.type() === "error" && !/getUserMedia|NotFoundError|Requested device/.test(m.text()) && errors.push(m.text()));
    return p;
  };
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const register = async (p: Page) => {
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#register");
    await ready(p, "phrase");
    await confirmPhrase(p);
    await ready(p, "chat");
    return p.evaluate(() => (window as any).veilApp.ui.me.name as string);
  };
  const a = await open();
  const b = await open();
  const [na, nb] = [await register(a), await register(b)];

  await a.click("#newRoom");
  await a.fill("#newRoomName", "核对安全码");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const roomId = await a.evaluate(() => (window as any).veilApp.ui.activeId as string);
  await a.click("#toggleMembers");
  await a.fill("#addName", nb);
  await a.click("#add");
  await a.waitForSelector(`#members li[data-user="${nb}"]`, { timeout: 10000 });
  await b.evaluate(() => (window as any).veilApp.refreshRooms());
  await b.click(`#rooms li[data-room="${roomId}"]`);
  await b.waitForFunction((id) => (window as any).veilApp.client(id)?.members.length === 2, roomId, { timeout: 15000 });
  await b.click("#toggleMembers");

  const digitsOf = async (p: Page) => (await p.$$eval("#safetyNumber span", (s) => s.map((x) => x.textContent).join(""))) ?? "";
  await a.click(`#members li[data-user="${nb}"] .verify`);
  await a.waitForSelector("#safetyNumber span");
  await b.click(`#members li[data-user="${na}"] .verify`);
  await b.waitForSelector("#safetyNumber span");
  const [da, db] = [await digitsOf(a), await digitsOf(b)];
  check("两人的对话框里安全码相同（60 位），并有二维码", da === db && /^\d{60}$/.test(da) && (await a.isVisible("#safetyDialog .qr svg")), da);
  if (SHOTS) await a.screenshot({ path: `${SHOTS}/safety-dialog.png` });

  await a.click("#toggleVerified");
  await a.waitForSelector("#trustBadge.verified");
  await a.click("#safetyDialog button:has-text('关闭')");
  const shield = await a.isVisible(`#members li[data-user="${nb}"] .trust-ico.ok`);
  check("标记已验证：成员名旁出现盾牌，按钮写「已验证」", shield && /已验证/.test((await a.textContent(`#members li[data-user="${nb}"] .verify`)) ?? ""));
  if (SHOTS) await a.screenshot({ path: `${SHOTS}/safety-members.png` });

  // B opens the link A's QR code holds (as a phone's camera app would).
  await b.click("#safetyDialog button:has-text('关闭')");
  await b.evaluate((h) => (location.hash = h), `verify=${[na, nb].sort().join(".")}.${da}`);
  await b.waitForSelector("#scanResult.ok", { timeout: 10000 });
  // A link can come from anyone, so it does not mark by itself: the person
  // presses the button once they know they scanned it in person.
  await b.waitForSelector("#linkHint", { timeout: 5000 });
  await new Promise((r) => setTimeout(r, 500));
  const stillUnverified = await b.isVisible("#trustBadge.unverified");
  await b.click("#toggleVerified");
  await b.waitForSelector("#trustBadge.verified", { timeout: 5000 });
  check("打开对方二维码里的链接：显示一致，但不自动标记，提示后由本人点「标记为已验证」", stillUnverified);
  await b.click("#safetyDialog button:has-text('关闭')");
  // A wrong code (e.g. a swapped key on one side) shows a mismatch.
  const bad = da.slice(0, 59) + ((Number(da[59]) + 1) % 10);
  await b.evaluate((h) => (location.hash = h), `verify=${[na, nb].sort().join(".")}.${bad}`);
  await b.waitForSelector("#scanResult.bad", { timeout: 10000 });
  check("安全码不一致：明确提示", ((await b.textContent("#scanResult")) ?? "").includes("不一致"));
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/safety-mismatch.png` });
  await b.click("#safetyDialog button:has-text('关闭')");

  // Scanning with the camera. The camera is replaced by a canvas showing
  // the QR code from this very dialog (both sides' codes hold the same link).
  await b.click(`#members li[data-user="${na}"] .verify`);
  await b.waitForSelector("#safetyDialog .qr svg");
  await b.click("#toggleVerified"); // take the mark back first
  await b.waitForSelector("#trustBadge.unverified");
  // A string, not a function: tsx would add helpers the page does not have.
  await b.evaluate(`(async () => {
    const svg = document.querySelector("#safetyDialog .qr svg").outerHTML;
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 480;
    const g = canvas.getContext("2d");
    setInterval(() => {
      g.fillStyle = "#777";
      g.fillRect(0, 0, 480, 480);
      g.fillStyle = "#fff";
      g.fillRect(50, 50, 380, 380);
      g.drawImage(img, 60, 60, 360, 360);
    }, 100);
    const stream = canvas.captureStream(10);
    navigator.mediaDevices.getUserMedia = async () => stream;
  })()`);
  await b.click("#scanSafety");
  const camOk = await b.waitForSelector("#scanResult.ok", { timeout: 15000 }).then(() => true, () => false);
  const reVerified = await b.waitForSelector("#trustBadge.verified", { timeout: 5000 }).then(() => true, () => false);
  check("用摄像头扫对方的二维码：一致，自动标记为已验证", camOk && reVerified);
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/safety-scanned.png` });
  await b.click("#safetyDialog button:has-text('关闭')");

  // A key alert shows in the members panel and above the chat.
  await a.evaluate(`veilApp.device.importVerified([[${JSON.stringify(nb)}, ${JSON.stringify(Buffer.alloc(32, 7).toString("base64"))}]])`);
  await a.waitForSelector("#keyChangedBanner", { timeout: 5000 });
  const panelAlert = await a.isVisible("#keyChangedNotice");
  const icon = await a.isVisible(`#members li[data-user="${nb}"] .trust-ico.bad`);
  check("身份密钥异常：聊天上方和成员列表都有提醒", panelAlert && icon);
  if (SHOTS) await a.screenshot({ path: `${SHOTS}/safety-alert.png` });
  await a.click(`#members li[data-user="${nb}"] .verify`);
  await a.waitForSelector("#keyAlert");
  check("对话框里解释异常，不能再标记已验证", await a.isDisabled("#toggleVerified"));
  if (SHOTS) await a.screenshot({ path: `${SHOTS}/safety-alert-dialog.png` });

  check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
}

unit();
if (!process.argv.includes("--unit")) {
  await nodePart();
  await browserPart();
}
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
