// Invite-only registration (src/server/invites.ts, registration.ts).
//   - invite mode: no code / bad code / used code / revoked code -> refused
//   - a code works once; two people racing with one code: one account
//   - the inviter sees who used it; open mode needs no code
//   - Chrome: a #join= link pre-fills the code, registering with it works,
//     the profile panel makes a new link
// The dev server is open (npm run dev sets REGISTRATION=open); with
// VEIL_DEBUG=1 a request may ask for invite mode with x-veil-registration.
// Run: npm run dev  (in another shell), then npm run test:invites (Chrome tests need npm run build first)
import { chromium, type Page } from "playwright-core";
import * as account from "../src/client/account.ts";
import { VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const INVITE_MODE = { "x-veil-registration": "invite" };
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

/** A visitor's browser; `invite` mode adds the test header to every request. */
function visitor(invite: boolean) {
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) =>
    http.fetch(url, invite ? { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...INVITE_MODE } } : init);
  return { http, api: { baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) } };
}

/** Invitations need a registered device, not just a session. */
const withDevice = (v: ReturnType<typeof visitor>, a: { name: string; keyPair: CryptoKeyPair }) =>
  new VeilDevice({ name: a.name, baseUrl: BASE, identityKey: a.keyPair, fetch: v.http.fetch, wsHeaders: v.http.wsHeaders, store: new MemoryStore() }).init();

const err = (p: Promise<unknown>) => p.then(() => "ok", (e) => `${e.status ?? ""} ${e.message}`);

async function main() {
  // Someone with an account (registered while the dev server is open).
  const host = visitor(false);
  const alice = await account.register(host.api, "");
  await withDevice(host, alice);
  const make = async () => {
    const r = await host.http.fetch(`${BASE}/api/invites`, { method: "POST" });
    return { status: r.status, body: (await r.json()) as { id: string; code: string; expiresAt: number } };
  };

  // 1. What a visitor is told.
  const v1 = visitor(true);
  const info = await account.registrationInfo(v1.api);
  const openInfo = await account.registrationInfo(visitor(false).api);
  check("邀请制：访客被告知需要邀请；开放模式不需要", info.mode === "invite" && info.needInvite && openInfo.mode === "open" && !openInfo.needInvite, JSON.stringify([info, openInfo]));

  // 2. Without a code, or with a made-up one.
  const none = await err(account.register(v1.api, ""));
  const fake = await err(account.register(v1.api, "", "AAAAAAAAAAAAAAAAAAAAAA"));
  check("没有邀请码、编造的邀请码：注册被拒（403）", none.startsWith("403") && fake.startsWith("403"), `${none} / ${fake}`);

  // 3. A real one works once.
  const inv = await make();
  check("已有账号的人能生成邀请（7 天有效）", inv.status === 200 && /^[A-Za-z0-9_-]{22}$/.test(inv.body.code) && Math.abs(inv.body.expiresAt - Date.now() - 7 * 86400_000) < 60_000);
  const bob = await account.register(v1.api, "", inv.body.code).then((a) => a.name, () => "");
  const again = await err(account.register(visitor(true).api, "", inv.body.code));
  check("用邀请码注册成功；同一个码第二次被拒", !!bob && again.startsWith("403"), `${bob} / ${again}`);

  // 4. Two visitors start with the same code (both pass the check); only
  // the first to finish gets in, the other is refused at the last step.
  const inv2 = await make();
  const [x, y] = [visitor(true), visitor(true)];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let yReachedVerify = false;
  const yFetch = y.api.fetch;
  y.api.fetch = async (url, init) => {
    if (String(url).endsWith("/register/verify")) ((yReachedVerify = true), await gate);
    return yFetch(url, init);
  };
  const ry = err(account.register(y.api, "", inv2.body.code));
  while (!yReachedVerify) await new Promise((r) => setTimeout(r, 20));
  const rx = await err(account.register(x.api, "", inv2.body.code));
  release();
  const ryv = await ry;
  check("两人同时用一个码：都通过了检查，只有先完成的注册成功", rx === "ok" && ryv.startsWith("403"), `${rx} / ${ryv}`);

  // 5. The inviter's list; revoking.
  const inv3 = await make();
  await host.http.fetch(`${BASE}/api/invites/${inv3.body.id}`, { method: "DELETE" });
  const revoked = await err(account.register(visitor(true).api, "", inv3.body.code));
  const list = (await (await host.http.fetch(`${BASE}/api/invites`)).json()) as { invites: { id: string; usedBy: string | null }[] };
  check(
    "邀请列表能看到谁用了哪个邀请；撤销的邀请不能再用",
    list.invites.some((i) => i.id === inv.body.id && i.usedBy === bob) && !list.invites.some((i) => i.id === inv3.body.id) && revoked.startsWith("403"),
    revoked,
  );
  const someoneElse = visitor(false);
  await withDevice(someoneElse, await account.register(someoneElse.api, ""));
  const theirs = await someoneElse.http.fetch(`${BASE}/api/invites/${inv2.body.id}`, { method: "DELETE" });
  const notMine = (await (await someoneElse.http.fetch(`${BASE}/api/invites`)).json()) as { invites: unknown[] };
  check("别人看不到、也撤销不了我的邀请", theirs.ok && notMine.invites.length === 0);
  const notLoggedIn = await fetch(`${BASE}/api/invites`, { method: "POST", headers: { origin: BASE } });
  check("没登录不能生成邀请", notLoggedIn.status === 401);
  void alice;

  // 6. Chrome: open a #join= link, register, make a new invite.
  const inv4 = await make();
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ locale: "zh-CN", extraHTTPHeaders: INVITE_MODE });
  const p: Page = await ctx.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && !/403/.test(m.text()) && errors.push(m.text()));
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

  await p.goto(`${BASE}/`);
  await ready("auth");
  const blocked = await p.isDisabled("#register");
  await p.goto(`${BASE}/#join=${inv4.body.code}`);
  await p.reload();
  await ready("auth");
  const prefilled = await p.inputValue("#joinCode");
  check("网页：需要邀请时注册按钮不可用；打开邀请链接后邀请码自动填好", blocked && prefilled === inv4.body.code, prefilled);
  await p.click("#register");
  await ready("phrase");
  await confirmPhrase(p);
  await ready("chat");
  check("网页：用邀请链接注册成功", true);

  await p.click("#profileBtn");
  await p.click("#makeRegInvite");
  const link = await p.locator("#regInviteLink").inputValue({ timeout: 10000 }).catch(() => "");
  check("网页：个人资料里能生成注册邀请链接", /\/#join=[A-Za-z0-9_-]{22}$/.test(link), link);
  if (process.env.VEIL_SHOTS) await p.screenshot({ path: `${process.env.VEIL_SHOTS}/register-invite.png` });
  // 7. Who used which code is kept 30 days (src/server/tidy.ts).
  const tidy = (now: number) =>
    fetch(`${BASE}/api/debug/tidy?now=${now}`, { method: "POST" }).then((r) => r.json() as Promise<{ deleted: Record<string, number> }>);
  const t29 = await tidy(Date.now() + 29 * 86400_000);
  const t31 = await tidy(Date.now() + 31 * 86400_000);
  check("用过的邀请码：使用记录 30 天后删掉", t29.deleted.usedInvites === 0 && t31.deleted.usedInvites >= 2, JSON.stringify([t29.deleted, t31.deleted]));
  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 300));
  await browser.close();

  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
