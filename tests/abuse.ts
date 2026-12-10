// Open registration without abuse:
//   1. Turnstile human check on registration (a fake verify service stands in
//      for Cloudflare's), and new accounts per IP per hour
//   2. Workers AI only for accounts an admin turned it on for, daily cap
//   3. Nobody is pulled into a group without saying yes
// The dev server runs with open registration, Workers AI for new accounts
// and "anyone may add me", so the other tests keep working; this test turns
// each protection on per request with x-veil-* headers (VEIL_DEBUG only).
// Run: npm run dev  (in another shell), then npm run test:abuse  (Chrome part needs npm run build first)
import { createServer } from "node:http";
import { chromium, type Page } from "playwright-core";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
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

/** A browser-like client; `headers` go on every request (test overrides). */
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

async function person(headers: Record<string, string> = {}) {
  const v = visitor(headers);
  const acct = await account.register(v.api, "");
  const device = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: v.http.fetch, wsHeaders: v.http.wsHeaders, store: new MemoryStore() });
  await device.init();
  return { ...acct, ...v, device };
}

// A stand-in for Cloudflare's siteverify: "good" passes, anything else fails.
const SECRET = "test-secret";
let verifyCalls = 0;
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    verifyCalls++;
    const ok = body.includes(`name="secret"\r\n\r\n${SECRET}`) && body.includes(`name="response"\r\n\r\ngood`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(ok ? { success: true, hostname: "localhost", action: "register" } : { success: false, "error-codes": ["invalid-input-response"] }));
  });
});

