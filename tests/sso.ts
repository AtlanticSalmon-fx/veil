// Single sign-on (src/server/sso.ts, oidc.ts, ssoConfig.ts; docs/sso.md),
// against a fake identity provider in this process (tests/fake-idp.ts).
//   - a new person signs in at the provider and registers without a passkey;
//     the keys are made here, the session has no device until one is added
//   - the same provider account on another browser: signed in, same account
//   - linked accounts: no passkey sign-in, no recovery around the provider
//   - required mode: passkey registration closed; an older account can only
//     link itself, and linking needs the identity key's signature
//   - removing a device: confirmed on another device (signed with its key);
//     with no other device, by going to the provider and back
//   - what must not work: a callback in another browser, a wrong state, a
//     used code, ID tokens with a wrong nonce / audience / issuer / key /
//     algorithm, expired ones, a missing required claim
//   - settings that are refused (a shared issuer without a rule)
//   - admin pages need a registered device; an admin can unlink an account
//   - Chrome: the sign-in page, registering, a second browser, linking
//   - inside the phone app: the provider opens in the phone's browser and the
//     sign-in comes back as a one-time code that only the page that started it can use
// With VEIL_DEBUG=1 a request picks the SSO settings with x-veil-sso.
// Run: npm run dev  (in another shell), then npm run test:sso (Chrome tests need npm run build first)
import { chromium, type BrowserContext, type Page } from "playwright-core";
import * as account from "../src/client/account.ts";
import { VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { identityFromPhrase, newRecoveryPhrase } from "../src/shared/recovery.ts";
import { generateIdentityKey, removeDeviceMessage, sign } from "../src/shared/identity.ts";
import { claimsOk, parseRequire, sharedIssuerProblem } from "../src/server/ssoConfig.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { startIdp } from "./fake-idp.ts";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const rand = () => Math.random().toString(36).slice(2, 10);
const err = (p: Promise<unknown>) => p.then(() => "ok", (e) => `${e.status ?? ""} ${e.message}`);


/** A browser: its own cookies; every request carries the SSO settings (`sso` = the x-veil-sso header, "" = SSO off). */
function browser(sso: string) {
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...(sso ? { "x-veil-sso": sso } : {}) } });
  const api = { baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) };
  const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const r = await f(`${BASE}/api${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  return { http, fetch: f, api, call };
}
type Browser = ReturnType<typeof browser>;

/** To the provider and back, as the browser would go: returns the callback URL the provider sent it to. */
async function toProvider(b: Browser, purpose: "login" | "link" | "stepup") {
  const url = await account.ssoStart(b.api, purpose);
  const r = await fetch(url, { redirect: "manual" });
  return r.headers.get("location") ?? "";
}
/** The whole round trip: provider, callback, and what the page is then told. */
async function signIn(b: Browser, purpose: "login" | "link" | "stepup" = "login") {
  const callback = await toProvider(b, purpose);
  const r = await b.fetch(callback, { redirect: "manual" });
  if (r.status !== 302 || r.headers.get("location") !== `${BASE}/#sso`) throw new Error(`callback answered ${r.status} ${r.headers.get("location")}`);
  return account.ssoFinish(b.api);
}
const device = (b: Browser, name: string, keyPair: CryptoKeyPair | undefined, store = new MemoryStore()) =>
  new VeilDevice({ name, baseUrl: BASE, identityKey: keyPair, fetch: b.fetch, wsHeaders: b.http.wsHeaders, store });

