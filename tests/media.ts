// Voice messages and the "pictures, files, links" panel, through the real
// page in Chrome (with Chrome's fake microphone).
//   - a voice message is an ordinary encrypted attachment (padded to a size
//     bucket like any file) that carries its length and a waveform inside MLS
//   - the panel lists what this device has decrypted, without asking the server
// Run: npm run build && npm run dev, then npm run test:media
// VEIL_SHOTS=<folder> also saves screenshots.
import { chromium, type Page } from "playwright-core";
import { findLinks, collectShared } from "../src/client/gallery.ts";
import { encodeWave, waveBars, parseFileRef, isVoice, safeMime, formatDuration } from "../src/client/files.ts";
import { fileBucket } from "../src/shared/pad.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function helpers() {
  const links = findLinks("文档在 https://docs.example.com/a/b?x=1，另见(https://zh.example.org/wiki/A_(b)). 还有 http://x.example/y。不算：ftp://a.example javascript:alert(1) https://");
  check(
    "从文字里找链接：中文标点和句末符号不算进去，成对的括号保留，只认 http(s)",
    JSON.stringify(links) === JSON.stringify(["https://docs.example.com/a/b?x=1", "https://zh.example.org/wiki/A_(b)", "http://x.example/y"]),
    JSON.stringify(links),
  );
  const ref = { id: "A".repeat(22), key: Buffer.alloc(32).toString("base64"), iv: Buffer.alloc(12).toString("base64"), size: 10, name: "v.webm" };
  const good = parseFileRef({ ...ref, mime: "audio/webm;codecs=opus", voice: { dur: 2100.4, wave: "0av", extra: "x" } })!;
  const html = parseFileRef({ ...ref, mime: "text/html", voice: { dur: 1000 } })!;
  const bad = parseFileRef({ ...ref, mime: "audio/webm", voice: { dur: "9", wave: "<script>" } })!;
  const badWave = parseFileRef({ ...ref, mime: "audio/webm", voice: { dur: 5, wave: "ZZ!" } })!;
  check(
    "收到的语音信息只认规定的形状；声称是语音但类型不是音频的，按普通文件处理",
    JSON.stringify(good.voice) === '{"dur":2100,"wave":"0av"}' && isVoice(good) && safeMime(good) === "audio/webm" &&
      !isVoice(html) && safeMime(html) === "application/octet-stream" && bad.voice === undefined && badWave.voice?.wave === undefined,
    JSON.stringify([good.voice, bad.voice, badWave.voice]),
  );
  const wave = encodeWave([0, 0.1, 0.5, 1, 0.5, 0.1, 0, 0], 4);
  check("波形：压成每格一个字符，还原成 0 到 1 的高度", wave.length === 4 && /^[0-9a-v]+$/.test(wave) && waveBars({ dur: 1, wave }, 8).length === 8 && Math.max(...waveBars({ dur: 1, wave })) === 1 && formatDuration(92_400) === "1:32", wave);
  const shared = collectShared([
    { id: "1", seq: 1, kind: "text", sender: "a", text: "看 https://a.example/x 和 https://a.example/x", epoch: 1, ts: 1 },
    { id: "2", seq: 2, kind: "file", sender: "a", text: "p.png", file: { ...ref, mime: "image/png", name: "p.png" }, epoch: 1, ts: 2 },
    { id: "3", seq: 3, kind: "file", sender: "b", text: "x.svg", file: { ...ref, mime: "image/svg+xml", name: "x.svg" }, epoch: 1, ts: 3 },
    { id: "4", seq: 4, kind: "file", sender: "b", text: "语音", file: good, epoch: 1, ts: 4 },
    { id: "5", seq: 5, kind: "system", sender: "", text: "https://sys.example", epoch: 1, ts: 5 },
  ]);
  check(
    "归类：图片、文件、链接各归各的（SVG 算文件，语音不列，同一条消息里重复的链接只列一次）",
    shared.images.map((f) => f.id).join() === "2" && shared.files.map((f) => f.id).join() === "3" && shared.links.length === 1 && shared.links[0].host === "a.example",
    JSON.stringify([shared.images.length, shared.files.length, shared.links.length]),
  );
}

