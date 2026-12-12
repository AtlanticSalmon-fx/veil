// Report, block and suspend through the real page, in Chrome.
//   - a message from someone else can be reported; its text goes along only if ticked
//   - blocking (with the report, or from the member list) hides their
//     messages, keeps them out of unread counts, and they cannot open a
//     one-to-one chat; unblocking (from the profile) shows them again
//   - the admin sees the report with the attached text and suspends the
//     account; the suspended page is signed out and cannot sign in
// Run: npm run build && npm run dev, then npm run test:moderation-ui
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
  // 林夏 is this server's admin.
  await a.context().setExtraHTTPHeaders({ "x-veil-admins": ids[0] });
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    await p.waitForSelector(".toast", { state: "detached", timeout: 6000 }).catch(() => {});
    await sleep(300);
    await p.screenshot({ path: `${SHOTS}/${name}.png` });
  };
  const li = (text: string) => `#log li[data-id]:has-text(${JSON.stringify(text)})`;
  const say = async (p: Page, text: string, to = pages) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of to) await q.waitForSelector(li(text), { timeout: 10000 });
  };

  await a.click("#newRoom");
  await a.fill("#newRoomName", "周末徒步");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  await a.click("#toggleMembers");
  for (const i of [1, 2]) {
    await a.fill("#addName", ids[i]);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
  }
  await a.click("#toggleMembers");
  for (const p of [b, c]) {
    await p.evaluate("veilApp.refreshRooms()");
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  }
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 3, room, { timeout: 15000 });

  await say(a, "周六早上八点在地铁站集合");
  await say(c, "你们谁再迟到我就把你们的照片发出去");
  await say(b, "收到");

  // ---- report (and block) from a message ----
  await b.hover(li("照片发出去"));
  check("别人的消息旁有举报按钮，自己的没有", (await b.isVisible(`${li("照片发出去")} .report-btn`)) && (await b.locator(`${li("收到")} .report-btn`).count()) === 0);
  await b.click(`${li("照片发出去")} .report-btn`);
  await b.waitForSelector("#reportDialog");
  const quote = await b.textContent("#reportDialog .quote");
  check(
    "举报弹窗：说明管理员看不到聊天内容，默认附上这条消息并同时屏蔽",
    !!(await b.textContent("#reportDialog"))?.includes("管理员看不到聊天内容") && !!quote?.includes("照片发出去") && (await b.isChecked("#reportAttach")) && (await b.isChecked("#reportBlock")),
  );
  check("没选原因不能提交", await b.isDisabled("#reportSubmit"));
  await b.check('input[data-reason="harassment"]');
  await b.fill("#reportNote", "群里威胁人");
  await shot(b, "report-dialog");
  await b.click("#reportSubmit");
  await b.waitForSelector("#reportDialog", { state: "detached" });
  await b.waitForFunction((u) => (window as any).veilApp.ui.blocked.includes(u), ids[2], { timeout: 10000 });
  check("提交后：被屏蔽的人的消息在这里不显示了，别人的照常", (await b.locator(li("照片发出去")).count()) === 0 && (await b.locator(li("周六早上八点")).count()) === 1);
  check("别人那里照常显示", (await a.locator(li("照片发出去")).count()) === 1);

  // New messages from the blocked person: not shown, not counted, not in the list preview.
  await b.click(`#rooms li:not([data-room="${room}"])`).catch(() => {});
  await b.evaluate(() => ((window as any).veilApp.ui.activeId = ""));
  await say(c, "看到了没有", [a, c]);
  await sleep(1500);
  const unread = await b.evaluate((id) => document.querySelector(`#rooms li[data-room="${id}"] .unread`)?.textContent ?? "", room);
  const preview = await b.evaluate((id) => document.querySelector(`#rooms li[data-room="${id}"]`)?.textContent ?? "", room);
  check("被屏蔽的人的新消息不算未读，也不出现在群列表预览里", !unread && !preview.includes("看到了没有"), `${unread} / ${preview}`);
  await b.click(`#rooms li[data-room="${room}"]`);
  check("打开群也看不到", (await b.locator(li("看到了没有")).count()) === 0);

  // Member list: marked as blocked; the blocked person cannot open a one-to-one chat.
  await b.click("#toggleMembers");
  check("成员列表里标着「已屏蔽」，按钮变成解除屏蔽", !!(await b.textContent(`#members li[data-user="${ids[2]}"] .blocked-badge`)) && (await b.textContent(`#members li[data-user="${ids[2]}"] .block-btn`))?.trim() === "解除屏蔽");
  await shot(b, "members-blocked");
  await b.click("#toggleMembers");
  await c.click("#toggleMembers");
  await c.click(`#members li[data-user="${ids[1]}"] .dm`);
  // Nothing says "blocked": the chat opens, and the note is the one for someone who has not been online.
  const dmNote = await c.waitForSelector(".toast", { timeout: 15000 }).then((t) => t.textContent()).catch(() => "");
  check("被屏蔽的人发起私聊：看不出被屏蔽，提示和对方很久没上线时一样", String(dmNote).includes("上线后才能收到") && !String(await c.evaluate("window.veilLastError ?? ''")).includes("屏蔽"), String(dmNote));
  await c.evaluate("window.veilLastError = ''");
  await c.click("#toggleMembers").catch(() => {});

  // ---- admin: the report, then suspend ----
  await a.reload();
  await ready(a, "chat");
  const badge = await a.textContent("#adminBtn .count").catch(() => "");
  check("管理员按钮上显示待处理举报数", badge?.trim() === "1", String(badge));
  await a.click("#adminBtn");
  await a.waitForSelector(`#adminReports li[data-user="${ids[2]}"]`, { timeout: 10000 });
  const rep = (await a.textContent(`#adminReports li[data-user="${ids[2]}"]`)) ?? "";
  check("管理员看到：谁举报了谁、原因、说明、附上的文字和「无法核实」", rep.includes(ids[1]) && rep.includes("骚扰") && rep.includes("群里威胁人") && rep.includes("照片发出去") && rep.includes("没法核实"), rep);
  await shot(a, "admin-report");
  await a.click(`#adminReports li[data-user="${ids[2]}"] .suspend`);
  check("停用要点两次", (await a.textContent(`#adminReports li[data-user="${ids[2]}"] .suspend`))?.trim() === "确认停用");
  await a.click(`#adminReports li[data-user="${ids[2]}"] .suspend`);
  await a.waitForSelector(`#adminReports li[data-user="${ids[2]}"]`, { state: "detached", timeout: 10000 });
  await a.fill("#adminSearch", ids[2]);
  await a.press("#adminSearch", "Enter");
  await a.waitForSelector(`#adminUsers li[data-user="${ids[2]}"] .badge.suspended`, { timeout: 10000 });
  check("账号列表里显示「已停用」和恢复按钮", (await a.textContent(`#adminUsers li[data-user="${ids[2]}"] .unsuspend`))?.trim() === "恢复");
  await shot(a, "admin-suspended");
  await a.click("#adminPanel header .icon-btn");

  await c.reload();
  await c.waitForFunction(() => ["auth", "revoked"].includes((window as any).veilReady), null, { timeout: 20000 });
  check("停用后对方页面不再是登录状态", ["auth", "revoked"].includes(String(await c.evaluate("veilReady"))), String(await c.evaluate("veilReady")));
  check("群里的其他人把 TA 的设备移出加密群", await a.waitForFunction(([id, u]) => (window as any).veilApp.client(id).deviceCount(u) === 0, [room, ids[2]], { timeout: 30000 }).then(() => true, () => false));

  // ---- unblock from the profile ----
  await b.click("#profileBtn");
  await b.waitForSelector("#blockedList", { timeout: 10000 });
  await shot(b, "profile-blocked");
  await b.click(`#blockedList li[data-user="${ids[2]}"] .unblock`);
  await b.waitForSelector("#blockedList", { state: "detached", timeout: 10000 });
  await b.click("#profilePanel header .icon-btn");
  await b.waitForSelector(li("照片发出去"), { timeout: 10000 });
  check("解除屏蔽后，以前的消息又显示出来", (await b.locator(li("看到了没有")).count()) === 1);

  check("页面没有报错", !errors.length, errors.join(" | "));
  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