async function main() {
  const idp = await startIdp();
  const REQ = idp.header("required");
  const OPT = idp.header("optional", "", "Acme 账号");
  const sub = (s: string) => `${s}-${rand()}`;

  // ---- settings (no server needed) ---------------------------------------------
  check("共用签发方：Google 没有 hd 规则、Entra 的 common 端点被拒；自己的租户和 Keycloak 可以",
    !!sharedIssuerProblem("https://accounts.google.com", []) &&
      !!sharedIssuerProblem("https://accounts.google.com", parseRequire("groups=staff")) &&
      !sharedIssuerProblem("https://accounts.google.com", parseRequire("hd=example.com")) &&
      !!sharedIssuerProblem("https://login.microsoftonline.com/common/v2.0", parseRequire("tid=x")) &&
      !!sharedIssuerProblem("https://login.microsoftonline.com/organizations/v2.0", []) &&
      !sharedIssuerProblem("https://login.microsoftonline.com/7f3c1a2e-0000-4000-8000-123456789abc/v2.0", []) &&
      !sharedIssuerProblem("https://sso.example.com/realms/team", []));
  check("必须带的声明：字符串相等或列表里有；缺了、值不同、原型上的名字都不算",
    claimsOk(parseRequire("hd=example.com"), { hd: "example.com" }) &&
      claimsOk(parseRequire("groups=staff, hd=example.com"), { hd: "example.com", groups: ["x", "staff"] }) &&
      !claimsOk(parseRequire("hd=example.com"), { hd: "evil.com" }) &&
      !claimsOk(parseRequire("hd=example.com"), {}) &&
      !claimsOk(parseRequire("constructor=x"), {}) &&
      claimsOk([], {}));

  // ---- what a visitor is told ----------------------------------------------------
  const off = await account.registrationInfo(browser("").api);
  const req = await account.registrationInfo(browser(REQ).api);
  const opt = await account.registrationInfo(browser(OPT).api);
  check("登录页被告知：没开 SSO / required / optional 和按钮上的名字", off.sso === null && req.sso?.mode === "required" && req.sso.name === "" && opt.sso?.mode === "optional" && opt.sso.name === "Acme 账号", JSON.stringify([off.sso, req.sso, opt.sso]));
  check("没开 SSO 的站点：发起 SSO 是 404", (await browser("").call("/sso/start", "POST", { purpose: "login" })).status === 404);

  // ---- a new person ------------------------------------------------------------------
  const aliceSub = sub("alice");
  idp.state.next = { sub: aliceSub, claims: { email: "alice@example.com", name: "Alice" }, authTime: undefined };
  const a1 = browser(REQ);
  const first = await signIn(a1);
  const q = idp.state.authorize.at(-1)!;
  check("授权请求：授权码 + PKCE(S256) + state + nonce，只要 openid，回调地址固定",
    q.response_type === "code" && q.scope === "openid" && q.code_challenge_method === "S256" && !!q.code_challenge && q.state.length >= 20 && q.nonce.length >= 16 &&
      q.client_id === idp.clientId && q.redirect_uri === `${BASE}/api/sso/callback` && q.prompt === undefined, JSON.stringify(q));
  check("换令牌：客户端密钥走 Basic（含特殊字符也对）", idp.state.token.at(-1) === "basic", idp.state.token.join());
  check("没见过的单位账号：进入注册，还没有会话", "register" in first && (await account.me(a1.api)) === null, JSON.stringify(first));
  const alice = await account.ssoRegister(a1.api);
  const aMe = await account.me(a1.api);
  check("注册成功：随机 ID，会话没有设备，标记为已关联，没有 passkey",
    /^(?:[0-9a-z]{4}-){4}[0-9a-z]{4}$/.test(alice.name) && aMe?.name === alice.name && aMe.device === null && aMe.sso?.linked === true && aMe.sso.mustLink === false, JSON.stringify(aMe));
  const aDev1 = device(a1, alice.name, alice.keyPair);
  await aDev1.init();
  const room = await aDev1.createRoom();
  check("用浏览器里生成的密钥登记设备、建群：和 passkey 账号一样", !!room && (await account.me(a1.api))?.device === aDev1.id &&
    (await a1.call("/auth/passkeys")).body.passkeys.length === 0);
  check("流程用过即失效：再问一次结果是过期", (await err(account.ssoFinish(a1.api))).startsWith("400"));

  // ---- the same person, another browser --------------------------------------------
  const a2 = browser(REQ);
  const again = await signIn(a2);
  const a2Me = await account.me(a2.api);
  check("同一个单位账号在新浏览器：直接登录到原账号，会话没有设备", "name" in again && again.name === alice.name && a2Me?.device === null && a2Me.identityKey === aMe!.identityKey, JSON.stringify(again));
  const bare2 = await Promise.all([a2.call("/rooms"), a2.call("/invites", "POST"), a2.call("/devices"), a2.call("/admin/users"), a2.call(`/users/${alice.name}/devices`)]);
  check("只有会话、还没登记设备：群、邀请、自己的设备管理、管理接口都进不去；只能查公钥", bare2.slice(0, 4).every((r) => r.status === 403 || r.status === 409) && bare2[4].status === 200, bare2.map((r) => r.status).join());
  const aDev2 = device(a2, alice.name, await account.unlockWithPhrase(alice.phrase, a2Me!.identityKey));
  await aDev2.init();
  check("输入恢复密钥后登记成第二台设备", (await aDev1.myDevices()).devices.filter((d) => !d.revokedAt).length === 2);

  // ---- someone else ------------------------------------------------------------------
  const bobSub = sub("bob");
  idp.state.next = { sub: bobSub, claims: {}, authTime: undefined };
  const b1 = browser(REQ);
  await signIn(b1);
  const bob = await account.ssoRegister(b1.api, `sso-bob-${rand()}`);
  check("另一个单位账号：另一个 Veil 账号，可以自己起用户名", bob.name.startsWith("sso-bob-") && bob.name !== alice.name);
  idp.state.next = { sub: sub("carol"), claims: {}, authTime: undefined };
  const c1 = browser(REQ);
  await signIn(c1);
  const taken = await err(account.ssoRegister(c1.api, bob.name));
  const badName = await err(account.ssoRegister(c1.api, "A b"));
  const forged = await c1.call("/sso/register", "POST", { name: `x-${rand()}`, identityKey: aMe!.identityKey, sig: "AAAA" });
  check("注册：用户名被占 409、格式不对 400、没有身份密钥的签名 400；之后仍可用同一次登录注册", taken.startsWith("409") && badName.startsWith("400") && forged.status === 400 && !!(await account.ssoRegister(c1.api)).name, `${taken} / ${badName} / ${forged.status}`);

  // ---- a linked account signs in through the provider only -----------------------------
  const rec = await err(account.recover(browser(REQ).api, alice.phrase));
  const addPk = await a1.call("/auth/passkey/options", "POST", {});
  check("已关联账号：恢复密钥找回被拒（403），也不能添加 passkey", rec.startsWith("403") && addPk.status === 403 && addPk.body.sso === true, `${rec} / ${addPk.status}`);
  const pkReg = await err(account.register(browser(REQ).api, ""));
  const pkRegOpt = await account.register(browser(OPT).api, "").then((x) => x.name, () => "");
  check("required：passkey 注册关闭（403）；optional：照常", pkReg.startsWith("403") && !!pkRegOpt, pkReg);

  // ---- an account from before SSO --------------------------------------------------------
  const oldB = browser("");
  const old = await account.register(oldB.api, "");
  const oldDev = device(oldB, old.name, old.keyPair);
  await oldDev.init();
  // The deployment turns SSO on (required): the same browser, the same session.
  const o1 = browser(REQ);
  for (const [k, v] of oldB.http.jar) o1.http.jar.set(k, v);
  const gated = await o1.call("/rooms");
  const oMe = await account.me(o1.api);
  check("required：没关联的老账号能登录，但别的接口都是 403（要先关联）", gated.status === 403 && gated.body.ssoLink === true && oMe?.sso?.mustLink === true && oMe.sso.linked === false, JSON.stringify([gated, oMe?.sso]));
  const oldSub = sub("old");
  idp.state.next = { sub: oldSub, claims: {}, authTime: undefined };
  const l = await signIn(o1, "link");
  if (!("link" in l)) throw new Error("no link outcome");
  check("关联：回来后拿到要签名的内容（签发方 + 编号 + 一次性挑战）", l.link.iss === idp.url && l.link.sub === oldSub && l.link.challenge.length >= 20);
  const stranger = await identityFromPhrase(newRecoveryPhrase());
  const wrongKey = await err(account.ssoLink(o1.api, old.name, stranger.keyPair, l.link));
  const noSig = await o1.call("/sso/link", "POST", {});
  check("关联：别的密钥签的、没有签名的都被拒（403），只有会话不够", wrongKey.startsWith("403") && noSig.status === 403, `${wrongKey} / ${noSig.status}`);
  await account.ssoLink(o1.api, old.name, old.keyPair, l.link);
  const oMe2 = await account.me(o1.api);
  check("关联成功：不再受限，passkey 已删除", oMe2?.sso?.linked === true && !oMe2.sso.mustLink && (await o1.call("/rooms")).status === 200 && (await o1.call("/auth/passkeys")).body.passkeys.length === 0);
  const pkLogin = await err(account.login({ ...browser(REQ).api, authenticator: oldB.api.authenticator }));
  const oldRec = await err(account.recover(browser(REQ).api, old.phrase));
  check("关联后：原来的 passkey 登不进来，恢复密钥找回被拒", pkLogin.startsWith("400") && oldRec.startsWith("403"), `${pkLogin} / ${oldRec}`);
  const o2 = browser(REQ);
  const oAgain = await signIn(o2);
  check("关联后：用单位账号在新浏览器登录到这个老账号", "name" in oAgain && oAgain.name === old.name);
  check("已关联的账号不能再关联一次（409）", (await o1.call("/sso/start", "POST", { purpose: "link" })).status === 409);

  // One provider account, one Veil account.
  const dupB = browser("");
  const dup = await account.register(dupB.api, "");
  const d1 = browser(OPT);
  for (const [k, v] of dupB.http.jar) d1.http.jar.set(k, v);
  idp.state.next = { sub: oldSub, claims: {}, authTime: undefined };
  const dl = await signIn(d1, "link");
  const dupLink = "link" in dl ? await err(account.ssoLink(d1.api, dup.name, dup.keyPair, dl.link)) : "no link";
  check("一个单位账号只能关联一个 Veil 账号（409）；optional 模式下没关联的账号不受限", dupLink.startsWith("409") && (await d1.call(`/users/${dup.name}`)).status === 200 && (await account.me(d1.api))?.sso?.mustLink === false, dupLink);
  check("没登录不能发起关联或再次确认（401）", (await browser(REQ).call("/sso/start", "POST", { purpose: "link" })).status === 401 && (await browser(REQ).call("/sso/start", "POST", { purpose: "stepup" })).status === 401);

  // ---- removing a device: confirmed at the provider ------------------------------------------
  const bare = await a1.call(`/devices/${aDev2.id}`, "DELETE", {});
  check("已关联账号移除设备：只有会话不行（401，要回单位账号确认）", bare.status === 401 && bare.body.stepUp === true && bare.body.sso === true, JSON.stringify(bare));
  idp.state.next = { sub: aliceSub, claims: {}, authTime: Math.floor(Date.now() / 1000) - 3600 };
  const stale = await err(signIn(a1, "stepup"));
  check("再次确认：单位账号那边不是刚登录的（auth_time 一小时前）不算", stale.startsWith("403"), stale);
  const fresh = idp.state.authorize.at(-1)!;
  check("再次确认的授权请求要求当场重新登录（prompt=login, max_age=0）", fresh.prompt === "login" && fresh.max_age === "0");
  idp.state.next = { sub: bobSub, claims: {}, authTime: undefined };
  const other = await err(signIn(a1, "stepup"));
  check("再次确认：用别人的单位账号不算", other.startsWith("403"), other);
  idp.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
  const su = await signIn(a1, "stepup");
  await aDev1.revokeDevice(aDev2.id);
  const reuse = await a1.call(`/devices/${aDev1.id}`, "DELETE", {});
  check("再次确认通过后移除设备成功；这次确认只能用一次", "stepUp" in su && (await aDev1.myDevices()).devices.find((d) => d.id === aDev2.id)?.revokedAt != null && reuse.status !== 200);
  check("没关联的账号不能发起再次确认（409）", (await d1.call("/sso/start", "POST", { purpose: "stepup" })).status === 409);

  // ---- removing a device: confirmed on another device -----------------------------------------
  // Alice has one device left (aDev1). Three more: aDev3 asks, aDev4 confirms, aDev5 is removed.
  const more = async () => {
    const b = browser(REQ);
    idp.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
    await signIn(b);
    const d = device(b, alice.name, await account.unlockWithPhrase(alice.phrase, aMe!.identityKey));
    await d.init();
    return { b, d };
  };
  const [x3, x4, x5] = [await more(), await more(), await more()];
  const waitingFor = async (d: VeilDevice) => (await d.pendingRemovals()).map((r) => r.id);
  const gone = async (id: string) => (await aDev1.myDevices()).devices.find((d) => d.id === id)?.revokedAt != null;
  const asked = await x3.d.requestRemoval(x5.d.id);
  check("有别的设备能确认时：发起移除得到一个等待中的请求，别的设备看得到，设备还在", "id" in asked && (await waitingFor(x4.d)).includes((asked as { id: string }).id) && !(await gone(x5.d.id)), JSON.stringify(asked));
  const reqId = (asked as { id: string }).id;
  const listed = (await x4.d.pendingRemovals())[0];
  check("请求里写明哪台设备要移除哪台", listed.target === x5.d.id && listed.by === x3.d.id && !!listed.targetLabel && !!listed.byLabel, JSON.stringify(listed));
  // Going to the provider instead does not count while another device can confirm.
  idp.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
  await signIn(x3.b, "stepup");
  const around = await x3.b.call(`/devices/${x5.d.id}`, "DELETE", {});
  check("有别的设备能确认时：回单位账号重新登录也不能直接移除（401，要在另一台设备上确认）", around.status === 401 && around.body.otherDevice === true && !(await gone(x5.d.id)), JSON.stringify(around));
  const self = await err(x3.d.approveRemoval({ id: reqId, target: x5.d.id }));
  const victim5 = await err(x5.d.approveRemoval({ id: reqId, target: x5.d.id }));
  check("发起的那台和要被移除的那台都不能自己确认（403）", self.startsWith("403") && victim5.startsWith("403") && !(await gone(x5.d.id)), `${self} / ${victim5}`);
  const unsigned = await x4.b.call(`/devices/removals/${reqId}/approve`, "POST", {});
  const wrongSig = await x4.b.call(`/devices/removals/${reqId}/approve`, "POST", { sig: await sign(await generateIdentityKey(), removeDeviceMessage(alice.name, reqId, x5.d.id)) });
  check("只有会话、没有这台设备密钥的签名不能确认（403）；别的设备的签名也不行", unsigned.status === 403 && wrongSig.status === 403 && !(await gone(x5.d.id)), `${unsigned.status} ${wrongSig.status}`);
  await device(d1, dup.name, dup.keyPair).init(); // a passkey account on the same site, with a device
  const outsider = await d1.call(`/devices/removals/${reqId}/approve`, "POST", { sig: "x" });
  check("别的账号看不到也确认不了这个请求（404）", outsider.status === 404 && (await d1.call("/devices/removals")).body.removals?.length === 0, JSON.stringify(outsider));
  await x4.d.approveRemoval({ id: reqId, target: x5.d.id });
  const twice = await err(x4.d.approveRemoval({ id: reqId, target: x5.d.id }));
  check("另一台设备用自己的密钥签名确认：设备被移除，请求不能再用，发起方查到结果", (await gone(x5.d.id)) && twice.startsWith("404") && (await x3.d.removalStatus(reqId)) === "done" && (await waitingFor(x4.d)).length === 0, twice);
  check("被移除的设备的会话已失效", (await x5.b.call("/devices")).status === 401);
  // Declined, and taken back.
  const r2 = (await x3.d.requestRemoval(x4.d.id)) as { id: string };
  await aDev1.denyRemoval(r2.id);
  const afterNo = await err(aDev1.approveRemoval({ id: r2.id, target: x4.d.id }));
  check("另一台设备拒绝：设备还在，请求作废，发起方查到「被拒绝」", !(await gone(x4.d.id)) && afterNo.startsWith("404") && (await x3.d.removalStatus(r2.id)) === "denied", afterNo);
  const r3 = (await x3.d.requestRemoval(x4.d.id)) as { id: string };
  const r4 = (await x3.d.requestRemoval(x4.d.id)) as { id: string };
  check("同一台设备再发起一次：前一个请求作废，只剩新的", (await x3.d.removalStatus(r3.id)) === "denied" && (await waitingFor(aDev1)).join() === r4.id);
  await x3.d.denyRemoval(r4.id);
  check("发起方可以自己取消", (await waitingFor(aDev1)).length === 0 && !(await gone(x4.d.id)));
  check("不能请求移除自己（400）、不存在或别人的设备（404）；passkey 账号不走这条路（409）",
    (await x3.b.call("/devices/removals", "POST", { device: x3.d.id })).status === 400 &&
      (await x3.b.call("/devices/removals", "POST", { device: x5.d.id })).status === 404 &&
      (await x3.b.call("/devices/removals", "POST", { device: oldDev.id })).status === 404 &&
      (await d1.call("/devices/removals", "POST", { device: "x" })).status === 409);

  // ---- no other device to confirm: the provider, as before ---------------------------------------
  // The other devices have not been opened for a long time: they are not waited for.
  for (const d of [aDev1, x4.d]) await x3.b.call(`/debug/device-age?days=31&device=${d.id}`, "POST");
  const alone = await x3.d.requestRemoval(x4.d.id);
  check("别的设备都很久没打开过（31 天）：不等它们，改为回单位账号确认", "provider" in alone, JSON.stringify(alone));
  const bare3 = await x3.b.call(`/devices/${x4.d.id}`, "DELETE", {});
  check("这时只有会话仍然不行（401）", bare3.status === 401 && bare3.body.otherDevice === undefined && !(await gone(x4.d.id)));
  // A provider that does not say when the person signed in (Google): coming back from it is enough.
  idp.state.noAuthTime = true;
  idp.state.next = { sub: bobSub, claims: {}, authTime: undefined };
  const other2 = await err(signIn(x3.b, "stepup"));
  idp.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
  const su2 = await signIn(x3.b, "stepup");
  await x3.d.revokeDevice(x4.d.id);
  idp.state.noAuthTime = false;
  check("单位账号不说登录时间（像 Google）：跳回来就算确认，设备被移除；用别人的单位账号仍然不算", "stepUp" in su2 && other2.startsWith("403") && (await gone(x4.d.id)), other2);
  await x3.b.call(`/debug/device-age?days=29&device=${aDev1.id}`, "POST");
  const x6 = await more();
  const near = await x3.d.requestRemoval(x6.d.id);
  check("29 天前打开过的设备还算能确认", "id" in near, JSON.stringify(near));
  if ("id" in near) await x3.d.denyRemoval(near.id);

  // ---- what must not work --------------------------------------------------------------------
  const victim = browser(REQ);
  const attacker = browser(REQ);
  idp.state.next = { sub: bobSub, claims: {}, authTime: undefined };
  const attackerCallback = await toProvider(attacker, "login");
  // The attacker's callback URL opened in the victim's browser (to sign the victim in as the attacker).
  await victim.fetch(attackerCallback, { redirect: "manual" });
  const v1 = await err(account.ssoFinish(victim.api));
  await toProvider(victim, "login"); // the victim has a sign-in of their own under way
  await victim.fetch(attackerCallback, { redirect: "manual" });
  const v2 = await err(account.ssoFinish(victim.api));
  check("别人的回调地址在我的浏览器里打开：没有会话（没有流程、或 state 对不上）", v1.startsWith("400") && v2.startsWith("400") && (await account.me(victim.api)) === null, `${v1} / ${v2}`);
  const cb = await toProvider(attacker, "login");
  const noCookie = await fetch(cb, { redirect: "manual", headers: { "x-veil-sso": REQ } });
  check("回调总是跳回本站固定页面，不带任何信息", noCookie.status === 302 && noCookie.headers.get("location") === `${BASE}/#sso`);
  await attacker.fetch(cb, { redirect: "manual" });
  const tokens = idp.state.token.length;
  await attacker.fetch(cb, { redirect: "manual" });
  check("同一个回调再来一次：不会再去换令牌", idp.state.token.length === tokens);
  check("正常完成的那次仍然有效", "name" in (await account.ssoFinish(attacker.api)));

  for (const [tamper, what] of [["nonce", "nonce 不对"], ["aud", "发给别的客户端"], ["iss", "别的签发方"], ["expired", "过期"], ["none", "alg=none"], ["wrongkey", "别的密钥签的"], ["hs256", "HS256（拿客户端密钥当密钥）"], ["nosub", "没有 sub"]] as const) {
    idp.state.tamper = tamper;
    idp.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
    const t = browser(REQ);
    const r = await err(signIn(t));
    check(`ID 令牌${what}：登录被拒，没有会话`, r.startsWith("403") && (await account.me(t.api)) === null, r);
  }
  idp.state.tamper = "";
  idp.state.deny = true;
  const denied = await err(signIn(browser(REQ)));
  idp.state.deny = false;
  check("在单位账号那边取消：回来提示没有完成", denied.startsWith("403"), denied);

  // A claim the deployer requires.
  const HD = idp.header("required", "hd=example.com");
  idp.state.next = { sub: sub("outsider"), claims: { hd: "evil.example" }, authTime: undefined };
  const out = await err(signIn(browser(HD)));
  idp.state.next = { sub: sub("no-hd"), claims: {}, authTime: undefined };
  const noHd = await err(signIn(browser(HD)));
  idp.state.next = { sub: sub("insider"), claims: { hd: "example.com" }, authTime: undefined };
  const inside = await signIn(browser(HD));
  check("必须带的声明（hd=example.com）：别的域、没有这个声明被拒；对的可以", out.startsWith("403") && noHd.startsWith("403") && "register" in inside, `${out} / ${noHd}`);

  // Settings the server refuses.
  const google = ["https://accounts.google.com", "id", "secret", "required", "", ""].map(encodeURIComponent).join("|");
  const g = await browser(google).call("/sso/start", "POST", { purpose: "login" });
  const noSecret = await browser([idp.url, idp.clientId, "", "required", "", ""].map(encodeURIComponent).join("|")).call("/sso/start", "POST", { purpose: "login" });
  const gReg = await err(account.register(browser(google).api, ""));
  check("设置有误（Google 没配 hd、缺客户端密钥）：SSO 登录不可用（503），passkey 注册在 required 下仍然关闭", g.status === 503 && noSecret.status === 503 && gReg.startsWith("403"), `${g.status} ${noSecret.status} ${gReg}`);
  const dead = await browser(["http://127.0.0.1:9", "id", "secret", "required", "", ""].map(encodeURIComponent).join("|")).call("/sso/start", "POST", { purpose: "login" });
  check("连不上 IdP：502，提示稍后再试", dead.status === 502, JSON.stringify(dead));

  // A provider that only takes the secret in the form body.
  const idp2 = await startIdp({ authMethods: ["client_secret_post"], clientSecret: "plain" });
  idp2.state.next = { sub: sub("post"), claims: {}, authTime: undefined };
  const viaPost = await signIn(browser(idp2.header("required")));
  check("IdP 只支持 client_secret_post：密钥放在表单里", "register" in viaPost && idp2.state.token.at(-1) === "post", idp2.state.token.join());
  // Another issuer: alice's link does not count there.
  idp2.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
  const elsewhere = await signIn(browser(idp2.header("required")));
  check("换了签发方：同样的编号不是同一个人（不会登录到原账号）", "register" in elsewhere);
  await idp2.close();

  // ---- admin ------------------------------------------------------------------------------
  const ADMIN = { "x-veil-admins": alice.name };
  const noDevice = await a2.call("/admin/users", "GET", undefined, ADMIN); // a2's device was revoked; its session is gone
  const a3 = browser(REQ);
  idp.state.next = { sub: aliceSub, claims: {}, authTime: undefined };
  await signIn(a3);
  const deviceless = await a3.call("/admin/users", "GET", undefined, ADMIN);
  check("管理接口：只有会话、没有登记设备的管理员进不去（403）", noDevice.status === 401 && deviceless.status === 403, `${noDevice.status} ${deviceless.status}`);
  const list = await a1.call(`/admin/users?q=${old.name}`, "GET", undefined, ADMIN);
  check("管理员（在已登记设备上）看到账号是否已关联", list.status === 200 && list.body.users[0]?.sso === true, JSON.stringify(list.body.users?.[0]));
  const badUnlink = await a1.call(`/admin/users/${old.name}`, "PUT", { sso: true }, ADMIN);
  const unlink = await a1.call(`/admin/users/${old.name}`, "PUT", { sso: false }, ADMIN);
  check("管理员解除关联：账号的会话结束；不能替人关联（400）", badUnlink.status === 400 && unlink.status === 200 && (await account.me(o1.api)) === null && (await account.me(o2.api)) === null);
  idp.state.next = { sub: oldSub, claims: {}, authTime: undefined };
  const freed = await signIn(browser(REQ));
  const back = await account.recover(browser(REQ).api, old.phrase).then((x) => x.name, (e) => String(e.message));
  check("解除后：那个单位账号不再对应这个 Veil 账号；本人可以用恢复密钥找回", "register" in freed && back === old.name, back);

  // Suspended by an admin: the provider cannot let them back in.
  await a1.call(`/admin/users/${bob.name}`, "PUT", { suspended: true }, ADMIN);
  idp.state.next = { sub: bobSub, claims: {}, authTime: undefined };
  const sus = await err(signIn(browser(REQ)));
  check("管理员停用的账号：单位账号登录也进不来（403）", sus.startsWith("403") && (await account.me(b1.api)) === null, sus);

  // SSO turned off: links no longer count, the recovery key works again.
  const offRec = await account.recover(browser("").api, alice.phrase).then((x) => x.name, (e) => String(e.message));
  check("部署者关掉 SSO：已关联的账号用恢复密钥找回（并得到 passkey）", offRec === alice.name, offRec);

  // ---- inside the phone app: the provider in the phone's browser, back with a one-time code --
  const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
  const pair = async () => {
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    return { verifier, challenge: b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))) };
  };
  /** The phone's browser goes to the provider and on to the callback: the page it ends on, and the code in its button. */
  const inPhoneBrowser = async (phone: Browser, url: string) => {
    const at = await fetch(url, { redirect: "manual" });
    const r = await phone.fetch(at.headers.get("location") ?? "", { redirect: "manual" });
    const html = await r.text();
    const href = (html.match(/id="back" href="([^"]+)"/)?.[1] ?? "").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
    const link = href.startsWith("veilapp://open?url=") ? decodeURIComponent(href.slice("veilapp://open?url=".length)) : "";
    return { status: r.status, location: r.headers.get("location"), html, link, code: link.startsWith(`${BASE}/#ssoapp=`) ? link.slice(`${BASE}/#ssoapp=`.length) : "", csp: r.headers.get("content-security-policy") ?? "", cookie: r.headers.get("set-cookie") };
  };
  const appSub = sub("app");
  idp.state.next = { sub: appSub, claims: {}, authTime: undefined };
  const app1 = browser(REQ); // the page inside the app
  const phone = browser(REQ); // the phone's browser: other cookies
  const k1 = await pair();
  const badApp = await Promise.all(["", "short", k1.challenge + "=", 5].map((app) => app1.call("/sso/start", "POST", { purpose: "login", app })));
  check("App 发起：挑战值格式不对被拒（400）", badApp.every((r) => r.status === 400), badApp.map((r) => r.status).join());
  const appUrl = await account.ssoStart(app1.api, "login", k1.challenge);
  check("App 发起的登录：App 里的页面拿不到流程 cookie，直接问结果是过期", (await err(account.ssoFinish(app1.api))).startsWith("400"));
  const landed = await inPhoneBrowser(phone, appUrl);
  check("手机浏览器登录完：停在「回到 Veil App」页面（不跳转、不带脚本、不设 cookie），按钮是 veilapp://open 链接，带一次性代码",
    landed.status === 200 && landed.location === null && !landed.cookie && landed.code.length >= 40 && !/<script/i.test(landed.html) && landed.csp.includes("default-src 'none'") && landed.html.includes("回到 Veil App"), `${landed.status} ${landed.link.slice(0, 60)}`);
  check("手机浏览器自己拿不到这次登录", (await err(account.ssoFinish(phone.api))).startsWith("400") && (await account.me(phone.api)) === null);
  const again2 = await phone.fetch(`${BASE}/api/sso/callback?state=${new URL(appUrl).searchParams.get("state")}&code=x`, { redirect: "manual" });
  const again2Html = await again2.text();
  check("回调地址再打开一次：不再给代码", again2.status === 200 && !again2Html.includes("veilapp://") && again2Html.includes("已经用过或者过期"));
  const thief = browser(REQ);
  const k2 = await pair();
  const wrong = await Promise.all([
    thief.call("/sso/claim", "POST", { code: landed.code, verifier: k2.verifier }),
    thief.call("/sso/claim", "POST", { code: landed.code, verifier: k1.challenge }),
    thief.call("/sso/claim", "POST", { code: landed.code }),
    app1.call("/sso/claim", "POST", { code: landed.code + "x", verifier: k1.verifier }),
    app1.call("/sso/claim", "POST", { code: "", verifier: k1.verifier }),
  ]);
  check("只有代码、没有发起页面的秘密：领不走（400），也不会把代码作废", wrong.every((r) => r.status === 400) && (await account.me(thief.api)) === null, wrong.map((r) => r.status).join());
  await account.ssoClaim(app1.api, landed.code, k1.verifier);
  const appFirst = await account.ssoFinish(app1.api);
  check("App 里的页面用代码加秘密领回登录：和浏览器里一样进入注册", "register" in appFirst, JSON.stringify(appFirst));
  check("代码只能用一次", (await err(account.ssoClaim(browser(REQ).api, landed.code, k1.verifier))).startsWith("400"));
  const appAcct = await account.ssoRegister(app1.api);
  const appDev = device(app1, appAcct.name, appAcct.keyPair);
  await appDev.init();
  check("App 里注册成功：账号已关联", (await account.me(app1.api))?.sso?.linked === true);

  // The same account in another copy of the app; the phone's browser still holds a sign-in of its own.
  idp.state.next = { sub: appSub, claims: {}, authTime: undefined };
  await account.ssoStart(phone.api, "login"); // leaves a flow cookie in the phone's browser
  const app2 = browser(REQ);
  const k3 = await pair();
  const landed2 = await inPhoneBrowser(phone, await account.ssoStart(app2.api, "login", k3.challenge));
  await account.ssoClaim(app2.api, landed2.code, k3.verifier);
  const appAgain = await account.ssoFinish(app2.api);
  check("手机浏览器里还留着自己的登录流程也不碍事：App 登录到原账号", "name" in appAgain && appAgain.name === appAcct.name, JSON.stringify(appAgain));

  // Removing a device from inside the app: confirmed in the phone's browser.
  const appDev2 = device(app2, appAcct.name, await account.unlockWithPhrase(appAcct.phrase, (await account.me(app2.api))!.identityKey));
  await appDev2.init();
  idp.state.next = { sub: appSub, claims: {}, authTime: Math.floor(Date.now() / 1000) };
  const k4 = await pair();
  const landed3 = await inPhoneBrowser(phone, await account.ssoStart(app1.api, "stepup", k4.challenge));
  await account.ssoClaim(app1.api, landed3.code, k4.verifier);
  const stepped = await account.ssoFinish(app1.api);
  await appDev.revokeDevice(appDev2.id);
  check("App 里移除设备：在手机浏览器里确认后可以移除", "stepUp" in stepped && (await appDev.myDevices()).devices.filter((d) => !d.revokedAt).length === 1, JSON.stringify(stepped));

  // Someone talked into finishing a sign-in that another person's app started.
  idp.state.next = { sub: appSub, claims: {}, authTime: undefined };
  const appThief = browser(REQ);
  const k5 = await pair();
  const lured = await inPhoneBrowser(browser(REQ), await account.ssoStart(appThief.api, "login", k5.challenge));
  check("别人发起、骗本人完成的登录：代码只到本人手机上，发起的人问不到结果", lured.code.length >= 40 && (await err(account.ssoFinish(appThief.api))).startsWith("400") && (await account.me(appThief.api)) === null);

  // Refused at the provider: the app is still told.
  idp.state.deny = true;
  const k6 = await pair();
  const app3 = browser(REQ);
  const appDenied = await inPhoneBrowser(phone, await account.ssoStart(app3.api, "login", k6.challenge));
  idp.state.deny = false;
  await account.ssoClaim(app3.api, appDenied.code, k6.verifier);
  const deniedSaid = await err(account.ssoFinish(app3.api));
  check("在 IdP 那边取消：照样回到 App，App 里说明没登录成", appDenied.code.length >= 40 && !deniedSaid.startsWith("ok") && (await account.me(app3.api)) === null, deniedSaid);

  // ---- Chrome ---------------------------------------------------------------------------
  // The site is on localhost and the provider on 127.0.0.1: another site, as
  // in real life, so the cookies' SameSite rules are really in play.
  const chrome = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const errors: string[] = [];
  const shot = async (p: Page, name: string) => process.env.VEIL_SHOTS && (await p.screenshot({ path: `${process.env.VEIL_SHOTS}/${name}.png` }));
  const open = async (ctx: BrowserContext) => {
    const p = await ctx.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    // 401/403: the page asks things before it is signed in or linked; that is how it finds out.
    p.on("console", (m) => m.type() === "error" && !/40[013]/.test(m.text()) && errors.push(m.text()));
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    return p;
  };
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v, v, { timeout: 30000 });
  const meOf = (p: Page) => p.evaluate(() => fetch("/api/auth/me").then((r) => r.json())) as Promise<{ user: account.Me | null }>;

  // A new person, on a site that requires SSO.
  const carolSub = sub("carol-web");
  idp.state.next = { sub: carolSub, claims: {}, authTime: undefined };
  const ctx1 = await chrome.newContext({ locale: "zh-CN", extraHTTPHeaders: { "x-veil-sso": REQ } });
  const p1 = await open(ctx1);
  await p1.goto(`${BASE}/`);
  await ready(p1, "auth");
  const btn = (await p1.textContent("#ssoLogin")) ?? "";
  check("网页（required）：登录页是「用单位账号登录」，没有 passkey 注册，老账号入口折叠着", btn.includes("用单位账号登录") && (await p1.locator("#register").count()) === 0 && (await p1.locator("#ssoOlder").count()) === 1 && !(await p1.isVisible("#login")), btn);
  await shot(p1, "sso-auth-required");
  await p1.click("#ssoLogin");
  await ready(p1, "ssoRegister");
  check("网页：去 IdP 再回来，进入创建账号页，地址栏里不留 #sso", new URL(p1.url()).hash === "" && (await p1.isVisible("#ssoRegister")));
  await shot(p1, "sso-register");
  await p1.fill("#ssoDisplayName", "Carol");
  await p1.click("#ssoRegister");
  await ready(p1, "phrase");
  const words = await confirmPhrase(p1);
  await ready(p1, "chat");
  const carol = (await meOf(p1)).user;
  check("网页：注册后保存恢复密钥、进入聊天；账号已关联、这个浏览器已登记成设备", words.length === 24 && carol?.sso?.linked === true && !!carol.device, JSON.stringify(carol));
  await p1.click("#devicesBtn");
  await p1.waitForSelector("#ssoAccount");
  check("网页：设备面板写明用单位账号登录，没有 passkey 列表", ((await p1.textContent("#ssoAccount")) ?? "").includes("单位账号") && (await p1.locator("#passkeys").count()) === 0);
  await shot(p1, "sso-devices");

  // The same person on another browser: signed in at once, then the recovery key.
  const ctx2 = await chrome.newContext({ locale: "zh-CN", extraHTTPHeaders: { "x-veil-sso": REQ } });
  const p2 = await open(ctx2);
  await p2.goto(`${BASE}/`);
  await ready(p2, "auth");
  await p2.click("#ssoLogin");
  await ready(p2, "unlock");
  check("网页：同一个单位账号在第二个浏览器登录后，要输入恢复密钥（或用已有设备确认）", (await meOf(p2)).user?.name === carol?.name);
  await p2.fill("#unlockPhrase", words.join(" "));
  await p2.click("#unlock");
  await ready(p2, "chat");

  // Removing that device: confirmed at the provider, the page leaves and comes back.
  await p1.reload();
  await ready(p1, "chat");
  await p1.click("#devicesBtn");
  await p1.waitForSelector("#devicesPanel .revoke");
  await p1.click("#devicesPanel .revoke");
  const warn = (await p1.textContent("#devicesPanel .warn")) ?? "";
  await p1.click("#devicesPanel .revoke");
  await p1.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已移除这台设备"), null, { timeout: 30000 });
  const left = (await p1.evaluate(() => fetch("/api/devices").then((r) => r.json()))) as { devices: { revokedAt: number | null }[] };
  check("网页：移除设备时回单位账号确认一次，回来后设备已移除", warn.includes("单位账号") && idp.state.authorize.at(-1)?.prompt === "login" && left.devices.filter((d) => !d.revokedAt).length === 1, warn.slice(0, 40));

  // With more devices, another one confirms: no trip to the provider.
  const join = async () => {
    idp.state.next = { sub: carolSub, claims: {}, authTime: undefined };
    const ctx = await chrome.newContext({ locale: "zh-CN", deviceScaleFactor: process.env.VEIL_SHOTS ? 2 : 1, extraHTTPHeaders: { "x-veil-sso": REQ } });
    const p = await open(ctx);
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#ssoLogin");
    await ready(p, "unlock");
    await p.fill("#unlockPhrase", words.join(" "));
    await p.click("#unlock");
    await ready(p, "chat");
    return p;
  };
  const p6 = await join(); // will be removed
  const p7 = await join(); // confirms
  const trips = idp.state.authorize.length;
  await p1.reload();
  await ready(p1, "chat");
  await p1.click("#devicesBtn");
  await p1.waitForSelector("#devicesPanel .revoke");
  await p1.click("#devicesPanel .revoke");
  const warn2 = (await p1.textContent("#devicesPanel .warn")) ?? "";
  await p1.click("#devicesPanel .revoke");
  await p1.waitForSelector("#devicesPanel .removal-waiting");
  await p7.waitForSelector("#devicesPanel .removal-request", { timeout: 30000 });
  const ask = (await p7.textContent("#devicesPanel .removal-request")) ?? "";
  check("网页：有别的设备时，移除改为在另一台设备上确认：这边显示在等，那边自动弹出请求；没去单位账号",
    warn2.includes("另一台设备") && ask.includes("请求移除设备") && idp.state.authorize.length === trips && (await p6.locator("#devicesPanel .removal-request").count()) === 0, ask.slice(0, 50));
  await shot(p1, "removal-waiting");
  await shot(p7, "removal-request");
  await p7.click("#devicesPanel .deny-removal");
  await p1.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("拒绝了移除"), null, { timeout: 30000 });
  const kept = (await p1.evaluate(() => fetch("/api/devices").then((r) => r.json()))) as { devices: { revokedAt: number | null }[] };
  check("网页：另一台设备点「拒绝」：设备还在，发起的那边被告知", kept.devices.filter((d) => !d.revokedAt).length === 3 && (await p1.locator("#devicesPanel .removal-waiting").count()) === 0);
  await p1.click("#devicesPanel .revoke");
  await p1.click("#devicesPanel .revoke");
  await p7.waitForSelector("#devicesPanel .removal-request", { timeout: 30000 });
  await p7.click("#devicesPanel .approve-removal");
  await p1.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已移除「"), null, { timeout: 30000 });
  await ready(p6, "auth").catch(() => {});
  const left2 = (await p1.evaluate(() => fetch("/api/devices").then((r) => r.json()))) as { devices: { revokedAt: number | null }[] };
  check("网页：另一台设备点「同意移除」后设备被移除，发起的那边马上知道，被移除的设备退出", left2.devices.filter((d) => !d.revokedAt).length === 2 && (await p1.locator("#devicesPanel .removal-waiting").count()) === 0 && (await meOf(p6)).user === null);

  // An account from before SSO: signs in with its passkey, must link, links.
  const ctx3 = await chrome.newContext({ locale: "zh-CN" });
  const p3 = await open(ctx3);
  await p3.goto(`${BASE}/`);
  await ready(p3, "auth");
  check("网页（没开 SSO）：登录页没有 SSO 按钮", (await p3.locator("#ssoLogin").count()) === 0);
  await p3.click("#register");
  await ready(p3, "phrase");
  await confirmPhrase(p3);
  await ready(p3, "chat");
  const older = (await meOf(p3)).user;
  await ctx3.setExtraHTTPHeaders({ "x-veil-sso": REQ });
  await p3.reload();
  await ready(p3, "ssoLink");
  check("网页（required）：老账号登录后只看到「关联单位账号」", (await p3.isVisible("#ssoLink")) && (await p3.locator("#ssoLinkPhrase").count()) === 0);
  await shot(p3, "sso-link");
  idp.state.next = { sub: sub("older-web"), claims: {}, authTime: undefined };
  await p3.click("#ssoLink");
  await ready(p3, "chat");
  const linkedNow = (await meOf(p3)).user;
  check("网页：关联后回到聊天，账号已关联", linkedNow?.name === older?.name && linkedNow?.sso?.linked === true, JSON.stringify(linkedNow?.sso));

  // Optional mode: both ways to sign in.
  const ctx4 = await chrome.newContext({ locale: "zh-CN", extraHTTPHeaders: { "x-veil-sso": OPT } });
  const p4 = await open(ctx4);
  await p4.goto(`${BASE}/`);
  await ready(p4, "auth");
  check("网页（optional）：按钮用部署者起的名字，passkey 登录和注册都还在", ((await p4.textContent("#ssoLogin")) ?? "").includes("用Acme 账号登录") && (await p4.isVisible("#login")) && (await p4.isVisible("#register")));
  await shot(p4, "sso-auth-optional");
  // A sign-in that fails shows why, on the sign-in page.
  idp.state.tamper = "nonce";
  await p4.click("#ssoLogin");
  await ready(p4, "auth");
  const shown = (await p4.textContent("#authError").catch(() => "")) ?? "";
  idp.state.tamper = "";
  check("网页：登录没通过验证时回到登录页并说明", shown.includes("没有通过验证") && (await meOf(p4)).user === null, shown);

  // Inside the phone app (the shell marks itself in the user agent): the
  // provider's page is handed to the phone's browser, the app's page stays.
  const appWebSub = sub("app-web");
  idp.state.next = { sub: appWebSub, claims: {}, authTime: undefined };
  const UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 VeilApp/1.0";
  const ctxApp = await chrome.newContext({ locale: "zh-CN", userAgent: UA, viewport: { width: 400, height: 800 }, extraHTTPHeaders: { "x-veil-sso": REQ } });
  const pa = await open(ctxApp);
  // What the shell does with another site's address: it does not load it (here: 204), the phone's browser gets it.
  let handed = "";
  await pa.route(`${idp.url}/**`, (r) => ((handed = r.request().url()), r.fulfill({ status: 204 })));
  await pa.goto(`${BASE}/`);
  await ready(pa, "auth");
  await pa.click("#ssoLogin");
  await pa.waitForSelector("#ssoWaiting");
  check("App 里点登录：IdP 的地址交给手机浏览器，App 停在登录页并提示，按钮可以再点", handed.startsWith(`${idp.url}/`) && new URL(pa.url()).origin === BASE && ((await pa.textContent("#ssoWaiting")) ?? "").includes("已在浏览器里打开") && (await pa.isEnabled("#ssoLogin")), handed.slice(0, 60));
  await shot(pa, "sso-app-waiting");
  const ctxPhone = await chrome.newContext({ locale: "zh-CN", viewport: { width: 400, height: 800 }, extraHTTPHeaders: { "x-veil-sso": REQ } });
  const pp = await open(ctxPhone);
  await pp.goto(handed);
  await pp.waitForSelector("#back");
  const backHref = (await pp.getAttribute("#back", "href")) ?? "";
  await shot(pp, "sso-app-back");
  // The shell opens veilapp://open?url=<link> by loading that link of the saved server (MainActivity.takeLink).
  const appLink = new URL(backHref).searchParams.get("url") ?? "";
  check("手机浏览器：登录后是「回到 Veil App」页面，链接指向本站的 #ssoapp=", backHref.startsWith("veilapp://open?url=") && appLink.startsWith(`${BASE}/#ssoapp=`) && ((await pp.textContent("#back")) ?? "").includes("回到 Veil App"), backHref.slice(0, 60));
  // Another copy of the app (no secret) is given the link first: nothing comes of it.
  const ctxOther = await chrome.newContext({ locale: "zh-CN", userAgent: UA, extraHTTPHeaders: { "x-veil-sso": REQ } });
  const po = await open(ctxOther);
  await po.goto(appLink);
  await ready(po, "auth");
  check("没有发起过登录的 App 拿到这个链接：还在登录页，地址里不留代码", (await meOf(po)).user === null && new URL(po.url()).hash === "");
  await pa.evaluate((l) => (location.href = l), appLink); // the page is still open: only the part after # changes
  await ready(pa, "ssoRegister");
  check("App 收到链接：领回登录，进入创建账号页，地址里不留代码", new URL(pa.url()).hash === "" && (await pa.isVisible("#ssoRegister")));
  await pa.click("#ssoRegister");
  await ready(pa, "phrase");
  await confirmPhrase(pa);
  await ready(pa, "chat");
  const appMe = (await meOf(pa)).user;
  check("App 里注册完进入聊天，账号已关联", appMe?.sso?.linked === true && !!appMe.device, JSON.stringify(appMe?.sso));
  await pa.evaluate((l) => (location.href = l), appLink);
  await ready(pa, "chat");
  check("同一个链接再来一次：没有效果，还在聊天里", (await meOf(pa)).user?.name === appMe?.name && new URL(pa.url()).hash === "");

  // English.
  const ctx5 = await chrome.newContext({ locale: "en-US", extraHTTPHeaders: { "x-veil-sso": REQ } });
  const p5 = await open(ctx5);
  await p5.goto(`${BASE}/`);
  await ready(p5, "auth");
  check("网页（英文）：Sign in with SSO", ((await p5.textContent("#ssoLogin")) ?? "").includes("Sign in with SSO"), (await p5.textContent("#ssoLogin")) ?? "");

  check("页面无报错", errors.length === 0, errors.join(" | ").slice(0, 400));
  await chrome.close();
  await idp.close();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
