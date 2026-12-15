// Single sign-on, step 2 (src/server/ssoRecheck.ts; docs/sso.md): the server
// asks the identity provider on a schedule whether each linked account is
// still good, against the fake provider in tests/fake-idp.ts.
//   - sign-in asks for offline_access where the provider knows it; the
//     refresh token is stored encrypted
//   - not asked before its time; asked after; rotated tokens are kept
//   - a provider that is down, refuses the client or answers rubbish locks
//     nobody (and the admin is warned after a while)
//   - removed at the provider: every session ends, open connections close,
//     devices and groups stay; signing in again undoes it
//   - locked for 30 days: suspended; a sign-in at the provider lifts that,
//     unless an admin suspended the account in the meantime
//   - a refreshed ID token for someone else, or without a required claim
//   - no refresh token (the provider has no offline_access), checks turned
//     off, a changed client secret
//   - logout notifications from the provider (Back-Channel Logout): what is
//     accepted, what is refused, and that they sign out without locking
//   - Chrome: the open page goes back to sign-in, and signing in again brings
//     the same device back without the recovery key
// Run: npm run dev  (in another shell), then npm run test:sso-recheck (Chrome tests need npm run build first)
import { chromium, type Page } from "playwright-core";
import * as account from "../src/client/account.ts";
import { VeilClient, VeilDevice, SyncSocket } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { openToken, sealToken } from "../src/server/ssoToken.ts";
import { authorizeUrl } from "../src/server/oidc.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { startIdp } from "./fake-idp.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const HOUR = 3600_000;
const DAY = 24 * HOUR;
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const rand = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const err = (p: Promise<unknown>) => p.then(() => "ok", (e) => `${e.status ?? ""} ${e.message}`);
async function waitFor(f: () => boolean | Promise<boolean>, ms = 8000) {
  const t0 = Date.now();
  while (!(await f())) {
    if (Date.now() - t0 > ms) return false;
    await sleep(100);
  }
  return true;
}

