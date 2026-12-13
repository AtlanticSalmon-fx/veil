// The phone layout through the real page, in touch-emulated Chrome
// (docs/mobile-audit.md, M1, M2, M6, M7):
//   - going back (the Android back button, the iOS back swipe) closes what is
//     on top, then the chat, and stays inside Veil
//   - Enter is a new line on a touch screen; the button sends
//   - with the keyboard up the chat keeps to the visible height, hides the
//     pin and notice bars, and keeps the newest message in view
//   - holding a message brings its actions up in a sheet from the bottom; the
//     bubble keeps its width (M5, M19)
//   - an AI answer that grows while it is written stays in view
//   - what can be tapped is at least 44px (small chips: 40px of tap area), the
//     "more" menu and the settings list name every entry, signing out is the
//     last line of that list, toasts show at the top, no text under 12px
//     (M8, M9, M10, M15, M20)
//   - page structure: "create account" and "continue" on the first screen,
//     the group settings one row each, a phone on its side keeps the phone
//     layout (M12, M13, M14)
// The real on-screen keyboard cannot be emulated: it is stood in for by
// shrinking the visible height, which is what Android Chrome does with
// interactive-widget=resizes-content.
// Run: npm run build && npm run dev, then CHROME_PATH=... npm run test:mobile-ui
import { chromium } from "playwright-core";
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
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN", deviceScaleFactor: process.env.VEIL_SHOTS ? 2 : 1 });
  await ctx.addInitScript("globalThis.__name = (f) => f"); // tsx wraps inner functions in __name()
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const active = () => p.evaluate(() => (window as any).veilApp.ui.activeId as string);
  /** Screenshots for the docs and the PR, when VEIL_SHOTS names a folder. */
  const shot = async (name: string) => {
    if (process.env.VEIL_SHOTS) await p.screenshot({ path: `${process.env.VEIL_SHOTS}/${name}.png` });
  };
  const back = async () => {
    await p.goBack();
    await sleep(250);
  };
  const li = (text: string) => `#log li[data-id]:has(.bubble:has-text("${text}"))`;
  /** A finger held still on the element, then lifted. */
  const hold = async (selector: string, ms = 650) => {
    await p.locator(selector).scrollIntoViewIfNeeded();
    const box = (await p.locator(selector).boundingBox())!;
    const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await sleep(ms);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(450); // the sheet ignores taps on its backdrop for a moment after it opens
  };
  const act = async (text: string, key: string) => {
    await hold(`${li(text)} .bubble`);
    await p.tap(`#messageActions [data-act="${key}"]`);
  };
  const width = async (text: string) => Math.round((await p.locator(`${li(text)} .bubble`).boundingBox())!.width);

  // A page before Veil, so that "left Veil" is something that can happen.
  await p.goto(`${BASE}/manifest.webmanifest`);
  await p.goto(`${BASE}/`);
  await ready("auth");
  // ---- page structure: sign-up and the recovery key (M14) ----
  const bottom = (s: string) => p.evaluate((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().bottom), s);
  check("注册页：「创建账号」在首屏", (await bottom("#register")) <= 844, `底边 ${await bottom("#register")}px`);
  await p.tap("#regDisplayName");
  await p.setViewportSize({ width: 390, height: 844 - 336 }); // the keyboard comes up
  await sleep(700);
  const reg = await bottom("#register");
  check("注册页：键盘弹出后「创建账号」整个露出来", reg <= 844 - 336, `底边 ${reg}px，可见高度 ${844 - 336}px`);
  await p.setViewportSize({ width: 390, height: 844 });
  await p.fill("#regDisplayName", "林夏");
  await p.tap("#register");
  await ready("phrase");
  await p.evaluate(() => scrollTo(0, 0));
  await shot("phrase");
  const cols = await p.evaluate(() => new Set([...document.querySelectorAll("#phrase li")].map((l) => Math.round(l.getBoundingClientRect().left))).size);
  check("恢复密钥页：24 个词三列，「我已经抄在纸上了」和「继续」在首屏", cols === 3 && (await bottom("#phraseDone")) <= 844, `列数 ${cols}，「继续」底边 ${await bottom("#phraseDone")}px`);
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
  await p.tap("#menuProfile");
  await p.waitForSelector("#profilePanel");
  check("设置列表里点一项：列表关掉，打开那一项", !(await p.isVisible("#settingsMenu")));
  await back();
  check("列表上的弹窗开着按返回：关弹窗，留在列表", !(await p.isVisible("#profilePanel")) && (await p.isVisible("#rooms")) && p.url().startsWith(`${BASE}/`) && !p.url().includes("manifest"), p.url());
  await p.reload();
  await ready("chat");
  check("刷新后还在登录状态，停在群列表", (await active()) === "" && (await p.isVisible("#rooms")));

  // ---- keyboard ----
  await p.tap(`#rooms li[data-room="${room}"]`);
  await p.waitForSelector(li("消息 14"));
  await act("消息 3", "pin");
  await p.waitForSelector("#pinBar");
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

  // ---- message actions ----
  const long = "这是一条比较长的消息，用来看气泡的宽度在点它和长按它的时候会不会变窄，一行肯定放不下";
  await p.fill("#text", long);
  await p.tap("#send");
  await p.waitForSelector(li(long));
  const wide = await width(long);
  check("气泡旁没有操作按钮，右下角没有加表情的小圆钮", !(await p.isVisible(`${li(long)} .acts`)) && !(await p.isVisible(`${li(long)} .add-react`)));
  await p.tap(`${li(long)} .bubble`);
  await sleep(300);
  check("点一下消息：气泡不变窄，也不弹出什么", (await width(long)) === wide && wide > 300 && !(await p.isVisible("#messageActions")), `${wide}px`);
  await hold(`${li(long)} .bubble`);
  const sheet = await p.evaluate(() => {
    const el = document.querySelector("#messageActions");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const items = [...el.querySelectorAll<HTMLElement>(".item")];
    return {
      bottom: Math.round(r.bottom),
      left: Math.round(r.left),
      width: Math.round(r.width),
      labels: items.map((b) => b.textContent!.trim()),
      heights: items.map((b) => Math.round(b.getBoundingClientRect().height)),
      emojis: el.querySelectorAll(".emojis .pick[data-emoji]").length,
      last: items[items.length - 1]?.classList.contains("danger"),
    };
  });
  check("长按消息：底部升起操作表，贴着屏幕底、占满宽度", !!sheet && sheet.bottom === 844 && sheet.left === 0 && sheet.width === 390, JSON.stringify(sheet));
  check(
    "操作表每项都带文字、够高，撤回在最后并标红，顶上有一排表情",
    !!sheet && sheet.labels.join("|") === "回复|话题|复制|转发|置顶|收藏|转为待办|编辑|撤回" && sheet.heights.every((h) => h >= 44) && !!sheet.last && sheet.emojis === 6,
    JSON.stringify(sheet),
  );
  check("操作表开着时气泡还是原来的宽度", (await width(long)) === wide);
  await shot("actions-sheet");
  await back();
  check("操作表开着按返回：只关操作表", !(await p.isVisible("#messageActions")) && (await active()) === room);
  await hold(`${li(long)} .bubble`);
  await p.tap("#actionsCancel");
  check("点取消关掉操作表", !(await p.isVisible("#messageActions")));
  await hold(`${li(long)} .bubble`);
  await p.tap('#messageActions .pick[data-emoji="👍"]');
  await p.waitForSelector(`${li(long)} .chip[data-emoji="👍"]`);
  check("操作表里点表情：回应上了，操作表关闭", !(await p.isVisible("#messageActions")));
  await hold(`${li(long)} .bubble`);
  await p.tap("#moreEmojis");
  check("表情一排放不下的在「更多」里", (await p.locator("#messageActions .pick[data-emoji]").count()) === 16);
  await shot("actions-emojis");
  await p.tap("#actionsCancel");
  await act(long, "reply");
  await p.waitForSelector("#replyBar");
  check("操作表里点回复：输入栏上方出现回复条", ((await p.textContent("#replyBar")) ?? "").includes("比较长的消息"));
  await p.tap("#replyBar button");
  await act(long, "fav");
  await hold(`${li(long)} .bubble`);
  check("收藏过的消息，操作表里是「取消收藏」", ((await p.textContent('#messageActions [data-act="fav"]')) ?? "").trim() === "取消收藏");
  await p.emulateMedia({ colorScheme: "dark" });
  if (process.env.VEIL_SHOTS) await p.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
  await shot("actions-dark");
  await p.emulateMedia({ colorScheme: "light" });
  await p.tap("#actionsCancel");
  await shot("actions-chat");
  await act("消息 14", "edit");
  await p.waitForSelector("#editBar");
  check("操作表里点编辑：原文进了输入框", (await p.inputValue("#text")) === "消息 14");
  await p.fill("#text", "消息 14 改过");
  await p.tap("#send");
  await p.waitForSelector(li("消息 14 改过"));
  await act("消息 13", "recall");
  await p.waitForFunction(() => !!document.querySelector("#log li.system .sys")?.textContent && [...document.querySelectorAll("#log li.system .sys")].some((e) => e.textContent!.includes("撤回")));
  check("操作表里点撤回：消息撤回了", (await p.locator(li("消息 13")).count()) === 0);
  // A finger that moves is scrolling, not holding.
  {
    const box = (await p.locator(`${li(long)} .bubble`).boundingBox())!;
    const at = (dy: number) => [{ x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2 + dy) }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
    await sleep(100);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(40) });
    await sleep(600);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(300);
    check("手指按着滑动（滚动）不弹操作表", !(await p.isVisible("#messageActions")));
  }
  // In a thread: the reply's actions are in the same sheet.
  await act(long, "thread");
  await p.waitForSelector("#threadPanel");
  await p.fill("#threadText", "话题里的回复");
  await p.tap("#threadSend");
  await p.waitForSelector('#threadLog li[data-id]:has-text("话题里的回复")');
  await hold('#threadLog li[data-id]:has-text("话题里的回复")');
  await shot("actions-thread");
  check("话题里长按回复：操作表里有复制和撤回", (await p.locator("#messageActions .item").allTextContents()).map((t) => t.trim()).join("|") === "复制|撤回");
  await p.tap('#messageActions [data-act="recall"]');
  await p.waitForFunction(() => !document.querySelector("#threadLog li[data-id]:not(.note)"));
  check("话题里撤回了回复", true);
  await back();
  await p.waitForSelector("#log", { state: "visible" });

  // ---- the AI answer stays in view ----
  // A long answer: it grows well past the bottom of the screen while it is written.
  const answer = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 点：这是模拟回答里的一行。`).join("\n");
  await ctx.route("**/api/rooms/*/ai", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 200, contentType: "text/event-stream", body: answer.split("\n").map((l) => `data: ${JSON.stringify({ text: l + "\n" })}\n\n`).join("") + "data: [DONE]\n\n" })
      : route.continue(),
  );
  await p.tap("#toggleMembers");
  // ---- page structure: the group settings fold to one row each (M13) ----
  await p.waitForSelector("#membersPanel");
  const panel = await p.evaluate(() => {
    const el = document.querySelector("#membersPanel")!;
    const rows = [...el.querySelectorAll<HTMLElement>(".setting > button.sec-head")];
    return { h: el.scrollHeight, rows: rows.length, low: rows.filter((r) => r.getBoundingClientRect().height < 44).length, bodies: [...el.querySelectorAll<HTMLElement>(".sec-body")].filter((b) => b.offsetParent).length, invite: !!document.querySelector<HTMLElement>("#inviteBox")?.offsetParent };
  });
  await shot("members");
  check("手机上群设置每项一行、都收起；只有自己的群先展开邀请；整页不到一屏半", panel.rows >= 8 && !panel.low && !panel.bodies && panel.invite && panel.h < 844 * 1.5, JSON.stringify(panel));
  await p.tap("#inviteToggle");
  check("点「邀请成员」收起邀请", !(await p.isVisible("#addName")));
  await p.tap("#aiSection .sec-head");
  await p.waitForSelector("#toggleAi", { state: "visible" });
  await p.tap("#timerSection .sec-head");
  check("点一项展开说明和修改，同时只开一项", (await p.isVisible("#timerSelect")) && !(await p.isVisible("#toggleAi")));
  await p.tap("#aiSection .sec-head");
  await p.tap("#toggleAi");
  await p.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, room);
  await back();
  await p.fill("#text", "@AI 总结一下上面说的");
  await p.tap("#send");
  await p.waitForSelector("#aiWarning");
  await p.tap("#aiConfirm button:has-text('最近 5 条')");
  await p.tap("#aiSend");
  await p.waitForSelector("#log li.ai[data-id]:has-text('第 40 点')", { timeout: 20000 });
  await sleep(500);
  const ai = await p.evaluate(() => {
    const el = document.querySelector(".scroll")!;
    return { gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), tags: document.querySelectorAll("#log .shared-tag").length, tall: el.scrollHeight > el.clientHeight * 2 };
  });
  await shot("actions-ai-answer");
  check("@AI 勾选上下文后：回答写完时聊天停在最底下，回答的结尾看得到", ai.gap <= 1 && ai.tags === 5 && ai.tall, JSON.stringify(ai));

  // ---- page structure: a phone on its side keeps the phone layout (M12) ----
  await p.setViewportSize({ width: 844, height: 390 });
  await sleep(400);
  const land = await p.evaluate(() => ({
    side: !!document.querySelector<HTMLElement>(".side")?.offsetParent,
    chat: Math.round(document.querySelector(".scroll")!.getBoundingClientRect().height),
    back: !!document.querySelector<HTMLElement>(".back")?.offsetParent,
  }));
  await shot("landscape");
  check("横屏（844×390）：一栏，只有聊天，有返回键，消息区比竖着时的电脑布局高", !land.side && land.back && land.chat > 200, JSON.stringify(land));
  await back();
  const landList = await p.evaluate(() => !!document.querySelector<HTMLElement>("#rooms")?.offsetParent);
  check("横屏按返回回到群列表", landList);
  await p.tap(`#rooms li[data-room="${room}"]`);
  await p.setViewportSize({ width: 390, height: 844 });
  await sleep(300);

  // ---- sizes and names (M8, M9, M10, M15, M20) ----
  /** The area that takes a tap: the element with the invisible ::before that pads it. */
  const tapArea = async (selector: string) => {
    const el = p.locator(selector).first();
    if (!(await el.count()) || !(await el.isVisible())) return null;
    return el.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const b = getComputedStyle(el, "::before");
      const pad = b.content !== "none" && b.position === "absolute";
      return { w: Math.round(pad ? Math.max(r.width, parseFloat(b.width)) : r.width), h: Math.round(pad ? Math.max(r.height, parseFloat(b.height)) : r.height), shown: [Math.round(r.width), Math.round(r.height)] };
    });
  };
  const small = async (list: string[], min: number) => {
    const out: string[] = [];
    for (const sel of list) {
      const a = await tapArea(sel);
      if (!a || a.w < min || a.h < min) out.push(`${sel} ${a ? `${a.w}×${a.h}` : "不在"}`);
    }
    return out;
  };
  let bad = await small([".back", "#openTasks", "#moreBtn", "#toggleMembers", "#mentionAi", "#attach", "#record", "#send", "#pinBar .bar"], 44);
  check("聊天里的图标按钮、置顶条都不小于 44px", !bad.length, bad.join("，"));
  const shown = (await tapArea("#send"))!.shown;
  check("发送键看上去也是 44px（不只是点击范围）", shown[0] === 44 && shown[1] === 44, shown.join("×"));
  bad = await small([`${li(long)} .chip[data-emoji]`], 40);
  const chipH = (await tapArea(`${li(long)} .chip[data-emoji]`))?.shown[1] ?? 0;
  check("表情回应：点击范围 40px 以上，外观还是小标签", !bad.length && chipH <= 32, `${bad.join("，")} 高 ${chipH}`);
  // The "more" menu: a list with names, closed by a tap outside it.
  await p.tap("#moreBtn");
  const more = await p.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#moreMenu > button")].map((b) => ({ text: b.innerText.trim(), h: Math.round(b.getBoundingClientRect().height), w: Math.round(b.getBoundingClientRect().width) })),
  );
  check(
    "「更多」是带文字的菜单，每项一行、不小于 44px",
    more.map((m) => m.text).join("|") === "AI 摘要|发起投票|搜索聊天记录|图片、文件和链接|导出聊天记录|免打扰" && more.every((m) => m.h >= 44 && m.w >= 180),
    JSON.stringify(more),
  );
  await shot("more-menu");
  await p.touchscreen.tap(60, 500);
  await sleep(200);
  check("点菜单外面收起「更多」，不会点到下面的东西", !(await p.isVisible("#moreMenu")) && !(await p.isVisible("#messageActions")) && (await active()) === room);
  await p.tap("#moreBtn");
  await p.tap("#muteRoom");
  // The label changes once the server has the setting (notify.ts setMuted): a
  // PUT that took longer than the next tap made this fail now and then.
  await p.waitForFunction(() => document.querySelector("#muteRoom")?.textContent?.includes("取消免打扰"), null, { timeout: 5000 }).catch(() => {});
  await p.tap("#moreBtn");
  check("免打扰之后菜单里是「取消免打扰」", ((await p.innerText("#muteRoom")) ?? "").trim() === "取消免打扰");
  await p.tap("#muteRoom");
  // Toasts: at the top on a phone, clear of the sheet's buttons.
  await p.evaluate(() => ((window as any).veilApp.ui.toast = "提示在顶上"));
  await p.waitForSelector(".toast");
  await sleep(300);
  const toast = await p.evaluate(() => {
    const r = document.querySelector(".toast")!.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
  });
  await shot("toast-top");
  check("提示出现在屏幕顶部", toast.top >= 0 && toast.bottom < 120, JSON.stringify(toast));
  await p.evaluate(() => ((window as any).veilApp.ui.toast = ""));
  // Nothing in the chat is set smaller than 12px.
  const tiny = await p.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(".shell *")) {
      if (!el.getClientRects().length || el.closest(".sr-only")) continue;
      const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (own && size < 12) out.push(`${el.tagName.toLowerCase()}.${el.className} ${size}px`);
    }
    return [...new Set(out)];
  });
  check("聊天里没有小于 12px 的字", !tiny.length, tiny.join("，"));
  // The room list: the avatar opens a list of settings; signing out is its last line.
  await p.tap(".back");
  await p.waitForSelector("#rooms", { state: "visible" });
  await shot("room-list");
  bad = await small(["#searchAll", "#favoritesBtn", "#scanBtn", "#newRoom", "#profileBtn"], 44);
  check("群列表上的图标按钮不小于 44px", !bad.length, bad.join("，"));
  const hidden: string[] = [];
  for (const sel of ["#devicesBtn", "#notifyBtn", "#aiSettingsBtn", "#logout"]) if (await p.isVisible(sel)) hidden.push(sel);
  check("左下角不再有一排图标（包括退出登录）", !hidden.length, hidden.join("，"));
  const tinyList = await p.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".side *")].filter((el) => el.getClientRects().length && !el.closest(".sr-only") && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()) && parseFloat(getComputedStyle(el).fontSize) < 12).map((el) => `${el.tagName.toLowerCase()}#${el.id}.${el.className}`),
  );
  check("群列表里没有小于 12px 的字", !tinyList.length, tinyList.join("，"));
  await p.tap("#profileBtn");
  await p.waitForSelector("#settingsMenu");
  await sleep(250);
  const menu = await p.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#settingsMenu .item")].map((b) => ({ text: b.innerText.replace(/\s+/g, " ").trim(), h: Math.round(b.getBoundingClientRect().height), danger: b.classList.contains("danger") })),
  );
  check(
    "点头像：带文字的设置列表，退出登录在最后一行",
    menu.map((m) => m.text).join("|") === "个人资料|我的设备|通知 没打开|AI 设置|管理|退出登录" && menu.every((m) => m.h >= 44) && menu[menu.length - 1].danger,
    JSON.stringify(menu),
  );
  await shot("settings-menu");
  await back();
  check("设置列表开着按返回：只关列表", !(await p.isVisible("#settingsMenu")) && (await p.isVisible("#rooms")));
  for (const [item, panel] of [["#menuDevices", "#devicesPanel"], ["#menuNotify", "#notifyPanel"], ["#menuAi", "#aiSettings"]]) {
    await p.tap("#profileBtn");
    await p.tap(item);
    await p.waitForSelector(panel);
    // Every button in the sheet, whatever it is for.
    const low = await p.locator(`${panel} button:visible`).evaluateAll((all) =>
      all
        .map((b) => {
          const r = b.getBoundingClientRect();
          const pad = getComputedStyle(b, "::before");
          return { name: (b.textContent || b.getAttribute("title") || "").trim().slice(0, 12), h: Math.round(Math.max(r.height, pad.position === "absolute" ? parseFloat(pad.height) : 0)) };
        })
        .filter((b) => b.h < 44),
    );
    check(`设置列表 ${item} 打开 ${panel}，里面的按钮点击范围都不小于 44px`, !low.length, JSON.stringify(low));
    await back();
    await p.waitForSelector(panel, { state: "detached" });
  }
  await p.tap("#profileBtn");
  await p.tap("#menuLogout");
  await ready("auth");
  check("设置列表最后一行退出登录", await p.isVisible("#register"));

  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
