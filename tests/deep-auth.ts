// Devices, sign-in and API rights: what the December deep review found.
//   - a device removed right after it was added by QR link gets no session
//     from asking for the link's answer again, and a session whose device was
//     removed is no session
//   - a made-up flow id or passkey id of the wrong type is a 400, not a server error
//   - junk posted to a group's anonymous send route (no login) uses up neither
//     the group's send rate nor its owner's daily allowance
//   - an admin unlinking an account from the identity provider closes what
//     it has open
//   - an account the identity provider no longer vouches for cannot go on
//     posting: the group moves to a new epoch as soon as a member is there
// Run: npm run dev  (in another shell), then npm run test:deep-auth
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder } from "ts-mls";
import { VeilClient, VeilDevice, SyncSocket } from "../src/client/veil.ts";
import { fromB64, toB64 } from "../src/shared/b64.ts";
import { startIdp } from "./fake-idp.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function person(headers: Record<string, string> = {}) {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...headers } });
  const api = { baseUrl: BASE, fetch: f, authenticator: authn };
  const acct = await account.register(api, "");
  return { authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person, http = p.http) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store: new MemoryStore() });
const json = async (f: typeof fetch, path: string, method = "GET", body?: unknown) => {
  const r = await f(`${BASE}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

/** A new browser takes `d`'s QR link as far as the approval. Returns what it needs to ask for the answer. */
async function linked(d: VeilDevice) {
  const store = new MemoryStore();
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch };
  const link = await d.createLink();
  const key = await VeilDevice.pendingKey(store);
  const nl = new account.NewDeviceLink(key);
  const claim = await account.claimLink(api, link.id, key, "new", nl.commit);
  nl.start(link.id, claim.identityKey, claim.secret);
  const mine = async () => (await d.pendingLinks()).find((l) => l.id === link.id)!;
  await d.linkCode(await mine()); // the approving device's value
  await nl.poll(api); // the new device's
  const device = await d.approveLink(await mine());
  return { link, secret: claim.secret, api, http, device };
}

async function removedDeviceGetsNoSession() {
  const alice = await person();
  const a1 = deviceFor(alice);
  await a1.init();

  // Approved, then removed before the new browser asked for the answer.
  const early = await linked(a1);
  await a1.revokeDevice(early.device, await account.stepUp(alice.api));
  const first = await account.pollLink(early.api, early.link.id, early.secret).then((r) => r.status, (e) => `error ${e.status}`);
  const afterFirst = await json(early.http.fetch, "/api/rooms");
  check("扫码添加的设备在取结果之前被移除：取结果时不再登录", first !== "approved" && afterFirst.status === 401, `poll → ${first}，/api/rooms → ${afterFirst.status}`);

  // Approved, answer collected, then removed: asking again (allowed until the link runs out) signs nobody in.
  const late = await linked(a1);
  const got = await account.pollLink(late.api, late.link.id, late.secret);
  const signedIn = await json(late.http.fetch, "/api/rooms");
  await a1.revokeDevice(late.device, await account.stepUp(alice.api));
  const ended = await json(late.http.fetch, "/api/rooms");
  const other = browserLikeFetch(BASE);
  const again = await account.pollLink({ baseUrl: BASE, fetch: other.fetch }, late.link.id, late.secret).then((r) => r.status, (e) => `error ${e.status}`);
  const afterAgain = await json(other.fetch, "/api/rooms");
  const sameBrowser = await account.pollLink(late.api, late.link.id, late.secret).then((r) => r.status, (e) => `error ${e.status}`);
  const afterSame = await json(late.http.fetch, "/api/rooms");
  check(
    "扫码添加的设备取过结果后被移除：再取一次不会重新登录",
    got.status === "approved" && signedIn.status === 200 && ended.status === 401 && again !== "approved" && afterAgain.status === 401 && sameBrowser !== "approved" && afterSame.status === 401,
    `移除前 ${signedIn.status}，移除后 ${ended.status}；再取 → ${again} / ${sameBrowser}，/api/rooms → ${afterAgain.status} / ${afterSame.status}`,
  );
  a1.close?.();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(f: () => boolean | Promise<boolean>, ms = 10000) {
  const t0 = Date.now();
  while (!(await f())) {
    if (Date.now() - t0 > ms) return false;
    await sleep(50);
  }
  return true;
}
const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);
const open = async (d: VeilDevice, room: string) => {
  const c = new VeilClient({ device: d, room, deviceSyncDelay: () => 20 });
  await c.init();
  await c.connect();
  return c;
};

async function wrongTypesAreNotServerErrors() {
  const anon = browserLikeFetch(BASE).fetch;
  const out: string[] = [];
  for (const path of ["login", "register", "recover"]) {
    for (const flowId of [{}, ["a", "b"], 1]) out.push(`${(await json(anon, `/api/auth/${path}/verify`, "POST", { flowId, response: {}, identityKey: "x", sig: "x" })).status}`);
  }
  // A real challenge, then a passkey id that is no string.
  for (const id of [{}, ["a"], 7]) {
    const { flowId } = (await json(anon, "/api/auth/login/options", "POST", {})).body;
    out.push(`${(await json(anon, "/api/auth/login/verify", "POST", { flowId, response: { id } })).status}`);
  }
  const alice = await person();
  const a1 = deviceFor(alice);
  await a1.init();
  for (const flowId of [{}, ["a"]]) {
    out.push(`${(await json(alice.http.fetch, "/api/devices/abc", "DELETE", { flowId, response: { id: "x" } })).status}`);
    out.push(`${(await json(alice.http.fetch, "/api/auth/passkey/verify", "POST", { flowId, response: {} })).status}`);
  }
  check("流程号、passkey 编号的类型不对：回 400 一类，不是服务器错误", out.every((s) => Number(s) >= 400 && Number(s) < 500), out.join(" "));
}

async function junkDoesNotStopAGroup() {
  const [alice, bob] = [await person(), await person()];
  const [a1, b1] = [deviceFor(alice), deviceFor(bob)];
  await Promise.all([a1.init(), b1.init()]);
  const room = await a1.createRoom();
  const A = await open(a1, room);
  await A.createGroup("junk");
  await A.add(bob.name);
  const B = await open(b1, room);
  await waitFor(() => !!B.state && B.epoch === A.epoch);
  await A.sendText("before");
  await waitFor(() => texts(B).includes(`${alice.name}:before`));

  // What anyone who knows the room's id can post without logging in: a frame
  // that looks like a chat message of this epoch, with a made-up token.
  const dump = (await json(alice.http.fetch, `/api/rooms/${room}/debug/dump`)).body as { log: { kind: string; data: string }[] };
  const real = decode(mlsMessageDecoder, fromB64(dump.log.filter((l) => l.kind === "app").at(-1)!.data))! as any;
  const junk = (bytes: number) => toB64(encode(mlsMessageEncoder, { ...real, privateMessage: { ...real.privateMessage, ciphertext: crypto.getRandomValues(new Uint8Array(Math.min(bytes, 65536))).slice(0, bytes) } }));
  const big = (() => {
    const ct = new Uint8Array(180_000);
    for (let i = 0; i < ct.length; i += 65536) crypto.getRandomValues(ct.subarray(i, Math.min(i + 65536, ct.length)));
    return toB64(encode(mlsMessageEncoder, { ...real, privateMessage: { ...real.privateMessage, ciphertext: ct } }));
  })();
  const post = (data: string) =>
    fetch(`${BASE}/api/rooms/${room}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: crypto.randomUUID(), epoch: A.epoch, data, token: "AAAA" }) }).then((r) => r.status);

  // 1. The owner's daily allowance (1 MB here): 2 MB of junk.
  await json(alice.http.fetch, `/api/rooms/${room}/debug/limits?day=1`, "POST");
  const big12 = await Promise.all(Array.from({ length: 12 }, () => post(big)));
  await A.sendText("after big junk");
  const gotBig = await waitFor(() => texts(B).includes(`${alice.name}:after big junk`), 4000);
  check("没登录的人往群里塞大块垃圾：被拒，不占群主当天的额度，群照常能发", gotBig && big12.every((s) => s === 403), `垃圾 → ${[...new Set(big12)].join("/")}，之后的消息${gotBig ? "收到" : "没收到"}`);
  await json(alice.http.fetch, `/api/rooms/${room}/debug/limits`, "POST");

  // 2. The room's send rate (600 a minute).
  const small = junk(200);
  const statuses: number[] = [];
  for (let i = 0; i < 13; i++) statuses.push(...(await Promise.all(Array.from({ length: 50 }, () => post(small)))));
  await B.sendText("after 650 junk posts");
  const gotSmall = await waitFor(() => texts(A).includes(`${bob.name}:after 650 junk posts`), 4000);
  check("没登录的人连发 650 条垃圾：不占群的发送频率，成员照常能发", gotSmall && statuses.every((s) => s === 403), `垃圾 → ${[...new Set(statuses)].join("/")}，之后的消息${gotSmall ? "收到" : "没收到"}`);
  A.disconnect();
  B.disconnect();
}

