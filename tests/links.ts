// Getting people in, and reacting:
//   1. Group invite links (and QR codes): open, register, in the group
//   2. One-to-one chats from the member list
//   3. Emoji reactions, encrypted like messages
// Run: npm run dev  (in another shell), then npm run test:links  (Chrome part needs npm run build first)
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { VeilClient, VeilDevice, cleanReaction } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { proveLink } from "../src/shared/admit.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 15000) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

function visitor(headers: Record<string, string> = {}) {
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...headers } });
  return { http, fetch: f, api: { baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) } };
}
const err = (p: Promise<unknown>) => p.then(() => "ok", (e) => `${e.status ?? ""} ${e.message}`);
const json = async (f: typeof fetch, path: string, method = "GET", body?: unknown) => {
  const r = await f(`${BASE}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

// Everyone here asks before being added (the production default).
const ASK = { "x-veil-add-policy": "ask" };
async function person(headers: Record<string, string> = ASK, invite = "") {
  const v = visitor(headers);
  const acct = await account.register(v.api, "", invite);
  const device = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: v.http.fetch, wsHeaders: v.http.wsHeaders, store: new MemoryStore() });
  await device.init();
  return { ...acct, ...v, device };
}
async function client(p: { device: VeilDevice }, room: string) {
  const c = new VeilClient({ device: p.device, room });
  await c.init();
  await c.connect();
  return c;
}

async function main() {
  // ---- 1. Group invite links -----------------------------------------------------
  const [a, b, c, d] = [await person(), await person(), await person(), await person()];
  const G = await a.device.createRoom();
  const A = await client(a, G);
  await A.createGroup("周末爬山");
  const made = await A.createLink(7);
  const { code, key } = made;
  /** Open the link, as the page does. */
  const open = async (p: typeof b) => json(p.fetch, "/api/room-links/join", "POST", { code, proof: await proveLink(key, p.name, p.device.myIdentityKey) });
  const dump = JSON.stringify(await json(a.fetch, `/api/rooms/${G}/links`));
  check("群主生成邀请链接；服务器只留哈希，列表里没有邀请码", /^[A-Za-z0-9_-]{22}$/.test(code) && !dump.includes(code) && !dump.includes(key), dump.slice(0, 120));
  const peek = await json(visitor().fetch, `/api/room-links/${code}`);
  const peekBad = await json(visitor().fetch, `/api/room-links/${"x".repeat(22)}`);
  check("没登录也能先看链接是否有效", peek.body.ok === true && peek.body.memberCount === 1 && peekBad.body.ok === false);

  const direct = await err(A.add(b.name));
  const join = await open(b);
  const added = await waitFor(() => A.members.includes(b.name), 10000);
  const B = await client(b, G);
  const joined = await waitFor(() => !!B.state && B.groupName === "周末爬山", 10000);
  check("打开链接就是同意：不用再接受邀请，在线的群主自动把 TA 加进群", direct.startsWith("403") && join.status === 200 && join.body.room === G && added && joined, `${direct} / ${JSON.stringify(join.body)}`);
  const again = await json(b.fetch, "/api/room-links/join", "POST", { code });
  const uses = (await json(a.fetch, `/api/rooms/${G}/links`)).body.links?.[0]?.uses;
  check("已经在群里的人再点链接：不重复计数", again.body.member === true && uses === 1, `uses=${uses}`);

  const memberMake = await json(b.fetch, `/api/rooms/${G}/links`, "POST", {});
  check("普通成员不能生成邀请链接", memberMake.status === 403);

  // Nobody who manages the group is online: joined when one comes back.
  A.disconnect();
  await open(c);
  await new Promise((r) => setTimeout(r, 500));
  const waiting = await json(c.fetch, "/api/room-invites");
  const notYet = !A.members.includes(c.name);
  await A.connect();
  const later = await waitFor(() => A.members.includes(c.name), 10000);
  check("没有群主或管理员在线：先显示「正在加入」，他们上线后自动进群", notYet && waiting.body.joining?.some((i: any) => i.room === G) && later, JSON.stringify(waiting.body));

  await A.revokeLink(made.id);
  const revoked = await json(d.fetch, "/api/room-links/join", "POST", { code });
  check("撤销后链接失效", revoked.status === 404 && !(await json(visitor().fetch, `/api/room-links/${code}`)).body.ok);

  // Where registration needs an invite, a group link is one.
  const INV = { "x-veil-registration": "invite", ...ASK };
  const made2 = await json(a.fetch, `/api/rooms/${G}/links`, "POST", {});
  const noInvite = await err(account.register(visitor(INV).api, ""));
  const withLink = await err(person(INV, made2.body.code));
  check("只限邀请注册的部署：群邀请链接也能用来注册", noInvite.startsWith("403") && withLink === "ok", `${noInvite} / ${withLink}`);

  // ---- 2. One-to-one chats --------------------------------------------------------
  const stranger = await json(d.fetch, "/api/dm", "POST", { user: a.name });
  check("不在同一个群里的人不能直接发起私聊", stranger.status === 403, JSON.stringify(stranger.body));
  const dm1 = await b.device.openDm(a.name);
  const dm2 = await a.device.openDm(b.name);
  check("私聊每两个人只有一个：对方再点也是同一个", dm1.created === true && dm2.created === false && dm1.id === dm2.id);
  const Bd = await client(b, dm1.id);
  await Bd.createGroup("");
  const dmAdd = await err(Bd.add(a.name));
  const Ad = await client(a, dm1.id);
  const dmJoined = await waitFor(() => !!Ad.state, 10000);
  await Bd.sendText("私下说一句");
  const got = await waitFor(() => Ad.messages.some((m) => m.text === "私下说一句"), 10000);
  check("同群的人点「发消息」直接开聊，不用对方先同意；消息照样端到端加密", dmAdd === "ok" && dmJoined && got, dmAdd);
  const listA = (await a.device.listRooms()).find((r) => r.id === dm1.id);
  check("房间列表标明这是和谁的私聊", listA?.dm === b.name && (await b.device.listRooms()).find((r) => r.id === dm1.id)?.dm === a.name);
  await json(c.fetch, "/api/me/add-policy", "PUT", { policy: "anyone" });
  const third = await err(Bd.add(c.name));
  const thirdInvite = await json(b.fetch, `/api/rooms/${dm1.id}/invite`, "POST", { user: c.name });
  const thirdLink = await json(b.fetch, `/api/rooms/${dm1.id}/links`, "POST", {});
  check("私聊进不了第三个人（直接拉、邀请、邀请链接都不行）", third.startsWith("403") && thirdInvite.status === 409 && thirdLink.status === 409, `${third} / ${thirdInvite.status} / ${thirdLink.status}`);

  // ---- 3. Reactions -----------------------------------------------------------------
  await A.sendText("周六早上八点出发");
  await waitFor(() => B.messages.some((m) => m.text === "周六早上八点出发"));
  const target = B.messages.find((m) => m.text === "周六早上八点出发")!;
  const count = A.messages.length;
  await B.react(target.id, "👍");
  await A.react(target.id, "👍");
  await A.react(target.id, "🎉");
  const msgA = () => A.messages.find((m) => m.id === target.id)!;
  const both = await waitFor(() => msgA().reactions?.["👍"]?.length === 2 && target.reactions?.["🎉"]?.[0] === a.name);
  check("表情回应：两边看到同样的结果（谁回应了什么）", both, JSON.stringify(msgA().reactions));
  await B.react(target.id, "👍", false);
  const undone = await waitFor(() => msgA().reactions?.["👍"]?.length === 1 && msgA().reactions?.["👍"]?.[0] === a.name);
  check("可以取消自己的回应", undone, JSON.stringify(msgA().reactions));
  check("回应不是新消息：聊天记录条数不变", count === A.messages.length && !A.messages.some((m) => m.text === "" && m.kind === "text"));
  const log = (await json(a.fetch, `/api/rooms/${G}/debug/dump`)).body.log as { kind: string; sender: string; data: string }[];
  const raw = JSON.stringify(log);
  check("服务器上只有密文：看不到表情，也不知道是谁回应的", !raw.includes("👍") && !raw.includes("react") && log.filter((l) => l.kind === "app").every((l) => l.sender === ""));
  const notEmoji = [cleanReaction("hello"), cleanReaction("👍👍"), cleanReaction("<b>"), cleanReaction("👍 "), cleanReaction("")];
  const emoji = [cleanReaction("👍"), cleanReaction("❤️"), cleanReaction("👨‍👩‍👧"), cleanReaction("🇨🇳"), cleanReaction("👍🏽")];
  check("回应只能是一个表情，不能夹带文字", notEmoji.every((x) => x === "") && emoji.every((x) => x !== ""), JSON.stringify([notEmoji, emoji]));
  const bad = await err(B.react(target.id, "not emoji"));
  check("客户端拒绝发出不是表情的回应", bad.includes("不是一个表情"));

  // ---- Chrome: open the link, register, land in the group; DM; react -----------------
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  async function page(viewport = { width: 1280, height: 800 }): Promise<{ ctx: BrowserContext; p: Page; ready: (v: string) => Promise<unknown> }> {
    const ctx = await browser.newContext({ locale: "zh-CN", extraHTTPHeaders: ASK, viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (m) => m.type() === "error" && !/40[34]/.test(m.text()) && errors.push(m.text()));
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
    return { ctx, p, ready };
  }
  const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: `${SHOTS}/${name}.png` }));
  async function signUp(x: { p: Page; ready: (v: string) => Promise<unknown> }, name: string) {
    await x.p.fill("#regDisplayName", name);
    await x.p.click("#register");
    await x.ready("phrase");
    await confirmPhrase(x.p);
    await x.ready("chat");
  }

  // The owner, in a browser: new group, make a link.
  const owner = await page();
  await owner.p.goto(`${BASE}/`);
  await owner.ready("auth");
  await signUp(owner, "小林");
  await owner.p.click("#newRoom");
  await owner.p.fill("#newRoomName", "读书会");
  await owner.p.click("#createRoom");
  await owner.p.waitForSelector("#toggleMembers");
  await owner.p.click("#toggleMembers");
  await owner.p.click("#makeGroupLink");
  await owner.p.waitForSelector("#freshGroupLink .qr svg");
  const url = (await owner.p.textContent("#groupLinkUrl"))!.trim();
  check("网页：群主在「成员」里生成邀请链接和二维码；群名只在 # 后面", /#g=[A-Za-z0-9_-]{22}&n=[^&]+&k=[A-Za-z0-9_-]{22}$/.test(url) && decodeURIComponent(url).includes("读书会"), url);
  await owner.p.locator("#groupLinks").scrollIntoViewIfNeeded();
  await shot(owner.p, "group-link");

  // A newcomer opens it on a phone: register, and they are in.
  const guest = await page({ width: 390, height: 780 });
  await guest.p.goto(url);
  await guest.ready("auth");
  const notice = (await guest.p.textContent("#groupLinkNotice")) ?? "";
  await shot(guest.p, "group-link-register");
  await signUp(guest, "阿青");
  // The room opens as soon as the server lists it; the name arrives with the MLS welcome, a moment later.
  const inGroup = await guest.p.waitForSelector('#roomTitle:text-is("读书会")', { timeout: 20000 }).then(() => true, () => false);
  const title = inGroup ? await guest.p.textContent("#roomTitle") : "";
  check("网页：新人打开链接，注册完直接进群（没有 ID、没有等同意）", notice.includes("读书会") && inGroup && title === "读书会", `${notice} / ${title}`);
  await guest.p.fill("#text", "大家好，我是阿青");
  await guest.p.press("#text", "Enter");
  await owner.p.waitForSelector(`#log li.text:has-text("大家好，我是阿青")`, { timeout: 15000 });
  await shot(guest.p, "group-link-joined");

  // Reactions in the page.
  const li = owner.p.locator(`#log li.text:has-text("大家好，我是阿青")`);
  await li.hover();
  await li.locator(".add-react").click();
  await shot(owner.p, "reaction-picker");
  await li.locator('.picker .pick[data-emoji="👍"]').click();
  await li.locator('.chip[data-emoji="👍"].on').waitFor({ timeout: 10000 });
  const seen = await guest.p.locator(`#log li.text:has-text("大家好，我是阿青") .chip[data-emoji="👍"]`).waitFor({ timeout: 10000 }).then(() => true, () => false);
  await guest.p.locator(`#log li.text:has-text("大家好，我是阿青") .chip[data-emoji="👍"]`).click();
  const two = await waitFor(async () => (await li.locator('.chip[data-emoji="👍"] .n').textContent().catch(() => "")) === "2", 10000);
  await li.locator(".chip.add-react").click();
  await li.locator('.picker .pick[data-emoji="🎉"]').click();
  await li.locator('.chip[data-emoji="🎉"]').waitFor({ timeout: 10000 });
  check("网页：点消息右下角加表情，对方立刻看到，也能跟着点", seen && two);
  await owner.p.mouse.move(600, 300);
  await shot(owner.p, "reactions");
  await shot(guest.p, "reactions-mobile");
  await li.locator('.chip[data-emoji="👍"]').click();
  const back = await waitFor(async () => (await li.locator('.chip[data-emoji="👍"] .n').textContent().catch(() => "")) === "1", 10000);
  check("网页：再点一下取消自己的回应", back);

  // One-to-one chat from the member list.
  const row = owner.p.locator("#members li", { hasText: "阿青" });
  await row.waitFor({ timeout: 10000 });
  await shot(owner.p, "members-dm");
  await row.locator(".dm").click();
  await owner.p.waitForFunction((t) => document.querySelector("#roomTitle")?.textContent === t, "阿青", { timeout: 15000 });
  const dmId = await owner.p.evaluate("window.veilApp.ui.activeId");
  await owner.p.waitForFunction((id) => (window as any).veilApp.client(id)?.members.length === 2, dmId, { timeout: 15000 });
  await owner.p.fill("#text", "私聊：周六带哪本书？");
  await owner.p.press("#text", "Enter");
  await guest.p.evaluate("window.veilApp.refreshRooms()");
  await guest.p.click(".back");
  const dmRow = guest.p.locator(`#rooms li[data-room="${dmId}"]`);
  await dmRow.waitFor({ timeout: 15000 });
  await guest.p.waitForFunction((id) => document.querySelector(`#rooms li[data-room="${id}"] .title`)?.textContent === "小林", dmId, { timeout: 15000 });
  await shot(guest.p, "dm-list-mobile");
  await dmRow.click();
  const dmGot = await guest.p.waitForSelector(`#log li.text:has-text("周六带哪本书")`, { timeout: 15000 }).then(() => true, () => false);
  check("网页：成员列表点「发消息」开私聊，双方都显示成对方的名字", dmGot);
  await shot(owner.p, "dm");
  // Again from the group: the same chat, not a second one.
  await owner.p.click(`#rooms li:has-text("读书会")`);
  await owner.p.waitForFunction((t) => document.querySelector("#roomTitle")?.textContent === t, "读书会");
  if (!(await owner.p.locator("#membersPanel").count())) await owner.p.click("#toggleMembers");
  await owner.p.locator("#members li", { hasText: "阿青" }).locator(".dm").click();
  await owner.p.waitForFunction((t) => document.querySelector("#roomTitle")?.textContent === t, "阿青", { timeout: 15000 });
  const sameDm = (await owner.p.evaluate("window.veilApp.ui.activeId")) === dmId && (await owner.p.locator("#rooms li").count()) === 2;
  check("网页：再点「发消息」回到同一个私聊，不会新建", sameDm);
  // A link opened (or a QR code scanned inside Veil) while logged in: joins right away.
  const made3 = await A.createLink();
  await guest.p.evaluate(`location.hash = "#g=${made3.code}&n=" + encodeURIComponent("周末爬山") + "&k=${made3.key}"`);
  const scanned = await guest.p.waitForSelector(`#rooms li[data-room="${G}"], #roomTitle:has-text("周末爬山")`, { timeout: 20000, state: "attached" }).then(() => true, () => false);
  check("网页：已登录时打开链接或在 Veil 里扫码，直接进群", scanned && (await waitFor(() => A.members.length === 4, 5000)), `members=${A.members.length}`);
  // A link without its key (from before links had one): the owner is asked.
  await owner.p.click(`#rooms li:has-text("读书会")`);
  await json(d.fetch, "/api/room-links/join", "POST", { code: new URLSearchParams(url.split("#")[1]).get("g") });
  const ask = owner.p.locator(`.join-request[data-user="${d.name}"]`);
  const asked = await ask.waitFor({ timeout: 10000 }).then(() => true, () => false);
  await shot(owner.p, "join-request");
  await ask.locator(".yes").click();
  if (!(await owner.p.locator("#membersPanel").count())) await owner.p.click("#toggleMembers");
  const letIn = await owner.p.waitForSelector(`#members li[data-user="${d.name}"]`, { timeout: 15000 }).then(() => true, () => false);
  check("网页：找不到对应邀请的申请，群主看到一行提示，点「同意」后进群", asked && letIn && (await ask.count()) === 0, `${asked} ${letIn} ${await ask.count()}`);
  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 300));
  await browser.close();

  for (const x of [A, B, Ad, Bd]) x.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
