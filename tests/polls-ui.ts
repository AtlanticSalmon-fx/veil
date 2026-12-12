// Drafts, polls and forwarding through the real page, in Chrome.
// Run: npm run build && npm run dev, then npm run test:polls-ui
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
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 780 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
    p.on("dialog", (d) => (errors.push(`${name}: dialog ${d.message()}`), d.dismiss()));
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

  /** A group of 林夏 and the given others. */
  async function group(name: string, members: number[]): Promise<string> {
    await a.click("#newRoom");
    await a.fill("#newRoomName", name);
    await a.click("#createRoom");
    await a.waitForFunction((n) => (window as any).veilApp.ui.activeId && (window as any).veilApp.client((window as any).veilApp.ui.activeId)?.groupName === n, name);
    const room = (await a.evaluate("veilApp.ui.activeId")) as string;
    await a.click("#toggleMembers");
    for (const i of members) {
      await a.fill("#addName", ids[i]);
      await a.click("#add");
      await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
    }
    await a.click("#toggleMembers");
    for (const i of members) {
      await pages[i].evaluate("veilApp.refreshRooms()");
      await open(pages[i], room);
    }
    for (const p of [a, ...members.map((i) => pages[i])]) await p.waitForFunction(([id, n]) => (window as any).veilApp.client(id).profiles.size === n, [room, members.length + 1] as const, { timeout: 15000 });
    return room;
  }
  const weekend = await group("周末活动", [2]);
  const team = await group("产品组", [1, 2]);
  await open(c, team);
  const say = async (p: Page, text: string, room = team, who = pages) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of who) await q.waitForFunction(([id, t]) => (window as any).veilApp.client(id).messages.some((m: any) => m.text === t), [room, text] as const, { timeout: 10000 });
  };

  // ---- drafts ----
  await say(b, "下周一上线，测试环境今晚冻结");
  await a.fill("#text", "我觉得可以再等一天，");
  await open(a, weekend);
  check("切到别的群：输入框是那个群自己的（空的）", (await a.inputValue("#text")) === "");
  const preview = await a.textContent(`#rooms li[data-room="${team}"] .preview`);
  check("群列表里显示 [草稿] 和草稿内容", !!preview?.includes("[草稿]") && !!preview.includes("我觉得可以再等一天"), preview ?? "");
  await shot(a, "draft-list");
  await open(a, team);
  check("回到原来的群：草稿还在", (await a.inputValue("#text")) === "我觉得可以再等一天，");
  // (Written to the store when the chat closed: switching away above.)
  await a.reload();
  await ready(a, "chat");
  await open(a, team);
  check("刷新页面后草稿还在", (await a.inputValue("#text")) === "我觉得可以再等一天，");
  await say(a, "好的，我这边没问题");
  await a.hover(li("我这边没问题"));
  await a.click(`${li("我这边没问题")} .edit-btn`);
  check("编辑消息时输入框换成那条消息", (await a.inputValue("#text")) === "好的，我这边没问题");
  await a.press("#text", "Escape");
  check("发出后草稿清空，编辑取消后不会把旧草稿带回来", (await a.inputValue("#text")) === "");
  await a.fill("#text", "还没写完的话");
  await a.hover(li("我这边没问题"));
  await a.click(`${li("我这边没问题")} .edit-btn`);
  await a.fill("#text", "好的，我这边没问题。");
  await a.press("#text", "Enter");
  await a.waitForSelector(`${li("我这边没问题。")} .edited`, { timeout: 10000 });
  check("编辑完：之前没写完的草稿回到输入框", (await a.inputValue("#text")) === "还没写完的话");
  await a.fill("#text", "");

  // ---- polls ----
  await a.click("#newPoll");
  await a.fill("#pollQ", "周五团建去哪");
  const opts = a.locator("#pollDialog .poll-opt");
  await opts.nth(0).fill("爬山");
  await opts.nth(1).fill("桌游");
  await opts.nth(1).press("Enter");
  await opts.nth(2).fill("密室");
  check("发起投票：回车加一个选项", (await opts.count()) === 3);
  await shot(a, "poll-new");
  await a.click("#pollSend");
  for (const p of pages) await p.waitForSelector(`#log .poll:has-text("周五团建去哪")`, { timeout: 10000 });
  const pollId = (await a.evaluate(`veilApp.client(${JSON.stringify(team)}).messages.findLast((m) => m.poll).id`)) as string;
  const card = `#log .poll[data-poll="${pollId}"]`;
  check("所有人都看到投票卡片，三个选项", (await b.locator(`${card} .opt`).count()) === 3);
  await b.click(`${card} .opt[data-opt="1"]`);
  await c.click(`${card} .opt[data-opt="1"]`);
  await a.click(`${card} .opt[data-opt="0"]`);
  for (const p of pages) await p.waitForFunction(([id, m]) => Object.keys((window as any).veilApp.client(id).messages.find((x: any) => x.id === m)?.poll?.votes ?? {}).length === 3, [team, pollId] as const, { timeout: 10000 });
  await a.waitForFunction((s) => document.querySelector(s)?.textContent?.includes("3 人参与"), card);
  const n1 = await a.textContent(`${card} .opt[data-opt="1"] .n`);
  check("计票显示在每个选项上，自己选的打勾", !!n1?.startsWith("2") && (await a.getAttribute(`${card} .opt[data-opt="0"]`, "aria-pressed")) === "true", n1 ?? "");
  await a.click(`${card} .who-btn`);
  const who = await a.textContent(`${card} li:has(.opt[data-opt="1"]) .who`);
  check("「谁投了」列出名字", !!who?.includes("周航") && who.includes("陈默"), who ?? "");
  await shot(a, "poll-card");
  await c.click(`${card} .opt[data-opt="1"]`);
  await c.click(`${card} .opt[data-opt="2"]`);
  const moved = await Promise.all(pages.map((p) => p.waitForFunction(([id, m, u]) => (window as any).veilApp.client(id).messages.find((x: any) => x.id === m)?.poll?.votes?.[u]?.[0] === 2, [team, pollId, ids[2]] as const, { timeout: 10000 }).then(() => true, () => false)));
  check("单选投票：点另一个选项就是改投", moved.every(Boolean));
  check("普通成员不能结束别人的投票", (await b.locator(`${card} .end-btn`).count()) === 0);
  await shot(b, "poll-mine");
  await a.click(`${card} .end-btn`);
  for (const p of pages) await p.waitForSelector(`${card} .ended`, { timeout: 10000 });
  check("结束后：显示已结束，不能再投", await b.isDisabled(`${card} .opt[data-opt="0"]`));
  const list = await b.textContent(`#rooms li[data-room="${team}"] .preview`);
  check("群列表预览写「[投票] 问题」", !!list?.includes("[投票] 周五团建去哪"), list ?? "");
  await a.hover(card);
  check("投票不能编辑、不能转发", (await a.locator(`${li("周五团建去哪")} .edit-btn, ${li("周五团建去哪")} .fwd-btn`).count()) === 0);

  // ---- forward ----
  await a.hover(li("测试环境今晚冻结"));
  await a.click(`${li("测试环境今晚冻结")} .fwd-btn`);
  await a.waitForSelector("#forwardDialog");
  await a.fill("#forwardSearch", "周末");
  check("转发：按名字找聊天", (await a.locator("#forwardList li[data-room]").count()) === 1);
  await a.click(`#forwardList li[data-room="${weekend}"]`);
  await shot(a, "forward-dialog");
  await a.click("#forwardSend");
  await c.evaluate("veilApp.refreshRooms()");
  await open(c, weekend);
  await c.waitForSelector(`${li("测试环境今晚冻结")} .fwd`, { timeout: 10000 });
  const fwd = await c.textContent(`${li("测试环境今晚冻结")} .fwd`);
  check("对方看到「转发自 原作者」", !!fwd?.includes("转发自 周航"), fwd ?? "");
  await shot(c, "forwarded");

  // An attachment: decrypted here, uploaded again for the other group.
  await open(a, team);
  await b.setInputFiles("#filePicker", { name: "排期.txt", mimeType: "text/plain", buffer: Buffer.from("周一上线，周二复盘") });
  await a.waitForSelector(`${li("排期.txt")}`, { timeout: 15000 });
  await a.hover(li("排期.txt"));
  await a.click(`${li("排期.txt")} .fwd-btn`);
  await a.click(`#forwardList li[data-room="${weekend}"]`);
  await a.click("#forwardSend");
  await c.waitForSelector(`${li("排期.txt")} .fwd`, { timeout: 15000 });
  const files = (await c.evaluate(`veilApp.client(${JSON.stringify(weekend)}).messages.filter((m) => m.kind === "file").map((m) => m.file.id)`)) as string[];
  const orig = (await a.evaluate(`veilApp.client(${JSON.stringify(team)}).messages.filter((m) => m.kind === "file").map((m) => m.file.id)`)) as string[];
  check("转发附件：在新群里是一份新上传的文件", files.length === 1 && !orig.includes(files[0]));

  // ---- a phone ----
  await c.setViewportSize({ width: 390, height: 780 });
  await c.click(".head .back");
  await open(c, team);
  await c.waitForSelector(card);
  await c.locator(card).scrollIntoViewIfNeeded();
  await shot(c, "poll-phone");
  await c.click("#moreBtn");
  check("手机：「更多」菜单里有发起投票", await c.isVisible("#newPoll"));
  await c.click("#moreBtn").catch(() => c.mouse.click(5, 400));

  check("页面无报错", errors.length === 0, errors.join("; "));
  await browser.close();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