/** A browser whose every request carries the SSO settings (as tests/sso-recheck.ts). */
function ssoBrowser(sso: string) {
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), "x-veil-sso": sso } });
  const api = { baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) };
  const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const r = await f(`${BASE}/api${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  return { http, fetch: f, api, call };
}

async function singleSignOn() {
  const idp = await startIdp({ offline: true, rotate: true, refreshIdToken: true });
  const SSO = idp.header("required", "", "", "6", "30");
  const rand = () => Math.random().toString(36).slice(2, 10);
  async function ssoPerson(tag: string) {
    const sub = `${tag}-${rand()}`;
    idp.state.next = { sub, claims: {}, authTime: undefined };
    const b = ssoBrowser(SSO);
    const url = await account.ssoStart(b.api, "login");
    const callback = (await fetch(url, { redirect: "manual" })).headers.get("location") ?? "";
    await b.fetch(callback, { redirect: "manual" });
    await account.ssoFinish(b.api);
    const acct = await account.ssoRegister(b.api);
    const store = new MemoryStore();
    const dev = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: b.fetch, wsHeaders: b.http.wsHeaders, store });
    await dev.init();
    return { ...acct, sub, b, dev, store };
  }
  const [alice, bob, carol] = [await ssoPerson("alice"), await ssoPerson("bob"), await ssoPerson("carol")];
  const ADMIN = { "x-veil-admins": alice.name };

  // ---- an admin unlinks an account: what it has open closes ----
  const roomC = await alice.dev.createRoom();
  const AC = await open(alice.dev, roomC);
  await AC.createGroup("unlink");
  await AC.add(carol.name);
  const C = await open(carol.dev, roomC);
  const sock = new SyncSocket(carol.dev, { onEvent: () => {} });
  sock.start();
  await waitFor(() => sock.connected && C.connected && !!C.state);
  const unlink = await alice.b.call(`/admin/users/${carol.name}`, "PUT", { sso: false }, ADMIN);
  const closed = await waitFor(() => !sock.connected && !C.connected, 4000);
  check("管理员解除某人的单位账号关联：会话结束，开着的连接也断开", unlink.status === 200 && (await account.me(carol.b.api)) === null && closed, `PUT → ${unlink.status}，同步连接 ${sock.connected ? "还连着" : "已断"}，群连接 ${C.connected ? "还连着" : "已断"}`);
  sock.stop();
  AC.disconnect();
  C.disconnect();

  // ---- locked by the provider: no more posting ----
  const room = await alice.dev.createRoom();
  const A = await open(alice.dev, room);
  await A.createGroup("locked");
  await A.add(bob.name);
  const B = await open(bob.dev, room);
  await waitFor(() => !!B.state && B.epoch === A.epoch);
  await B.sendText("while signed in");
  await waitFor(() => texts(A).includes(`${bob.name}:while signed in`));
  const epochBefore = A.epoch;
  // A second group, where nobody else is connected when bob is locked.
  const quiet = await alice.dev.createRoom();
  const QA = await open(alice.dev, quiet);
  await QA.createGroup("quiet");
  await QA.add(bob.name);
  const QB = await open(bob.dev, quiet);
  await waitFor(() => !!QB.state && QB.epoch === QA.epoch);
  await QB.sendText("quiet: while signed in");
  await waitFor(() => texts(QA).includes(`${bob.name}:quiet: while signed in`));
  QA.disconnect();
  const appCount = async (r: string) => ((await json(alice.b.fetch, `/api/rooms/${r}/debug/dump`)).body as { log: { kind: string }[] }).log.filter((l) => l.kind === "app").length;
  const quietBefore = await appCount(quiet);
  idp.state.removed.add(bob.sub);
  const run = (await ssoBrowser(SSO).call(`/debug/sso-recheck?now=${Date.now() + 7 * 3600_000}`, "POST")).body as { locked: string[] };
  await waitFor(() => !B.connected);
  // The group moved on without bob's device (which has no session to fetch anything with).
  const rotated = await waitFor(() => A.epoch > epochBefore, 8000);
  // A client that ignores being signed out: it still has the group's keys as they were.
  (B as any).ws = { readyState: 1, send() {}, close() {} };
  (B as any).fail = () => {};
  await B.sendText("after being locked").catch(() => {});
  const leaked = await waitFor(() => texts(A).includes(`${bob.name}:after being locked`), 3000);
  await A.sendText("alice still can");
  const dump = (await json(alice.b.fetch, `/api/rooms/${room}/debug/dump`)).body as { log: { kind: string }[] };
  check(
    "被单位账号那边移除（锁定）的人：群换了新一轮密钥，他手里旧的发送凭证不再能往群里发消息",
    run.locked.includes(bob.name) && rotated && !leaked && dump.log.filter((l) => l.kind === "app").length >= 2,
    `锁定 ${run.locked.includes(bob.name)}，群的 epoch ${epochBefore} → ${A.epoch}，锁定后发的消息${leaked ? "别人收到了" : "没有送达"}`,
  );
  // In the group where no other member was connected, nobody has made the
  // new epoch yet: the room takes nothing until someone does.
  await waitFor(() => !QB.connected);
  (QB as any).ws = { readyState: 1, send() {}, close() {} };
  (QB as any).fail = () => {};
  await QB.sendText("quiet: after being locked").catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  const quietAfter = await appCount(quiet);
  const QA2 = await open(alice.dev, quiet);
  const quietRotated = await waitFor(() => QA2.epoch > QB.epoch, 8000);
  await QA2.sendText("quiet: alice still can");
  const quietSent = await waitFor(async () => (await appCount(quiet)) > quietAfter, 5000);
  check(
    "锁定时群里没有别的成员在线：新一轮密钥开始之前，房间不收任何消息（被锁定的设备发不进来）；成员上线后换密钥，照常能发",
    quietAfter === quietBefore && quietRotated && quietSent && !texts(QA2).includes(`${bob.name}:quiet: after being locked`),
    `锁定后房间里的消息数 ${quietBefore} → ${quietAfter}，成员上线后换了密钥 ${quietRotated}，能发 ${quietSent}`,
  );
  QA2.disconnect();
  // Signing in again brings the same device back, and it catches up.
  idp.state.removed.delete(bob.sub);
  idp.state.next = { sub: bob.sub, claims: {}, authTime: undefined };
  const url = await account.ssoStart(bob.b.api, "login");
  await bob.b.fetch((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "", { redirect: "manual" });
  await account.ssoFinish(bob.b.api);
  const bobAgain = new VeilDevice({ name: bob.name, baseUrl: BASE, identityKey: bob.keyPair, fetch: bob.b.fetch, wsHeaders: bob.b.http.wsHeaders, store: bob.store });
  await bobAgain.init();
  const B2 = await open(bobAgain, room);
  const back = await waitFor(() => B2.epoch === A.epoch && texts(B2).includes(`${alice.name}:alice still can`), 8000);
  await B2.sendText("back again");
  const heard = await waitFor(() => texts(A).includes(`${bob.name}:back again`), 5000);
  check("重新在单位账号那边登录后：同一台设备接上，补到锁定期间的消息，又能发", back && heard, `epoch ${B2.epoch}/${A.epoch}`);
  A.disconnect();
  B2.disconnect();
  await idp.close();
}

/** A removed device still has the group's keys as they were: the room takes nothing from it, also before anyone has removed it from the group. */
async function removedDeviceCannotPost() {
  const alice = await person();
  const bob = await person();
  const a1 = deviceFor(alice);
  const b1 = deviceFor(bob);
  await a1.init();
  await b1.init();
  // Another browser of bob's, added by QR link: it never opens the group.
  const b2 = await linked(b1);
  await account.pollLink(b2.api, b2.link.id, b2.secret);
  const room = await a1.createRoom();
  const A = await open(a1, room);
  await A.createGroup("removed device");
  await A.add(bob.name);
  const B = await open(b1, room);
  await waitFor(() => !!B.state && B.epoch === A.epoch);
  await B.sendText("before");
  await waitFor(() => texts(A).includes(`${bob.name}:before`));
  // Nobody else is connected when the device is removed (from another browser of bob's, which never opens this group).
  A.disconnect();
  const count = async () => ((await json(alice.http.fetch, `/api/rooms/${room}/debug/dump`)).body as { log: { kind: string }[] }).log.filter((l) => l.kind === "app").length;
  const before = await count();
  const removed = await json(b2.http.fetch, `/api/devices/${b1.id}`, "DELETE", await account.stepUp({ ...b2.api, authenticator: bob.authn }));
  await waitFor(() => !B.connected);
  (B as any).ws = { readyState: 1, send() {}, close() {} };
  (B as any).fail = () => {};
  await B.sendText("after being removed").catch(() => {});
  await sleep(1500);
  const after = await count();
  const A2 = await open(a1, room);
  const moved = await waitFor(() => A2.epoch > B.epoch, 8000);
  await A2.sendText("alice still can");
  const sent = await waitFor(async () => (await count()) > after, 5000);
  check(
    "被移除的设备（群里还没人来得及把它移出）：房间不收它发的消息；成员上线后把它移出，照常能发",
    removed.status === 200 && after === before && moved && sent && !texts(A2).includes(`${bob.name}:after being removed`),
    `移除 ${removed.status}，房间里的消息数 ${before} → ${after}，成员上线后换了密钥 ${moved}，能发 ${sent}`,
  );
  A2.disconnect();
}

async function main() {
  await removedDeviceGetsNoSession();
  await removedDeviceCannotPost();
  await wrongTypesAreNotServerErrors();
  await junkDoesNotStopAGroup();
  await singleSignOn();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