/** A browser: its own cookies; every request carries the SSO settings. */
function browser(sso: string) {
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), "x-veil-sso": sso } });
  const api = { baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) };
  const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const r = await f(`${BASE}/api${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  return { http, fetch: f, api, call };
}
type Browser = ReturnType<typeof browser>;
async function signIn(b: Browser) {
  const url = await account.ssoStart(b.api, "login");
  const callback = (await fetch(url, { redirect: "manual" })).headers.get("location") ?? "";
  await b.fetch(callback, { redirect: "manual" });
  return account.ssoFinish(b.api);
}
const device = (b: Browser, name: string, keyPair: CryptoKeyPair | undefined, store = new MemoryStore()) =>
  new VeilDevice({ name, baseUrl: BASE, identityKey: keyPair, fetch: b.fetch, wsHeaders: b.http.wsHeaders, store });

type Run = { checked: number; locked: string[]; removed: string[]; failed: number; error: string | null; tokens: { user: string; token: string }[] };

async function main() {
  // Refresh tokens that rotate, and a new ID token with each refresh: the most there is to get right.
  const idp = await startIdp({ offline: true, rotate: true, refreshIdToken: true });
  const SSO = idp.header("required", "", "", "6", "30");
  const sub = (s: string) => `${s}-${rand()}`;
  /** Run the schedule as if it were `at`. Accounts of earlier test runs are in the same database: only ours count. */
  const run = async (at: number, sso = SSO, q = "") => (await browser(sso).call(`/debug/sso-recheck?now=${at}${q}`, "POST")).body as Run;
  const asked = (s: string) => idp.state.refreshes.filter((r) => r.sub === s).map((r) => r.answer);
  const t0 = Date.now();

  /** A new person: registered through the provider, with a device and a group. */
  async function person(tag: string, sso = SSO, provider = idp) {
    const s = sub(tag);
    provider.state.next = { sub: s, claims: {}, authTime: undefined };
    const b = browser(sso);
    const first = await signIn(b);
    if (!("register" in first)) throw new Error("expected a new account");
    const acct = await account.ssoRegister(b.api);
    const store = new MemoryStore();
    const dev = device(b, acct.name, acct.keyPair, store);
    await dev.init();
    return { ...acct, sub: s, b, dev, store };
  }

  // ---- the token ------------------------------------------------------------------------
  const alice = await person("alice");
  const ADMIN = { "x-veil-admins": alice.name };
  const scope = idp.state.authorize.at(-1)?.scope;
  const stored = (await run(t0)).tokens.find((t) => t.user === alice.name)?.token ?? "";
  const clear = idp.refreshTokens();
  check("登录时多要 offline_access；刷新令牌加密后才存，库里没有明文",
    scope === "openid offline_access" && stored.length > 40 && !clear.some((t) => stored.includes(t)) && clear.includes((await openToken(idp.clientSecret, stored)) ?? ""), `${scope} ${stored.slice(0, 20)}`);
  check("换一个客户端密钥解不开；被改动过也解不开",
    (await openToken("another secret", stored)) === null && (await openToken(idp.clientSecret, `${stored.slice(0, -4)}AAAA`)) === null &&
      (await openToken(idp.clientSecret, await sealToken(idp.clientSecret, "x"))) === "x");

  // ---- the schedule ---------------------------------------------------------------------
  const early = await run(t0 + 5 * HOUR);
  check("没到时间（5 小时）：不去问", asked(alice.sub).length === 0 && early.checked === 0, JSON.stringify(asked(alice.sub)));
  const t1 = t0 + 6 * HOUR + 60_000;
  const due = await run(t1);
  const rotated = due.tokens.find((t) => t.user === alice.name)?.token ?? "";
  check("到时间（6 小时）：问一次，账号还在，登录状态不受影响", asked(alice.sub).join() === "ok" && due.checked >= 1 && !due.locked.includes(alice.name) && (await account.me(alice.b.api))?.name === alice.name, JSON.stringify(due).slice(0, 200));
  check("IdP 换了新的刷新令牌：存下新的（旧的已作废）", rotated !== stored && idp.refreshTokens().includes((await openToken(idp.clientSecret, rotated)) ?? ""));
  await run(t1 + HOUR);
  check("刚核对过：下一个周期之前不再问", asked(alice.sub).length === 1);
  // Signing in again does not move the schedule (the provider must not see activity in it).
  idp.state.next = { sub: alice.sub, claims: {}, authTime: undefined };
  await signIn(browser(SSO));
  await run(t1 + 5 * HOUR);
  const before = asked(alice.sub).length;
  const t2 = t1 + 6 * HOUR + 60_000;
  await run(t2);
  check("中途又登录过一次：核对时间不变，仍按上次核对算", before === 1 && asked(alice.sub).length === 2, `${before} ${asked(alice.sub).length}`);

  // ---- a provider in trouble has not refused anyone -----------------------------------------
  let t = t2;
  const answers: string[] = [];
  for (const broken of ["down", "client", "garbage"] as const) {
    idp.state.broken = broken;
    t += 6 * HOUR + 60_000;
    const r = await run(t);
    answers.push(`${broken}:${r.failed}:${r.locked.includes(alice.name)}:${r.error ?? ""}`);
  }
  check("IdP 出故障（503、不认客户端、回的不是 JSON）：谁也不锁定，登录状态还在",
    answers.every((a) => /:[1-9]\d*:false:/.test(a)) && (await account.me(alice.b.api))?.name === alice.name, answers.join(" | ").slice(0, 300));
  const warn = async (at: number) => ((await alice.b.call(`/debug/ops?status=1&now=${at}`, "POST")).body.status?.warnings ?? []).filter((w: { kind: string }) => w.kind === "sso");
  // The first failure was at t2 + 6 h; six hours of it make a warning.
  const soon = await warn(t2 + 8 * HOUR);
  const late = await warn(t);
  check("故障持续 6 小时以上：管理员状态里有一条警告（会走报警渠道）", soon.length === 0 && late.length === 1 && /身份提供方/.test(late[0].text), JSON.stringify(late));
  idp.state.broken = "";
  t += 60_000;
  const healed = await run(t);
  check("故障期间没核对成的：恢复后马上补上，警告消失", healed.checked >= 1 && asked(alice.sub).at(-1) === "ok" && (await warn(t + 7 * HOUR)).length === 0, JSON.stringify(healed).slice(0, 200));

  // ---- removed at the provider: locked ----------------------------------------------------------
  const bob = await person("bob");
  const room = await alice.dev.createRoom();
  const A = new VeilClient({ device: alice.dev, room, autoReconnect: true });
  await A.init();
  await A.connect();
  await A.createGroup("核对测试");
  await A.add(bob.name);
  const B = new VeilClient({ device: bob.dev, room, autoReconnect: true });
  await B.init();
  await B.connect();
  await waitFor(() => B.members.includes(alice.name));
  let signedOut = 0;
  bob.dev.onSignedOut = () => signedOut++;
  const sock = new SyncSocket(bob.dev, { onEvent: () => {} });
  sock.start();
  await waitFor(() => sock.connected && B.connected);
  const bob2 = browser(SSO); // a second browser of bob's, signed in, no device
  idp.state.next = { sub: bob.sub, claims: {}, authTime: undefined };
  await signIn(bob2);

  idp.state.removed.add(bob.sub);
  t += 6 * HOUR + 60_000;
  const gone = await run(t);
  const closed = await waitFor(() => !sock.connected && !B.connected && signedOut > 0);
  check("在 IdP 那边被移除：账号被锁定，所有会话结束", gone.locked.includes(bob.name) && !gone.locked.includes(alice.name) && (await account.me(bob.b.api)) === null && (await account.me(bob2.api)) === null, JSON.stringify(gone.locked));
  check("开着的连接马上断开，页面被告知已退出（不再自动重连）", closed && signedOut >= 1, `${sock.connected} ${B.connected} ${signedOut}`);
  const list = async (name: string) => (await alice.b.call(`/admin/users?q=${name}`, "GET", undefined, ADMIN)).body.users?.[0] ?? {};
  const bobDevices = (await alice.dev.devicesOf(bob.name, true)).active;
  const row = await list(bob.name);
  check("设备和群成员身份都还在（没有吊销、没有移出群）；管理面板显示已锁定", bobDevices.size === 1 && bobDevices.has(bob.dev.id) && A.members.includes(bob.name) && row.ssoLockedAt === t && !row.suspendedAt, JSON.stringify(row));
  t += 6 * HOUR + 60_000;
  await run(t);
  check("锁定后不再拿它的令牌去问 IdP（令牌已删除）", asked(bob.sub).filter((a) => a === "invalid_grant").length === 1 && !(await run(t)).tokens.some((x) => x.user === bob.name));
  const viaPhrase = await err(account.recover(browser(SSO).api, bob.phrase));
  check("锁定期间：恢复密钥也进不来", viaPhrase.startsWith("403"), viaPhrase);

  // Back at the provider: signing in undoes the lock, with the same device.
  idp.state.removed.delete(bob.sub);
  idp.state.next = { sub: bob.sub, claims: {}, authTime: undefined };
  const back = await signIn(bob.b);
  const bobAgain = device(bob.b, bob.name, bob.keyPair, bob.store);
  await bobAgain.init();
  const B2 = new VeilClient({ device: bobAgain, room, autoReconnect: true });
  await B2.init();
  await B2.connect();
  await B2.sendText("回来了");
  const got = await waitFor(() => A.messages.some((m) => m.kind === "text" && m.text === "回来了"));
  check("IdP 恢复后重新登录：解除锁定，原来的设备接着用，群里照常收发", "name" in back && back.name === bob.name && bobAgain.id === bob.dev.id && got && (await list(bob.name)).ssoLockedAt === null);

  // ---- locked for 30 days: suspended ----------------------------------------------------------
  idp.state.removed.add(bob.sub);
  t += 6 * HOUR + 60_000;
  const lockedAt = t;
  const again = await run(t);
  const d29 = await run(lockedAt + 29 * DAY);
  const d30 = await run(lockedAt + 30 * DAY + 60_000);
  const rowGone = await list(bob.name);
  const bobLeft = await waitFor(async () => (await alice.dev.devicesOf(bob.name, true)).active.size === 0);
  check("锁定满 30 天：自动停用（29 天时还没有），设备被吊销", again.locked.includes(bob.name) && !d29.removed.includes(bob.name) && d30.removed.includes(bob.name) && !!rowGone.suspendedAt && rowGone.ssoRemoved === true && bobLeft, JSON.stringify(rowGone));
  t = lockedAt + 31 * DAY;
  idp.state.removed.delete(bob.sub);
  idp.state.next = { sub: bob.sub, claims: {}, authTime: undefined };
  const bob3 = browser(SSO);
  const revived = await signIn(bob3);
  const meNow = await account.me(bob3.api);
  const bobNew = device(bob3, bob.name, await account.unlockWithPhrase(bob.phrase, meNow!.identityKey));
  await bobNew.init();
  const rowBack = await list(bob.name);
  check("自动停用的账号：IdP 那边恢复后重新登录即解除停用，用恢复密钥登记新设备", "name" in revived && !rowBack.suspendedAt && !rowBack.ssoRemoved && rowBack.ssoLockedAt === null && !!bobNew.id && bobNew.id !== bob.dev.id, JSON.stringify(rowBack));

  // Auto-suspended, then an admin decides to keep it that way.
  const carl = await person("carl");
  idp.state.removed.add(carl.sub);
  t += 6 * HOUR + 60_000;
  await run(t);
  await run(t + 31 * DAY);
  const adminSus = await alice.b.call(`/admin/users/${carl.name}`, "PUT", { suspended: true }, ADMIN);
  idp.state.removed.delete(carl.sub);
  idp.state.next = { sub: carl.sub, claims: {}, authTime: undefined };
  const kept = await err(signIn(browser(SSO)));
  check("自动停用后管理员又手动停用：IdP 登录不能解除（403）", adminSus.status === 200 && kept.startsWith("403"), kept);
  t += 31 * DAY;

  // ---- when there is nothing to ask with ----------------------------------------------------
  const plain = await startIdp(); // no offline_access, no refresh tokens
  const PLAIN = plain.header("required", "", "", "6", "30");
  const fay = await person("fay", PLAIN, plain);
  const fayAdmin = { "x-veil-admins": fay.name };
  const fayRow = (await fay.b.call(`/admin/users?q=${fay.name}`, "GET", undefined, fayAdmin)).body.users?.[0] ?? {};
  const none = await run(t + DAY, PLAIN);
  check("IdP 不支持 offline_access：登录只要 openid，没有令牌可核对，管理面板标明「无法核对」",
    plain.state.authorize.at(-1)?.scope === "openid" && none.checked === 0 && plain.state.refreshes.length === 0 && fayRow.ssoUnchecked === true && (await account.me(fay.b.api))?.name === fay.name, JSON.stringify(fayRow));
  const OFF = idp.header("required", "", "", "0", "30");
  const gil = await person("gil", OFF);
  const n0 = idp.state.refreshes.length;
  const off = await run(t + 60 * DAY, OFF);
  check("VEIL_SSO_RECHECK_HOURS=0：不要 offline_access，也不去问", idp.state.authorize.at(-1)?.scope === "openid" && idp.state.refreshes.length === n0 && off.checked === 0 && !off.tokens.some((x) => x.user === gil.name));
  const NEVER = idp.header("required", "", "", "6", "0");
  const hal = await person("hal", NEVER);
  idp.state.removed.add(hal.sub);
  t += 6 * HOUR + 60_000;
  const halLocked = await run(t, NEVER);
  const halLater = await run(t + 400 * DAY, NEVER);
  check("VEIL_SSO_REMOVE_DAYS=0：只锁定，多久都不自动停用", halLocked.locked.includes(hal.name) && !halLater.removed.includes(hal.name) && (await list(hal.name)).suspendedAt === null && (await list(hal.name)).ssoLockedAt === t);
  // The deployer changed the client secret: old tokens cannot be read. Nobody is locked for that.
  const ivy = await person("ivy");
  const OTHER = [idp.url, idp.clientId, "a new secret", "required", "", "", "6", "30"].map(encodeURIComponent).join("|");
  t += 6 * HOUR + 60_000;
  const changed = await run(t, OTHER);
  check("部署者换了客户端密钥：旧令牌解不开就丢掉，不锁定人（下次登录重新拿）", !changed.locked.includes(ivy.name) && !changed.tokens.some((x) => x.user === ivy.name) && (await account.me(ivy.b.api))?.name === ivy.name);

  // ---- logout notifications (Back-Channel Logout) --------------------------------------------
  const post = async (token: string, sso = SSO) => {
    // As the provider's server would: no cookies, no Origin.
    const r = await fetch(`${BASE}/api/sso/logout`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-veil-sso": sso }, body: new URLSearchParams({ logout_token: token }).toString() });
    return r.status;
  };
  const jan = await person("jan");
  const janRoom = await jan.dev.createRoom();
  const J = new VeilClient({ device: jan.dev, room: janRoom, autoReconnect: true });
  await J.init();
  await J.connect();
  await J.createGroup("登出通知");
  let janOut = 0;
  jan.dev.onSignedOut = () => janOut++;
  const refused: string[] = [];
  for (const wrong of ["key", "aud", "iss", "noevent", "nonce", "old", "nosub", "none"] as const) refused.push(`${wrong}:${await post(await idp.logoutToken(jan.sub, wrong))}`);
  refused.push(`idtoken:${await post(await idp.idTokenFor(jan.sub))}`, `empty:${await post("")}`, `junk:${await post("a.b.c")}`);
  check("登出通知：签名不对、给别人的、别的签发方、不是登出事件、带 nonce、过时的、没有 sub、alg=none、拿 ID 令牌冒充，全部拒绝（400），人还登录着",
    refused.every((x) => x.endsWith(":400")) && (await account.me(jan.b.api))?.name === jan.name && J.connected, refused.join(" "));
  const okToken = await idp.logoutToken(jan.sub);
  const okStatus = await post(okToken);
  const janClosed = await waitFor(() => !J.connected && janOut > 0);
  const janRow = await list(jan.name);
  check("登出通知：通过验证后这个人在所有设备上马上退出，连接断开", okStatus === 200 && (await account.me(jan.b.api)) === null && janClosed, `${okStatus} ${janOut}`);
  check("登出通知不算被身份提供方删除：账号不锁定（不开始 30 天计时），刷新令牌还在，设备还在",
    janRow.ssoLockedAt === null && !janRow.suspendedAt && (await run(t)).tokens.some((x) => x.user === jan.name) && (await alice.dev.devicesOf(jan.name, true)).active.has(jan.dev.id), JSON.stringify(janRow));
  idp.state.next = { sub: jan.sub, claims: {}, authTime: undefined };
  const janBack = await signIn(jan.b);
  check("之后重新登录照常", "name" in janBack && janBack.name === jan.name);
  const replay = await post(okToken);
  check("同一条登出通知再发一次：拒绝（400），人还登录着", replay === 400 && (await account.me(jan.b.api))?.name === jan.name, `${replay}`);
  check("登出通知里是没见过的人：照样回 200，不透露有没有这个账号；没开单点登录的站点 404",
    (await post(await idp.logoutToken("nobody-here"))) === 200 &&
      (await fetch(`${BASE}/api/sso/logout`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "logout_token=x" })).status === 404);
  // Google asks for refresh tokens its own way.
  const gUrl = new URL(await authorizeUrl({ issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://x/t", jwks_uri: "https://x/k", scopes_supported: ["openid", "email", "profile"] },
    { clientId: "c", redirectUri: "https://v/api/sso/callback", state: "s", nonce: "n", verifier: "v", offline: true }));
  const kUrl = new URL(await authorizeUrl({ issuer: "https://kc.example/realms/a", authorization_endpoint: "https://kc.example/auth", token_endpoint: "https://x/t", jwks_uri: "https://x/k", scopes_supported: ["openid", "offline_access"] },
    { clientId: "c", redirectUri: "https://v/api/sso/callback", state: "s", nonce: "n", verifier: "v", offline: true }));
  check("Google：用 access_type=offline 和 prompt=consent 要刷新令牌，范围仍只有 openid；别家用 offline_access，不加这两个参数",
    gUrl.searchParams.get("scope") === "openid" && gUrl.searchParams.get("access_type") === "offline" && gUrl.searchParams.get("prompt") === "consent" &&
      kUrl.searchParams.get("scope") === "openid offline_access" && !kUrl.searchParams.has("access_type") && !kUrl.searchParams.has("prompt"), gUrl.search);

  // ---- what a refreshed ID token says -----------------------------------------------------------
  // Last of the server tests: these runs lock every account that is due, not only the one looked at.
  const REQ_DEPT = idp.header("required", "dept=eng", "", "6", "30");
  const dana = sub("dana");
  idp.state.next = { sub: dana, claims: { dept: "eng" }, authTime: undefined };
  const dB = browser(REQ_DEPT);
  await signIn(dB);
  const danaAcct = await account.ssoRegister(dB.api);
  t += 6 * HOUR + 60_000;
  const still = await run(t, REQ_DEPT);
  idp.state.refreshClaims.set(dana, { dept: "sales" });
  t += 6 * HOUR + 60_000;
  const moved = await run(t, REQ_DEPT);
  check("刷新时带回的 ID 令牌里必须的声明没了（调离了部门）：锁定", !still.locked.includes(danaAcct.name) && moved.locked.includes(danaAcct.name) && (await account.me(dB.api)) === null, JSON.stringify(moved.locked));
  const eve = await person("eve");
  idp.state.refreshSub = "somebody-else";
  t += 6 * HOUR + 60_000;
  const swapped = await run(t);
  idp.state.refreshSub = "";
  check("刷新时带回的 ID 令牌是别人的：锁定", swapped.locked.includes(eve.name), JSON.stringify(swapped.locked));

  for (const c of [A, B, B2, J]) c.disconnect();
  sock.stop();

  // ---- Chrome -------------------------------------------------------------------------------
  const chrome = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const ctx = await chrome.newContext({ locale: "zh-CN", extraHTTPHeaders: { "x-veil-sso": SSO } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && !/40[013]|WebSocket/.test(m.text()) && errors.push(m.text()));
  const ready = (pg: Page, v: string) => pg.waitForFunction((v) => (window as any).veilReady === v, v, { timeout: 30000 });
  const meOf = (pg: Page) => pg.evaluate(() => fetch("/api/auth/me").then((r) => r.json())) as Promise<{ user: account.Me | null }>;
  const webSub = sub("web");
  idp.state.next = { sub: webSub, claims: {}, authTime: undefined };
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await p.click("#ssoLogin");
  await ready(p, "ssoRegister");
  await p.click("#ssoRegister");
  await ready(p, "phrase");
  await confirmPhrase(p);
  await ready(p, "chat");
  const web = (await meOf(p)).user;
  await sleep(1500); // its sync connection is up
  idp.state.removed.add(webSub);
  t += 6 * HOUR + 60_000;
  const webGone = await run(t);
  await p.waitForFunction(() => (window as any).veilReady === "auth", null, { timeout: 30000 }).catch(() => {});
  check("网页：被锁定后，开着的页面自己回到登录页", webGone.locked.includes(web?.name ?? "-") && (await p.evaluate(() => (window as any).veilReady)) === "auth" && (await meOf(p)).user === null);
  idp.state.removed.delete(webSub);
  await p.click("#ssoLogin");
  await ready(p, "chat");
  const webBack = (await meOf(p)).user;
  check("网页：重新用单位账号登录后直接回到聊天，还是原来那台设备，不用再输恢复密钥", webBack?.name === web?.name && !!web?.device && webBack?.device === web.device, JSON.stringify(webBack));
  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 400));

  await chrome.close();
  await idp.close();
  await plain.close();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
