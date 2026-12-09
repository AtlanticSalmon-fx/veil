// First-run guide and recovery-key care: the reminder in the profile, and stopping a recovery key from being sent as a
// chat message.
// Run: npm run build && npm run dev, then npm run test:onboarding
import { chromium, type Page } from "playwright-core";
import { containsRecoveryPhrase, newRecoveryPhrase } from "../src/shared/recovery.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: `${SHOTS}/${name}.png` }));

function unit() {
  const phrase = newRecoveryPhrase();
  const swapped = phrase.split(" ");
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  check(
    "能认出消息里的恢复密钥（带序号、换行、大写也行）",
    containsRecoveryPhrase(phrase) &&
      containsRecoveryPhrase(`我的密钥：\n${phrase.split(" ").map((w, i) => `${i + 1}. ${w.toUpperCase()}`).join("\n")}\n别告诉别人`),
  );
  check(
    "普通消息不会误拦：23 个词、普通英文",
    !containsRecoveryPhrase(phrase.split(" ").slice(0, 23).join(" ")) &&
      !containsRecoveryPhrase("the quick brown fox jumps over the lazy dog and then it goes home to sleep for a long time because it is very tired today ok") &&
      !containsRecoveryPhrase("下午三点开会"),
    swapped.length + " 词",
  );
}

async function browserPart() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
  const p: Page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const text = async (sel: string) => ((await p.textContent(sel)) ?? "").trim();

  await p.goto(`${BASE}/`);
  await ready("auth");
  await p.fill("#regDisplayName", "小林");
  await p.click("#register");
  await ready("phrase");
  const words = await p.locator("#phrase li").allTextContents();
  const me = await text("#newId");
  await shot(p, "phrase");

  check("没勾「我已经抄在纸上了」不能继续", await p.isDisabled("#phraseDone"));
  await p.check("#phraseSaved");
  await p.click("#phraseDone");
  await ready("chat");

  // ---- the guide ----
  await p.waitForSelector("#guide");
  const stepId = () => p.getAttribute("#guide", "data-step");
  check("第一次登录出现引导，从「装到桌面」开始", (await stepId()) === "install" && (await text("#guideCount")) === "1 / 4");
  await shot(p, "guide-1");
  await p.click("#guideNext");
  const s2 = await stepId();
  await shot(p, "guide-2");
  await p.click("#guideNext");
  const s3 = await stepId();
  await shot(p, "guide-3");
  await p.click("#guideNext");
  const s4 = await stepId();
  await shot(p, "guide-4");
  check("四步：装到桌面、开通知、恢复密钥、邀请朋友", s2 === "notify" && s3 === "backup" && s4 === "invite", [s2, s3, s4].join(" / "));
  await p.click("#guideAction");
  await p.waitForSelector("#profilePanel");
  check("「我的邀请链接」打开个人资料；刚注册的人没有备份提醒", (await p.isVisible("#inviteLink")) && !(await p.isVisible("#backupReminder")));
  await p.click("#profilePanel button:has-text('关闭')");
  await p.click("#guideNext"); // 完成
  await p.waitForSelector("#guide", { state: "detached" });
  await p.reload();
  await ready("chat");
  check("点完成后引导消失，刷新也不再出现", !(await p.isVisible("#guide")));

  // Skipping works the same way (as a fresh browser would see it).
  await p.evaluate(`localStorage.removeItem("veil:guide:${me}")`);
  await p.reload();
  await ready("chat");
  await p.waitForSelector("#guide");
  await p.click("#guideSkip");
  await p.reload();
  await ready("chat");
  check("跳过后也不再出现", !(await p.isVisible("#guide")));

  // ---- the reminder in the profile (an account from before this was tracked) ----
  await p.evaluate(`localStorage.removeItem("veil:backup:${me}")`);
  await p.reload();
  await ready("chat");
  await p.click("#profileBtn");
  await p.waitForSelector("#backupReminder");
  await shot(p, "profile-reminder");
  await p.click("#backupDismiss");
  const gone = !(await p.isVisible("#backupReminder"));
  await p.reload();
  await ready("chat");
  await p.click("#profileBtn");
  await p.waitForSelector("#profilePanel");
  check("个人资料里提醒没确认过的人，点「收好了」后不再提醒", gone && !(await p.isVisible("#backupReminder")));
  await p.click("#profilePanel button:has-text('关闭')");

  // ---- a recovery key typed into a chat is not sent ----
  await p.click("#newRoom");
  await p.fill("#newRoomName", "测试群");
  await p.click("#createRoom");
  await p.waitForSelector("#rooms li[data-room]");
  await p.click("#rooms li[data-room]");
  await p.waitForSelector("#text");
  await p.fill("#text", `帮我存一下 ${words.join(" ")}`);
  await p.press("#text", "Enter");
  await p.waitForSelector("#authError");
  const blocked = await text("#authError");
  await shot(p, "send-blocked");
  await p.click("#authError");
  await p.fill("#text", "普通消息 hello world");
  await p.press("#text", "Enter");
  await p.waitForFunction(`[...document.querySelectorAll("#log li")].some((l) => l.textContent.includes("普通消息"))`);
  const log = await text("#log");
  check("把恢复密钥贴进聊天会被拦下，没有发出；普通消息照常", blocked.includes("恢复密钥") && !log.includes(words[0] + " " + words[1]) && log.includes("普通消息"), blocked);
  check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
}

unit();
if (!process.argv.includes("--unit")) await browserPart();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
