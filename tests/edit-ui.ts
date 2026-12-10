// Edit, recall, @everyone and the group announcement through the real page, in Chrome.
// Run: npm run build && npm run dev, then npm run test:edit-ui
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
  // 周航 becomes an admin; 陈默 stays a plain member.
  await a.click(`#members li[data-user="${ids[1]}"] button:has-text("设为管理员")`);
  await a.waitForFunction(([id, u]) => (window as any).veilApp.client(id).roles.get(u) === "admin", [room, ids[1]]);
  await a.click("#toggleMembers");
  for (const p of [b, c]) {
    await p.evaluate("veilApp.refreshRooms()");
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  }
  // Everyone has heard everyone's display name.
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 3, room, { timeout: 15000 });

  const client = (p: Page, expr: string) => p.evaluate(`veilApp.client(${JSON.stringify(room)})${expr}`);
  const act = async (p: Page, text: string, btn: string) => {
    await p.hover(li(text));
    await p.click(`${li(text)} ${btn}`);
  };

  await say(a, "新版首页的稿子放在共享盘了，大家有空看一下");
  await say(c, "注册那一步的说明文字有点长，手机上要滚两瓶");
  await say(b, "同意，我今天改一版");

  // ---- edit ----
  await c.hover(li("滚两瓶"));
  check("自己的消息旁有编辑和撤回；别人的消息普通成员只能回复", (await c.isVisible(`${li("滚两瓶")} .edit-btn`)) && (await c.isVisible(`${li("滚两瓶")} .recall-btn`)) && (await c.locator(`${li("同意，我今天改一版")} .edit-btn, ${li("同意，我今天改一版")} .recall-btn`).count()) === 0);
  await c.click(`${li("滚两瓶")} .edit-btn`);
  const editBar = await c.textContent("#editBar");
  check("点编辑：原文回到输入框，上方显示正在编辑", (await c.inputValue("#text")) === "注册那一步的说明文字有点长，手机上要滚两瓶" && !!editBar?.includes("编辑消息"), editBar ?? "");
  await c.fill("#text", "注册那一步的说明文字有点长，手机上要滚两屏");
  await shot(c, "edit-bar");
  await c.press("#text", "Enter");
  for (const p of pages) await p.waitForSelector(`${li("滚两屏")} .edited`, { timeout: 10000 });
  check("编辑后：所有人看到新内容和「已编辑」，没有多出一条消息", (await a.locator(li("滚两瓶")).count()) === 0 && (await a.locator("#log li.text").count()) === 3 && !(await c.isVisible("#editBar")) && (await c.inputValue("#text")) === "");
  await shot(a, "edited");
  await c.hover(li("滚两屏"));
  await c.click(`${li("滚两屏")} .edit-btn`);
  await c.press("#text", "Escape");
  check("按 Esc 取消编辑，输入框清空", !(await c.isVisible("#editBar")) && (await c.inputValue("#text")) === "");

  // ---- recall ----
  await act(a, "滚两屏", ".reply-btn");
  await a.fill("#text", "好，我来压缩");
  await a.press("#text", "Enter");
  for (const p of pages) await p.waitForSelector(`${li("好，我来压缩")} .re`, { timeout: 10000 });
  await say(c, "发错群了，这条不算");
  await act(c, "发错群了", ".recall-btn");
  for (const p of pages) await p.waitForSelector(`#log li.system:has-text("撤回了一条消息")`, { timeout: 10000 });
  const noteC = await c.textContent(`#log li.system:has-text("撤回了一条消息")`);
  const noteA = await a.textContent(`#log li.system:has-text("撤回了一条消息")`);
  check("撤回：原文从所有人那里消失，留下一行说明", (await a.locator(li("发错群了")).count()) === 0 && !!noteC?.includes("你撤回了一条消息") && !!noteA?.includes("陈默撤回了一条消息"), `${noteC} / ${noteA}`);
  await b.hover(li("滚两屏"));
  check("管理员能撤回成员的消息，但不能编辑", (await b.isVisible(`${li("滚两屏")} .recall-btn`)) && (await b.locator(`${li("滚两屏")} .edit-btn`).count()) === 0);
  await b.click(`${li("滚两屏")} .recall-btn`);
  for (const p of pages) await p.waitForSelector(`#log li.system:has-text("的一条消息")`, { timeout: 10000 });
  const byAdmin = await c.textContent(`#log li.system:has-text("的一条消息")`);
  const quote = await c.textContent(`${li("好，我来压缩")} .re`);
  check("管理员撤回：写明谁撤了谁的；引用它的回复显示「消息已撤回」", !!byAdmin?.includes("周航撤回了你的一条消息") && !!quote?.includes("消息已撤回"), `${byAdmin} / ${quote}`);
  await shot(c, "recalled");

  // ---- time limit ----
  await a.click("#toggleMembers");
  check("群设置里显示撤回和编辑时限，默认 24 小时", (await a.textContent("#editWindowStatus"))?.trim() === "24 小时内");
  await a.selectOption("#editWindowSelect", "120");
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).editWindow === 120, room, { timeout: 10000 });
  await shot(a, "edit-window");
  await a.click("#toggleMembers");
  await b.click("#toggleMembers");
  check("只有群主能改时限", (await b.textContent("#editWindowStatus"))?.trim() === "2 分钟内" && !(await b.isVisible("#editWindowSelect")));
  await b.click("#toggleMembers");
  await client(b, `.messages.find((m) => m.text === "同意，我今天改一版").recv -= 200000`);
  await b.evaluate("veilApp.ui.tick++");
  await b.hover(li("同意，我今天改一版"));
  check("过了时限：自己的消息旁不再有编辑和撤回", (await b.locator(`${li("同意，我今天改一版")} .edit-btn, ${li("同意，我今天改一版")} .recall-btn`).count()) === 0);

  // ---- @everyone ----
  await c.click("#text");
  await c.keyboard.type("@");
  await c.waitForSelector("#mentionList li");
  const forMember = await c.locator("#mentionList li b").allTextContents();
  await c.fill("#text", "");
  await b.click("#text");
  await b.keyboard.type("@");
  await b.waitForSelector("#mentionList li");
  const forAdmin = await b.locator("#mentionList li b").allTextContents();
  check("@ 列表：管理员有「所有人」，普通成员没有", forAdmin[0] === "所有人" && !forMember.includes("所有人"), `${forAdmin.join()} / ${forMember.join()}`);
  await shot(b, "mention-all");
  await b.keyboard.press("Enter");
  await b.keyboard.type("周五下午三点评审，都来");
  await a.evaluate("veilApp.ui.activeId = ''");
  await c.evaluate("veilApp.ui.activeId = ''");
  await b.keyboard.press("Enter");
  for (const p of [a, c]) await p.waitForSelector(`#rooms li[data-room="${room}"] .at-me`, { timeout: 10000 });
  const badge = await c.textContent(`#rooms li[data-room="${room}"] .at-me`);
  check("@所有人：每个人的群列表都标出来", badge === "[@所有人]", badge ?? "");
  await shot(c, "mention-all-badge");
  for (const p of [a, c]) await p.click(`#rooms li[data-room="${room}"]`);
  const hl = await c.locator(`${li("周五下午三点评审")} .at.me`).textContent();
  check("消息里的 @所有人 高亮", hl === "@所有人", hl ?? "");
  await say(c, "@所有人 我也喊一下");
  check("普通成员打的 @所有人 只是普通文字", (await a.locator(`${li("我也喊一下")} .at`).count()) === 0);

  // ---- announcement ----
  await c.click("#toggleMembers");
  check("没有公告时，普通成员看不到公告入口", !(await c.isVisible("#noticeSection")));
  await c.click("#toggleMembers");
  await c.evaluate("veilApp.ui.activeId = ''");
  await b.click("#toggleMembers");
  await b.click("#openNotice");
  await b.fill("#noticeText", "每周五下午三点设计评审，周四晚上前把稿子放到共享盘。\n\n请假提前在群里说一声。");
  await shot(b, "notice-edit");
  await b.click("#noticePublish");
  await b.click("#toggleMembers");
  for (const p of [a, b]) await p.waitForSelector("#noticeBar", { timeout: 10000 });
  const barText = await a.textContent("#noticeBar");
  check("管理员发布公告：显示在聊天顶部", !!barText?.includes("群公告") && !!barText?.includes("每周五下午三点设计评审"), barText ?? "");
  await c.waitForSelector(`#rooms li[data-room="${room}"] .at-me`, { timeout: 10000 });
  check("没在看这个群的人：群列表标出「群公告」", (await c.textContent(`#rooms li[data-room="${room}"] .at-me`)) === "[群公告]");
  await c.click(`#rooms li[data-room="${room}"]`);
  await shot(c, "notice-bar");
  await c.click("#noticeBar");
  const body = await c.textContent("#noticeDialog");
  check("点开看全文和发布人；普通成员不能改", !!body?.includes("请假提前在群里说一声") && !!body?.includes("周航 发布于") && !(await c.isVisible("#noticeEdit")) && !(await c.isVisible("#noticeRemove")), body ?? "");
  await shot(c, "notice-dialog");
  await c.click("#noticeDialog button:has-text('关闭')");
  check("看过之后群列表的标记消失", !(await c.isVisible(`#rooms li[data-room="${room}"] .at-me`)));
  await a.click("#noticeBar");
  await a.click("#noticeEdit");
  await a.fill("#noticeText", "评审改到周四下午三点。");
  await a.click("#noticePublish");
  await c.waitForFunction(() => document.querySelector("#noticeBar")?.textContent?.includes("评审改到周四"), null, { timeout: 10000 });
  await c.reload();
  await ready(c, "chat");
  await c.waitForSelector("#noticeBar", { timeout: 10000 });
  check("修改后的公告刷新页面还在", !!(await c.textContent("#noticeBar"))?.includes("评审改到周四"));
  await a.click("#noticeBar");
  await a.click("#noticeRemove");
  for (const p of pages) await p.waitForSelector("#noticeBar", { state: "detached", timeout: 10000 });
  check("撤下公告：顶部的公告栏消失，群里留一行说明", (await b.locator(`#log li.system:has-text("撤下了群公告")`).count()) === 1);

  // Phone width, dark.
  if (SHOTS) {
    await a.click("#noticeBar").catch(() => {});
    await b.click("#toggleMembers");
    await b.click("#openNotice");
    await b.fill("#noticeText", "每周五下午三点设计评审，周四晚上前把稿子放到共享盘。");
    await b.click("#noticePublish");
    await b.click("#toggleMembers");
    await c.waitForSelector("#noticeBar");
    await c.setViewportSize({ width: 390, height: 844 });
    await say(c, "收到");
    await c.click(li("收到") + " .bubble");
    await shot(c, "mobile-actions");
    await c.click("#actionsCancel");
    await c.emulateMedia({ colorScheme: "dark" });
    await shot(c, "mobile-dark");
    await a.emulateMedia({ colorScheme: "dark" });
    await shot(a, "desktop-dark");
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