async function main() {
  await new Promise<void>((r) => fake.listen(8799, "127.0.0.1", r));
  const TS = { "x-veil-turnstile": `SITEKEY-TEST|${SECRET}|http://127.0.0.1:8799/verify` };

  // ---- 1. Registration -------------------------------------------------------
  const info = await account.registrationInfo(visitor(TS).api);
  const plain = await account.registrationInfo(visitor().api);
  check("默认开放注册；开了 Turnstile 时告诉访客站点密钥", plain.mode === "open" && !plain.needInvite && plain.turnstile === null && info.turnstile === "SITEKEY-TEST", JSON.stringify([plain, info]));
  const noToken = await err(account.register(visitor(TS).api, ""));
  const badToken = await err(account.register(visitor(TS).api, "", "", "bad"));
  const good = await err(account.register(visitor(TS).api, "", "", "good"));
  check("人机验证：没有令牌、令牌不对都被拒；通过了能注册", noToken.startsWith("403") && badToken.startsWith("403") && good === "ok" && verifyCalls === 2, `${noToken} / ${badToken} / ${good}`);
  const limited: string[] = [];
  for (let i = 0; i < 2; i++) limited.push(await err(account.register(visitor({ "x-veil-register-limit": "1" }).api, "")));
  check("每个 IP 每小时能注册的账号数有上限（429）", limited.some((r) => r.startsWith("429")), limited.join(" / "));

  // ---- 2. Workers AI per person ----------------------------------------------
  const boss = await person();
  const ADMIN = { "x-veil-admins": boss.name };
  const newbie = await person({ "x-veil-ai-new-users": "off" });
  const ROOM = await newbie.device.createRoom();
  const ask = (p: typeof newbie, h: Record<string, string> = {}) =>
    p.fetch(`${BASE}/api/rooms/${ROOM}/ai`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ system: "s", user: "asks:\n你好" }) });
  const before = await json(newbie.fetch, "/api/ai");
  const denied = await ask(newbie);
  check(
    "新账号默认不能用本站 Workers AI（页面知道本站有，只是没开通）",
    before.body.available === false && before.body.offered === true && denied.status === 403,
    JSON.stringify(before.body),
  );
  const notAdmin = await json(newbie.fetch, "/api/admin/users");
  const adminFetch: typeof fetch = (u, i) => boss.fetch(u, { ...i, headers: { ...((i?.headers as Record<string, string>) ?? {}), ...ADMIN } });
  const list = await json(adminFetch, `/api/admin/users?q=${newbie.name.slice(0, 9)}`);
  const row = list.body.users?.find((u: any) => u.name === newbie.name);
  check("只有管理员能看账号列表；列表里新账号没有开通", notAdmin.status === 403 && list.status === 200 && row?.ai === false, `${notAdmin.status} ${JSON.stringify(row)}`);
  const me = await json(adminFetch, "/api/auth/me");
  check("/me 告诉管理员自己是管理员", me.body.user?.admin === true);
  await json(adminFetch, `/api/admin/users/${newbie.name}`, "PUT", { ai: true });
  const after = await json(newbie.fetch, "/api/ai");
  const allowed = await ask(newbie);
  const text = await allowed.text();
  check("管理员开通后能用", after.body.available === true && allowed.status === 200 && text.includes("模拟回答"), `${allowed.status}`);
  const capped = await ask(newbie, { "x-veil-ai-per-day": "1" });
  check("每人每天的次数有上限", capped.status === 429, String(capped.status));
  await json(adminFetch, `/api/admin/users/${newbie.name}`, "PUT", { ai: false });
  check("管理员可以再关掉", (await ask(newbie)).status === 403);

  // ---- 3. Consent to be added --------------------------------------------------
  const ASK = { "x-veil-add-policy": "ask" };
  const [a, b, c] = [await person(), await person(ASK), await person(ASK)];
  const G = await a.device.createRoom();
  const A = new VeilClient({ device: a.device, room: G });
  await A.init();
  await A.connect();
  await A.createGroup("同意才入群");
  const direct = await err(A.add(b.name));
  check("对方要求同意时，不能直接拉进群（拿不到对方的 KeyPackage）", direct.startsWith("403"), direct);
  const r1 = await A.invite(b.name);
  const waiting = await json(b.fetch, "/api/room-invites");
  check(
    "邀请后对方能看到：谁邀请的、群有几个人（看不到群名）",
    r1.added === false && waiting.body.invites?.some((i: any) => i.room === G && i.by === a.name && i.memberCount === 1),
    JSON.stringify(waiting.body),
  );
  const invitedList = await json(a.fetch, `/api/rooms/${G}/invites`);
  check("群里能看到在等谁同意", invitedList.body.invites?.some((i: any) => i.user === b.name && i.status === "pending"));

  // A client that skips the invite: key packages got earlier (while c let
  // anyone add them) do not help, the room refuses the commit.
  await json(c.fetch, "/api/me/add-policy", "PUT", { policy: "anyone" });
  const { kps } = await a.device.claimKeyPackages(c.name, undefined, G, A.suite);
  await json(c.fetch, "/api/me/add-policy", "PUT", { policy: "ask" });
  const sneaky = await err((A as any).commit(async () => ({ proposals: [], adds: kps.map((k) => ({ user: c.name, device: k.device, kp: k.kp })) })));
  check("绕过邀请直接提交加人：服务器拒绝", sneaky.includes("还没有同意"), sneaky);

  // b accepts: a (online owner) adds them; b's group shows up.
  const otherNotYours = await json(c.fetch, `/api/room-invites/${G}/accept`, "POST", {});
  await json(b.fetch, `/api/room-invites/${G}/accept`, "POST", {});
  const added = await waitFor(() => A.members.includes(b.name), 10000);
  const B = new VeilClient({ device: b.device, room: G });
  await B.init();
  await B.connect();
  const joined = await waitFor(() => !!B.state && B.groupName === "同意才入群", 10000);
  const gone = await json(b.fetch, "/api/room-invites");
  check(
    "对方同意后，在线的群主自动把 TA 加进群；邀请消失；别人替 TA 同意不了",
    otherNotYours.status === 404 && added && joined && !gone.body.invites?.some((i: any) => i.room === G),
    `added=${added} joined=${joined}`,
  );

  // Declining; and accepting while no owner is online (added when one connects).
  await A.invite(c.name);
  await json(c.fetch, `/api/room-invites/${G}/decline`, "POST", {});
  const declined = await json(a.fetch, `/api/rooms/${G}/invites`);
  check("拒绝后邀请消失", !declined.body.invites?.some((i: any) => i.user === c.name));
  await A.invite(c.name);
  A.disconnect();
  await json(c.fetch, `/api/room-invites/${G}/accept`, "POST", {});
  await new Promise((r) => setTimeout(r, 500));
  const notYet = !A.members.includes(c.name);
  await A.connect();
  const later = await waitFor(() => A.members.includes(c.name), 10000);
  check("同意时没有群主在线：群主上线后自动加进去", notYet && later);

  // "anyone": added directly, as before.
  const d = await person({ "x-veil-add-policy": "anyone" });
  const r2 = await A.invite(d.name);
  check("对方设了「允许直接拉我」：直接加入", r2.added === true && A.members.includes(d.name));

  // ---- Chrome: Turnstile widget, invitation card, admin panel -----------------
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ locale: "zh-CN", extraHTTPHeaders: { ...TS, ...ASK } });
  const p: Page = await ctx.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && !/40[34]/.test(m.text()) && errors.push(m.text()));
  // The real widget is on challenges.cloudflare.com; stand in for it.
  await p.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.turnstile = { render(el, o) { const d = document.createElement("div"); d.id = "fakeWidget"; d.textContent = "人机验证 " + o.sitekey + " " + o.action; el.appendChild(d); setTimeout(() => o.callback("good"), 300); return "w1"; }, reset() {}, remove() {} };`,
    }),
  );
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  await p.goto(`${BASE}/`);
  await ready("auth");
  const widget = (await p.locator("#fakeWidget").textContent({ timeout: 10000 }).catch(() => "")) ?? "";
  await p.waitForFunction(() => !(document.querySelector("#register") as HTMLButtonElement)?.disabled, null, { timeout: 5000 });
  await p.click("#register");
  await ready("phrase");
  await confirmPhrase(p);
  await ready("chat");
  check("网页：注册页显示人机验证，通过后能注册", widget.includes("SITEKEY-TEST register"), widget);
  const pageUser = await p.evaluate(() => (window as any).veilApp.ui.me.name as string);

  await A.invite(pageUser);
  await p.evaluate(() => (window as any).veilApp.refreshRooms());
  await p.waitForSelector(`#roomInvites li[data-room="${G}"]`, { timeout: 10000 });
  if (process.env.VEIL_SHOTS) await p.screenshot({ path: `${process.env.VEIL_SHOTS}/room-invite.png` });
  await p.click(`#roomInvites li[data-room="${G}"] .accept`);
  const pageJoined = await waitFor(() => A.members.includes(pageUser), 10000);
  await p.evaluate(() => (window as any).veilApp.refreshRooms());
  const shown = await p.waitForSelector(`#rooms li[data-room="${G}"]`, { timeout: 15000 }).then(() => true, () => false);
  check("网页：群列表上方出现邀请，点「加入」后被加进群", pageJoined && shown);

  await p.setExtraHTTPHeaders({ ...TS, ...ASK, "x-veil-admins": pageUser });
  await p.reload();
  await ready("chat");
  await p.click("#adminBtn");
  await p.fill("#adminSearch", newbie.name);
  await p.press("#adminSearch", "Enter");
  const toggle = p.locator(`#adminUsers li[data-user="${newbie.name}"] .ai-toggle`);
  await toggle.waitFor({ timeout: 10000 });
  await toggle.check();
  const on = await waitFor(async () => (await json(newbie.fetch, "/api/ai")).body.available === true, 5000);
  if (process.env.VEIL_SHOTS) await p.screenshot({ path: `${process.env.VEIL_SHOTS}/admin-ai.png` });
  check("网页：管理员在「管理」里给人开通本站 AI", on);
  const verText = (await p.locator("#adminVersion").textContent()) ?? "";
  check("网页：「管理」面板底部显示版本号", /Veil \d+\.\d+\.\d+/.test(verText), verText.trim().slice(0, 40));
  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 300));
  await browser.close();

  for (const x of [A, B]) x.disconnect();
  fake.close();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
