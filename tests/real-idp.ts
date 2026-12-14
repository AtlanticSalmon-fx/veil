// Single sign-on against a real Keycloak, by hand (not part of test:all, which
// uses the provider in tests/fake-idp.ts). Last run: Keycloak 26.8.2, December 2026.
//
// 1. Keycloak (needs Java 21; the zip is also on Maven Central as org.keycloak:keycloak-quarkus-dist):
//      KC_BOOTSTRAP_ADMIN_USERNAME=admin KC_BOOTSTRAP_ADMIN_PASSWORD=admin-pw bin/kc.sh start-dev --http-port 8081 --http-host 127.0.0.1
//      bin/kcadm.sh config credentials --server http://127.0.0.1:8081 --realm master --user admin --password admin-pw
//      bin/kcadm.sh create realms -s realm=veil -s enabled=true
//      bin/kcadm.sh create clients -r veil -s clientId=veil -s secret=veil-test-secret-123 -s publicClient=false \
//        -s 'redirectUris=["http://localhost:8787/api/sso/callback"]' \
//        -s 'attributes={"backchannel.logout.url":"http://localhost:8787/api/sso/logout"}'
//      for u in alice bob carol: bin/kcadm.sh create users -r veil -s username=$u -s enabled=true -s email=$u@example.com \
//        -s emailVerified=true -s firstName=$u -s lastName=Test; bin/kcadm.sh set-password -r veil --username $u --new-password pw-$u-1
// 2. Veil: a file .dev.vars (not committed) with
//      SSO_ISSUER=http://127.0.0.1:8081/realms/veil
//      SSO_CLIENT_ID=veil
//      SSO_CLIENT_SECRET=veil-test-secret-123
//      SSO_MODE=optional
//    then `rm -rf .wrangler/state; npm run build; npm run dev`. (http is only accepted with VEIL_DEBUG=1, which npm run dev sets.)
// 3. npx tsx tests/real-idp.ts
//
// Run it twice, each time with fresh users and a fresh database: as above, and
// with SSO_RECHECK_HOURS=0 in .dev.vars. Keycloak sends logout notifications
// only to a client without an offline token, so the first run checks the
// scheduled check (disabled and deleted users are locked) and the second the
// logout notifications. The site is on localhost and Keycloak on 127.0.0.1:
// different sites, so the cookie rules are those of real life.
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const KC = (process.env.KC_URL ?? "http://127.0.0.1:8081").replace(/\/$/, "");
const REALM = process.env.KC_REALM ?? "veil";
const ADMIN = { user: process.env.KC_ADMIN ?? "admin", pw: process.env.KC_ADMIN_PW ?? "admin-pw" };
const pwOf = (u: string) => `pw-${u}-1`;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => (console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`), ok || failures++);

async function kc(path: string, method = "GET", body?: unknown) {
  const t = (await (await fetch(`${KC}/realms/master/protocol/openid-connect/token`, { method: "POST", body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: ADMIN.user, password: ADMIN.pw }) })).json()) as { access_token: string };
  const r = await fetch(`${KC}/admin/realms/${REALM}${path}`, { method, headers: { authorization: `Bearer ${t.access_token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`keycloak ${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json().catch(() => null);
}
const kcUser = async (name: string) => ((await kc(`/users?username=${name}&exact=true`)) as { id: string }[])[0];

async function main() {
  const chrome = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const shot = async (p: Page, name: string) => process.env.VEIL_SHOTS && (await p.screenshot({ path: `${process.env.VEIL_SHOTS}/${name}.png` }));
  const open = async (ctx: BrowserContext) => {
    const p = await ctx.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (m) => m.type() === "error" && !/40[013]/.test(m.text()) && errors.push(m.text()));
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    return p;
  };
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v, v, { timeout: 30000 });
  const meOf = (p: Page) => p.evaluate(() => fetch("/api/auth/me").then((r) => r.json())) as Promise<{ user: { name: string; device: string | null; sso?: { linked: boolean } } | null }>;
  /** Keycloak's sign-in page: the user name is asked only when it is not already known (signing in again). */
  const kcLogin = async (p: Page, user: string) => {
    await p.waitForSelector("#password", { timeout: 30000 });
    if (await p.locator("#username").isEditable().catch(() => false)) await p.fill("#username", user);
    await p.fill("#password", pwOf(user));
    await p.click("#kc-login");
  };
  const newCtx = () => chrome.newContext({ locale: "zh-CN" });

  // 1. A new person.
  const p1 = await open(await newCtx());
  await p1.goto(`${BASE}/`);
  await ready(p1, "auth");
  await p1.click("#ssoLogin");
  await p1.waitForSelector("#password");
  check("跳到了 Keycloak 的登录页", p1.url().startsWith(`${KC}/realms/${REALM}/`), p1.url().slice(0, 80));
  await shot(p1, "kc-1-login");
  await kcLogin(p1, "alice");
  await ready(p1, "ssoRegister");
  await p1.click("#ssoRegister");
  await ready(p1, "phrase");
  const words = await confirmPhrase(p1);
  await ready(p1, "chat");
  const alice = (await meOf(p1)).user;
  check("alice 在 Keycloak 登录后注册成功，账号已关联", alice?.sso?.linked === true && !!alice.device, JSON.stringify(alice));
  await shot(p1, "kc-2-chat");

  // 2. The same person in another browser.
  const p2 = await open(await newCtx());
  await p2.goto(`${BASE}/`);
  await ready(p2, "auth");
  await p2.click("#ssoLogin");
  await kcLogin(p2, "alice");
  await ready(p2, "unlock");
  check("第二个浏览器：同一个 Keycloak 账号登录到同一个 Veil 账号", (await meOf(p2)).user?.name === alice?.name);
  await p2.fill("#unlockPhrase", words.join(" "));
  await p2.click("#unlock");
  await ready(p2, "chat");

  // 3. Removing a device: Keycloak asks for the password again.
  await p1.reload();
  await ready(p1, "chat");
  await p1.click("#devicesBtn");
  await p1.waitForSelector("#devicesPanel .revoke");
  await p1.click("#devicesPanel .revoke");
  await p1.click("#devicesPanel .revoke");
  await p1.waitForSelector("#password", { timeout: 30000 });
  check("移除设备：Keycloak 要求重新输入密码（虽然已经登录着）", p1.url().startsWith(KC), p1.url().slice(0, 60));
  await shot(p1, "kc-3-reauth");
  await kcLogin(p1, "alice");
  await p1.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已移除这台设备"), null, { timeout: 30000 });
  const left = (await p1.evaluate(() => fetch("/api/devices").then((r) => r.json()))) as { devices: { revokedAt: number | null }[] };
  check("重新登录后设备已移除", left.devices.filter((d) => !d.revokedAt).length === 1);

  // 4. An account from before: passkey, then linked to bob.
  const p3 = await open(await newCtx());
  await p3.goto(`${BASE}/`);
  await ready(p3, "auth");
  await p3.click("#register");
  await ready(p3, "phrase");
  await confirmPhrase(p3);
  await ready(p3, "chat");
  const old = (await meOf(p3)).user;
  await p3.click("#devicesBtn");
  await p3.waitForSelector("#ssoLinkBtn");
  await p3.click("#ssoLinkBtn");
  await p3.click("#ssoLinkBtn");
  await kcLogin(p3, "bob");
  await ready(p3, "chat");
  const linked = (await meOf(p3)).user;
  check("passkey 老账号关联到 Keycloak 的 bob", linked?.name === old?.name && linked?.sso?.linked === true, JSON.stringify(linked?.sso));

  // The provider gives refresh tokens for the scheduled check (the default), or the check is off (SSO_RECHECK_HOURS=0).
  let hours = 0;
  const recheck = async () => (await (await fetch(`${BASE}/api/debug/sso-recheck?now=${Date.now() + (hours += 7) * 3600_000}`, { method: "POST" })).json()) as { checked: number; locked: string[]; tokens: unknown[] };
  const signedOut = (p: Page, ms = 15000) => p.waitForFunction(() => (window as any).veilReady === "auth", null, { timeout: ms }).then(() => true, () => false);
  const signInAgain = async (p: Page, user: string) => {
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#ssoLogin");
    await kcLogin(p, user);
    await ready(p, "chat");
  };
  const r1 = await recheck();
  const CHECKS = r1.tokens.length > 0;
  console.log(`INFO  定时核对${CHECKS ? "开着（Keycloak 给了刷新令牌）" : "关着"}`);
  check("定时核对：两个人都还在，没人被锁", (await meOf(p1)).user !== null && (await meOf(p3)).user !== null && (!CHECKS || r1.checked === 2), JSON.stringify({ ...r1, tokens: r1.tokens.length }));

  // 5. An admin ends alice's sessions at Keycloak ("Sign out").
  await kc(`/users/${(await kcUser("alice")).id}/logout`, "POST");
  const gone = await signedOut(p1);
  if (CHECKS) {
    // Observed with Keycloak 26.8: a client that holds an offline token gets no logout notification.
    console.log(`INFO  管理员在 Keycloak 结束 alice 的会话：登出通知${gone ? "到了" : "没到"}`);
    const r = gone ? null : await recheck();
    check("管理员在 Keycloak 结束 alice 的会话：最迟下一次核对时 Veil 里退出，bob 不受影响", (gone || (await signedOut(p1))) && (await meOf(p3)).user !== null, JSON.stringify(r && { ...r, tokens: r.tokens.length }));
  } else check("登出通知：管理员在 Keycloak 结束 alice 的会话后，Veil 里马上退出，bob 不受影响", gone && (await meOf(p1)).user === null && (await meOf(p3)).user !== null);
  await signInAgain(p1, "alice");
  check("alice 重新登录就回来了（这台设备已登记，直接进聊天）", (await meOf(p1)).user?.name === alice?.name);

  // 6. bob signs out at Keycloak himself.
  await p3.goto(`${KC}/realms/${REALM}/protocol/openid-connect/logout`);
  await p3.click("#kc-logout");
  await p3.waitForTimeout(3000);
  await p3.goto(`${BASE}/`);
  await p3.waitForFunction(() => ["auth", "chat"].includes((window as any).veilReady), null, { timeout: 30000 });
  const bobOutSelf = (await meOf(p3)).user === null;
  if (CHECKS) console.log(`INFO  bob 自己在 Keycloak 退出：Veil 里${bobOutSelf ? "也退出了" : "还登录着（没有登出通知）"}`);
  else check("登出通知：bob 自己在 Keycloak 退出后，Veil 里也退出", bobOutSelf);
  if (bobOutSelf) await signInAgain(p3, "bob");

  if (CHECKS) {
    // 7. Someone leaves: bob is disabled at Keycloak.
    const bob = await kcUser("bob");
    await kc(`/users/${bob.id}`, "PUT", { enabled: false });
    const r2 = await recheck();
    check("停用 bob 后的下一次核对：只有 bob 被锁定并退出", (await signedOut(p3)) && (await meOf(p3)).user === null && (await meOf(p1)).user !== null && r2.locked.length === 1, JSON.stringify({ ...r2, tokens: r2.tokens.length }));
    await p3.goto(`${BASE}/`);
    await ready(p3, "auth");
    await p3.click("#ssoLogin");
    await kcLogin(p3, "bob");
    await p3.waitForTimeout(2000);
    check("被停用的 bob 在 Keycloak 登不进去", p3.url().startsWith(KC), p3.url().slice(0, 60));
    await shot(p3, "kc-7-disabled");
    await kc(`/users/${bob.id}`, "PUT", { enabled: true });
    await signInAgain(p3, "bob");
    check("恢复 bob 后重新登录：锁定解除", (await meOf(p3)).user?.name === old?.name);

    // 8. Someone is deleted at Keycloak.
    await kc(`/users/${(await kcUser("alice")).id}`, "DELETE");
    const r3 = await recheck();
    check("在 Keycloak 删除 alice 后的下一次核对：只有 alice 被锁定并退出", (await signedOut(p1)) && (await meOf(p3)).user !== null && r3.locked.length === 1, JSON.stringify({ ...r3, tokens: r3.tokens.length }));
  }

  // 9. Inside the phone app: Keycloak's page in the phone's browser, back with the one-time code.
  const UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 VeilApp/1.0";
  const pa = await open(await chrome.newContext({ locale: "zh-CN", userAgent: UA, viewport: { width: 400, height: 800 } }));
  let handed = "";
  await pa.route(`${KC}/**`, (r) => ((handed = r.request().url()), r.fulfill({ status: 204 })));
  await pa.goto(`${BASE}/`);
  await ready(pa, "auth");
  await pa.click("#ssoLogin");
  await pa.waitForSelector("#ssoWaiting");
  const pp = await open(await chrome.newContext({ locale: "zh-CN", viewport: { width: 400, height: 800 } }));
  await pp.goto(handed);
  await kcLogin(pp, "carol");
  await pp.waitForSelector("#back");
  await shot(pp, "kc-9-back");
  const appLink = new URL((await pp.getAttribute("#back", "href")) ?? "").searchParams.get("url") ?? "";
  await pa.evaluate((l) => (location.href = l), appLink);
  await ready(pa, "ssoRegister");
  await pa.click("#ssoRegister");
  await ready(pa, "phrase");
  await confirmPhrase(pa);
  await ready(pa, "chat");
  check("模拟的 App：Keycloak 登录在「手机浏览器」里完成，带回 App 后注册成功", (await meOf(pa)).user?.sso?.linked === true);

  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 400));
  await chrome.close();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => (console.error(e), process.exit(1)));
