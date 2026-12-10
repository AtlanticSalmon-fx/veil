// A new device that logs in with a synced passkey (no recovery key) asks an
// existing device to approve it. The new device says where to go; the existing
// device opens the request by itself.
// Run: npm run build && npm run dev, then npm run test:device-request
import { chromium, type BrowserContext, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: `${SHOTS}/${name}.png` }));
const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
const errors: string[] = [];

async function open(viewport: { width: number; height: number }, who: string) {
  const ctx: BrowserContext = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  page.on("pageerror", (e) => errors.push(`${who}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${who}: ${m.text()}`));
  return { page, cdp, authenticatorId };
}

// The computer: registers, so it holds the identity key.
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

// The phone: the same passkey (as if synced), nothing else.
const phone = await open({ width: 390, height: 780 }, "手机");
const { credentials } = await pc.cdp.send("WebAuthn.getCredentials", { authenticatorId: pc.authenticatorId });
for (const credential of credentials) await phone.cdp.send("WebAuthn.addCredential", { authenticatorId: phone.authenticatorId, credential });
await phone.page.goto(`${BASE}/`);
await ready(phone.page, "auth");
await phone.page.click("#login");
await ready(phone.page, "unlock");
await phone.page.click("#requestApproval");
await phone.page.waitForSelector("#requestCode");
const steps = (await phone.page.textContent("#unlockView")) ?? "";
await shot(phone.page, "phone-waiting");
check(
  "新设备说清楚：安全码不用填，去已登录的设备上点哪里",
  steps.includes("不用填") && steps.includes("左下角") && steps.includes("安全码一致，添加") && (await phone.page.locator("#requestSteps li").count()) === 3,
);

// The computer shows the request without anyone clicking the devices icon;
// the code appears on both once both sides have sent their random values.
await pc.page.waitForSelector("#devicesPanel .pending .code[data-view=code]", { timeout: 15000 });
const codePc = ((await pc.page.textContent("#devicesPanel .pending .code")) ?? "").trim();
await phone.page.waitForSelector("#codeMatch", { timeout: 15000 });
const code = ((await phone.page.textContent("#requestCode")) ?? "").trim();
await shot(pc.page, "pc-popup");
await shot(phone.page, "phone-compare");
check("已登录的设备自动弹出待确认的请求，安全码和新设备上一样", /^\d{4} \d{4}$/.test(code) && code === codePc, code);

// Closed without answering: the badge stays, and it does not pop up again by itself.
await pc.page.click("#devicesPanel button:has-text('关闭')");
await pc.page.evaluate("veilApp.refreshLinks()");
await pc.page.waitForTimeout(300);
const badge = ((await pc.page.textContent("#devicesBtn .count")) ?? "").trim();
check("关掉窗口后不会反复弹出，设备图标上留着数字", !(await pc.page.isVisible("#devicesPanel")) && badge === "1", `数字 ${badge}`);

// Reloading the computer brings it back (a request that was already waiting).
await pc.page.reload();
await ready(pc.page, "chat");
await pc.page.waitForSelector("#devicesPanel .pending .approve", { timeout: 15000 });
check("刷新页面后，还在等的请求会再弹出来", true);
await pc.page.click("#devicesPanel .pending .approve");
await pc.page.waitForTimeout(3000);
check("只在已有设备上确认还不够：新设备上也要点「一致」", await phone.page.isVisible("#codeMatch"));
await phone.page.click("#codeMatch");
await ready(phone.page, "chat");
check("确认后新设备自动进入聊天", await phone.page.isVisible("#rooms"));
await shot(phone.page, "phone-in");

check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
