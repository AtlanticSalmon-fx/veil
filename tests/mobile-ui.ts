// The phone layout through the real page, in touch-emulated Chrome
// (docs/mobile-audit.md, M1, M2, M6, M7):
//   - going back (the Android back button, the iOS back swipe) closes what is
//     on top, then the chat, and stays inside Veil
//   - Enter is a new line on a touch screen; the button sends
//   - with the keyboard up the chat keeps to the visible height, hides the
//     pin and notice bars, and keeps the newest message in view
// The real on-screen keyboard cannot be emulated: it is stood in for by
// shrinking the visible height, which is what Android Chrome does with
// interactive-widget=resizes-content.
// Run: npm run build && npm run dev, then CHROME_PATH=... npm run test:mobile-ui
import { chromium, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN" });
  await ctx.addInitScript("globalThis.__name = (f) => f"); // tsx wraps inner functions in __name()
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const active = () => p.evaluate(() => (window as any).veilApp.ui.activeId as string);
  const back = async () => {
    await p.goBack();
    await sleep(250);
  };
  const li = (text: string) => `#log li[data-id]:has(.bubble:has-text("${text}"))`;

  // A page before Veil, so that "left Veil" is something that can happen.
  await p.goto(`${BASE}/manifest.webmanifest`);
  await p.goto(`${BASE}/`);
  await ready("auth");
  await p.fill("#regDisplayName", "林夏");
  await p.tap("#register");
  await ready("phrase");
  await confirmPhrase(p);
  await ready("chat");
  await p.tap("#guideSkip");
  await p.tap("#newRoom");
  await p.fill("#newRoomName", "手机测试");
  await p.tap("#createRoom");
  await p.waitForFunction(() => document.querySelector("#roomTitle")?.textContent === "手机测试");
  const room = await active();
  await p.waitForSelector("#text:not([disabled])");

  // ---- Enter ----
  await p.fill("#text", "第一行");
  await p.press("#text", "Enter");
  await p.keyboard.type("第二行");
  await sleep(300);
  check("触屏上回车是换行，不发送", (await p.inputValue("#text")) === "第一行\n第二行" && (await p.locator("#log li[data-id].text").count()) === 0, JSON.stringify(await p.inputValue("#text")));
  await p.tap("#send");
  await p.waitForSelector(li("第一行"));
  check("点发送按钮发出，两行都在", ((await p.textContent(`${li("第一行")} .text`)) ?? "").includes("第一行\n第二行"));
  for (let i = 1; i <= 14; i++) {
    await p.fill("#text", `消息 ${i}`);
    await p.tap("#send");
  }
  await p.waitForSelector(li("消息 14"));

  // ---- back ----
  await back();
  check("在群里按返回：回到群列表，没有离开 Veil", (await active()) === "" && p.url().startsWith(`${BASE}/`) && !p.url().includes("manifest") && (await p.isVisible("#rooms")), p.url());
  await p.tap(`#rooms li[data-room="${room}"]`);
  await p.waitForSelector("#log li[data-id]");
  await p.tap("#toggleMembers");
  await p.waitForSelector("#membersPanel");
  await back();
  check("成员面板开着按返回：只关面板，还在群里", !(await p.isVisible("#membersPanel")) && (await active()) === room);
  await p.tap("#openTasks");
  await p.waitForSelector("#tasksPanel");
  await back();
  check("底部弹窗开着按返回：只关弹窗", !(await p.isVisible("#tasksPanel")) && (await active()) === room);
  // Closed in the page, not by going back: its history entry must go too.
  await p.tap("#openTasks");
  await p.waitForSelector("#tasksPanel");
  await p.tap("#tasksPanel button:has-text('关闭')");
  await p.tap("#moreBtn");
  await p.tap("#searchRoom");
  await p.waitForSelector("#searchPanel");
  await p.tap("#searchPanel button:has-text('关闭')");
  await sleep(300);
  await back();
  check("用关闭按钮关过的弹窗不留历史：再按一次返回就回到列表", (await active()) === "" && (await p.isVisible("#rooms")), `active=${await active()}`);
  // The page's own back arrow, with a panel still open above the chat.
  await p.tap(`#rooms li[data-room="${room}"]`);
  await p.waitForSelector("#log li[data-id]");
  await p.tap("#toggleMembers");
  await p.waitForSelector("#membersPanel");
  await p.tap("#membersPanel button:has-text('关闭')");
  await p.tap(".back");
  await sleep(300);
  check("界面上的返回箭头回到列表", (await active()) === "" && (await p.isVisible("#rooms")));
  await p.tap("#profileBtn");
  await p.waitForSelector("#profilePanel");
  await back();
  check("列表上的弹窗开着按返回：关弹窗，留在列表", !(await p.isVisible("#profilePanel")) && (await p.isVisible("#rooms")) && p.url().startsWith(`${BASE}/`) && !p.url().includes("manifest"), p.url());
  await p.reload();
  await ready("chat");
  check("刷新后还在登录状态，停在群列表", (await active()) === "" && (await p.isVisible("#rooms")));

  // ---- keyboard ----
  await p.tap(`#rooms li[data-room="${room}"]`);
  await p.waitForSelector(li("消息 14"));
  await p.tap(`${li("消息 3")} .bubble`);
  await p.tap(`${li("消息 3")} .pin-btn`);
  await p.waitForSelector("#pinBar");
  await p.tap(`${li("消息 14")} .bubble`);
  await sleep(300);
  const seen = () =>
    p.evaluate(() => {
      const r = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      const last = [...document.querySelectorAll("#log li[data-id] .bubble")].pop()!.getBoundingClientRect();
      const scroll = r(".scroll");
      return {
        appH: getComputedStyle(document.documentElement).getPropertyValue("--app-h").trim(),
        kb: document.documentElement.classList.contains("kb"),
        shell: Math.round(r(".shell").height),
        headTop: Math.round(r(".main > .head").top),
        composerBottom: Math.round(r(".composer").bottom),
        pin: !!document.querySelector("#pinBar")?.getClientRects().length,
        lastInView: last.bottom <= scroll.bottom + 1 && last.top >= scroll.top - 1,
        messages: Math.round(scroll.height),
        inner: innerHeight,
      };
    });
  const before = await seen();
  check("键盘没弹出：聊天占满可见高度，置顶条在，最新消息在视野里", before.appH === "844px" && !before.kb && before.shell === 844 && before.pin && before.lastInView, JSON.stringify(before));
  await p.tap("#text");
  await p.setViewportSize({ width: 390, height: 844 - 336 });
  await sleep(400);
  const up = await seen();
  check(
    "键盘弹出：聊天缩到可见高度，顶栏还在顶上，输入栏贴着键盘",
    up.appH === "508px" && up.kb && up.shell === 508 && up.headTop === 0 && up.composerBottom <= 508,
    JSON.stringify(up),
  );
  check("键盘弹出：置顶条收起，最新消息仍在视野里", !up.pin && up.lastInView, JSON.stringify(up));
  await p.setViewportSize({ width: 390, height: 844 });
  await sleep(400);
  const down = await seen();
  check("键盘收起：恢复原样", down.appH === "844px" && !down.kb && down.pin && down.lastInView, JSON.stringify(down));

  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
