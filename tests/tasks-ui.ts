// AI summary of unread messages and to-dos through the real page, in Chrome.
// Run: npm run build && npm run dev, then npm run test:tasks-ui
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
  const has = (p: Page, room: string, text: string) =>
    p.waitForFunction(([id, t]) => (window as any).veilApp.client(id).messages.some((m: any) => m.text === t), [room, text], { timeout: 10000 });
  const li = (text: string) => `#log li[data-id]:has-text(${JSON.stringify(text)})`;

  await a.click("#newRoom");
  await a.fill("#newRoomName", "产品设计组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  await a.click("#toggleMembers");
  for (const i of [1, 2]) {
    await a.fill("#addName", ids[i]);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
  }
  check("没开 @AI 的群：没有 AI 摘要入口", !(await a.isVisible("#summarize")));
  await a.click("#toggleAi");
  await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, room);
  await a.click("#toggleMembers");
  for (const p of [b, c]) {
    await p.evaluate("veilApp.refreshRooms()");
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.client(id)?.state && (window as any).veilApp.client(id)?.aiEnabled, room, { timeout: 15000 });
  }
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 3, room, { timeout: 15000 });
  const say = async (p: Page, text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of pages) await has(q, room, text);
  };

  // ---- AI summary of what was unread ----
  // c looks elsewhere while the others talk.
  await c.evaluate("veilApp.ui.activeId = ''");
  const talk: [Page, string][] = [
    [a, "新版首页的稿子放在共享盘了，大家有空看一下"],
    [b, "看了，两栏布局比现在清楚很多"],
    [a, "注册那一步的说明文字有点长，手机上要滚两屏"],
    [b, "我周三前把说明文字压缩到一屏以内"],
    [a, "那发版定在周五下午，陈默负责回归测试可以吗"],
    [b, "另外定价页还没人看，下周再说"],
  ];
  for (const [p, t] of talk) await say(p, t);
  await c.click(`#rooms li[data-room="${room}"]`);
  const pill = await c.waitForSelector("#unreadPill", { timeout: 5000 }).then((e) => e.textContent(), () => "");
  check("打开有未读的群：顶部出现「N 条未读 · AI 摘要」", !!pill?.includes("6 条未读") && !!pill?.includes("AI 摘要"), pill ?? "");
  await shot(c, "unread-pill");
  await c.click("#unreadPill .go");
  await c.waitForSelector("#summaryDialog");
  const warn = (await c.textContent("#summaryWarning")) ?? "";
  const go = (await c.textContent("#summaryGo")) ?? "";
  check(
    "一键摘要先确认：说明消息会离开加密范围、经过哪里；默认总结未读的 6 条、只给自己看",
    warn.includes("离开加密范围") && warn.includes("Cloudflare") && go.includes("6") && (await c.isChecked('#summaryDialog input[name="range"][value="unread"]')) &&
      (await c.isChecked('#summaryDialog input[name="where"][value="me"]')),
    `${go} / ${warn.slice(0, 40)}`,
  );
  await shot(c, "summary-confirm");
  const aiBefore = await a.locator("#log li.ai").count();
  await c.click("#summaryGo");
  await c.waitForSelector("#summaryClose", { timeout: 15000 });
  const out = (await c.textContent("#summaryText")) ?? "";
  const scope = (await c.textContent("#summaryScope")) ?? "";
  await sleep(500);
  check(
    "摘要只显示给自己：群里没有多出任何消息",
    out.includes("Workers AI 模拟回答") && scope.includes("只有你看得到") && (await a.locator("#log li.ai").count()) === aiBefore && (await c.locator("#log li.ai").count()) === 0 &&
      !(await a.textContent("#log"))?.includes("总结"),
    `${out.slice(0, 60)} / ${scope}`,
  );
  await shot(c, "summary-result");
  check("总结过之后，未读提示条消失", !(await c.isVisible("#unreadPill")));
  await c.click("#summaryPost");
  for (const p of pages) await p.waitForSelector(`#log li.ai:has-text("总结 6 条消息")`, { timeout: 10000 });
  const foot = (await a.textContent(`#log li.ai:has-text("总结 6 条消息") .ai-foot`)) ?? "";
  check("再点「发到群里」：作为 AI 消息加密发出，大家能看到是哪 6 条发给了 AI", foot.includes("陈默") && foot.includes("6 条消息") && !(await c.isVisible("#summaryDialog")), foot);
  await a.click(`#log li.ai:has-text("总结 6 条消息") .shared-link`);
  const flashed = await a.waitForSelector(`${li("定价页还没人看")}.flash`, { timeout: 3000 }).then(() => true, () => false);
  check("点「6 条消息」：高亮被总结的那几条", flashed);
  await shot(a, "summary-posted");

  // From the header, without unread: the latest N, straight to the group.
  await b.click("#summarize");
  await b.waitForSelector("#summaryDialog");
  const ranges = await b.locator('#summaryDialog input[name="range"]').evaluateAll((els) => els.map((e) => `${(e as HTMLInputElement).value}${(e as HTMLInputElement).checked ? "*" : ""}`));
  check("从顶栏打开（没有未读）：没有「未读」选项；消息不多时只列一个「全部 N 条」", ranges.join() === "7*", ranges.join());
  await b.check('#summaryDialog input[name="where"][value="group"]');
  await b.click("#summaryGo");
  for (const p of pages) await p.waitForSelector(`#log li.ai:has-text("总结 7 条消息")`, { timeout: 15000 });
  await b.waitForSelector("#summaryDialog", { state: "detached", timeout: 5000 }).catch(() => {});
  check("选「发到群里」：总结完直接发出并关掉窗口（之前的 AI 摘要也算一条）", !(await b.isVisible("#summaryDialog")));

  // ---- to-dos ----
  await a.hover(li("我周三前把说明文字压缩到一屏以内"));
  await a.click(`${li("我周三前把说明文字压缩到一屏以内")} .task-btn`);
  await a.waitForSelector("#tasksPanel");
  const prefilled = await a.inputValue("#taskText");
  check("消息旁的「转为待办」：打开待办窗口，内容填好了这条消息", prefilled === "我周三前把说明文字压缩到一屏以内" && !!(await a.textContent("#taskForm .from"))?.includes("来自消息"), prefilled);
  await a.fill("#taskText", "周三前把注册说明文字压缩到一屏以内");
  await a.selectOption("#taskTo", ids[1]);
  await shot(a, "task-new");
  await a.click("#taskAdd");
  await a.waitForSelector(`#taskList li.task:has-text("周三前把注册说明文字压缩到一屏以内")`, { timeout: 10000 });
  await a.fill("#taskText", "订周五下午的会议室");
  await a.press("#taskText", "Enter");
  await a.waitForSelector(`#taskList li.task:has-text("订周五下午的会议室")`, { timeout: 10000 });
  await a.fill("#taskText", "周五回归测试");
  await a.selectOption("#taskTo", ids[2]);
  await a.click("#taskAdd");
  await a.waitForSelector(`#taskList li.task:has-text("周五回归测试")`, { timeout: 10000 });
  check("添加后列表里有三条，输入框清空", (await a.locator("#taskList li.task").count()) === 3 && (await a.inputValue("#taskText")) === "");
  await shot(a, "tasks");
  await a.click("#tasksPanel button:has-text('关闭')");

  await b.waitForSelector("#openTasks .dot.mine", { timeout: 10000 });
  const dotB = await b.textContent("#openTasks .dot");
  const dotA = await a.textContent("#openTasks .dot");
  const note = await b.locator(`#log li.system:has-text("创建了待办")`).first().textContent();
  check(
    "被指派的人：顶栏待办按钮亮起自己的条数；聊天里有一行说明",
    dotB?.trim() === "1" && dotA?.trim() === "3" && !(await a.isVisible("#openTasks .dot.mine")) && !!note?.includes("林夏") && !!note?.includes("交给你"),
    `${dotB} / ${dotA} / ${note}`,
  );
  await b.click("#openTasks");
  await b.waitForSelector("#tasksPanel");
  await b.click("#tasksMine");
  const mine = await b.locator("#taskList li.task .txt").allTextContents();
  check("「交给我的」只列出自己的", mine.join() === "周三前把注册说明文字压缩到一屏以内", mine.join());
  await shot(b, "tasks-mine");
  await b.click(`#taskList li.task .src`);
  const jumped = await b.waitForSelector(`${li("我周三前把说明文字压缩到一屏以内")}.flash`, { timeout: 3000 }).then(() => true, () => false);
  check("点「原消息」：跳到那条消息并高亮", jumped && !(await b.isVisible("#tasksPanel")));

  await b.click("#openTasks");
  await b.click(`#taskList li.task:has-text("周三前把注册说明文字") .tick`);
  await b.waitForSelector("#tasksDoneToggle", { timeout: 10000 });
  await a.waitForFunction((id) => (window as any).veilApp.client(id).taskList.filter((t: any) => t.done).length === 1, room, { timeout: 10000 });
  await a.waitForSelector(`#log li.system:has-text("完成了待办")`, { timeout: 5000 });
  check("勾完成：自己的条数清掉，别人那边同步、聊天里有说明", !(await b.isVisible("#openTasks .dot.mine")) && (await a.textContent("#openTasks .dot"))?.trim() === "2");
  await b.click("#tasksDoneToggle");
  const doneTxt = await b.textContent("#taskDoneList li.task");
  check("已完成的收在下面，写着谁完成的", !!doneTxt?.includes("周三前把注册说明文字") && !!doneTxt?.includes("我 完成"), doneTxt ?? "");
  check("别人建的待办：普通成员没有删除按钮", (await b.locator("#tasksPanel .del").count()) === 0);
  await b.click("#tasksPanel button:has-text('关闭')");

  // c hands their task to a; a (owner and creator) removes one.
  await c.click("#openTasks");
  await c.selectOption(`#taskList li.task:has-text("周五回归测试") select.to`, ids[0]);
  await a.waitForSelector("#openTasks .dot.mine", { timeout: 10000 });
  check("改负责人：新负责人那边亮起", (await a.textContent("#openTasks .dot"))?.trim() === "1");
  await c.click("#tasksPanel button:has-text('关闭')");
  await a.click("#openTasks");
  await a.hover(`#taskList li.task:has-text("订周五下午的会议室")`);
  await a.click(`#taskList li.task:has-text("订周五下午的会议室") .del`);
  await c.waitForFunction((id) => (window as any).veilApp.client(id).taskList.length === 2, room, { timeout: 10000 });
  const left = await a.waitForFunction(() => document.querySelectorAll("#taskList li.task").length === 1, undefined, { timeout: 5000 }).then(() => true, () => false);
  check("创建人删除待办：大家那边都没了", left);
  await a.click("#tasksPanel button:has-text('关闭')");

  // Survives a reload (kept in the device's encrypted store).
  await b.reload();
  await ready(b, "chat");
  await b.click(`#rooms li[data-room="${room}"]`);
  await b.click("#openTasks");
  const after = await b.locator("#taskList li.task .txt").allTextContents();
  check("刷新后待办还在", after.join() === "周五回归测试" && (await b.isVisible("#tasksDoneToggle")), after.join());
  await b.click("#tasksPanel button:has-text('关闭')");

  // Phone width, dark.
  if (SHOTS) {
    await a.click("#openTasks");
    await a.emulateMedia({ colorScheme: "dark" });
    await shot(a, "tasks-dark");
    await a.click("#tasksPanel button:has-text('关闭')");
    await b.setViewportSize({ width: 390, height: 844 });
    await shot(b, "mobile-head");
    await b.click(li("发版定在周五下午") + " .bubble");
    await shot(b, "mobile-actions");
    await b.click("#actionsCancel");
    await b.click("#openTasks");
    await shot(b, "mobile-tasks");
    await b.click("#tasksPanel button:has-text('关闭')");
    await b.click("#moreBtn");
    await shot(b, "mobile-more");
    await b.click("#summarize");
    await shot(b, "mobile-summary");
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
