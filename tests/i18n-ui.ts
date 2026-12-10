// The interface in English (web/i18n): a browser set to English gets English everywhere, the switch on the sign-in page
// and in the profile changes it at once and is remembered, and the server answers in the page's language.
// tests/i18n.ts checks that every message has a translation; this one checks that the pages really show it.
// Run: npm run build && npm run dev, then npm run test:i18n-ui
import { chromium, type BrowserContext, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: `${SHOTS}/${name}.png` }));

// Chinese left on the page: visible text, and the attributes people read (tooltips, placeholders, labels).
// The language switch names each language in itself, so its options do not count.
const leftovers = (p: Page) =>
  p.evaluate(() => {
    const cjk = /[　-〿一-鿿＀-￯]/;
    const found = new Set<string>();
    for (const line of document.body.innerText.split("\n")) if (cjk.test(line) && line.trim() !== "中文") found.add(line.trim().slice(0, 60));
    for (const el of document.querySelectorAll("*")) {
      if (el.closest("#langSelect")) continue;
      for (const a of ["title", "placeholder", "aria-label", "alt"]) {
        const v = el.getAttribute(a);
        if (v && cjk.test(v)) found.add(`${a}=${v.slice(0, 60)}`);
      }
    }
    return [...found];
  });

async function open(ctx: BrowserContext) {
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return p;
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "en-US" });
  const p = await open(ctx);
  p.on("pageerror", (e) => errors.push(e.message));
  const ready = (v: string, page = p) => page.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const clean = async (name: string) => {
    const left = await leftovers(p);
    check(name, left.length === 0, left.slice(0, 5).join(" | "));
  };

  // ---- before signing in ----
  await p.goto(`${BASE}/`);
  await ready("auth");
  check("英文浏览器：<html lang> 是 en，语言选择停在「跟随浏览器」", (await p.getAttribute("html", "lang")) === "en" && (await p.inputValue("#langSelect")) === "");
  await clean("英文浏览器：登录页没有中文");
  await shot(p, "en-auth");

  await p.selectOption("#langSelect", "zh");
  check("登录页切到中文：马上生效", (await p.getAttribute("html", "lang")) === "zh-CN" && /注册|创建/.test(await p.innerText("#register")));
  await p.reload();
  await ready("auth");
  check("刷新后仍是中文（记住了选择）", (await p.inputValue("#langSelect")) === "zh" && (await leftovers(p)).length > 0);
  await p.selectOption("#langSelect", "");
  await clean("改回「跟随浏览器」：又是英文");

  // ---- sign up, the recovery phrase, the guide ----
  await p.fill("#regDisplayName", "Robin");
  await p.click("#register");
  await ready("phrase");
  await clean("恢复密钥页没有中文");
  await shot(p, "en-phrase");
  await p.check("#phraseSaved");
  await p.click("#phraseDone");
  await ready("chat");
  await p.waitForSelector("#guide");
  await clean("新手引导第一步没有中文");
  await shot(p, "en-guide");
  for (let i = 0; i < 3; i++) {
    await p.click("#guideNext");
    await clean(`新手引导第 ${i + 2} 步没有中文`);
  }
  await p.click("#guideSkip").catch(() => p.click("#guideNext"));

  // ---- a group, messages, system lines ----
  await p.click("#newRoom");
  await p.fill("#newRoomName", "Launch");
  await p.click("#createRoom");
  await p.waitForSelector("#text");
  await p.fill("#text", "hello");
  await p.click("#send");
  await p.waitForFunction(() => document.querySelector("#log")?.textContent?.includes("hello"));
  await clean("聊天界面（含系统提示、日期、输入框）没有中文");
  await shot(p, "en-chat");

  // ---- every panel ----
  const panels: [string, string][] = [
    ["#toggleMembers", "成员面板"],
    ["#openFiles", "图片和文件"],
    ["#openTasks", "待办"],
    ["#searchRoom", "群内搜索"],
    ["#profileBtn", "个人资料"],
    ["#devicesBtn", "我的设备"],
    ["#notifyBtn", "通知与安装"],
    ["#aiSettingsBtn", "AI 设置"],
    ["#adminBtn", "管理面板"],
    ["#favoritesBtn", "收藏"],
    ["#searchAll", "全部搜索"],
    ["#scanBtn", "扫一扫"],
  ];
  for (const [sel, name] of panels) {
    if (!(await p.isVisible(sel))) {
      // Tucked into the title bar's "more" menu on a narrow title bar.
      if (await p.isVisible("#moreBtn")) await p.click("#moreBtn");
    }
    if (!(await p.isVisible(sel))) {
      check(`${name}：找得到入口`, false, sel);
      continue;
    }
    await p.click(sel);
    await p.waitForTimeout(400);
    await clean(`${name}没有中文`);
    await shot(p, `en-${sel.slice(1)}`);
    await p.reload();
    await ready("chat");
    await p.click("#rooms >> text=Launch");
    await p.waitForSelector("#text");
  }

  // ---- the switch in the profile ----
  await p.click("#profileBtn");
  await p.selectOption("#langSelect", "zh");
  check("个人资料里切到中文：界面马上变中文", (await p.getAttribute("html", "lang")) === "zh-CN" && (await leftovers(p)).length > 5);
  await p.selectOption("#langSelect", "en");
  await clean("再切回 English：没有中文");

  // ---- the server answers in the page's language ----
  const err = (lang: string) =>
    p.evaluate(async (lang) => {
      document.cookie = `veil_lang=${lang}; path=/`;
      const r = await fetch("/api/rooms/nosuchroom000/links");
      return (await r.text()).slice(0, 200);
    }, lang);
  const [en, zh] = [await err("en"), await err("zh")];
  const cjk = /[一-鿿]/;
  check("服务器报错跟着页面语言：英文页面收到英文，中文页面收到中文", !cjk.test(en) && cjk.test(zh), `${en} / ${zh}`);

  // ---- a Chinese browser still gets Chinese ----
  const zhCtx = await browser.newContext({ locale: "zh-CN" });
  const z = await zhCtx.newPage();
  await z.goto(`${BASE}/`);
  await ready("auth", z);
  check("中文浏览器：默认中文", (await z.getAttribute("html", "lang")) === "zh-CN" && (await leftovers(z)).length > 3);
  // Any other language falls back to English.
  const frCtx = await browser.newContext({ locale: "fr-FR" });
  const f = await frCtx.newPage();
  await f.goto(`${BASE}/`);
  await ready("auth", f);
  check("其他语言的浏览器：用英文", (await f.getAttribute("html", "lang")) === "en" && (await leftovers(f)).length === 0);

  check("页面没有报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
