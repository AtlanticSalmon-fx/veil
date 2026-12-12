// Chat export through the real page, in Chrome (web/session/export.ts,
// ExportDialog.vue):
//   - from a chat's header: this chat, without and with attachments; the
//     ZIP holds messages.html, messages.json and the attachments, decrypted
//     and byte-for-byte the same as sent
//   - nothing new goes to the server: while exporting, the page only GETs
//     the attachments it would fetch to show them
//   - disappearing messages are left out, and the dialog says how many
//   - from the profile: all chats, one folder each, and an index page
//   - the exported page opens from disk with no script, nothing loaded
//     from outside, and its images show
// Run: npm run build && npm run dev, then npm run test:export-ui
// VEIL_SHOTS=<folder> also saves screenshots.
import { chromium, type Page, type Request } from "playwright-core";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readZip } from "./zipread.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const td = new TextDecoder();

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const people = ["林夏", "周航"];
  const pages: Page[] = [];
  const ids: string[] = [];
  const errors: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  for (const name of people) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN", acceptDownloads: true });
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
  const [a, b] = pages;
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    await p.waitForSelector(".toast", { state: "detached", timeout: 6000 }).catch(() => {});
    await sleep(300);
    await p.screenshot({ path: `${SHOTS}/${name}.png` });
  };
  const open = async (p: Page, room: string) => {
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForFunction((id) => (window as any).veilApp.ui.activeId === id && (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  };
  async function group(name: string, members: number[]): Promise<string> {
    await a.click("#newRoom");
    await a.fill("#newRoomName", name);
    await a.click("#createRoom");
    await a.waitForFunction((n) => (window as any).veilApp.ui.activeId && (window as any).veilApp.client((window as any).veilApp.ui.activeId)?.groupName === n, name);
    const room = (await a.evaluate("veilApp.ui.activeId")) as string;
    if (members.length) {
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
    }
    return room;
  }
  const say = async (p: Page, text: string, room: string, who = pages) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of who) await q.waitForFunction(([id, t]) => (window as any).veilApp.client(id).messages.some((m: any) => m.text === t), [room, text] as const, { timeout: 10000 });
  };

  const weekend = await group("周末", []);
  await say(a, "周六爬山，记得带水", weekend, [a]);
  const team = await group("产品组", [1]);
  await open(a, team);
  await say(b, "明天发版，<b>不是粗体</b> <img src=x onerror=alert(1)>", team);
  await say(a, "收到，我来写发布说明", team);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7TLbAAAAAElFTkSuQmCC", "base64");
  await a.setInputFiles("#filePicker", { name: "截图.png", mimeType: "image/png", buffer: png });
  const doc = Buffer.from("发布清单\n" + "x".repeat(20_000));
  await b.setInputFiles("#filePicker", { name: "清单.txt", mimeType: "text/plain", buffer: doc });
  await a.waitForSelector("#log li.file:has-text('清单.txt')", { timeout: 15000 });
  await a.waitForFunction((id) => (window as any).veilApp.client(id).messages.filter((m: any) => m.kind === "file").length === 2, team);
  // A disappearing message, then the timer off again.
  await a.click("#toggleMembers");
  await a.selectOption("#timerSelect", "300");
  await b.waitForFunction((id) => (window as any).veilApp.client(id)?.timer === 300, team, { timeout: 10000 });
  await say(b, "这条五分钟后消失", team);
  await a.selectOption("#timerSelect", "0");
  await b.waitForFunction((id) => (window as any).veilApp.client(id)?.timer === 0, team, { timeout: 10000 });
  await a.click("#toggleMembers");
  await say(a, "（计时关了）", team);

  const requests: Request[] = [];
  a.on("request", (r) => requests.push(r));
  const exportNow = async (files: boolean) => {
    if (files) await a.check("#exportFiles");
    else await a.uncheck("#exportFiles");
    requests.length = 0;
    const [dl] = await Promise.all([a.waitForEvent("download", { timeout: 20000 }), a.click("#exportStart")]);
    await a.waitForSelector("#exportDialog", { state: "detached", timeout: 10000 });
    const path = await dl.path();
    // The name the page gave (Chrome on a system without a UTF-8 locale saves non-ASCII names as "download").
    const name = await a.evaluate(() => document.querySelector(".toast")?.textContent?.match(/Veil-[^（]*\.zip/)?.[0] ?? "");
    // Chat traffic that goes on anyway (read receipts are encrypted messages to the group) is not the export's.
    const sent = requests.filter((r) => r.url().startsWith(BASE) && !(r.method() === "POST" && /\/send$/.test(r.url())));
    return { name, saved: dl.suggestedFilename(), zip: readZip(new Uint8Array(readFileSync(path!))), sent };
  };

  // ---- this chat, without attachments ----
  await a.click("#exportRoom");
  await a.waitForSelector("#exportDialog");
  await a.waitForFunction(() => /2 个/.test(document.querySelector("#exportFilesSize")?.textContent ?? ""), null, { timeout: 10000 });
  const leftOut = (await a.textContent("#exportLeftOut").catch(() => "")) ?? "";
  check("对话框：默认这个聊天、不带附件，写明附件数和大小、不导出的定时消息", (await a.isChecked("#exportScopeRoom")) && !(await a.isChecked("#exportFiles")) && leftOut.includes("1 条"), `${await a.textContent("#exportFilesSize")} / ${leftOut}`);
  await shot(a, "export-dialog");
  const plain = await exportNow(false);
  const html = td.decode(plain.zip.get("messages.html") ?? new Uint8Array());
  const json = JSON.parse(td.decode(plain.zip.get("messages.json") ?? new Uint8Array(2)));
  check("文件名带群名和日期", /^Veil-产品组-\d{4}-\d{2}-\d{2}\.zip$/.test(plain.name) && [plain.name, "download"].includes(plain.saved), `${plain.name} / ${plain.saved}`);
  check("不带附件：压缩包里只有 messages.html 和 messages.json", plain.zip.size === 2, [...plain.zip.keys()].join(", "));
  check("HTML：消息都在，标签被转义", html.includes("收到，我来写发布说明") && html.includes("&lt;b&gt;不是粗体&lt;/b&gt;") && !html.includes("<img src=x") && html.includes("附件没有包含在导出里"));
  const texts = json.messages.map((m: any) => m.text).join("\n");
  check(
    "JSON：发送者名字、附件注明没包含、定时消失的不在里面",
    json.format === "veil-chat-export" && json.chat.name === "产品组" && json.people.some((p: any) => p.name === "周航") && json.messages.filter((m: any) => m.file?.missing === "skipped").length === 2 && !texts.includes("五分钟后消失") && json.leftOut === 1,
  );
  check("不带附件：导出时没有向服务器发任何请求", plain.sent.length === 0, plain.sent.map((r) => `${r.method()} ${r.url()}`).join(", "));

  // ---- this chat, with attachments ----
  await a.click("#exportRoom");
  await a.waitForFunction(() => /2 个/.test(document.querySelector("#exportFilesSize")?.textContent ?? ""), null, { timeout: 10000 });
  const full = await exportNow(true);
  const fhtml = td.decode(full.zip.get("messages.html")!);
  check("带附件：图片和文件解密后放在 files/，和发出的一模一样", !!full.zip.get("files/截图.png") && Buffer.from(full.zip.get("files/截图.png")!).equals(png) && !!full.zip.get("files/清单.txt") && Buffer.from(full.zip.get("files/清单.txt")!).equals(doc), [...full.zip.keys()].join(", "));
  check("带附件：HTML 里图片直接显示、文件可以点开", fhtml.includes(`<img src="files/${encodeURIComponent("截图.png")}"`) && fhtml.includes(`href="files/${encodeURIComponent("清单.txt")}"`));
  const bad = full.sent.filter((r) => r.method() !== "GET" || !/\/api\/rooms\/[^/]+\/files\/[A-Za-z0-9_-]{22}$/.test(new URL(r.url()).pathname));
  check("带附件：只 GET 了这两个附件的密文，没有别的请求", full.sent.length === 2 && bad.length === 0, full.sent.map((r) => `${r.method()} ${new URL(r.url()).pathname}`).join(", "));
  const ok = (await a.textContent(".toast").catch(() => "")) ?? "";
  check("导出完有提示", ok.includes("已导出"), ok);

  // ---- open it from disk ----
  const dir = mkdtempSync(join(tmpdir(), "veil-export-ui-"));
  for (const [name, data] of full.zip) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), data);
  }
  const viewer = await browser.newContext({ viewport: { width: 900, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN" });
  const v = await viewer.newPage();
  const loaded: string[] = [];
  const vErrors: string[] = [];
  v.on("request", (r) => loaded.push(r.url()));
  v.on("pageerror", (e) => vErrors.push(e.message));
  v.on("console", (m) => m.type() === "error" && vErrors.push(m.text()));
  v.on("dialog", (d) => (vErrors.push(`dialog ${d.message()}`), d.dismiss()));
  await v.goto(pathToFileURL(join(dir, "messages.html")).href);
  const imgOk = await v.waitForFunction(() => [...document.images].some((i) => i.complete && i.naturalWidth === 8), null, { timeout: 5000 }).then(() => true, () => false);
  check("从磁盘打开：图片能显示", imgOk);
  check("从磁盘打开：只读了压缩包里的文件，没有报错，没有弹窗", loaded.every((u) => u.startsWith("file:")) && vErrors.length === 0, [...loaded.filter((u) => !u.startsWith("file:")), ...vErrors].join(" | "));
  check("从磁盘打开：页面里没有脚本", (await v.evaluate(() => document.scripts.length)) === 0);
  if (SHOTS) {
    await v.screenshot({ path: `${SHOTS}/export-html.png`, fullPage: true });
    await v.emulateMedia({ colorScheme: "dark" });
    await v.screenshot({ path: `${SHOTS}/export-html-dark.png`, fullPage: true });
  }
  await viewer.close();

  // ---- all chats, from the profile ----
  await a.click("#profileBtn");
  await a.click("#exportAll");
  await a.waitForSelector("#exportDialog");
  check("从个人资料打开：只有「全部聊天」", (await a.isChecked("#exportScopeAll")) && !(await a.isVisible("#exportScopeRoom")));
  await a.waitForFunction(() => /2 个/.test(document.querySelector("#exportFilesSize")?.textContent ?? ""), null, { timeout: 10000 });
  const all = await exportNow(false);
  const names = [...all.zip.keys()].sort();
  check("全部聊天：目录页加每个聊天一个文件夹", names.join("|") === "chats/产品组/messages.html|chats/产品组/messages.json|chats/周末/messages.html|chats/周末/messages.json|index.html", names.join(", "));
  const idx = td.decode(all.zip.get("index.html")!);
  check("目录页链接到各个聊天", idx.includes(`href="chats/${encodeURIComponent("周末")}/messages.html"`) && idx.includes("2 个聊天"));
  check("各个聊天的页面能回到目录", td.decode(all.zip.get("chats/周末/messages.html")!).includes('href="../../index.html"') && td.decode(all.zip.get("chats/周末/messages.html")!).includes("周六爬山"));
  check("全部聊天，不带附件：没有向服务器发请求", all.sent.length === 0, all.sent.map((r) => r.url()).join(", "));
  await a.click("#profilePanel .icon-btn[title='关闭']").catch(() => a.keyboard.press("Escape"));

  // ---- cancel while fetching attachments ----
  await open(a, team);
  await a.click("#exportRoom");
  await a.waitForFunction(() => /2 个/.test(document.querySelector("#exportFilesSize")?.textContent ?? ""), null, { timeout: 10000 });
  await a.check("#exportFiles");
  await a.route(/\/files\/[A-Za-z0-9_-]{22}$/, async (route) => {
    await sleep(1500);
    await route.continue().catch(() => {});
  });
  let downloaded = false;
  a.once("download", () => (downloaded = true));
  await a.click("#exportStart");
  await a.waitForSelector("#exportProgress", { timeout: 5000 });
  if (SHOTS) await a.screenshot({ path: `${SHOTS}/export-progress.png` });
  await a.click("#exportCancel");
  await sleep(3500);
  check("下载附件时点取消：停下来，不保存文件，对话框还在", !downloaded && (await a.isVisible("#exportDialog")) && !(await a.isVisible("#exportProgress")));
  await a.unroute(/\/files\/[A-Za-z0-9_-]{22}$/);
  await a.click("#exportCancel");
  await a.waitForSelector("#exportDialog", { state: "detached" });

  // ---- screenshots: dark, phone, English ----
  if (SHOTS) {
    await a.emulateMedia({ colorScheme: "dark" });
    await a.click("#exportRoom");
    await a.waitForFunction(() => /2 个/.test(document.querySelector("#exportFilesSize")?.textContent ?? ""), null, { timeout: 10000 });
    await shot(a, "export-dialog-dark");
    await a.click("#exportCancel");
    await a.emulateMedia({ colorScheme: "light" });
    await b.setViewportSize({ width: 390, height: 780 });
    await b.click("#moreBtn");
    await shot(b, "export-more-menu");
    await b.click("#exportRoom");
    await b.waitForSelector("#exportDialog");
    await sleep(500);
    await shot(b, "export-dialog-mobile");
  }

  const real = errors.filter((e) => !/Failed to load resource|net::ERR_ABORTED/.test(e));
  check("页面没有报错", real.length === 0, real.join(" | "));
  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
