// Threads, pinned messages and favourites through the real page, in Chrome.
// Run: npm run build && npm run dev, then npm run test:threads-ui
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
  const li = (text: string) => `#log li[data-id]:has-text(${JSON.stringify(text)})`;
  const say = async (p: Page, text: string, who = [a, b]) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of who) await q.waitForSelector(li(text), { timeout: 10000 });
  };
  const inThread = async (p: Page, text: string, who = [a, b]) => {
    await p.fill("#threadText", text);
    await p.press("#threadText", "Enter");
    await p.waitForSelector(`#threadLog li:has-text(${JSON.stringify(text)})`, { timeout: 10000 });
    for (const q of who) await q.waitForFunction((t) => (window as any).veilApp.client((window as any).veilApp.ui.activeId).messages.some((m: any) => m.text === t), text, { timeout: 10000 });
  };
  const act = async (p: Page, text: string, btn: string) => {
    await p.hover(`${li(text)} .bubble`);
    await p.click(`${li(text)} ${btn}`);
  };

  await a.click("#newRoom");
  await a.fill("#newRoomName", "产品设计组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  const add = async (i: number) => {
    await a.click("#toggleMembers");
    await a.fill("#addName", ids[i]);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
    await a.click("#toggleMembers");
    await pages[i].evaluate("veilApp.refreshRooms()");
    await pages[i].click(`#rooms li[data-room="${room}"]`);
    await pages[i].waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  };
  await add(1);
  for (const p of [a, b]) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 2, room, { timeout: 15000 });

  await say(a, "下周三上线新版首页，发版清单在共享盘「发版」目录");
  await say(b, "收到");
  await say(a, "注册页的文案谁来定？");
  await say(b, "午饭吃什么");

  // ---- threads ----
  await act(b, "注册页的文案谁来定", ".thread-btn");
  await b.waitForSelector("#threadPanel");
  check("点消息旁的话题按钮：右边打开话题，带着原消息", !!(await b.textContent("#threadPanel .root"))?.includes("注册页的文案谁来定"));
  await inThread(b, "我来出第一版，周一给大家看");
  await inThread(b, "标题想改短一点，现在手机上要折行");
  const chipA = `${li("注册页的文案谁来定")} .thread-chip`;
  await a.waitForSelector(chipA, { timeout: 10000 });
  check("话题里的回复不出现在主聊天", (await a.locator(li("我来出第一版")).count()) === 0 && (await b.locator(li("我来出第一版")).count()) === 0);
  check("原消息下面显示回复数，有新回复时标出来", !!(await a.textContent(chipA))?.includes("2 条回复") && (await a.locator(`${chipA}.fresh`).count()) === 1, (await a.textContent(chipA)) ?? "");
  await shot(a, "thread-chip");
  await a.click(chipA);
  await a.waitForSelector("#threadLog li:has-text('标题想改短一点')");
  check("点回复数：打开话题看到全部回复，新回复标记消失", (await a.locator("#threadLog li").count()) === 2 && (await a.locator(`${chipA}.fresh`).count()) === 0);
  await inThread(a, "可以，标题控制在 12 个字以内");
  await b.waitForSelector("#threadLog li:has-text('12 个字以内')", { timeout: 10000 });
  check("别人开着话题时，新回复直接出现在里面", !!(await b.textContent("#threadPanel .n"))?.includes("3 条回复"));
  await shot(b, "thread-panel");
  await say(b, "主聊天继续聊别的");
  check("话题开着不影响主聊天", (await a.locator(li("主聊天继续聊别的")).count()) === 1);
  await a.click("#threadPanel button:has-text('关闭')");
  check("关掉话题面板", !(await a.isVisible("#threadPanel")));

  // ---- pins ----
  await act(a, "下周三上线新版首页", ".pin-btn");
  for (const p of [a, b]) await p.waitForSelector("#pinBar", { timeout: 10000 });
  const barB = (await b.textContent("#pinBar")) ?? "";
  check("置顶：所有人的群顶部出现这条消息", barB.includes("林夏") && barB.includes("下周三上线新版首页") && barB.includes("1 条"), barB);
  check("群里有提示谁置顶了", (await b.locator("#log li.system:has-text('林夏置顶了一条消息')").count()) === 1);
  await b.setInputFiles("#filePicker", { name: "发版清单.txt", mimeType: "text/plain", buffer: Buffer.from("1. 首页\n2. 注册页\n") });
  for (const p of [a, b]) await p.waitForSelector(li("发版清单.txt"), { timeout: 15000 });
  await act(b, "发版清单.txt", ".pin-btn");
  await a.waitForFunction(() => document.querySelector("#pinBar")?.textContent?.includes("2 条"), null, { timeout: 10000 });
  check("文件也能置顶，顶部显示最新的一条", !!(await a.textContent("#pinBar"))?.includes("发版清单.txt"));
  await shot(a, "pin-bar");
  await a.click("#pinBar .bar");
  await a.waitForSelector("#pinList li");
  check("展开看到全部置顶和是谁置顶的", (await a.locator("#pinList li").count()) === 2 && !!(await a.textContent("#pinList"))?.includes("周航 置顶"));
  await shot(a, "pin-list");
  await a.click("#pinList li:has-text('下周三上线新版首页') .body");
  const flashed = await a.waitForSelector(`${li("下周三上线新版首页")}.flash`, { timeout: 3000 }).then(() => true, () => false);
  check("点一条置顶：跳到原消息并高亮", flashed);

  // Someone who joins later: sees the pins, and finds a thread by its next reply.
  await add(2);
  await c.waitForSelector("#pinBar", { timeout: 15000 });
  await c.click("#pinBar .bar");
  check("后加入的成员也看到置顶（原消息他没有）", (await c.locator("#pinList li").count()) === 2 && (await c.locator(li("下周三上线新版首页")).count()) === 0, (await c.textContent("#pinBar")) ?? "");
  await c.click("#pinBar .bar");
  await a.click(chipA);
  await inThread(a, "文案定了，周二合进去", [a, b, c]);
  await c.waitForSelector(li("文案定了，周二合进去"), { timeout: 10000 });
  const stand = (await c.textContent(`${li("文案定了，周二合进去")} .th`)) ?? "";
  check("后加入的成员：话题的新回复带着话题开头出现在聊天里", stand.includes("话题") && stand.includes("注册页的文案谁来定"), stand);
  await c.click(`${li("文案定了，周二合进去")} .th`);
  await c.waitForSelector("#threadPanel");
  await inThread(c, "我刚进群，文案我也看一眼", [a, b, c]);
  check("他也能在话题里回复", (await a.locator("#threadLog li:has-text('我刚进群')").count()) === 1 && (await c.locator(`${li("文案定了，周二合进去")} .thread-chip`).count()) === 1);
  await c.click("#threadPanel button:has-text('关闭')");
  await a.click("#threadPanel button:has-text('关闭')");

  await b.click("#pinBar .bar");
  await b.click("#pinList li:has-text('下周三上线新版首页') button:has-text('取消置顶')");
  for (const p of [a, b, c]) await p.waitForFunction(() => document.querySelector("#pinBar")?.textContent?.includes("1 条"), null, { timeout: 10000 });
  check("任何成员都能取消置顶，所有人同步", (await a.locator("#log li.system:has-text('周航取消了一条置顶')").count()) === 1);
  await b.click("#pinBar .bar");

  // ---- favourites ----
  await b.click("#favoritesBtn");
  check("还没有收藏时有说明", await b.isVisible("#favEmpty"));
  await b.click("#favoritesPanel button:has-text('关闭')");
  await act(b, "下周三上线新版首页", ".fav-btn");
  await b.waitForSelector(`${li("下周三上线新版首页")} .fav-btn.on`, { timeout: 15000 });
  await act(b, "发版清单.txt", ".fav-btn");
  await b.waitForSelector(`${li("发版清单.txt")} .fav-btn.on`, { timeout: 15000 });
  check("收藏不出现在群列表里，别人也看不出来", (await b.locator("#rooms li[data-room]").count()) === 1 && (await a.locator(`${li("下周三上线新版首页")} .fav-btn.on`).count()) === 0);
  await b.click("#favoritesBtn");
  await b.waitForSelector("#favList li");
  const favs = (await b.textContent("#favList")) ?? "";
  check("收藏列表：消息、作者、来自哪个群", (await b.locator("#favList li").count()) === 2 && favs.includes("下周三上线新版首页") && favs.includes("林夏") && favs.includes("产品设计组") && favs.includes("发版清单.txt"), favs);
  await shot(b, "favorites");
  await b.click("#favoritesPanel button:has-text('关闭')");
  await b.reload();
  await ready(b, "chat");
  await b.click("#favoritesBtn");
  await b.waitForSelector("#favList li", { timeout: 15000 });
  check("刷新后收藏还在", (await b.locator("#favList li").count()) === 2);
  await b.click("#favList li:has-text('下周三上线新版首页') .text");
  const jumped = await b.waitForSelector(`${li("下周三上线新版首页")}.flash`, { timeout: 5000 }).then(() => true, () => false);
  check("点一条收藏：打开那个群并跳到原消息", jumped && !(await b.isVisible("#favoritesPanel")));
  await b.click("#favoritesBtn");
  await b.click("#favList li:has-text('发版清单.txt') button:has-text('取消收藏')");
  await b.waitForFunction(() => document.querySelectorAll("#favList li").length === 1, null, { timeout: 10000 });
  check("取消收藏", (await b.locator("#favList li").count()) === 1);
  await b.click("#favoritesPanel button:has-text('关闭')");
  // The server's list calls that room a chat with someone else: it stays my own.
  const other = (await a.evaluate("veilApp.ui.me.name")) as string;
  const claims: string[] = [];
  b.on("request", (r) => r.url().endsWith("/claim") && claims.push(r.url()));
  await b.route("**/api/rooms", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    for (const r of body.rooms ?? []) if (r.dm) r.dm = other;
    await route.fulfill({ response: res, json: body });
  });
  const own = (await b.evaluate("[...veilApp.rooms.values()].find((r) => r.info?.dm === veilApp.ui.me.name)?.id")) as string;
  await b.evaluate((id) => (window as any).veilApp.rooms.get(id).client.connect(), own);
  await b.evaluate("veilApp.refreshRooms()");
  await sleep(1500);
  const told = await b.evaluate((id) => (window as any).veilApp.rooms.get(id).info.dm, own);
  await b.click("#favoritesBtn");
  const kept = await b.locator("#favList li").count();
  check("服务器把收藏说成和别人的私聊：不加人，收藏照旧", told === other && !claims.length && kept === 1, `${told === other} ${claims.length} ${kept}`);
  await b.click("#favoritesPanel button:has-text('关闭')");
  await b.unroute("**/api/rooms");
  const serverSaw = await fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.text());
  check("服务器上没有明文", !serverSaw.includes("下周三上线") && !serverSaw.includes("文案定了"));

  // Phone width, dark.
  if (SHOTS) {
    await a.click(chipA);
    await a.emulateMedia({ colorScheme: "dark" });
    await shot(a, "thread-dark");
    await c.setViewportSize({ width: 390, height: 844 });
    await shot(c, "mobile-pins");
    await c.click(`${li("文案定了，周二合进去")} .thread-chip`);
    await shot(c, "mobile-thread");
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
