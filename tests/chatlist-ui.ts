// Pinning and archiving chats in the list, through the real page, in Chrome.
// Run: npm run build && npm run dev, then npm run test:chatlist-ui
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
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 30000 });
  await p.goto(`${BASE}/`);
  await ready("auth");
  await p.fill("#regDisplayName", "林夏");
  await p.click("#register");
  await ready("phrase");
  await p.check("#phraseSaved");
  await p.click("#phraseDone");
  await ready("chat");
  await p.click("#guideSkip").catch(() => {});
  const shot = async (name: string) => {
    if (!SHOTS) return;
    await p.waitForSelector(".toast", { state: "detached", timeout: 6000 }).catch(() => {});
    await sleep(300);
    await p.screenshot({ path: `${SHOTS}/${name}.png` });
  };

  const ids: Record<string, string> = {};
  const say = async (text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    await p.waitForSelector(`#log li[data-id]:has-text(${JSON.stringify(text)})`, { timeout: 10000 });
  };
  for (const [name, text] of [
    ["产品设计组", "新版首页的稿子我放群文件了"],
    ["周末爬山", "这周六早上七点，老地方集合"],
    ["读书会", "下一本读《沙丘》"],
    ["公司全员", "周五下午三点全员会"],
  ]) {
    await p.click("#newRoom");
    await p.fill("#newRoomName", name);
    await p.click("#createRoom");
    await p.waitForFunction((n) => (window as any).veilApp.client((window as any).veilApp.ui.activeId)?.groupName === n, name, { timeout: 15000 });
    ids[name] = (await p.evaluate("veilApp.ui.activeId")) as string;
    await say(text);
    await sleep(1100); // one second apart, so the order in the list is certain
  }
  const row = (name: string) => `#rooms li[data-room="${ids[name]}"]`;
  const order = async () => {
    const got = (await p.$$eval("#rooms li[data-room]", (els) => els.map((e) => (e as HTMLElement).dataset.room))) as string[];
    return got.map((id) => Object.keys(ids).find((n) => ids[n] === id) ?? "?").join(",");
  };
  // What this page tells my other devices: every list it posts, in whichever room.
  // (As a string: tsx adds helpers to named functions that the page does not have.)
  const SPY = `
    window.sentChats = [];
    (function () {
      const proto = Object.getPrototypeOf(veilApp.client(veilApp.ui.roomIds[0]));
      const post = proto.post;
      proto.post = function (pl, tries) { if (pl.type === "chats") sentChats.push({ personal: this.personal, set: pl.set, full: pl.full }); return post.call(this, pl, tries); };
    })();
  `;
  await p.evaluate(SPY);
  check("开始：按最新消息排", (await order()) === "公司全员,读书会,周末爬山,产品设计组", await order());

  // 1. Pin, from the button on the line.
  await p.hover(row("产品设计组"));
  await p.click(`${row("产品设计组")} .row-more`);
  await p.waitForSelector("#roomMenu");
  const labels = (await p.$$eval("#roomMenu [data-act]", (els) => els.map((e) => e.textContent!.trim()))).join("|");
  check("菜单：置顶、归档", labels === "置顶|归档", labels);
  check("菜单打开时焦点在第一项", (await p.evaluate(() => (document.activeElement as HTMLElement)?.dataset.act)) === "pin");
  await shot("chatlist-menu");
  await p.keyboard.press("Escape");
  check("按 Esc 关掉菜单", (await p.locator("#roomMenu").count()) === 0);
  await p.hover(row("产品设计组"));
  await p.click(`${row("产品设计组")} .row-more`);
  await p.click('#roomMenu [data-act="pin"]');
  await p.waitForSelector(`${row("产品设计组")}.pinned`);
  check("置顶的聊天排到最上面，有图钉标记", (await order()) === "产品设计组,公司全员,读书会,周末爬山" && (await p.locator(`${row("产品设计组")} .pin`).count()) === 1, await order());
  await p.click(row("读书会"));
  await say("周日晚上八点线上聊");
  check("别的聊天来了新消息，置顶的还在最上面", (await order()) === "产品设计组,读书会,公司全员,周末爬山", await order());
  await p.waitForFunction(() => (window as any).sentChats.length > 0, null, { timeout: 15000 }).catch(() => {});
  const sent = (await p.evaluate("sentChats")) as { personal: boolean; set: Record<string, { pin?: boolean }> }[];
  check("置顶通过只有自己设备的房间告诉我的其他设备", sent.length === 1 && sent[0].personal && sent[0].set[ids["产品设计组"]]?.pin === true, JSON.stringify(sent));
  check("那个房间不出现在聊天列表里", (await p.locator("#rooms li[data-room]").count()) === 4);

  // 2. Archive, from a right click.
  await p.click(row("周末爬山"), { button: "right" });
  await p.waitForSelector("#roomMenu");
  await p.click('#roomMenu [data-act="archive"]');
  await p.waitForSelector(row("周末爬山"), { state: "detached" });
  const archRow = ((await p.textContent("#archivedRow")) ?? "").replace(/\s+/g, "");
  check("归档的聊天离开列表，顶上多出「已归档的聊天」", (await order()) === "产品设计组,读书会,公司全员" && archRow === "已归档的聊天1", `${await order()} / ${archRow}`);
  await p.click(row("公司全员"), { button: "right" });
  await p.click('#roomMenu [data-act="archive"]');
  await p.waitForSelector(row("公司全员"), { state: "detached" });
  await shot("chatlist-main");
  await p.emulateMedia({ colorScheme: "dark" });
  await shot("chatlist-dark");
  await p.emulateMedia({ colorScheme: "light" });
  await p.click("#archivedRow");
  await p.waitForSelector("#archivedBack");
  check("点进去看到归档的聊天", (await order()) === "公司全员,周末爬山", await order());
  await p.hover(row("周末爬山"));
  await p.click(`${row("周末爬山")} .row-more`);
  const labels2 = (await p.$$eval("#roomMenu [data-act]", (els) => els.map((e) => e.textContent!.trim()))).join("|");
  check("归档的聊天菜单里是「取消归档」", labels2 === "置顶|取消归档", labels2);
  await shot("chatlist-archived");
  await p.click('#roomMenu [data-act="archive"]');
  await p.waitForSelector(row("周末爬山"), { state: "detached" });
  await p.click("#archivedBack");
  check("取消归档后回到列表原来的位置", (await order()) === "产品设计组,读书会,周末爬山", await order());

  // 3. An archived chat that is pinned comes back; a pinned one that is archived loses the pin.
  await p.click("#archivedRow");
  await p.click(row("公司全员"), { button: "right" });
  await p.click('#roomMenu [data-act="pin"]');
  await p.waitForSelector("#archivedBack", { state: "detached" });
  check("置顶一个归档的聊天：它回到列表并置顶；归档空了就回到列表", (await order()).startsWith("公司全员,产品设计组") || (await order()).startsWith("产品设计组,公司全员"), await order());
  await p.click(row("公司全员"), { button: "right" });
  await p.click('#roomMenu [data-act="archive"]');
  await p.waitForSelector(row("公司全员"), { state: "detached" });
  const flags = (await p.evaluate((id) => JSON.stringify((window as any).veilApp.ui.chats[id]), ids["公司全员"])) as string;
  check("归档一个置顶的聊天：置顶取消", flags.includes('"arch":true') && !flags.includes("pin"), flags);

  // 4. Still there after a reload.
  await p.reload();
  await ready("chat");
  await p.waitForSelector(`${row("产品设计组")}.pinned`, { timeout: 15000 });
  check("刷新后置顶和归档都还在", (await order()) === "产品设计组,读书会,周末爬山" && ((await p.textContent("#archivedRow")) ?? "").replace(/\s+/g, "") === "已归档的聊天1", await order());

  // 5. Another device of mine changes the list (what arrives from my own room).
  check("这台设备上有只属于自己设备的房间", !!(await p.evaluate("[...veilApp.rooms.values()].some((r) => r.client.personal)")));
  await p.evaluate(SPY);
  await p.evaluate(`
    window.selfClient = [...veilApp.rooms.values()].find((r) => r.client.personal).client;
    selfClient.onChats({ ${JSON.stringify(ids["产品设计组"])}: { at: Date.now() + 5 } }, false);
  `);
  await p.waitForSelector(`${row("产品设计组")}.pinned`, { state: "detached" });
  check("另一台设备取消置顶：这里跟着变", (await order()) === "读书会,周末爬山,产品设计组", await order());
  await sleep(300);
  check("收到别的设备的改动不会再发回去", ((await p.evaluate("sentChats.length")) as number) === 0);
  // A device that just joined sends all it has: one old record.
  await p.evaluate(`selfClient.onChats({ ${JSON.stringify(ids["产品设计组"])}: { pin: true, at: 1 } }, true)`);
  await p.waitForFunction(() => (window as any).sentChats.length > 0, null, { timeout: 10000 }).catch(() => {});
  const reply = (await p.evaluate("sentChats")) as { set: Record<string, { arch?: boolean; pin?: boolean }>; full?: boolean }[];
  check(
    "新加入的设备发来它的整份列表：把它没有的和更旧的告诉它",
    reply.length === 1 && !reply[0].full && reply[0].set[ids["公司全员"]]?.arch === true && !reply[0].set[ids["产品设计组"]]?.pin && (await order()) === "读书会,周末爬山,产品设计组",
    JSON.stringify(reply),
  );

  // 6. A phone: hold the chat for a sheet from the bottom.
  await p.setViewportSize({ width: 390, height: 800 });
  await p.evaluate("veilApp.ui.activeId = ''");
  await p.waitForSelector(row("读书会"));
  await p.dispatchEvent(row("读书会"), "contextmenu");
  await p.waitForSelector("#roomMenu.dialog");
  const sheet = await p.$$eval("#roomMenu [data-act]", (els) => els.map((e) => ({ t: e.textContent!.trim(), h: e.getBoundingClientRect().height })));
  check("手机：长按聊天，从底部出操作表，每项够高", sheet.map((s) => s.t).join("|") === "置顶|归档" && sheet.every((s) => s.h >= 44) && (await p.isVisible("#roomMenuCancel")), JSON.stringify(sheet));
  await shot("chatlist-mobile-sheet");
  await p.click('#roomMenu [data-act="pin"]');
  await p.waitForSelector(`${row("读书会")}.pinned`);
  check("手机：置顶生效，没有误打开聊天", (await p.evaluate("veilApp.ui.activeId")) === "" && (await order()).startsWith("读书会"), await order());
  await shot("chatlist-mobile");

  const real = errors.filter((e) => !/favicon|ERR_|Failed to load resource/.test(e));
  check("页面没有报错", real.length === 0, real.join(" | "));
  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
