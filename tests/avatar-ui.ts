// Avatars through the real page in Chrome: pick a picture, crop it, and see
// it where members are shown; the group's avatar; a new member gets them.
// (What the server stores and who may change what: tests/avatar.ts.)
// Run: npm run build && npm run dev, then npm run test:avatar-ui
// VEIL_SHOTS=<folder> also saves screenshots.
import { chromium, type Page } from "playwright-core";
import { cropRect } from "../web/avatarImage.ts";
import { AVATAR_PX } from "../src/shared/avatar.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Simple flat pictures (drawn by the browser, so they are real PNGs), wider than tall. */
async function pictures(page: Page): Promise<Buffer[]> {
  const face = (bg: string, skin: string, hair: string, top: string) =>
    `<div style="background:${bg};height:100%;position:relative;overflow:hidden">
       <div style="position:absolute;left:50%;top:22%;width:150px;height:150px;margin-left:-75px;border-radius:50%;background:${hair}"></div>
       <div style="position:absolute;left:50%;top:30%;width:120px;height:130px;margin-left:-60px;border-radius:48%;background:${skin}"></div>
       <div style="position:absolute;left:50%;top:76%;width:260px;height:240px;margin-left:-130px;border-radius:46% 46% 0 0;background:${top}"></div>
     </div>`;
  const sheets = [
    face("#cfe3f7", "#f3d2b8", "#2c2a33", "#2f6bf6"),
    face("#f6e7c8", "#e9bf9d", "#6b4226", "#1e8a55"),
    face("#e6dcf5", "#f1cdb5", "#b5552f", "#3d3a52"),
    `<div style="background:#1d2a4a;height:100%;display:grid;place-items:center"><div style="width:190px;height:190px;border-radius:44px;background:#f4b740;display:grid;place-items:center"><div style="width:96px;height:96px;border-radius:50%;background:#1d2a4a"></div></div></div>`,
  ];
  const out: Buffer[] = [];
  for (const html of sheets) {
    await page.setContent(`<body style="margin:0;height:100vh">${html}</body>`);
    out.push(await page.screenshot({ type: "png" }));
  }
  return out;
}

