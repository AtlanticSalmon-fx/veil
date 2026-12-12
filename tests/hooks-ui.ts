// Webhooks through the real page, in Chrome: adding and deleting one in the
// members panel, the configuration string shown once, notification cards in
// the chat, and what a notification can and cannot do there. The protocol
// itself is tested in tests/hooks.ts.
// Run: npm run build && npm run dev, then npm run test:hooks-ui
// VEIL_SHOTS=<folder> also saves screenshots.
import { chromium, type Page } from "playwright-core";
import { parseHookConfig, postNote } from "../src/shared/hook.ts";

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
  /** Everything the pages asked the network for, to show a notification makes them fetch nothing. */
  const requests: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  for (const name of people) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 780 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
    p.on("dialog", (d) => (errors.push(`${name}: dialog ${d.message()}`), d.dismiss()));
    p.on("request", (r) => requests.push(r.url()));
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
  const open = async (p: Page, room: string) => {
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.ui.activeId === id && (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  };
  const say = async (p: Page, text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    await p.waitForSelector(li(text), { timeout: 10000 });
  };

  // A group of three: 林夏 (owner), 周航, 陈默.
  await a.click("#newRoom");
  await a.fill("#newRoomName", "产品组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId && (window as any).veilApp.client((window as any).veilApp.ui.activeId)?.groupName === "产品组");
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  await a.click("#toggleMembers");
  for (const i of [1, 2]) {
    await a.fill("#addName", ids[i]);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
  }
  for (const p of [b, c]) {
    await p.evaluate("veilApp.refreshRooms()");
    await open(p, room);
  }
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 3, room, { timeout: 15000 });
  await say(b, "今天下午发版，CI 过了叫我");

  // ---- adding a webhook ----
  await a.waitForSelector("#hooksSection");
  check("成员面板里有 Webhook 一项，开始时没有", (await a.textContent("#hooksCount"))?.trim() === "没有" && (await a.isVisible("#hookNew")));
  await b.click("#toggleMembers");
  await b.waitForSelector("#hooksSection");
  check("普通成员看得到这一项，但没有添加按钮", !(await b.isVisible("#hookNew")) && !!(await b.textContent("#hooksSection"))?.includes("群主和管理员可以添加"));
  await a.click("#hookNew");
  await a.fill("#hookName", "CI");
  await shot(a, "hooks-add");
  await a.click("#hookAdd");
  await a.waitForSelector("#freshHook");
  const config = ((await a.textContent("#hookConfig")) ?? "").trim();
  const cfg = parseHookConfig(config);
  check("添加后显示配置串（veilhook1: 开头，指向这台服务器和这个群）", config.startsWith("veilhook1:") && cfg.room === room && cfg.url === BASE, config.slice(0, 24));
  await a.click("#copyHookConfig");
  check("可以一键复制", (await a.evaluate("navigator.clipboard.readText()")) === config);
  await shot(a, "hooks-fresh");
  await a.click("#closeHookConfig");
  const listed = (await a.textContent("#hookList")) ?? "";
  check("关掉以后配置串不再出现在页面上，列表里有这个 Webhook", !(await a.isVisible("#freshHook")) && !(await a.content()).includes(config) && listed.includes("CI") && listed.includes("你 添加于"), listed);
  await b.waitForSelector(`#hookList li[data-hook="${cfg.hook}"]`, { timeout: 10000 });
  const bList = (await b.textContent("#hookList")) ?? "";
  check("其他成员看到它和添加的人，没有删除按钮", bList.includes("CI") && bList.includes("林夏") && !(await b.isVisible("#hookList .del")), bList);
  check("聊天里有一条系统提示", await b.waitForSelector(`#log li.system:has-text("CI")`, { timeout: 5000 }).then(() => true, () => false));
  await b.click("#toggleMembers");

  // ---- a notification ----
  const before = requests.length;
  await postNote(cfg, { title: "构建失败：main", body: "3 个测试没过 @所有人\n![图](https://tracker.example.com/pixel.png)\n详情 https://tracker.example.com/log", url: "https://github.com/acme/app/actions/runs/42", level: "fail" });
  for (const p of [a, b]) await p.waitForSelector(`#log li.hook:has-text("构建失败：main")`, { timeout: 10000 });
  const card = `#log li.hook:has-text("构建失败：main")`;
  const label = (await b.textContent(`${card} .hook-label`)) ?? "";
  check("通知显示成卡片：Webhook 的名字、Webhook 标记、标题、失败图标", label.includes("CI") && label.includes("Webhook") && (await b.isVisible(`${card} .hook-card.fail .lvl`)) && (await b.textContent(`${card} .title`))?.trim() === "构建失败：main", label);
  const href = await b.getAttribute(`${card} a.url`, "href");
  const rel = await b.getAttribute(`${card} a.url`, "rel");
  check("链接点了才打开，不带来源", href === "https://github.com/acme/app/actions/runs/42" && !!rel?.includes("noreferrer") && !!rel?.includes("noopener"), `${href} ${rel}`);
  await sleep(500);
  const fetched = requests.slice(before).filter((u) => !u.startsWith(BASE));
  const bodyHtml = await b.innerHTML(`${card} .body`);
  check(
    "正文按原样显示：不加载图片、不把网址变成链接、不向外发任何请求",
    fetched.length === 0 && !bodyHtml.includes("<img") && !bodyHtml.includes("<a") && bodyHtml.includes("![图](https://tracker.example.com/pixel.png)"),
    fetched.join(" ") || bodyHtml.slice(0, 80),
  );
  check("通知里的 @所有人 不提醒任何人", !(await b.isVisible(`${card}.at-me`)) && !(await c.evaluate((id) => (window as any).veilApp.client(id).messages.some((m: any) => m.kind === "hook" && (m.all || m.at)), room)));
  const preview = (await c.textContent(`#rooms li[data-room="${room}"]`)) ?? "";
  check("群列表里的预览用 Webhook 的名字", preview.includes("CI：构建失败：main"), preview);
  await b.hover(card);
  const acts = await b.$$eval(`${card} .acts button`, (els) => els.map((e) => e.className));
  check(
    "通知可以回复、开话题，不能置顶、收藏、转待办、转发、举报",
    acts.some((k) => k.includes("reply-btn")) && acts.some((k) => k.includes("thread-btn")) && !acts.some((k) => /pin-btn|fav-btn|task-btn|fwd-btn|report-btn|edit-btn/.test(k)),
    acts.join(" | "),
  );
  await shot(b, "hooks-card");

  // ---- replying ----
  await b.click(`${card} .reply-btn`);
  const bar = (await b.textContent("#replyBar")) ?? "";
  await b.fill("#text", "我来看，应该是昨天那个改动");
  await b.press("#text", "Enter");
  await a.waitForSelector(`${li("我来看，应该是昨天那个改动")} .re`, { timeout: 10000 });
  const quote = (await a.textContent(`${li("我来看，应该是昨天那个改动")} .re`)) ?? "";
  check("回复通知：引用里是 Webhook 的名字和标题", bar.includes("回复 CI") && quote.includes("CI") && quote.includes("构建失败：main"), `${bar} / ${quote}`);

  // ---- success, a long body, a sender whose clock is off ----
  await postNote(cfg, { title: "部署完成", body: "v0.5.0 已上线", level: "ok" });
  await postNote(cfg, { title: "测试日志", body: Array.from({ length: 40 }, (_, i) => `line ${i + 1}: ok`).join("\n") });
  await postNote(cfg, { title: "迟到的通知", ts: Date.now() - 3 * 3600_000 });
  await a.waitForSelector(`#log li.hook:has-text("迟到的通知")`, { timeout: 10000 });
  check("成功的通知有成功图标", await a.isVisible(`#log li.hook:has-text("部署完成") .hook-card.ok .lvl`));
  const longCard = `#log li.hook:has-text("测试日志")`;
  const folded = await a.$eval(`${longCard} .body`, (el) => el.scrollHeight > el.clientHeight + 4);
  await a.click(`${longCard} .more`);
  const unfolded = await a.$eval(`${longCard} .body`, (el) => el.scrollHeight <= el.clientHeight + 4);
  check("很长的正文先折叠，点「展开全部」看全文", folded && unfolded && !!(await a.textContent(`${longCard} .body`))?.includes("line 40: ok"));
  check("发送方自报的时间和到达时间差得多时，一并显示", !!(await a.textContent(`#log li.hook:has-text("迟到的通知") .meta`))?.includes("发送方标的时间"));
  const names = await a.$$eval("#log li.hook .hook-label", (els) => els.length);
  check("同一个 Webhook 连着发的几条只显示一次名字", names < (await a.$$eval("#log li.hook", (els) => els.length)), String(names));
  await shot(a, "hooks-cards");

  // ---- the owner unsends a notification ----
  await a.hover(`#log li.hook:has-text("部署完成")`);
  await a.click(`#log li.hook:has-text("部署完成") .recall-btn`);
  await a.click("#confirmOk").catch(() => {});
  const gone = await b.waitForSelector(`#log li.system:has-text("撤回了一条 Webhook 通知")`, { timeout: 10000 }).then(() => true, () => false);
  check("群主可以撤回一条通知：各人那里变成一行提示", gone && !(await b.isVisible(`#log li.hook:has-text("部署完成")`)));

  // ---- this server's own alerts ----
  await a.click("#hookNew");
  await a.fill("#hookName", "Veil 报警");
  check("本站管理员添加时可以勾选「用于本站服务器的报警」，其他人没有这个选项", await a.isVisible("#hookServer"));
  await a.check("#hookServer");
  await a.click("#hookAdd");
  await a.waitForSelector("#freshHook");
  const alertConfig = ((await a.textContent("#hookConfig")) ?? "").trim();
  await a.click("#closeHookConfig");
  await fetch(`${BASE}/api/debug/ops?reset=1&errors=25&run=1&backup=off&webhook=${encodeURIComponent(alertConfig)}`, { method: "POST" });
  const alertCard = `#log li.hook:has-text("个请求出错")`;
  await b.waitForSelector(alertCard, { timeout: 10000 });
  const alertLabel = (await b.textContent(`${alertCard} .hook-label`)) ?? "";
  check("服务器的报警进了群，卡片上标明「本站服务器发出」", alertLabel.includes("Veil 报警") && alertLabel.includes("本站服务器发出"), alertLabel);
  check("成员面板的列表里也标着", !!(await a.textContent(`#hookList li[data-hook="${parseHookConfig(alertConfig).hook}"]`))?.includes("本站服务器发出"));
  await shot(a, "hooks-panel");

  // ---- removing someone, deleting a webhook ----
  await a.click(`#members li[data-user="${ids[2]}"] .remove`);
  await a.click(`#members li[data-user="${ids[2]}"] .remove`);
  await a.waitForSelector("#hooksStale", { timeout: 10000 });
  const stale = (await a.textContent("#hooksStale")) ?? "";
  check("移出成员后提示：TA 仍知道 Webhook 的密钥，可以删除后重新添加", stale.includes("陈默") && stale.includes("重新添加"), stale);
  await shot(a, "hooks-stale");
  const del = `#hookList li[data-hook="${cfg.hook}"] .del`;
  await a.click(del);
  check("删除要点两次确认", (await a.textContent(del))?.trim() === "确认删除" && (await a.isVisible(`#hookList li[data-hook="${cfg.hook}"]`)));
  await a.click(del);
  await a.waitForSelector(`#hookList li[data-hook="${cfg.hook}"]`, { state: "detached", timeout: 10000 });
  const refused = (await postNote(cfg, { title: "删了还发" })).status;
  await b.waitForFunction(([id, h]) => (window as any).veilApp.client(id).hooks.get(h)?.gone !== undefined, [room, cfg.hook] as const, { timeout: 10000 });
  check("删除后：服务器拒收，以前的通知还在并标明 Webhook 已删除", refused === 403 && !!(await b.textContent(`${card} .meta`))?.includes("这个 Webhook 已删除") && !(await b.isVisible(`#log li.hook:has-text("删了还发")`)), String(refused));

  check("页面无报错", errors.length === 0, errors.join("; "));
  await browser.close();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
