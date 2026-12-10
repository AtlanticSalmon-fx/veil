// Local search (src/client/search.ts): matching rules, then the real page:
// search all groups or one, highlight, jump to the message.
// Run: npm run build && npm run dev, then npm run test:search
import { chromium, type Page } from "playwright-core";
import { fold, highlightParts, searchMessages, snippet, terms, type SearchSource } from "../src/client/search.ts";
import type { ChatMessage } from "../src/client/veil.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

function unit() {
  let seq = 0;
  const msg = (sender: string, text: string, kind: ChatMessage["kind"] = "text", extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id: String(++seq), seq, kind, sender, text, epoch: 1, ts: 1000 + seq, ...extra,
  });
  const names: Record<string, string> = { a: "Alice", b: "鲍勃" };
  const src = (room: string, title: string, messages: ChatMessage[]): SearchSource => ({ room, title, messages, nameOf: (u) => names[u] ?? u });
  const r1 = src("r1", "项目组", [
    msg("a", "周五下午三点开会"),
    msg("b", "收到，Meeting 改到 302"),
    msg("", "Alice 把 鲍勃 加进了群聊", "system"),
    msg("a", "季度报告.pdf", "file"),
    msg("b", "会议纪要：明天下午", "ai"),
    msg("a", "已经消失的下午茶", "text", { expiresAt: Date.now() - 1 }),
  ]);
  const r2 = src("r2", "家里", [msg("b", "下午去超市")]);
  const q = (s: string, list = [r1, r2]) => searchMessages(list, s).hits.map((h) => `${h.room}:${h.text ?? ""}${h.snippet}`);

  check("多个关键词同时包含；最新的在前", JSON.stringify(q("下午")) === JSON.stringify(["r2:下午去超市", "r1:会议纪要：明天下午", "r1:周五下午三点开会"]), q("下午").join(" | "));
  check("空格分开 = 都要包含", q("下午 开会").length === 1 && q("下午 超市 开会").length === 0);
  check("不分大小写、全角半角", q("meeting").length === 1 && q("ＭＥＥＴＩＮＧ").length === 1 && q("３０２").length === 1);
  check("能搜发送者名字：「鲍勃 下午」", JSON.stringify(q("鲍勃 下午")) === JSON.stringify(["r2:下午去超市", "r1:会议纪要：明天下午"]), q("鲍勃 下午").join(" | "));
  check("附件文件名、AI 回答能搜到；系统提示和已消失的搜不到", q("报告").length === 1 && q("纪要").length === 1 && q("加进了群聊").length === 0 && q("下午茶").length === 0);
  check("只搜一个群", q("下午", [r1]).length === 2);
  check("引号里的词组不拆开", JSON.stringify(terms('"下午 三点" Foo')) === JSON.stringify(["下午 三点", "foo"]) && q('"下午 三点"').length === 0 && q('"下午三点"').length === 1);
  const long = "很长的一段话".repeat(20) + "关键词在这里" + "后面还有".repeat(20);
  const sn = snippet(long, ["关键词"]);
  check("长消息只截取关键词附近", sn.includes("关键词") && sn.length <= 82 && sn.startsWith("…") && sn.endsWith("…"), sn);
  const parts = highlightParts("Meeting 和 ｍｅｅｔｉｎｇ", terms("meeting"));
  check(
    "高亮：大小写、全角都标出来",
    parts.filter((p) => p.hit).map((p) => p.text).join("|") === "Meeting|ｍｅｅｔｉｎｇ" && parts.map((p) => p.text).join("") === "Meeting 和 ｍｅｅｔｉｎｇ",
    JSON.stringify(parts),
  );
  check("空查询没有结果", searchMessages([r1], "   ").hits.length === 0 && fold("Ａ") === "a");
  const many = src("r3", "x", Array.from({ length: 250 }, (_, i) => msg("a", `第 ${i} 条 测试`)));
  const big = searchMessages([many], "测试");
  check("结果最多 200 条，并提示还有更多", big.hits.length === 200 && big.more);
}

