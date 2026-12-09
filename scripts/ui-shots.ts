// Screenshots of the interface with a realistic conversation, for design review
// and the README. Run: npm run build && npm run dev, then
//   CHROME_PATH=... npx tsx scripts/ui-shots.ts <output folder>
import { chromium, type Page, type Route } from "playwright-core";
import { confirmPhrase } from "../tests/phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const OUT = process.argv[2] ?? "shots";
const LOOKS = (process.env.VEIL_LOOKS ?? "").split(",").filter(Boolean); // design previews only
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ANSWER =
  "可以分三步：\n1. 周三前把新版首页的两栏布局定稿，先不动配色。\n2. 周四用测试群走一遍注册和加设备的流程，记下卡住的地方。\n3. 周五上午合并，下午部署。\n需要的话我可以把这三步整理成检查清单。";

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const people = ["林夏", "周航", "陈默"];
  const pages: Page[] = [];
  const ids: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const fakeClaude = async (route: Route) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const events: [string, unknown][] = [
      ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    await route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("") });
  };
  for (const name of people) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, locale: "zh-CN" });
    await ctx.route("https://api.anthropic.com/**", fakeClaude);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    if (name === people[0]) {
      await p.screenshot({ path: `${OUT}/auth.png` });
      await p.setViewportSize({ width: 390, height: 844 });
      await p.screenshot({ path: `${OUT}/auth-mobile.png` });
      await p.setViewportSize({ width: 1280, height: 800 });
    }
    await p.fill("#regDisplayName", name);
    await p.click("#register");
    await ready(p, "phrase");
    ids.push((await p.textContent("#newId")) ?? "");
    if (name === people[0]) await p.screenshot({ path: `${OUT}/phrase.png` });
    await confirmPhrase(p);
    await ready(p, "chat");
    await p.click("#guideSkip"); // the first-run guide has its own shots (tests/onboarding.ts)
    pages.push(p);
  }
  const [a, b, c] = pages;
  const say = async (p: Page, text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    await sleep(250);
  };
  const makeRoom = async (name: string, invite: number[]) => {
    await a.click("#newRoom");
    await a.fill("#newRoomName", name);
    await a.click("#createRoom");
    await a.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, name);
    const id = await a.evaluate(() => (window as any).veilApp.ui.activeId as string);
    if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
    for (const i of invite) {
      await a.fill("#addName", ids[i]);
      await a.click("#add");
      await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
    }
    for (const i of invite) {
      await pages[i].evaluate(() => (window as any).veilApp.refreshRooms());
      await pages[i].click(`#rooms li[data-room="${id}"]`);
      await pages[i].waitForFunction((id) => (window as any).veilApp.client(id)?.state, id, { timeout: 15000 });
    }
    await sleep(400);
    return id;
  };

  await makeRoom("周末爬山", [2]);
  await say(a, "周六早上八点，地铁站 B 口集合");
  await say(c, "收到，我带水和吃的");
  await makeRoom("发布准备", [1]);
  await say(b, "安全审查的清单我今晚过一遍");
  const main = await makeRoom("产品设计组", [1, 2]);
  await a.click("#toggleAi");
  await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, main);
  await a.click("#toggleMembers");
  await say(a, "新版首页的稿子放在共享盘了，大家有空看一下");
  await say(b, "看了，两栏布局比现在清楚很多");
  await say(b, "配色我觉得可以再克制一点");
  await say(c, "同意。另外注册那一步的说明文字有点长，手机上要滚两屏");
  await say(a, "好，说明文字我来压缩。这周能发吗？");
  await say(b, "周五应该可以，前提是周三前定稿");
  await a.click("#aiSettingsBtn");
  await a.fill("#aiKey", "sk-ant-demo");
  await a.click("#aiSave");
  await a.fill("#text", "@AI 按上面的讨论，帮我们排一下这周的发布步骤");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  await a.getByRole("button", { name: "最近 5 条" }).click();
  await a.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
  await a.screenshot({ path: `${OUT}/ai-confirm.png` });
  await a.click("#aiSend");
  await a.waitForSelector("#log li.ai[data-id]", { timeout: 15000 });
  await say(c, "这个安排可以，我周四负责走流程");
  await say(a, "那就这么定");
  await sleep(500);

  const shoot = async (p: Page, name: string) => {
    await sleep(350); // dialogs fade in
    await p.screenshot({ path: `${OUT}/${name}.png` });
    await p.emulateMedia({ colorScheme: "dark" });
    await sleep(300); // colour transitions
    await p.screenshot({ path: `${OUT}/${name}-dark.png` });
    await p.emulateMedia({ colorScheme: "light" });
    await sleep(300);
  };
  const all = async (suffix: string) => {
    await shoot(a, `chat${suffix}`);
    await a.click("#toggleMembers");
    await shoot(a, `members${suffix}`);
    await a.click("#toggleMembers");
    await a.click("#profileBtn");
    await shoot(a, `profile${suffix}`);
    await a.click("#profilePanel button:has-text('关闭')");
    await a.click("#devicesBtn");
    await a.click("#addDevice");
    await a.waitForSelector("#linkUrl");
    await shoot(a, `devices${suffix}`);
    await a.click("#devicesPanel button:has-text('关闭')");
    await a.click("#notifyBtn");
    await shoot(a, `notify${suffix}`);
    await a.click("#notifyPanel button:has-text('关闭')");
    await a.click("#searchAll");
    await a.fill("#searchInput", "定稿");
    await shoot(a, `search${suffix}`);
    await a.click("#searchPanel button:has-text('关闭')");
    // Phone: the list, then the conversation.
    await b.setViewportSize({ width: 390, height: 844 });
    await b.click(".back");
    await shoot(b, `mobile-list${suffix}`);
    await b.click(`#rooms li[data-room="${main}"]`);
    await sleep(300);
    await shoot(b, `mobile-chat${suffix}`);
    await b.click("#toggleMembers");
    await shoot(b, `mobile-members${suffix}`);
    await b.click("#membersPanel button:has-text('关闭')");
    await b.click("#searchRoom");
    await b.fill("#searchInput", "定稿");
    await shoot(b, `mobile-search${suffix}`);
    await b.click("#searchPanel button:has-text('关闭')");
    await b.setViewportSize({ width: 1280, height: 800 });
  };
  await a.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
  if (!LOOKS.length) await all("");
  const key = async (suffix: string) => {
    await sleep(400);
    await a.screenshot({ path: `${OUT}/chat${suffix}.png` });
    await a.click("#toggleMembers");
    await sleep(300);
    await a.screenshot({ path: `${OUT}/members${suffix}.png` });
    await a.click("#toggleMembers");
    await a.click("#profileBtn");
    await sleep(400);
    await a.screenshot({ path: `${OUT}/profile${suffix}.png` });
    await a.click("#profilePanel button:has-text('关闭')");
    await b.setViewportSize({ width: 390, height: 844 });
    await b.click(".back");
    await sleep(300);
    await b.screenshot({ path: `${OUT}/mobile-list${suffix}.png` });
    await b.click(`#rooms li[data-room="${main}"]`);
    await sleep(400);
    await b.screenshot({ path: `${OUT}/mobile-chat${suffix}.png` });
    await b.setViewportSize({ width: 1280, height: 800 });
  };
  for (const look of LOOKS) {
    for (const p of [a, b]) {
      await p.evaluate((l) => (localStorage.veilLook = l), look);
      await p.reload();
      await ready(p, "chat");
      await p.click(`#rooms li[data-room="${main}"]`);
      await p.waitForSelector("#log li.ai[data-id]");
    }
    await key(`-${look}`);
  }
  await browser.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
