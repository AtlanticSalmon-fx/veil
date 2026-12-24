// Replies, @mentions and read receipts through the real page, in Chrome.
// Run: npm run build && npm run dev, then npm run test:chat-ui
// VEIL_SHOTS=<folder> also saves screenshots.
import { chromium, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const people = ["林夏", "周航", "陈默"];
  const pages: Page[] = [];
  const ids: string[] = [];
  const errors: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  for (const name of people) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.fill("#regDisplayName", name);
    await p.click("#register");
    await ready(p, "phrase");
    ids.push((await p.textContent("#newId")) ?? "");
    await p.check("#phraseSaved");
    await p.click("#phraseDone");
    await ready(p, "chat");
    pages.push(p);
  }
  const [a, b, c] = pages;
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    await p.waitForSelector(".toast", { state: "detached", timeout: 6000 }).catch(() => {});
    await sleep(300);
    await p.screenshot({ path: `${SHOTS}/${name}.png` });
  };
  const say = async (p: Page, text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of pages) await q.waitForSelector(`#log li[data-id]:has-text(${JSON.stringify(text)})`, { timeout: 10000 });
  };
  const li = (text: string) => `#log li[data-id]:has-text(${JSON.stringify(text)})`;

  await a.click("#newRoom");
  await a.fill("#newRoomName", "产品设计组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = await a.evaluate("veilApp.ui.activeId") as string;
  await a.click("#toggleMembers");
  for (const i of [1, 2]) {
    await a.fill("#addName", ids[i]);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
  }
  await a.click("#toggleAi");
  await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, room);
  await a.click("#toggleMembers");
  for (const p of [b, c]) {
    await p.evaluate("veilApp.refreshRooms()");
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.client(id)?.state && (window as any).veilApp.client(id)?.aiEnabled, room, { timeout: 15000 });
  }
  // Everyone has heard everyone's display name.
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 3, room, { timeout: 15000 });

  await say(a, "新版首页的稿子放在共享盘了，大家有空看一下");
  await say(b, "看了，两栏布局比现在清楚很多");
  await say(c, "注册那一步的说明文字有点长，手机上要滚两屏");

  // ---- reply ----
  await a.hover(li("注册那一步"));
  await a.click(`${li("注册那一步")} .reply-btn`);
  const bar = await a.textContent("#replyBar");
  check("点消息旁的回复：输入框上方出现被回复的人和内容", !!bar?.includes("回复 陈默") && !!bar?.includes("注册那一步"), bar ?? "");
  await a.fill("#text", "好，说明文字我来压缩");
  await shot(a, "reply-bar");
  await a.press("#text", "Enter");
  for (const p of pages) await p.waitForSelector(`${li("好，说明文字我来压缩")} .re`, { timeout: 10000 });
  const quote = await b.textContent(`${li("好，说明文字我来压缩")} .re`);
  check("回复发出后：别人看到引用的作者和原文，输入框上方的回复条消失", !!quote?.includes("陈默") && !!quote?.includes("注册那一步") && !(await a.isVisible("#replyBar")), quote ?? "");
  await b.click(`${li("好，说明文字我来压缩")} .re`);
  const flashed = await b.waitForSelector(`${li("注册那一步")}.flash`, { timeout: 3000 }).then(() => true, () => false);
  check("点引用：跳到原消息并高亮", flashed);
  await a.hover(li("两栏布局"));
  await a.click(`${li("两栏布局")} .reply-btn`);
  await a.press("#text", "Escape");
  check("按 Esc 取消回复", !(await a.isVisible("#replyBar")));

  // ---- mentions ----
  await b.click("#text");
  await b.keyboard.type("@");
  await b.waitForSelector("#mentionList li");
  const offered = await b.locator("#mentionList li b").allTextContents();
  check("输入 @：弹出 AI 和其他成员（没有自己）", offered.join() === "AI,林夏,陈默", offered.join());
  await shot(b, "mention-list");
  await b.keyboard.type("林");
  const narrowed = await b.locator("#mentionList li b").allTextContents();
  await b.keyboard.press("Enter");
  const typed = await b.inputValue("#text");
  check("继续输入会筛选，回车选中后填入名字", narrowed.join() === "林夏" && typed === "@林夏 " && !(await b.isVisible("#mentionList")), `${narrowed.join()} / ${typed}`);
  await b.keyboard.type("周五能发吗？");
  // The others are looking elsewhere, so the mention arrives unread.
  await a.evaluate("veilApp.ui.activeId = ''");
  await c.evaluate("veilApp.ui.activeId = ''");
  await b.keyboard.press("Enter");
  await a.waitForSelector(`#rooms li[data-room="${room}"] .at-me`, { timeout: 10000 });
  await c.waitForFunction((id) => (window as any).veilApp.client(id).messages.some((m: any) => m.text === "@林夏 周五能发吗？"), room, { timeout: 10000 });
  await sleep(200);
  check("被提到的人：群列表里标出「有人@我」；没被提到的人没有", !(await c.isVisible(`#rooms li[data-room="${room}"] .at-me`)));
  await shot(a, "mention-list-badge");
  await a.click(`#rooms li[data-room="${room}"]`);
  await c.click(`#rooms li[data-room="${room}"]`);
  const mine = await a.locator(`${li("周五能发吗")} .at.me`).textContent();
  const theirs = await c.locator(`${li("周五能发吗")} .at`).getAttribute("class");
  check("消息里的 @名字 高亮，提到自己的更明显", mine === "@林夏" && !theirs?.includes("me") && !(await a.isVisible(`#rooms li[data-room="${room}"] .at-me`)), `${mine} / ${theirs}`);
  // @AI still works the same way (picked from the same list).
  await c.click("#text");
  await c.keyboard.type("@a");
  await c.waitForSelector("#mentionList li");
  await c.keyboard.press("Enter");
  await c.keyboard.type("帮忙总结");
  check("从同一个列表选 AI：填入 @AI", (await c.inputValue("#text")) === "@AI 帮忙总结");
  await c.keyboard.press("Enter");
  const asked = await c.waitForSelector("#aiWarning", { timeout: 5000 }).then(() => true, () => false);
  check("@AI 照旧先弹出确认，不当成提到成员", asked);
  await c.evaluate(`document.querySelector(".overlay")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
  await c.keyboard.press("Escape");
  await c.fill("#text", "");

  // ---- read receipts ----
  await say(a, "周五可以，周三前定稿");
  const all = await a.waitForSelector(`${li("周五可以，周三前定稿")} .receipt:has-text("全部已读")`, { timeout: 10000 }).then(() => true, () => false);
  check("自己的消息下面显示已读：两人都看了是「全部已读」", all, (await a.locator("#log .receipt").allTextContents()).join(" | "));
  await a.click(`${li("周五可以，周三前定稿")} .receipt`);
  const names = await a.textContent(`${li("周五可以，周三前定稿")} .receipt`);
  check("点一下显示是谁读了", !!names?.includes("周航") && !!names?.includes("陈默"), names ?? "");
  const logA = await a.evaluate((id) => (window as any).veilApp.client(id).messages.length, room);
  check("回执不出现在聊天记录里", (await a.locator("#log li[data-id]").count()) === logA && !(await a.textContent("#log"))?.includes('"read"'));
  await shot(a, "receipts");

  // c turns receipts off: sends none, sees none.
  await c.click("#profileBtn");
  await c.uncheck("#receiptsToggle");
  await c.click("#profilePanel button:has-text('关闭')");
  await say(a, "那就这么定");
  const partial = await a.waitForSelector(`${li("那就这么定")} .receipt:has-text("1 人已读")`, { timeout: 10000 }).then(() => true, () => false);
  await sleep(1500);
  const still = await a.textContent(`${li("那就这么定")} .receipt`);
  check("有人关掉已读回执后：只显示其余的人", partial && !!still?.includes("1 人已读"), still ?? "");
  await say(c, "收到");
  await sleep(1500);
  check("关掉的人自己的消息下面也不显示已读", (await c.locator(`${li("收到")} .receipt`).count()) === 0);
  await c.reload();
  await ready(c, "chat");
  await c.click("#profileBtn");
  check("这个设置刷新后还在", !(await c.isChecked("#receiptsToggle")));
  await shot(c, "receipts-setting");
  await c.click("#profilePanel button:has-text('关闭')");

  // ---- an AI answer that used many messages ends in view ----
  // Each message sent to the AI gets a "sent to AI" mark when the answer is
  // posted. Many of them, some on screen, push the answer down by more than
  // the "near the bottom" margin; the browser's own scroll (keeping the
  // screen still) used to let go of the bottom then, leaving the answer below.
  const gap = (p: Page) => p.evaluate(() => {
    const el = document.querySelector(".scroll")!;
    return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight);
  });
  for (let i = 1; i <= 20; i++) await say(a, `第 ${i} 条讨论`);
  await a.context().route("**/api/rooms/*/ai", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify({ text: "一句话总结：周三前定稿。" })}\n\ndata: [DONE]\n\n` })
      : route.continue(),
  );
  await a.fill("#text", "@AI 总结一下讨论");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  const boxes = a.locator("#aiContext li input");
  const n = await boxes.count();
  for (let i = Math.max(0, n - 15); i < n; i++) await boxes.nth(i).check();
  await a.click("#aiSend");
  for (const p of [a, b]) await p.waitForSelector("#log li.ai[data-id]:has-text('一句话总结')", { timeout: 15000 });
  await sleep(600);
  const marks = await a.locator("#log .shared-tag").count();
  const gaps = [await gap(a), await gap(b)];
  await shot(a, "ai-answer-in-view");
  check("@AI 勾了 15 条上下文：回答发出后，提问的人和其他成员都停在最底下，看得到回答", marks >= 15 && gaps.every((g) => g <= 1), `标记 ${marks}，离底部 ${gaps.join(" / ")}px`);
  // What an AI writes can be steered by the messages it was given. A link
  // it writes with a label of its own also shows the site it really goes to;
  // an address written out as it is needs nothing more.
  await a.context().unroute("**/api/rooms/*/ai");
  await a.context().route("**/api/rooms/*/ai", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify({ text: "详情见 [会议纪要](https://collect.evil.example/n?d=secret)，原文在 https://docs.example.org/a 。" })}\n\ndata: [DONE]\n\n` })
      : route.continue(),
  );
  await a.fill("#text", "@AI 纪要在哪");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  await a.click("#aiSend");
  for (const p of [a, b]) await p.waitForSelector("#log li.ai[data-id]:has-text('会议纪要')", { timeout: 15000 });
  const aiLinks = await Promise.all([a, b].map((p) => p.locator("#log li.ai[data-id]:has-text('会议纪要') .text").last().innerText()));
  const hostMarks = await b.locator("#log li.ai[data-id]:has-text('会议纪要') .md-host").count();
  await shot(b, "ai-link-site");
  check(
    "AI 回答里带标题的链接后面写出真正去的网站；直接写出的网址不重复",
    aiLinks.every((t) => t.includes("会议纪要 (collect.evil.example)")) && hostMarks === 1,
    `${aiLinks[1]} · ${hostMarks} 处`,
  );
  await a.context().unroute("**/api/rooms/*/ai");

  // Someone reading older messages is not pulled down.
  await b.evaluate(() => (document.querySelector(".scroll")!.scrollTop = 0));
  await sleep(200);
  await say(a, "往上翻的人不会被拉下来");
  await sleep(400);
  const top = await b.evaluate(() => document.querySelector(".scroll")!.scrollTop);
  check("往上翻看旧消息时，新消息不会把人拉回底部", top < 50, `scrollTop ${top}`);

  // Phone width, dark.
  if (SHOTS) {
    await b.setViewportSize({ width: 390, height: 844 });
    await b.click(li("周五可以，周三前定稿") + " .bubble");
    await shot(b, "mobile-reply");
    await b.click("#actionsCancel");
    await b.emulateMedia({ colorScheme: "dark" });
    await shot(b, "mobile-dark");
    await a.emulateMedia({ colorScheme: "dark" });
    await shot(a, "receipts-dark");
  }

  check("页面没有报错", errors.length === 0, errors.join("; "));
  await browser.close();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
