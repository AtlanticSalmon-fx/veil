// Phone audit: walks every screen in phone-sized, touch-emulated Chrome, takes a
// screenshot of each and measures what can be measured (tap targets under 44px,
// content wider than the screen, text under 12px, how much of the chat is left
// when the keyboard is up, how long a cold and a warm start take on a slow phone).
// It checks nothing and fails nothing: the output is material for docs/mobile-audit.md.
//
// Run: npm run build && npm run dev, then
//   CHROME_PATH=... npx tsx scripts/mobile-audit.ts <output folder>
//
// What emulation cannot show (the real on-screen keyboard, iOS Safari's toolbars,
// the home indicator, swipe-back, push delivery) is not measured here.
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { confirmPhrase } from "../tests/phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const OUT = process.argv[2] ?? "mobile-audit";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
/** Height a phone keyboard takes (iPhone 14 portrait, with the suggestion bar). */
const KEYBOARD = 336;

type Finding = { screen: string; small: { what: string; w: number; h: number }[]; wide: string[]; tiny: { what: string; px: number }[]; scrollX: boolean };
const findings: Finding[] = [];
const failed: string[] = [];
const numbers: Record<string, unknown> = {};

/** Measured in the page: what a thumb and an eye would have trouble with. */
function measure() {
  const vw = innerWidth, vh = innerHeight;
  const label = (el: Element) => {
    const id = el.id ? `#${el.id}` : "";
    const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
    const text = (el.getAttribute("title") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 16);
    return `${el.tagName.toLowerCase()}${id || cls}${text ? ` “${text}”` : ""}`;
  };
  const shown = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || +s.opacity < 0.05) return false;
    const top = document.elementFromPoint(Math.min(vw - 1, Math.max(0, r.left + r.width / 2)), Math.min(vh - 1, Math.max(0, r.top + r.height / 2)));
    return !!top && (el.contains(top) || top.contains(el));
  };
  const small: { what: string; w: number; h: number }[] = [];
  for (const el of document.querySelectorAll("button, a[href], summary, select, input, textarea, [role=button], #rooms li, .results li, .bubble .re")) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 43.5 || r.height < 43.5) small.push({ what: label(el), w: Math.round(r.width), h: Math.round(r.height) });
  }
  const wide: string[] = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.top < vh && r.bottom > 0 && (r.right > vw + 1 || r.left < -1) && getComputedStyle(el).visibility !== "hidden") {
      if (!el.closest(".sr-only") && !wide.some((w) => w === label(el))) wide.push(label(el));
    }
  }
  const tiny = new Map<string, number>();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const el = walk.currentNode.parentElement;
    if (!el || !walk.currentNode.textContent?.trim() || el.closest(".sr-only") || !shown(el)) continue;
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (px < 12) tiny.set(label(el), px);
  }
  return {
    small,
    wide: wide.slice(0, 12),
    tiny: [...tiny].map(([what, px]) => ({ what, px })),
    scrollX: document.documentElement.scrollWidth > vw + 1,
  };
}

async function shot(p: Page, name: string, opts: { full?: boolean; quiet?: boolean } = {}) {
  await sleep(380); // sheets slide in
  if (opts.full) {
    // Playwright's fullPage screenshot switches touch emulation off for the rest of
    // the run (hover: none stops matching), so grow the viewport instead.
    const size = p.viewportSize()!;
    const tall = await p.evaluate(() => Math.max(...[document.documentElement, ...document.querySelectorAll("#membersPanel, .overlay > .dialog")].map((e) => e.scrollHeight)) + 60);
    await p.setViewportSize({ width: size.width, height: Math.max(size.height, tall) });
    await sleep(200);
    await p.screenshot({ path: `${OUT}/${name}.png` });
    await p.setViewportSize(size);
  } else await p.screenshot({ path: `${OUT}/${name}.png` });
  if (!opts.quiet) findings.push({ screen: name, ...(await p.evaluate(measure)) });
}

/** One step of the walk. A step that fails is reported and the walk goes on. */
async function step(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    failed.push(`${name}: ${String(e).split("\n")[0].slice(0, 200)}`);
    console.error(`  步骤失败 ${name}: ${String(e).split("\n")[0].slice(0, 200)}`);
  }
}

const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 30000 });

async function passkey(ctx: BrowserContext, p: Page) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return cdp;
}

/** Close whatever sheet is open. */
const closeSheet = (p: Page, id: string) => p.tap(`${id} button:has-text('关闭'), ${id} button:has-text('取消') >> nth=0`);