async function main() {
  const r1 = cropRect({ width: 600, height: 400 }, { cx: 300, cy: 200, zoom: 1 });
  const r2 = cropRect({ width: 600, height: 400 }, { cx: -50, cy: 9999, zoom: 2 });
  const r3 = cropRect({ width: 600, height: 400 }, { cx: 300, cy: 200, zoom: 99 });
  check(
    "裁剪框：最大的正方形居中，放大后不会移出图片，缩放有上限",
    JSON.stringify(r1) === JSON.stringify({ x: 100, y: 0, side: 400 }) && JSON.stringify(r2) === JSON.stringify({ x: 0, y: 200, side: 200 }) && r3.side === 80,
    JSON.stringify([r1, r2, r3]),
  );

  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const scratch = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 640, height: 440 } })).newPage();
  const pngs = await pictures(scratch);
  await scratch.context().close();

  const people = ["林夏", "周航", "陈一鸣"];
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
  const say = async (p: Page, text: string, to: Page[]) => {
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of to) await q.waitForSelector(li(text), { timeout: 10000 });
  };
  /** A loaded picture inside `sel`: its natural size, or null if there is none. */
  const pic = async (p: Page, sel: string) => {
    const img = p.locator(`${sel} img`).first();
    if (!(await img.count())) return null;
    return img.evaluate((el) => ((el as HTMLImageElement).naturalWidth ? `${(el as HTMLImageElement).naturalWidth}x${(el as HTMLImageElement).naturalHeight}` : null));
  };
  const until = async (f: () => Promise<boolean>, ms = 15000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await f()) return true;
    return false;
  };
  const hasPic = (p: Page, sel: string) => until(async () => !!(await pic(p, sel)));
  const closeProfile = (p: Page) => p.click('#profilePanel button:has-text("关闭")');
  const setMyAvatar = async (p: Page, png: Buffer) => {
    await p.click("#profileBtn");
    await p.setInputFiles("#avatarFile", { name: "me.png", mimeType: "image/png", buffer: png });
    await p.waitForSelector("#avatarEditor canvas");
    await p.click("#avatarSave");
    await p.waitForSelector("#avatarEditor", { state: "detached", timeout: 15000 });
    await closeProfile(p);
  };

  // A group of two; the third joins later.
  await a.click("#newRoom");
  await a.fill("#newRoomName", "产品设计组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  const add = async (id: string, q: Page, n: number) => {
    await a.click("#toggleMembers");
    await a.fill("#addName", id);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${id}"]`, { timeout: 10000 });
    await a.click("#toggleMembers");
    await q.evaluate("veilApp.refreshRooms()");
    await q.click(`#rooms li[data-room="${room}"]`);
    await q.waitForFunction((id) => (window as any).veilApp.client(id)?.state, room, { timeout: 15000 });
    await q.waitForFunction(([id, n]) => (window as any).veilApp.client(id).profiles.size === n, [room, n] as const, { timeout: 15000 });
  };
  await add(ids[1], b, 2);

  // ---- my avatar: pick, crop, save ----
  await a.click("#profileBtn");
  check("没设头像时是自动生成的头像，有「上传头像」按钮", (await pic(a, "#profilePanel .picker")) === null && (await a.textContent("#avatarPick"))!.includes("上传头像"));
  await a.setInputFiles("#avatarFile", { name: "照片.png", mimeType: "image/png", buffer: pngs[0] });
  await a.waitForSelector("#avatarEditor canvas");
  check("选了图片后出现裁剪框", await a.isVisible("#avatarEditor"));
  // Zoom in and drag a little, like a person would.
  await a.fill("#avatarZoom", "1.4");
  const box = (await a.locator("#avatarEditor .stage").boundingBox())!;
  await a.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await a.mouse.down();
  await a.mouse.move(box.x + box.width / 2 + 6, box.y + box.height / 2 + 24, { steps: 4 });
  await a.mouse.up();
  await shot(a, "avatar-crop");
  await a.click("#avatarSave");
  await a.waitForSelector("#avatarEditor", { state: "detached", timeout: 15000 });
  check("保存后个人资料里显示新头像", await hasPic(a, "#profilePanel .picker"));
  const size = await pic(a, "#profilePanel .picker");
  check(`头像被裁成 ${AVATAR_PX}×${AVATAR_PX} 的方图`, size === `${AVATAR_PX}x${AVATAR_PX}`, String(size));
  const mine = await a.evaluate("JSON.stringify(veilApp.ui.avatar)").then((s) => JSON.parse(s as string));
  check("图片重新编码过，体积很小", mine.size > 500 && mine.size < 40_000, `${mine.size} 字节`);
  await shot(a, "avatar-profile");
  await closeProfile(a);
  check("左下角自己的头像换了", await hasPic(a, "#profileBtn"));

  // ---- the others see it ----
  await setMyAvatar(b, pngs[1]);
  await say(a, "新版首页的稿子我放到共享盘了", [a, b]);
  await say(b, "收到，我下午看", [a, b]);
  await say(a, "看板那页还缺空状态，周五前补上", [a, b]);
  check("对方的消息旁边显示对方的头像", (await hasPic(b, `${li("周五前补上")} .who`)) && (await hasPic(a, `${li("我下午看")} .who`)));
  await a.click("#toggleMembers");
  check("成员列表里两个人都显示头像", (await hasPic(a, `#members li[data-user="${ids[0]}"]`)) && (await hasPic(a, `#members li[data-user="${ids[1]}"]`)));

  // ---- the group's avatar ----
  await a.setInputFiles("#groupAvatarFile", { name: "logo.png", mimeType: "image/png", buffer: pngs[3] });
  await a.waitForSelector("#groupAvatarEditor canvas");
  await shot(a, "avatar-group-crop");
  await a.click("#groupAvatarSave");
  await a.waitForSelector("#groupAvatarEditor", { state: "detached", timeout: 15000 });
  check("群主设了群头像：自己的群列表和顶栏都换了", (await hasPic(a, `#rooms li[data-room="${room}"]`)) && (await hasPic(a, "#groupAvatarSection")));
  await shot(a, "avatar-members");
  await a.click("#toggleMembers");
  check("成员的群列表里也是新的群头像", await hasPic(b, `#rooms li[data-room="${room}"]`));
  check("群里有「换了群头像」的提示", await b.waitForSelector('#log li:has-text("换了群头像")', { timeout: 10000 }).then(() => true, () => false));
  await b.click("#toggleMembers");
  check(
    "普通成员能看到群头像，但没有更换按钮",
    (await hasPic(b, "#groupAvatarSection")) && !(await b.isVisible("#groupAvatarPick")) && (await b.textContent("#groupAvatarSection"))!.includes("群主和管理员可以更换"),
  );
  await b.click("#toggleMembers");

  // ---- someone who joins later ----
  await setMyAvatar(c, pngs[2]);
  await add(ids[2], c, 3);
  check("后进群的成员：看到群头像", await hasPic(c, `#rooms li[data-room="${room}"]`));
  await c.click("#toggleMembers");
  check(
    "后进群的成员：成员列表里其他人的头像都在",
    (await hasPic(c, `#members li[data-user="${ids[0]}"]`)) && (await hasPic(c, `#members li[data-user="${ids[1]}"]`)) && (await hasPic(c, `#members li[data-user="${ids[2]}"]`)),
  );
  await c.click("#toggleMembers");
  await say(c, "大家好，我是新来的一鸣，负责数据看板", pages);
  await say(a, "欢迎。排期表在群公告里", pages);
  check("新成员的头像别人也看得到", await hasPic(a, `${li("负责数据看板")} .who`));
  await shot(b, "avatar-chat");

  // ---- one-to-one: the other person's avatar ----
  await b.click("#toggleMembers");
  await b.click(`#members li[data-user="${ids[0]}"] button.dm`);
  await b.waitForFunction((r) => (window as any).veilApp.ui.activeId && (window as any).veilApp.ui.activeId !== r, room, { timeout: 15000 });
  const dm = (await b.evaluate("veilApp.ui.activeId")) as string;
  check("私聊在列表里显示对方的头像", await hasPic(b, `#rooms li[data-room="${dm}"]`));
  await shot(b, "avatar-dm");

  // ---- survives a reload ----
  await b.reload();
  await ready(b, "chat");
  await b.click(`#rooms li[data-room="${room}"]`);
  check(
    "刷新页面后头像还在（自己的、别人的、群的）",
    (await hasPic(b, "#profileBtn")) && (await hasPic(b, `${li("周五前补上")} .who`)) && (await hasPic(b, `#rooms li[data-room="${room}"]`)),
  );

  // ---- phone and dark ----
  if (SHOTS) {
    await a.emulateMedia({ colorScheme: "dark" });
    await shot(a, "avatar-dark");
    await a.emulateMedia({ colorScheme: "light" });
    await c.setViewportSize({ width: 390, height: 780 });
    await shot(c, "avatar-mobile");
    await c.setViewportSize({ width: 1200, height: 760 });
  }

  // ---- taking it away ----
  await a.click("#profileBtn");
  await a.click("#avatarRemove");
  await a.waitForSelector("#avatarRemove", { state: "detached", timeout: 10000 });
  await closeProfile(a);
  const gone = await until(async () => (await pic(b, `${li("周五前补上")} .who`)) === null);
  check("去掉头像后，自己和别人那边都回到自动生成的头像", gone && (await pic(a, "#profileBtn")) === null);

  // A file that is not a picture.
  await a.click("#profileBtn");
  await a.setInputFiles("#avatarFile", { name: "x.png", mimeType: "image/png", buffer: Buffer.from("这不是图片") });
  const refused = await a.waitForSelector('#authError:has-text("打不开")', { timeout: 8000 }).then(() => true, () => false);
  check("选了打不开的文件：有提示，不出裁剪框", refused && !(await a.isVisible("#avatarEditor")));

  const real = errors.filter((e) => !/Failed to load resource/.test(e));
  check("页面没有报错", real.length === 0, real.join(" | "));
  await browser.close();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