/** Flat-colour pictures to share (drawn by the browser, so they are real PNGs). */
async function pictures(page: Page): Promise<Buffer[]> {
  const sheets = [
    `<div style="background:#f4f1ea;height:100%;padding:28px;box-sizing:border-box"><div style="background:#2f6bf6;height:36px;width:55%;border-radius:8px"></div><div style="display:flex;gap:14px;margin-top:22px"><div style="flex:2;height:150px;background:#fff;border-radius:12px"></div><div style="flex:1;height:150px;background:#dfe6fb;border-radius:12px"></div></div><div style="height:14px;background:#d9d4c7;border-radius:7px;margin-top:22px;width:80%"></div></div>`,
    `<div style="background:#1d2333;height:100%;display:flex;align-items:flex-end;gap:16px;padding:30px;box-sizing:border-box">${[40, 65, 52, 88, 70, 95, 60].map((h) => `<div style="flex:1;height:${h}%;background:#5b8cff;border-radius:6px 6px 0 0"></div>`).join("")}</div>`,
    `<div style="background:#e9f3ec;height:100%;display:grid;place-items:center"><div style="width:150px;height:150px;border-radius:50%;background:#1e8a55"></div></div>`,
  ];
  const out: Buffer[] = [];
  for (const html of sheets) {
    await page.setContent(`<body style="margin:0;height:100vh;font-family:sans-serif">${html}</body>`);
    out.push(await page.screenshot({ type: "png" }));
  }
  return out;
}