async function main() {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
    args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    headless: true,
  });
  const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "zh-CN", permissions: ["microphone", "camera"] };
  const ctxA = await browser.newContext({ locale: "zh-CN", ...phone, userAgent: IOS_UA });
  const ctxB = await browser.newContext({ locale: "zh-CN", ...phone, viewport: { width: 412, height: 915 }, userAgent: ANDROID_UA });
  const ctxC = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
  // tsx wraps named inner functions in __name(); the page needs one for measure().
  for (const ctx of [ctxA, ctxB, ctxC]) await ctx.addInitScript("globalThis.__name = (f) => f");
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  const c = await ctxC.newPage();
  const cdpA = await passkey(ctxA, a);
  await passkey(ctxB, b);
  await passkey(ctxC, c);
  const ids: string[] = [];

  // ---- before login ----
  await a.goto(`${BASE}/`);
  await ready(a, "auth");
  await shot(a, "01-auth");
  await shot(a, "01-auth-full", { full: true, quiet: true });
  await step("auth keyboard", async () => {
    await a.tap("#regDisplayName");
    await a.setViewportSize({ width: 390, height: 844 - KEYBOARD });
    await shot(a, "02-auth-keyboard");
    await a.setViewportSize({ width: 390, height: 844 });
  });
  await a.fill("#regDisplayName", "林夏");
  await a.tap("#register");
  await ready(a, "phrase");
  ids.push((await a.textContent("#newId")) ?? "");
  await shot(a, "03-phrase");
  await shot(a, "03-phrase-full", { full: true, quiet: true });
  numbers.phrasePageHeight = await a.evaluate(() => document.documentElement.scrollHeight);
  await confirmPhrase(a);
  await ready(a, "chat");
  await shot(a, "04-first-run");
  await step("guide", async () => {
    await a.tap("#guideSkip");
  });
  await shot(a, "05-list-empty");

  for (const [p, name] of [[b, "周航"], [c, "陈默"]] as const) {
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.fill("#regDisplayName", name);
    await p.click("#register");
    await ready(p, "phrase");
    ids.push((await p.textContent("#newId")) ?? "");
    await confirmPhrase(p);
    await ready(p, "chat");
    await p.click("#guideSkip").catch(() => {});
  }

  // ---- a group, made on the phone ----
  await a.tap("#newRoom");
  await a.fill("#newRoomName", "产品设计组");
  await shot(a, "06-new-room");
  await a.tap("#createRoom");
  await a.waitForFunction(() => document.querySelector("#roomTitle")?.textContent === "产品设计组");
  const room = await a.evaluate(() => (window as any).veilApp.ui.activeId as string);
  await shot(a, "07-room-empty");
  await a.tap("#toggleMembers");
  for (const id of ids.slice(1)) {
    await a.fill("#addName", id);
    await a.tap("#add");
    await a.waitForSelector(`#members li[data-user="${id}"]`, { timeout: 15000 });
  }
  for (const p of [b, c]) {
    await p.evaluate(() => (window as any).veilApp.refreshRooms());
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 20000 });
  }
  await step("ai on", async () => {
    await a.tap("#toggleAi");
    await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, room, { timeout: 10000 });
  });
  await sleep(500);
  await shot(a, "08-members");
  await shot(a, "08-members-full", { full: true, quiet: true });
  numbers.membersPanelHeight = await a.evaluate(() => document.querySelector("#membersPanel")?.scrollHeight);
  await step("notice", async () => {
    await a.tap("#openNotice");
    await a.fill("#noticeText", "每周五下午三点设计评审，周四晚上前把稿子放到共享盘。\n\n请假提前在群里说一声。");
    await shot(a, "09-notice-edit");
    await a.tap("#noticePublish");
    await a.waitForSelector("#noticeDialog", { state: "detached", timeout: 8000 }).catch(() => {});
  });
  await step("safety", async () => {
    await a.evaluate((u) => ((window as any).veilApp.ui.verify = { user: u }), ids[1]);
    await a.waitForSelector("#safetyDialog");
    await shot(a, "10-safety");
    await closeSheet(a, "#safetyDialog");
  });
  await step("close members", () => closeSheet(a, "#membersPanel"));

  // ---- a conversation ----
  const say = async (p: Page, text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    await p.waitForSelector(`#log li[data-id]:has-text("${text.slice(0, 12)}")`, { timeout: 10000 });
  };
  const li = (text: string) => `#log li[data-id]:has(.bubble:has-text("${text}"))`;
  // A message's actions are in a sheet that a long press brings up (M5). A
  // long press also raises "contextmenu", which is simpler to send from here.
  const openActions = async (page: Page, text: string) => {
    await page.dispatchEvent(`${li(text)} .bubble`, "contextmenu");
    await page.waitForSelector("#messageActions");
    await sleep(450);
  };
  const act = async (page: Page, text: string, key: string) => {
    await openActions(page, text);
    await page.tap(`#messageActions [data-act="${key}"]`);
  };
  await say(a, "新版首页的稿子放在共享盘了，大家有空看一下");
  await say(b, "看了，两栏布局比现在清楚很多");
  await say(b, "配色我觉得可以再克制一点");
  await say(c, "同意。另外注册那一步的说明文字有点长，手机上要滚两屏，参考 https://example.com/design/onboarding-copy-guidelines?version=2026-12&section=mobile");
  await say(a, "好，说明文字我来压缩。这周能发吗？");
  await say(b, "周五应该可以，前提是周三前定稿");
  await step("files", async () => {
    const png = await c.screenshot({ clip: { x: 0, y: 0, width: 800, height: 500 } });
    await c.setInputFiles("#filePicker", { name: "首页两栏方案.png", mimeType: "image/png", buffer: png });
    await a.waitForSelector(`#log li[data-id]:has-text("首页两栏方案")`, { timeout: 15000 });
    await b.setInputFiles("#filePicker", { name: "2026 年 12 月第二周发版检查清单（最终版）.txt", mimeType: "text/plain", buffer: Buffer.from("1. 首页\n2. 注册页\n") });
    await a.waitForSelector(`#log li[data-id]:has-text("发版检查清单")`, { timeout: 15000 });
  });
  await say(c, "下周三上线新版首页，周二晚上冻结代码");
  await say(a, "那就这么定");
  await a.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
  await shot(a, "11-chat");

  // What a tap on a bubble brings up.
  await step("bubble actions (others)", async () => {
    const width = () => a.evaluate(() => Math.round([...document.querySelectorAll("#log li[data-id] .bubble")].find((b) => b.textContent?.includes("下周三上线新版首页"))!.getBoundingClientRect().width));
    const before = await width();
    await openActions(a, "下周三上线新版首页");
    await shot(a, "12-actions-other");
    numbers.bubbleWidthOnTap = { before, after: await width(), touch: await a.evaluate(() => matchMedia("(hover: none)").matches) };
    await a.tap("#actionsCancel");
  });
  await step("thread", async () => {
    await act(a, "下周三上线新版首页", "thread");
    await a.waitForSelector("#threadPanel");
    await shot(a, "13-thread-empty");
    await a.fill("#threadText", "文案周二能定吗？");
    await a.tap("#threadSend");
    await a.waitForSelector(`#threadLog li:has-text("文案周二能定吗")`, { timeout: 10000 });
    await c.click(`${li("下周三上线新版首页")} .thread-chip`);
    await c.fill("#threadText", "可以，周二中午前给你");
    await c.click("#threadSend");
    await a.waitForSelector(`#threadLog li:has-text("周二中午前")`, { timeout: 10000 });
    await shot(a, "13-thread");
    await a.tap("#threadText");
    await a.setViewportSize({ width: 390, height: 844 - KEYBOARD });
    await shot(a, "13-thread-keyboard");
    await a.setViewportSize({ width: 390, height: 844 });
    await closeSheet(a, "#threadPanel");
  });
  await step("pin", async () => {
    await act(a, "下周三上线新版首页", "pin");
    await a.waitForSelector("#pinBar .bar", { timeout: 10000 });
    await act(a, "周五应该可以", "pin");
    await sleep(600);
    await a.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
    await shot(a, "14-pin-notice-bars");
    await a.tap("#pinBar .bar");
    await shot(a, "15-pin-list");
    await a.tap("#pinBar .bar");
  });
  await step("bubble actions (mine)", async () => {
    await openActions(a, "那就这么定");
    await shot(a, "16-actions-mine");
    await a.tap("#actionsCancel");
  });
  await step("reaction", async () => {
    await openActions(a, "那就这么定");
    await a.tap("#moreEmojis");
    await shot(a, "17-reaction-picker");
    await a.tap("#messageActions .pick >> nth=0");
    await openActions(b, "那就这么定");
    await b.tap("#messageActions .pick >> nth=1");
    await sleep(500);
    await shot(a, "17-reactions");
  });
  await step("reply + keyboard", async () => {
    await act(a, "周五应该可以", "reply");
    await a.waitForSelector("#replyBar");
    await a.tap("#text");
    await a.setViewportSize({ width: 390, height: 844 - KEYBOARD });
    await shot(a, "18-reply-keyboard");
    numbers.chatAreaWithKeyboard = await a.evaluate(() => {
      const r = (s: string) => document.querySelector(s)?.getBoundingClientRect();
      return { viewport: innerHeight, messages: Math.round(r(".scroll")?.height ?? 0), head: Math.round(r(".main > .head")?.height ?? 0), composer: Math.round(r(".composer")?.height ?? 0) };
    });
    await a.fill("#text", "@");
    await a.waitForSelector("#mentionList", { timeout: 5000 });
    await shot(a, "19-mention-keyboard");
    await a.fill("#text", "");
    await a.setViewportSize({ width: 390, height: 844 });
    await a.tap("#replyBar button");
  });
  await step("long text in the composer", async () => {
    await a.fill("#text", "第一行\n第二行\n第三行\n第四行\n第五行\n第六行\n第七行\n第八行");
    await a.setViewportSize({ width: 390, height: 844 - KEYBOARD });
    await shot(a, "20-composer-long-keyboard");
    await a.setViewportSize({ width: 390, height: 844 });
    await a.fill("#text", "");
  });
  await step("more menu", async () => {
    await a.tap("#moreBtn");
    await shot(a, "21-more");
    await a.tap("#moreBtn");
  });
  await step("task", async () => {
    await act(a, "下周三上线新版首页", "task");
    await a.waitForSelector("#tasksPanel");
    await shot(a, "22-task-new");
    await a.tap("#taskAdd");
    await sleep(500);
    await a.fill("#taskText", "压缩注册页说明文字").catch(() => {});
    await a.tap("#taskAdd").catch(() => {});
    await sleep(500);
    await shot(a, "22-tasks");
    await closeSheet(a, "#tasksPanel");
  });
  await step("files panel", async () => {
    await a.tap("#moreBtn");
    await a.tap("#openFiles");
    await a.waitForSelector("#filesPanel");
    await shot(a, "23-files-images");
    await a.tap("#filesPanel .cell >> nth=0");
    await a.waitForSelector("#imageViewer");
    await shot(a, "23-image-viewer");
    await a.tap("#imageViewer button:has-text('关闭')").catch(() => a.keyboard.press("Escape"));
    await a.tap("#filesPanel .tabs button >> nth=1");
    await shot(a, "23-files-files");
    await a.tap("#filesPanel .tabs button >> nth=2");
    await shot(a, "23-files-links");
    await closeSheet(a, "#filesPanel");
  });
  await step("search", async () => {
    await a.tap("#moreBtn");
    await a.tap("#searchRoom");
    await a.fill("#searchInput", "定稿");
    await a.setViewportSize({ width: 390, height: 844 - KEYBOARD });
    await shot(a, "24-search-keyboard");
    await a.setViewportSize({ width: 390, height: 844 });
    await closeSheet(a, "#searchPanel");
  });
  await step("summary", async () => {
    await a.tap("#moreBtn");
    await a.tap("#summarize");
    await a.waitForSelector("#summaryDialog");
    await shot(a, "25-summary");
    await closeSheet(a, "#summaryDialog");
  });
  await step("ask ai", async () => {
    await a.fill("#text", "@AI 按上面的讨论，帮我们排一下这周的发布步骤");
    await a.press("#text", "Enter");
    await a.waitForSelector("#aiWarning", { timeout: 8000 });
    await shot(a, "26-ai-confirm");
    await shot(a, "26-ai-confirm-full", { full: true, quiet: true });
    await a.tap("#aiSend");
    await a.waitForSelector("#log li.ai[data-id]", { timeout: 20000 });
    await sleep(400);
    await shot(a, "27-ai-answer");
  });
  await step("voice", async () => {
    await a.tap("#record");
    await a.waitForSelector("#recorder", { timeout: 8000 });
    await sleep(1200);
    await shot(a, "28-voice-recording");
    await a.tap("#recSend");
    await a.waitForSelector("#log li[data-id] .play", { timeout: 15000 });
    await shot(a, "28-voice-sent");
  });
  await step("edit", async () => {
    await act(a, "那就这么定", "edit");
    await a.waitForSelector("#editBar");
    await shot(a, "29-edit");
    await a.tap("#editBar button");
  });

  // ---- other sizes, with the same conversation ----
  await step("sizes", async () => {
    await a.tap(`${li("下周三上线新版首页")} .bubble`);
    for (const [w, h, name] of [[360, 640, "small-android"], [320, 568, "iphone-se1"], [844, 390, "landscape"]] as const) {
      await a.setViewportSize({ width: w, height: h });
      await shot(a, `30-chat-${name}`);
    }
    await a.setViewportSize({ width: 360, height: 640 - 290 });
    await shot(a, "30-chat-small-android-keyboard");
    await a.setViewportSize({ width: 390, height: 844 });
    await a.emulateMedia({ colorScheme: "dark" });
    await shot(a, "31-chat-dark", { quiet: true });
    await a.emulateMedia({ colorScheme: "light" });
  });

  // ---- the list and the account sheets ----
  await step("list", async () => {
    await a.tap(".back");
    // More groups, so the list is a list.
    for (const n of ["周末爬山", "发布准备", "一个名字特别特别长的群，用来看标题怎么截断"]) {
      await a.tap("#newRoom");
      await a.fill("#newRoomName", n);
      await a.tap("#createRoom");
      await a.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, n);
      await say(a, "这里先放一条消息，看列表里的预览有多长、会不会换行或者被截断");
      await a.tap(".back");
    }
    await b.fill("#text", "@林夏 明天评审别忘了");
    await b.press("#text", "Enter");
    await sleep(1200);
    await shot(a, "40-list");
    await a.setViewportSize({ width: 320, height: 568 });
    await shot(a, "40-list-iphone-se1");
    await a.setViewportSize({ width: 390, height: 844 });
  });
  const sheet = async (name: string, open: string, panel: string, extra?: () => Promise<unknown>) =>
    step(name, async () => {
      // The settings are a list behind the avatar on a phone.
      if (open.startsWith("#menu")) await a.tap("#profileBtn");
      await a.tap(open);
      await a.waitForSelector(panel);
      if (extra) await extra();
      await shot(a, name);
      await shot(a, `${name}-full`, { full: true, quiet: true });
      await closeSheet(a, panel);
    });
  await sheet("41-profile", "#menuProfile", "#profilePanel");
  await sheet("42-devices", "#menuDevices", "#devicesPanel", async () => {
    await a.tap("#addDevice");
    await a.waitForSelector("#linkUrl");
  });
  await sheet("43-notify", "#menuNotify", "#notifyPanel");
  await sheet("44-ai-settings", "#menuAi", "#aiSettings");
  await sheet("45-favorites", "#favoritesBtn", "#favoritesPanel");
  await sheet("46-search-all", "#searchAll", "#searchPanel", () => a.fill("#searchInput", "首页"));
  await sheet("47-scan", "#scanBtn", "#scanDialog", () => sleep(800));

  // ---- Android-sized phone ----
  await step("android", async () => {
    await b.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
    await shot(b, "50-android-chat");
    await openActions(b, "下周三上线新版首页");
    await shot(b, "50-android-actions");
    await b.tap("#actionsCancel");
    await b.tap(".back");
    await shot(b, "50-android-list");
  });

  // ---- how long a start takes on a slow phone ----
  await step("timing", async () => {
    const slow = async (cdp: Awaited<ReturnType<typeof passkey>>) => {
      await cdp.send("Network.enable");
      // Chrome DevTools' "Slow 4G" preset and a mid-range phone's CPU.
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 562.5, downloadThroughput: (1.6 * 1024 * 1024) / 8 * 0.9, uploadThroughput: (750 * 1024) / 8 * 0.9 });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    };
    // Warm: logged in, service worker has the files.
    await slow(cdpA);
    let t = Date.now();
    await a.reload();
    await ready(a, "chat");
    const chat = Date.now() - t;
    await a.waitForSelector("#rooms li .preview", { timeout: 30000 });
    numbers.warmStart = { chatMs: chat, listMs: Date.now() - t };
    t = Date.now();
    await a.tap(`#rooms li[data-room="${room}"]`);
    await a.waitForSelector("#log li[data-id]", { timeout: 30000 });
    numbers.warmStart = { ...(numbers.warmStart as object), openRoomMs: Date.now() - t };
    // Cold: first visit, nothing cached.
    const ctxD = await browser.newContext({ locale: "zh-CN", ...phone, userAgent: IOS_UA });
    const d = await ctxD.newPage();
    const cdpD = await ctxD.newCDPSession(d);
    await slow(cdpD);
    const sizes: Record<string, number> = {};
    cdpD.on("Network.loadingFinished", (ev) => (sizes[ev.requestId] = ev.encodedDataLength));
    t = Date.now();
    await d.goto(`${BASE}/`);
    await ready(d, "auth");
    numbers.coldStart = { authMs: Date.now() - t, requests: Object.keys(sizes).length, transferKB: Math.round(Object.values(sizes).reduce((x, y) => x + y, 0) / 1024) };
    await ctxD.close();
  });

  writeFileSync(`${OUT}/report.json`, JSON.stringify({ numbers, failed, findings }, null, 1));
  console.log(JSON.stringify({ numbers, failed }, null, 1));
  await browser.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
