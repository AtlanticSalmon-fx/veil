// Adding a new device by asking an existing one, when things go wrong the way
// they do on phones: the connection drops while waiting, the page is frozen in
// the background, the approval answer is lost (and the app restarted), the
// device was removed and asks again, the request is denied or cancelled. Also
// logging in again with the passkey on a device that was added this way.
// The passkey is copied between browser contexts with CDP to stand in for
// passkey sync (as in tests/device-request.ts).
// Run: npm run build && npm run dev, then npm run test:device-join
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const ready = (p: Page, v: string, timeout = 20000) =>
  p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout });
const view = (p: Page) => p.evaluate(() => (window as any).veilReady as string);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
const errors: string[] = [];
// Devices whose login ends on purpose below: their requests may get 401 until they log in again.
const loggedOut = new Set(["手机B", "手机E"]);
// What the network faults below cause on purpose: not page errors.
const expected = /ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_NETWORK_CHANGED|ERR_FAILED|Failed to fetch|NetworkError|WebSocket|status of 410/;

interface Dev {
  ctx: BrowserContext;
  page: Page;
  cdp: CDPSession;
  authenticatorId: string;
}

async function open(viewport: { width: number; height: number }, who: string): Promise<Dev> {
  const ctx = await browser.newContext({ viewport, locale: "zh-CN" });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  page.on("pageerror", (e) => errors.push(`${who}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !expected.test(m.text()) && !(loggedOut.has(who) && /status of 401/.test(m.text())) && errors.push(`${who}: ${m.text()}${m.location()?.url ? ` (${m.location().url})` : ""}`));
  const d = { ctx, page, cdp, authenticatorId };
  all.push(d);
  return d;
}

// Every device here holds a copy of one passkey. The server rejects a
// signature counter that goes backwards (a cloned key), as with real synced
// passkeys whose counter stays in step: before a device uses it, give it the
// copy with the highest counter.
const all: Dev[] = [];
async function syncPasskey(d: Dev) {
  let best: any;
  for (const x of all) {
    if (x.ctx.pages().length === 0) continue;
    const { credentials } = await x.cdp.send("WebAuthn.getCredentials", { authenticatorId: x.authenticatorId }).catch(() => ({ credentials: [] as any[] }));
    for (const c of credentials) if (!best || c.signCount > best.signCount) best = c;
  }
  if (!best) return;
  await d.cdp.send("WebAuthn.clearCredentials", { authenticatorId: d.authenticatorId });
  await d.cdp.send("WebAuthn.addCredential", { authenticatorId: d.authenticatorId, credential: best });
}

// The computer: registers, so it holds the identity key and can approve.
const pc = await open({ width: 1100, height: 760 }, "电脑");
await pc.page.goto(`${BASE}/`);
await ready(pc.page, "auth");
await pc.page.fill("#regDisplayName", "小林");
await pc.page.click("#register");
await ready(pc.page, "phrase");
await pc.page.check("#phraseSaved");
await pc.page.click("#phraseDone");
await ready(pc.page, "chat");
await pc.page.click("#guideSkip");

/** A phone with the same passkey (as if synced), logged in, at "add this browser". */
async function phone(who: string): Promise<Dev> {
  const d = await open({ width: 390, height: 780 }, who);
  await d.page.goto(`${BASE}/`);
  await ready(d.page, "auth");
  await login(d, "unlock");
  return d;
}

async function login(d: Dev, then: string) {
  await syncPasskey(d);
  await d.page.click("#login");
  await ready(d.page, then);
}

/** Ask for approval and wait until the code shows on the phone. */
async function ask(d: Dev) {
  await d.page.click("#requestApproval");
  await d.page.waitForSelector("#requestCode", { timeout: 15000 }).catch(async (e) => {
    console.log("请求确认没有出安全码：", ((await d.page.textContent("body").catch(() => "")) ?? "").replace(/\s+/g, " ").slice(0, 400));
    throw e;
  });
}

async function openDevices() {
  if (!(await pc.page.isVisible("#devicesPanel"))) await pc.page.click("#devicesBtn");
  await pc.page.waitForSelector("#devicesPanel");
}

/** The request as the computer shows it, once its code is there. */
async function pcCode(timeout = 15000) {
  await pc.page.waitForSelector("#devicesPanel .pending .code[data-view=code]", { timeout });
  return ((await pc.page.textContent("#devicesPanel .pending .code")) ?? "").trim();
}

async function phoneCode(d: Dev) {
  await d.page.waitForSelector("#codeMatch", { timeout: 15000 });
  return ((await d.page.textContent("#requestCode")) ?? "").trim();
}

async function activeDevices(): Promise<string[]> {
  await openDevices();
  await pc.page.evaluate("veilApp.refreshLinks()");
  return pc.page.$$eval("#deviceList li[data-device]", (els) => els.map((e) => e.getAttribute("data-device")!));
}

async function approve() {
  await pc.page.click("#devicesPanel .pending .approve");
  await pc.page.waitForSelector("#devicesPanel .pending", { state: "detached", timeout: 10000 });
}

/** Both sides say the codes match; the phone goes into the chat. */
async function bothConfirm(d: Dev) {
  const code = await phoneCode(d);
  const codePc = await pcCode();
  await d.page.click("#codeMatch");
  await approve();
  await ready(d.page, "chat");
  return code === codePc;
}

/** The phone's own device id, as it signs in with it. */
const deviceId = (d: Dev) => d.page.evaluate(() => (window as any).veilApp.device?.id as string);

async function removeOnPc(id: string) {
  await syncPasskey(pc);
  await openDevices();
  const btn = pc.page.locator(`#deviceList li[data-device="${id}"] .revoke`);
  await btn.click();
  await btn.click();
  await pc.page.waitForSelector(`#deviceList li[data-device="${id}"]`, { state: "detached", timeout: 15000 });
}

/** Lose the first approval answer the phone gets, as a dropped connection would. */
async function loseApproval(d: Dev, onLost?: () => void) {
  let lost = false;
  await d.page.route("**/api/devices/links/*/poll", async (route) => {
    const res = await route.fetch();
    const body = await res.text();
    if (!lost && body.includes('"approved"')) {
      lost = true;
      onLost?.();
      return route.abort("connectionreset");
    }
    return route.fulfill({ response: res, body });
  });
  return () => lost;
}

// ---- 1. The phone loses its connection while waiting ---------------------------------
{
  const a = await phone("手机A");
  await ask(a);
  const code = await phoneCode(a);
  const codePc = await pcCode();
  await a.ctx.setOffline(true);
  await a.page.click("#codeMatch");
  await approve();
  await sleep(7000);
  const stillWaiting = (await view(a.page)) === "unlock" && (await a.page.isVisible("#requestCode")) && !(await a.page.isVisible("#requestApproval"));
  await a.ctx.setOffline(false);
  await ready(a.page, "chat");
  check("等待确认时断网：不报错、继续等，联网后自动进入聊天", code === codePc && stillWaiting, `断网时仍在等：${stillWaiting}`);

  // ---- 2. The computer was offline when the request came --------------------------------
  const b = await phone("手机B");
  await pc.ctx.setOffline(true);
  await ask(b);
  await sleep(4000);
  await pc.ctx.setOffline(false);
  const t0 = Date.now();
  const codeB = await pcCode(30000).catch(() => "");
  check("已有设备断网时来的请求：联网后自动弹出", !!codeB, `${Math.round((Date.now() - t0) / 1000)} 秒后`);

  // ...and the phone is put in the background (frozen) while the computer approves.
  await phoneCode(b);
  const frozen = await b.cdp.send("Page.setWebLifecycleState", { state: "frozen" }).then(
    () => true,
    () => false,
  );
  await approve();
  await sleep(4000);
  if (frozen) await b.cdp.send("Page.setWebLifecycleState", { state: "active" });
  await b.page.click("#codeMatch");
  await ready(b.page, "chat");
  check("新设备在后台（页面被冻结）时那边确认了：回到前台点「一致」就进入聊天", true, frozen ? "" : "（这个 Chrome 不能冻结页面，只测了确认后再点一致）");

  // ---- 3. Logging in again with the passkey on a device added this way ------------------
  await b.page.goto("about:blank");
  await b.ctx.clearCookies();
  await b.page.goto(`${BASE}/`);
  await ready(b.page, "auth");
  await login(b, "chat");
  check("这样添加的设备退出后用 passkey 登录：直接进入聊天，不用再确认", true);

  // ---- 4. The approval answer is lost; the page keeps running ---------------------------
  const c = await phone("手机C");
  const before = await activeDevices();
  const wasLost = await loseApproval(c);
  await ask(c);
  const same = await bothConfirm(c).catch(() => false);
  const after = await activeDevices();
  check("确认的答复丢了一次：新设备自己再取，进入聊天", same && wasLost() && after.length === before.length + 1, `丢了：${wasLost()}，设备数 ${before.length}→${after.length}`);

  // ---- 5. The answer is lost and the app restarts before it asks again ------------------
  const d = await phone("手机D");
  const beforeD = await activeDevices();
  let reloaded: Promise<unknown> | undefined;
  await loseApproval(d, () => (reloaded = d.page.reload()));
  await ask(d);
  await phoneCode(d);
  await pcCode();
  await d.page.click("#codeMatch");
  await approve();
  await d.page.waitForFunction(() => true);
  for (let i = 0; i < 50 && !reloaded; i++) await sleep(200);
  await reloaded;
  await d.page.unroute("**/api/devices/links/*/poll");
  await ready(d.page, "unlock");
  await ask(d);
  const sameD = await bothConfirm(d).catch(() => false);
  const afterD = await activeDevices();
  check(
    "答复丢了、App 重开后再请求：再确认一次就进入聊天，不报「已经登记过」，也不多出一台设备",
    sameD && afterD.length === beforeD.length + 1,
    `设备数 ${beforeD.length}→${afterD.length}`,
  );

  // ---- 6. Half-added (answer lost, app restarted), removed on the computer, asks again --
  const e = await phone("手机E");
  const beforeE = await activeDevices();
  let reloadedE: Promise<unknown> | undefined;
  await loseApproval(e, () => (reloadedE = e.page.reload()));
  await ask(e);
  await phoneCode(e);
  await pcCode();
  await e.page.click("#codeMatch");
  await approve();
  for (let i = 0; i < 50 && !reloadedE; i++) await sleep(200);
  await reloadedE;
  await e.page.unroute("**/api/devices/links/*/poll");
  await ready(e.page, "unlock");
  const halfAdded = (await activeDevices()).filter((x) => !beforeE.includes(x));
  if (halfAdded.length === 1) await removeOnPc(halfAdded[0]);
  // Removing it ended its login too: the phone says so and goes back to log in.
  await e.page.click("#requestApproval");
  await ready(e.page, "auth");
  const said = ((await e.page.textContent("#authError").catch(() => "")) ?? "").trim();
  check("被移除后点「请求确认」：说明要重新登录，回到登录页（不是只报 not logged in）", said.includes("重新登录"), said);
  await login(e, "unlock");
  await ask(e);
  const sameE = await bothConfirm(e).catch(() => false);
  const newId = await deviceId(e);
  check(
    "确认了一半的设备在电脑上移除后再请求：自动换新密钥，确认后进入聊天",
    halfAdded.length === 1 && sameE && !!newId && newId !== halfAdded[0],
    `移除的 ${halfAdded[0]?.slice(0, 8)}，新的 ${newId?.slice(0, 8)}`,
  );

  // ---- 7. A device removed while it is open: added again from scratch -------------------
  const idA = await deviceId(a);
  // Its login ends with the removal: what the page had already asked for in
  // the background (it refreshes the pending requests after the step above)
  // may come back 401 before it hears that it was removed.
  loggedOut.add("手机A");
  await removeOnPc(idA);
  await ready(a.page, "revoked", 30000);
  await a.page.click("#revokedView button");
  await ready(a.page, "auth");
  await login(a, "unlock");
  await ask(a);
  const sameA = await bothConfirm(a).catch(() => false);
  const idA2 = await deviceId(a);
  check("开着的设备被移除后：重新登录、再请求确认，作为新设备加入", sameA && !!idA2 && idA2 !== idA);

  // ---- 8. Denied, then asked again; cancelled ---------------------------------------
  const f = await phone("手机F");
  await ask(f);
  await pcCode();
  await pc.page.click("#devicesPanel .pending .deny");
  await f.page.waitForSelector("#unlockView .err", { timeout: 15000 });
  const deniedText = (await f.page.textContent("#unlockView .err")) ?? "";
  await ask(f);
  const sameF = await bothConfirm(f).catch(() => false);
  check("被拒绝后新设备上说清楚，可以重新请求并成功加入", deniedText.includes("拒绝") && sameF, deniedText);

  const g = await phone("手机G");
  await ask(g);
  await pcCode();
  await g.page.click("#unlockView button.link:has-text('取消')");
  await pc.page.waitForSelector("#devicesPanel .pending", { state: "detached", timeout: 15000 }).catch(() => {});
  await pc.page.evaluate("veilApp.refreshLinks()");
  const left = await pc.page.locator("#devicesPanel .pending").count();
  check("新设备取消请求后，已有设备上的待确认请求消失", left === 0 && (await g.page.isVisible("#requestApproval")), `剩 ${left} 个`);
  await ask(g);
  const sameG = await bothConfirm(g).catch(async (e) => {
    console.log(String(e).split("\n").slice(0, 8).join("\n"));
    console.log("手机:", ((await g.page.textContent("#unlockView")) ?? "").replace(/\s+/g, " ").slice(0, 300));
    console.log("电脑:", ((await pc.page.textContent("#devicesPanel").catch(() => "无窗口")) ?? "").replace(/\s+/g, " ").slice(0, 300));
    return false;
  });
  check("取消后重新请求可以正常加入", sameG);

  for (const x of [a, b, c, d, e, f, g]) await x.ctx.close();
}

check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