async function main() {
  helpers();

  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
    headless: true,
  });
  const scratch = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 480, height: 320 } })).newPage();
  const pngs = await pictures(scratch);
  await scratch.context().close();

  const people = ["林夏", "周航"];
  const pages: Page[] = [];
  const ids: string[] = [];
  const errors: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  for (const name of people) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN", acceptDownloads: true });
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
  const [a, b] = pages;
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    await p.waitForSelector(".toast", { state: "detached", timeout: 6000 }).catch(() => {});
    await sleep(300);
    await p.screenshot({ path: `${SHOTS}/${name}.png` });
  };
  const li = (text: string) => `#log li[data-id]:has-text(${JSON.stringify(text)})`;
  const say = async (p: Page, text: string) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of pages) await q.waitForSelector(li(text), { timeout: 10000 });
  };
  const count = (p: Page, room: string) => p.evaluate((id) => (window as any).veilApp.client(id).messages.filter((m: any) => m.kind !== "system").length, room);
  const upload = async (p: Page, name: string, mimeType: string, buffer: Buffer) => {
    const n = await count(p, room);
    await p.setInputFiles("#filePicker", { name, mimeType, buffer });
    for (const q of pages) await q.waitForFunction(([id, n]) => (window as any).veilApp.client(id).messages.filter((m: any) => m.kind !== "system").length > (n as number), [room, n] as const, { timeout: 15000 });
  };

  await a.click("#newRoom");
  await a.fill("#newRoomName", "产品设计组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  await a.click("#toggleMembers");
  await a.fill("#addName", ids[1]);
  await a.click("#add");
  await a.waitForSelector(`#members li[data-user="${ids[1]}"]`, { timeout: 10000 });
  await a.click("#toggleMembers");
  await b.evaluate("veilApp.refreshRooms()");
  await b.click(`#rooms li[data-room="${room}"]`);
  await b.waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 2, room, { timeout: 15000 });

  await say(a, "新版首页的稿子我导出了几张，大家看一下");
  await upload(a, "首页-两栏布局.png", "image/png", pngs[0]);
  await upload(a, "数据看板-深色.png", "image/png", pngs[1]);
  await say(b, "看板这张不错。参考了这个：https://design.example.com/patterns/dashboard，可以对照着看");
  await upload(b, "空状态插画.png", "image/png", pngs[2]);
  await upload(b, "review-notes.pdf", "application/pdf", Buffer.from("%PDF-1.4\n" + "评审纪要 ".repeat(4000)));
  await upload(a, "排期.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", Buffer.alloc(48_000, 7));
  await say(a, "排期表放上来了，接口文档在 https://wiki.example.org/veil/api。");

  // ---- voice ----
  check("输入框空着时显示麦克风按钮，打了字就换成发送", (await a.isVisible("#record")) && (await a.fill("#text", "x").then(() => a.isVisible("#record"))) === false);
  await a.fill("#text", "");
  const before = await count(a, room);
  await a.click("#record");
  await a.waitForSelector("#recorder #recSend:not([disabled])", { timeout: 8000 });
  await sleep(700);
  await a.click("#recCancel");
  await sleep(600);
  check("录音后点取消：什么都不发，输入框回来", (await count(a, room)) === before && (await a.isVisible("#text")) && !(await a.isVisible("#recorder")));

  await a.click("#record");
  await a.waitForSelector("#recorder #recSend:not([disabled])", { timeout: 8000 });
  await sleep(2600);
  const shown = await a.textContent("#recTime");
  await shot(a, "voice-recording");
  await a.click("#recSend");
  for (const p of pages) await p.waitForSelector("#log li[data-id] .voice", { timeout: 15000 });
  const msg = await b.evaluate((id) => {
    const m = (window as any).veilApp.client(id).messages.filter((m: any) => m.file?.voice).pop();
    return { text: m.text, mime: m.file.mime, size: m.file.size, dur: m.file.voice.dur, wave: m.file.voice.wave, fid: m.file.id };
  }, room);
  check(
    "录音发出：对方收到一条语音，带时长和波形",
    msg.dur >= 2400 && msg.dur < 6000 && /^[0-9a-v]{40}$/.test(msg.wave ?? "") && /^audio\//.test(msg.mime) && msg.size > 500 && /^0:0[2-5]$/.test(shown ?? ""),
    JSON.stringify({ ...msg, shown }),
  );
  const label = await b.textContent("#log li[data-id] .voice .dur");
  const preview = await b.textContent(`#rooms li[data-room="${room}"]`);
  check("气泡里显示时长，群列表预览写「语音消息」", label === formatDuration(msg.dur) && !!preview?.includes(`[语音] ${formatDuration(msg.dur)}`), `${label} / ${preview}`);
  const stored = await b.evaluate(async ([id, fid]) => (await (await fetch(`/api/rooms/${id}/files/${fid}`)).arrayBuffer()).byteLength, [room, msg.fid] as const);
  check("服务器上的语音和别的附件一样：长度补齐到档位的密文", stored === fileBucket(msg.size + 1) + 16, `${msg.size} → ${stored}`);

  await b.click("#log li[data-id] .voice .play");
  const played = await b.waitForSelector("#log .voice.playing", { timeout: 10000 }).then(() => true, () => false);
  await sleep(900);
  const mid = await b.textContent("#log li[data-id] .voice .dur");
  await shot(b, "voice-playing");
  const err = await b.locator("#log .voice .err").allTextContents();
  check("点播放：在本机解密后播放，时间在走", played && mid !== label && err.length === 0, `${mid} ${err.join()}`);
  await b.click("#log li[data-id] .voice .play");
  await sleep(200);
  check("再点一下暂停", !(await b.isVisible("#log .voice.playing")));
  await say(b, "收到，语音里说的那两处我改一下");

  // ---- pictures, files, links ----
  await b.click("#openFiles");
  await b.waitForSelector("#filesPanel");
  const tabs = (await b.locator("#filesPanel .tabs button").allTextContents()).map((t) => t.replace(/\s+/g, ""));
  check("打开「图片、文件和链接」：三类各有数量（语音不算文件）", tabs.join() === "图片3,文件2,链接2", tabs.join());
  await b.waitForFunction(() => [...document.querySelectorAll("#filesPanel .cell img")].filter((i) => (i as HTMLImageElement).naturalWidth > 0).length === 3, null, { timeout: 15000 });
  await shot(b, "files-images");
  await b.click("#filesPanel .cell >> nth=0");
  await b.waitForFunction(() => (document.querySelector("#imageViewer img") as HTMLImageElement)?.naturalWidth > 0, null, { timeout: 10000 });
  const first = await b.textContent("#imageViewer .vmeta b");
  await shot(b, "files-viewer");
  await b.keyboard.press("ArrowRight");
  await b.waitForFunction((n) => document.querySelector("#imageViewer .vmeta b")?.textContent !== n && (document.querySelector("#imageViewer img") as HTMLImageElement)?.naturalWidth > 0, first, { timeout: 10000 });
  const second = await b.textContent("#imageViewer .vmeta b");
  check("点图片放大看，方向键翻到上一张（最新的在前）", first === "空状态插画.png" && second === "数据看板-深色.png", `${first} / ${second}`);
  await b.keyboard.press("Escape");
  check("Esc 先关图片，面板还在", !(await b.isVisible("#imageViewer")) && (await b.isVisible("#filesPanel")));

  await b.click('#filesPanel [data-tab="files"]');
  const names = await b.locator("#sharedFiles .fname").allTextContents();
  const [dl] = await Promise.all([b.waitForEvent("download", { timeout: 10000 }), b.click("#sharedFiles li >> nth=1 >> .info")]);
  check("文件一栏：最新的在前，点一下保存到本机", names.join() === "排期.xlsx,review-notes.pdf" && dl.suggestedFilename() === "review-notes.pdf", `${names.join()} / ${dl.suggestedFilename()}`);
  await shot(b, "files-files");

  await b.click('#filesPanel [data-tab="links"]');
  const hrefs = await b.locator("#sharedLinks a.info").evaluateAll((els) => els.map((e) => `${e.getAttribute("href")} ${e.getAttribute("rel")} ${e.getAttribute("target")}`));
  check(
    "链接一栏：从文字消息里找出来的链接，在新窗口打开且不带来源",
    hrefs.join("|") === "https://wiki.example.org/veil/api noopener noreferrer _blank|https://design.example.com/patterns/dashboard noopener noreferrer _blank",
    hrefs.join("|"),
  );
  await shot(b, "files-links");
  await b.click("#sharedLinks li >> nth=1 >> .goto");
  const flashed = await b.waitForSelector(`${li("参考了这个")}.flash`, { timeout: 4000 }).then(() => true, () => false);
  check("点「跳到这条消息」：面板关掉，定位到原消息", flashed && !(await b.isVisible("#filesPanel")));

  // Nothing about the panel went to the server: it has no listing endpoint.
  const quiet = errors.length;
  const listing = await b.evaluate((id) => fetch(`/api/rooms/${id}/files`).then((r) => r.status), room);
  await sleep(200);
  errors.splice(quiet); // the browser logs that expected 404
  check("服务器没有「列出附件」的接口", listing === 404 || listing === 405, String(listing));

  if (SHOTS) {
    await a.setViewportSize({ width: 390, height: 844 });
    await a.click(`#rooms li[data-room="${room}"]`).catch(() => {});
    await shot(a, "voice-mobile");
    await a.click("#moreBtn"); // on a phone the folder button is under "more"
    await a.click("#openFiles");
    await a.waitForFunction(() => [...document.querySelectorAll("#filesPanel .cell img")].filter((i) => (i as HTMLImageElement).naturalWidth > 0).length === 3, null, { timeout: 15000 });
    await shot(a, "files-mobile");
    await a.keyboard.press("Escape");
    await b.emulateMedia({ colorScheme: "dark" });
    await shot(b, "voice-dark");
    await b.click("#openFiles");
    await b.waitForSelector("#filesPanel .cell img");
    await sleep(300);
    await shot(b, "files-dark");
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
