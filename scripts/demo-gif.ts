// Records the README demo animation: a group chat where a message arrives,
// someone asks @AI, confirms what leaves the encryption, and the answer lands.
// Run: npm run build && npm run dev, then
//   CHROME_PATH=... npx tsx scripts/demo-gif.ts <output.gif> [en|zh]
// Needs ffmpeg on PATH. The AI answer is canned (no key or network needed).
import { chromium, type Page, type Route } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmPhrase } from "../tests/phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const OUT = process.argv[2] ?? "demo.gif";
const LANG = process.argv[3] === "zh" ? "zh" : "en";
const WIDTH = 1040;
const HEIGHT = 680;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const T = {
  en: {
    people: ["Alice", "Ben", "Chloe"],
    room: "Product team",
    before: [
      [0, "The new homepage draft is in the shared drive, have a look when you can"],
      [1, "Looked at it. The two-column layout is much clearer"],
      [2, "Agreed. The sign-up copy is a bit long though, two screens on a phone"],
      [0, "I'll trim the copy. Can we ship this week?"],
    ] as [number, string][],
    live: [1, "Friday should work, if the design is final by Wednesday"] as [number, string],
    ask: "@AI based on the discussion above, lay out this week's release steps",
    answer:
      "Three steps:\n1. By Wednesday: finalize the two-column homepage and the shorter sign-up copy.\n2. Thursday: walk through sign-up and adding a device in a test group, note anything that gets stuck.\n3. Friday: merge in the morning, deploy in the afternoon.\nI can turn this into a checklist if you like.",
    after: [2, "Works for me, I'll take the Thursday walkthrough"] as [number, string],
  },
  zh: {
    people: ["林夏", "周航", "陈默"],
    room: "产品设计组",
    before: [
      [0, "新版首页的稿子放在共享盘了，大家有空看一下"],
      [1, "看了，两栏布局比现在清楚很多"],
      [2, "同意。不过注册那一步的说明文字有点长，手机上要滚两屏"],
      [0, "好，说明文字我来压缩。这周能发吗？"],
    ] as [number, string][],
    live: [1, "周五应该可以，前提是周三前定稿"] as [number, string],
    ask: "@AI 按上面的讨论，帮我们排一下这周的发布步骤",
    answer:
      "可以分三步：\n1. 周三前把新版首页的两栏布局和压缩后的说明文字定稿。\n2. 周四用测试群走一遍注册和加设备的流程，记下卡住的地方。\n3. 周五上午合并，下午部署。\n需要的话我可以把这三步整理成检查清单。",
    after: [2, "这个安排可以，我周四负责走流程"] as [number, string],
  },
}[LANG];

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const pages: Page[] = [];
  const ids: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  const fakeClaude = async (route: Route) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const events: [string, unknown][] = [
      ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: T.answer } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    await sleep(900); // so the "thinking" state is visible in the recording
    await route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("") });
  };
  for (const name of T.people) {
    const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, locale: LANG === "zh" ? "zh-CN" : "en-US" });
    await ctx.route("https://api.anthropic.com/**", fakeClaude);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.fill("#regDisplayName", name);
    await p.click("#register");
    await ready(p, "phrase");
    ids.push((await p.textContent("#newId")) ?? "");
    await confirmPhrase(p);
    await ready(p, "chat");
    await p.click("#guideSkip");
    pages.push(p);
  }
  const [a] = pages;
  const say = async (i: number, text: string) => {
    await pages[i].fill("#text", text);
    await pages[i].press("#text", "Enter");
    await sleep(300);
  };

  await a.click("#newRoom");
  await a.fill("#newRoomName", T.room);
  await a.click("#createRoom");
  await a.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, T.room);
  const room = await a.evaluate(() => (window as any).veilApp.ui.activeId as string);
  if (!(await a.isVisible("#membersPanel"))) await a.click("#toggleMembers");
  for (const i of [1, 2]) {
    await a.fill("#addName", ids[i]);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${ids[i]}"]`, { timeout: 10000 });
  }
  for (const i of [1, 2]) {
    await pages[i].evaluate(() => (window as any).veilApp.refreshRooms());
    await pages[i].click(`#rooms li[data-room="${room}"]`);
    await pages[i].waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  }
  await a.click("#toggleAi");
  await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, room);
  await a.click("#toggleMembers");
  await a.click("#aiSettingsBtn");
  await a.fill("#aiKey", "sk-ant-demo");
  await a.click("#aiSave");
  for (const [i, text] of T.before) await say(i, text);
  await a.waitForSelector(".toast", { state: "detached", timeout: 10000 }).catch(() => {});
  await sleep(500);

  // Record: screenshots as fast as they come, each shown until the next one.
  const dir = mkdtempSync(join(tmpdir(), "veil-demo-"));
  const frames: { file: string; at: number }[] = [];
  let recording = true;
  const loop = (async () => {
    while (recording) {
      const file = join(dir, `${String(frames.length).padStart(5, "0")}.png`);
      const at = Date.now();
      await a.screenshot({ path: file });
      frames.push({ file, at });
      await sleep(Math.max(0, 90 - (Date.now() - at)));
    }
  })();

  // The "sent to AI" marks under the ticked messages push the list up, so scroll down like a reader would.
  const bottom = () => a.evaluate(() => document.querySelector("#log li:last-child")?.scrollIntoView({ block: "end", behavior: "smooth" }));
  await a.mouse.move(4, 4);
  await sleep(1200);
  await say(...T.live);
  await sleep(1400);
  await a.click("#text");
  await a.locator("#text").pressSequentially(T.ask, { delay: LANG === "zh" ? 95 : 42 });
  await sleep(500);
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  await sleep(1800);
  await a.getByRole("button", { name: LANG === "zh" ? "最近 5 条" : "Last 5" }).click();
  await sleep(2200);
  await a.click("#aiSend");
  await a.mouse.move(4, 4); // keep the hover toolbar off the messages
  await a.waitForSelector("#log li.ai[data-id]", { timeout: 15000 });
  await bottom();
  await sleep(2200);
  await say(...T.after);
  await bottom();
  await sleep(3200);
  recording = false;
  await loop;
  const end = Date.now();
  await browser.close();

  const list = frames.map((f, i) => `file '${f.file}'\nduration ${(((frames[i + 1]?.at ?? end) - f.at) / 1000).toFixed(3)}`).join("\n");
  writeFileSync(join(dir, "frames.txt"), `${list}\nfile '${frames[frames.length - 1].file}'\n`);
  const palette = join(dir, "palette.png");
  const input = ["-f", "concat", "-safe", "0", "-i", join(dir, "frames.txt")];
  const scale = "fps=10,scale=880:-1:flags=lanczos";
  execFileSync("ffmpeg", ["-v", "error", "-y", ...input, "-vf", `${scale},palettegen=max_colors=128:stats_mode=diff`, palette]);
  execFileSync("ffmpeg", ["-v", "error", "-y", ...input, "-i", palette, "-lavfi", `${scale}[x];[x][1:v]paletteuse=dither=none:diff_mode=rectangle`, OUT]);
  rmSync(dir, { recursive: true, force: true });
  console.log(`${OUT}: ${frames.length} frames, ${((end - frames[0].at) / 1000).toFixed(1)}s`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