async function browserPart() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const ctx = await browser.newContext({ locale: "zh-CN", ...(SHOTS ? { viewport: { width: 1100, height: 720 }, deviceScaleFactor: 2 } : {}) });
  const p: Page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  await p.goto(`${BASE}/`);
  await ready("auth");
  await p.click("#register");
  await ready("phrase");
  await confirmPhrase(p);
  await ready("chat");

  const rooms: string[] = [];
  for (const [name, lines] of [
    ["设计组", ["首页改版稿已上传", "下午评审首页", ...Array.from({ length: 40 }, (_, i) => `闲聊 ${i}`)]],
    ["运维组", ["首页 CDN 缓存清了", "明天升级数据库"]],
  ] as const) {
    await p.click("#newRoom");
    await p.fill("#newRoomName", name);
    await p.click("#createRoom");
    await p.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, name);
    rooms.push(await p.evaluate(() => (window as any).veilApp.ui.activeId));
    for (const l of lines) {
      await p.fill("#text", l);
      await p.press("#text", "Enter");
    }
    await p.waitForFunction((n) => (window as any).veilApp.client((window as any).veilApp.ui.activeId).outbox.length === 0 && document.querySelectorAll("#log li").length >= n, lines.length);
  }

  // All groups, from the side bar.
  await p.click("#searchAll");
  await p.fill("#searchInput", "首页");
  await p.waitForSelector("#searchResults li");
  const all = await p.$$eval("#searchResults li", (els) => els.map((e) => [(e as HTMLElement).dataset.room, e.querySelector("mark")?.textContent]));
  if (SHOTS) await p.screenshot({ path: `${SHOTS}/search-all.png` });
  check("搜索所有群：两个群的结果都有，关键词高亮", all.length === 3 && new Set(all.map((x) => x[0])).size === 2 && all.every((x) => x[1] === "首页"), JSON.stringify(all));
  await p.fill("#searchInput", "首页 评审");
  await p.waitForFunction(() => document.querySelectorAll("#searchResults li").length === 1);
  // Jump: the room opens at that message (an old one, far above the bottom), which flashes.
  await p.click("#searchResults li");
  const jumped = await p
    .waitForFunction(
      (room) => {
        const li = document.querySelector("#log li.flash");
        const log = document.querySelector("#log")?.closest("[class]")?.parentElement;
        return (window as any).veilApp.ui.activeId === room && !!li && li.textContent?.includes("下午评审首页") && (log ? true : true);
      },
      rooms[0],
      { timeout: 5000 },
    )
    .then(() => true, () => false);
  const visible = await p.evaluate(() => {
    const li = document.querySelector("#log li.flash");
    if (!li) return false;
    const r = li.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  });
  if (SHOTS) await p.screenshot({ path: `${SHOTS}/search-jump.png` });
  check("点结果：打开那个群，滚到那条消息并闪一下", jumped && visible, `打开=${jumped} 可见=${visible}`);

  // One group, from its header.
  await p.click("#searchRoom");
  await p.fill("#searchInput", "首页");
  await p.waitForSelector("#searchResults li");
  const one = await p.$$eval("#searchResults li", (els) => els.map((e) => (e as HTMLElement).dataset.room));
  await p.check("#searchPanel input[value=all]");
  const both = await p.$$eval("#searchResults li", (els) => els.length);
  await p.fill("#searchInput", "不存在的词");
  const empty = await p.isVisible("#searchEmpty");
  check("群里搜索：默认只搜本群，可切到所有群；搜不到有说明", one.length === 2 && one.every((r) => r === rooms[0]) && both === 3 && empty, `${one.length} / ${both}`);
  check("页面无报错", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
}

unit();
if (!process.argv.includes("--unit")) await browserPart();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
