// Multi-device test: one person on several browsers, each its own MLS member.
//   - a new browser with the recovery key joins all the person's groups by itself
//   - adding someone adds all their devices
//   - a new browser linked by QR code (not logged in) or approved by an existing
//     device (logged in, no recovery key), with matching safety codes
//   - revoking a device: logged out, removed from every group, cannot come back
//   - what the server refuses
// Run: npm run dev  (in another shell), then npm run test:devices
// (Uses a few logins; if `npm test` just ran, wait a minute for the rate limit.)
import { VeilClient, VeilDevice, HttpError } from "../src/client/veil.ts";
import { DeviceRevokedError } from "../src/client/device.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { certMessage, exportPublic, linkCode, linkCommit, linkNonce, sign } from "../src/shared/identity.ts";
import { fromB64 } from "../src/shared/b64.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { encode, keyPackageEncoder } from "ts-mls";
import http from "node:http";
import https from "node:https";

/** HTTP status of a WebSocket upgrade attempt (fetch cannot send Upgrade). */
function wsStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).request(url, {
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    req.on("response", (r) => (resolve(r.statusCode!), r.resume()));
    req.on("upgrade", (r, sock) => (resolve(r.statusCode!), sock.destroy()));
    req.on("error", reject);
    req.end();
  });
}

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUN = Date.now().toString(36);
const N = (n: string) => `${n}-${RUN}`;
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean, ms = 20000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);
const same = (cs: VeilClient[]) => new Set(cs.map((c) => `${c.epoch}/${c.fingerprint}`)).size === 1;

type Browser = ReturnType<typeof browserLikeFetch>;

async function person(name: string) {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, name);
  return { name, authn, http, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;

const device = (p: Person, http: Browser, o: { identity?: boolean; store?: MemoryStore; label?: string } = {}) =>
  new VeilDevice({
    name: p.name,
    baseUrl: BASE,
    identityKey: o.identity === false ? undefined : p.keyPair,
    fetch: http.fetch,
    wsHeaders: http.wsHeaders,
    store: o.store,
    label: o.label,
  });

/** Another browser of `p`, logged in with their (synced) passkey. */
async function loggedIn(p: Person): Promise<Browser> {
  const http = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http.fetch, authenticator: p.authn });
  return http;
}

/** Open a room on a device, the way the web app does (reconnects, syncs devices). */
async function open(d: VeilDevice, room: string) {
  const c = new VeilClient({ device: d, room, autoReconnect: true });
  await c.init();
  await c.connect();
  return c;
}

async function main() {
  const [alice, bob, carol] = await Promise.all(["alice", "bob", "carol"].map((n) => person(N(n))));
  const a1 = device(alice, alice.http, { label: "Laptop" });
  const b1 = device(bob, bob.http);
  const c1 = device(carol, carol.http);
  await Promise.all([a1.init(), b1.init(), c1.init()]);

  // Alice's group with bob, some history.
  const room = await a1.createRoom();
  const A1 = await open(a1, room);
  await A1.createGroup("多设备测试");
  await A1.add(bob.name);
  const B1 = await open(b1, room);
  await waitFor(() => !!B1.state);
  await A1.sendText("before a2");
  await B1.sendText("bob before a2");
  await waitFor(() => texts(A1).includes(`${bob.name}:bob before a2`));

  // 1. A second browser with the recovery key: joins the group by itself.
  const httpA2 = await loggedIn(alice);
  const a2 = device(alice, httpA2, { label: "Phone" });
  await a2.init();
  const A2 = await open(a2, room);
  const t0 = performance.now();
  const joined = await waitFor(() => !!A2.state && same([A1, A2, B1]));
  check(
    "新设备（输入恢复密钥）自动加入用户已在的群",
    joined && A1.deviceCount(alice.name) === 2 && B1.deviceCount(alice.name) === 2,
    `${(performance.now() - t0).toFixed(0)}ms，群里 alice 有 ${B1.deviceCount(alice.name)} 台设备`,
  );
  check(
    "新设备看不到加入前的消息，并有提示",
    !texts(A2).some((t) => t.includes("before a2")) && notes(A2).some((n) => n.includes("这台设备加入了群聊")),
    notes(A2).join(" / "),
  );
  check("其他成员看到「alice 的一台新设备加入了群聊」", notes(B1).some((n) => n.includes(`{@${alice.name}} 的一台新设备加入了群聊`)), notes(B1).at(-1));
  // The name comes in a message right after the commit that adds the device.
  check("群名也同步给了新设备", await waitFor(() => A2.groupName === "多设备测试", 5000), A2.groupName);

  await A2.sendText("hello from phone");
  await A1.sendText("hello from laptop");
  await B1.sendText("hi both");
  const synced = await waitFor(
    () =>
      texts(A1).includes(`${alice.name}:hello from phone`) &&
      texts(B1).includes(`${alice.name}:hello from phone`) &&
      texts(A2).includes(`${alice.name}:hello from laptop`) &&
      texts(A2).includes(`${bob.name}:hi both`) &&
      texts(A1).includes(`${bob.name}:hi both`),
  );
  check("同一个人的两台设备互相看到对方发的消息（算作自己发的），别人也都收到", synced, texts(A2).join(" | "));

  // 2. Being added to a group adds all of one's devices.
  const room2 = await c1.createRoom();
  const C1 = await open(c1, room2);
  await C1.createGroup("carol 的群");
  const added = await C1.add(alice.name);
  const [A1r2, A2r2] = [await open(a1, room2), await open(a2, room2)];
  const both = await waitFor(() => !!A1r2.state && !!A2r2.state && same([C1, A1r2, A2r2]));
  await C1.sendText("to both of alice's devices");
  const got2 = await waitFor(() => [A1r2, A2r2].every((c) => texts(c).includes(`${carol.name}:to both of alice's devices`)));
  check("邀请一个人时，他的所有设备一起加入", both && got2 && added.devices === 2, `加了 ${added.devices} 台，缺 ${added.missing} 台`);

  // 3. QR link: a browser that is not logged in at all.
  const storeA3 = new MemoryStore();
  const httpA3 = browserLikeFetch(BASE);
  const apiA3 = { baseUrl: BASE, fetch: httpA3.fetch };
  const link = await a1.createLink();
  const keyA3 = await VeilDevice.pendingKey(storeA3);
  const nl3 = new account.NewDeviceLink(keyA3);
  const claim = await account.claimLink(apiA3, link.id, keyA3, "Tablet", nl3.commit);
  nl3.start(link.id, claim.identityKey, claim.secret);
  const again = await account.claimLink({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch }, link.id, keyA3, "x").then(() => 200, (e) => e.status);
  const linkOf = async (d: VeilDevice, id: string) => (await d.pendingLinks()).find((l) => l.id === id)!;
  // Before the new device has revealed its value, there is nothing to compare
  // and approving is refused; the code shows on both sides once it has.
  const noCodeYet = await a1.linkCode(await linkOf(a1, link.id));
  const early = await a1.approveLink(await linkOf(a1, link.id)).then(() => "ok", (e) => String(e.message));
  const before = await nl3.poll(apiA3);
  const waiting = await linkOf(a1, link.id);
  const view = await a1.linkCode(waiting);
  const otherView = await a2.linkCode(waiting);
  check(
    "扫码添加：新设备认领链接，两边显示同一个安全码（覆盖身份公钥和双方随机数）；链接只能认领一次",
    claim.user === alice.name && claim.identityKey === (await exportPublic(alice.keyPair)) && view.state === "code" && view.code === nl3.code &&
      again === 404 && waiting?.label === "Tablet",
    `安全码 ${view.state === "code" ? view.code : view.state} / ${nl3.code}；第二次认领 → ${again}`,
  );
  check(
    "随机数到齐之前没有安全码、不能添加；另一台能批准的设备看到「正在别处确认」",
    noCodeYet.state === "waiting" && early.includes("还没有可以核对的安全码") && otherView.state === "elsewhere",
    `${noCodeYet.state} / ${early} / ${otherView.state}`,
  );
  const wrongSecret = await account.pollLink(apiA3, link.id, "nope").then(() => 200, (e) => e.status);
  await a1.approveLink(waiting);
  const res = await nl3.poll(apiA3);
  const twice = await account.pollLink(apiA3, link.id, claim.secret);
  check(
    "确认前新设备拿不到结果；确认后拿到证书并登录（答复丢了可以再取一次，结果相同）",
    before.status === "claimed" && wrongSecret === 404 && res.status === "approved" && twice.status === "approved" &&
      res.status === "approved" && twice.cert === res.cert &&
      (await account.me(apiA3))?.name === alice.name,
    `确认前 ${before.status}，错误 secret → ${wrongSecret}，第二次 → ${twice.status}`,
  );
  if (res.status !== "approved") throw new Error("link not approved");
  // The certificate is checked against the identity key the code covered.
  await VeilDevice.acceptCert(storeA3, alice.name, nl3.identityKey, res.cert);
  const a3 = device(alice, httpA3, { identity: false, store: storeA3 });
  await a3.init();
  const [A3, A3r2] = [await open(a3, room), await open(a3, room2)];
  const a3joined = await waitFor(() => !!A3.state && !!A3r2.state && same([A1, A2, A3, B1]) && same([C1, A1r2, A2r2, A3r2]));
  await B1.sendText("hello tablet");
  const a3got = await waitFor(() => texts(A3).includes(`${bob.name}:hello tablet`));
  check(
    "扫码添加的设备（没有恢复密钥）自动加入两个群，能收发消息，但不能再批准别的设备",
    a3joined && a3got && !a3.canApprove && a3.id === res.device,
    `群 1 里 alice 有 ${B1.deviceCount(alice.name)} 台设备，群 2 里 ${C1.deviceCount(alice.name)} 台`,
  );
  const pkApiA3 = { baseUrl: BASE, fetch: httpA3.fetch, authenticator: new SoftAuthenticator(BASE) };
  // Only the cookie (no device key): refused. With this device's signature: works.
  const cookieOnly = await account.addPasskey(pkApiA3, async () => "AAAA").then(() => "ok", (e) => String(e.status));
  const pk = await account.addPasskey(pkApiA3, (ch) => VeilDevice.signAddPasskey(storeA3, alice.name, ch)).then(() => "ok", (e) => String(e.status));
  check("扫码添加的设备可以给自己建一个 passkey；只有 cookie、没有设备签名时被拒", pk === "ok" && cookieOnly === "403", `${pk} / ${cookieOnly}`);

  // 4. Logged in with a synced passkey but no recovery key: ask, an existing device approves.
  const httpA4 = await loggedIn(alice);
  const apiA4 = { baseUrl: BASE, fetch: httpA4.fetch };
  const storeA4 = new MemoryStore();
  const keyA4 = await VeilDevice.pendingKey(storeA4);
  // A session without a registered device may not join rooms.
  const unregistered = await wsStatus(`${BASE}/api/rooms/${room}/ws`, httpA4.wsHeaders());
  const nl4 = new account.NewDeviceLink(keyA4);
  const req = await account.requestApproval(apiA4, keyA4, "Work PC", nl4.commit);
  nl4.start(req.id, req.identityKey);
  const deny = await account.requestApproval(apiA4, keyA4, "Work PC", new account.NewDeviceLink(keyA4).commit);
  const seen = await a2.pendingLinks();
  await a2.denyLink(deny.id);
  const cannot = await a3.approveLink((await linkOf(a2, req.id))).then(() => "ok", (e) => String(e.message));
  await a2.linkCode(await linkOf(a2, req.id));
  await nl4.poll(apiA4);
  const v4 = await a2.linkCode(await linkOf(a2, req.id));
  await a2.approveLink(await linkOf(a2, req.id));
  const r4 = await nl4.poll(apiA4);
  const denied = await account.pollLink(apiA4, deny.id);
  check(
    "已登录但没有恢复密钥的新设备请求加入，已有设备确认（拒绝也可以）；没有身份密钥的设备不能批准",
    seen.some((l) => l.id === req.id && l.kind === "request" && l.sigKey === keyA4) && r4.status === "approved" && denied.status === "denied" &&
      cannot.includes("不能批准") && unregistered === 409 && v4.state === "code" && v4.code === nl4.code,
    `请求 → ${r4.status}，另一个 → ${denied.status}；未登记设备连房间 → ${unregistered}`,
  );
  if (r4.status !== "approved") throw new Error("request not approved");
  // The answer never reached the new device and it asks again with the same key:
  // approving it again is not "already registered", it gets the same certificate.
  const nl4b = new account.NewDeviceLink(keyA4);
  const reqB = await account.requestApproval(apiA4, keyA4, "Work PC", nl4b.commit);
  nl4b.start(reqB.id, reqB.identityKey);
  await a2.linkCode(await linkOf(a2, reqB.id));
  await nl4b.poll(apiA4);
  await a2.linkCode(await linkOf(a2, reqB.id));
  const againOk = await a2.approveLink(await linkOf(a2, reqB.id)).then(() => "ok", (e) => String(e.message));
  const r4b = await nl4b.poll(apiA4);
  check(
    "新设备没收到「已批准」又请求一次：再确认不报「已经登记过」，拿到同一张证书",
    againOk === "ok" && r4b.status === "approved" && r4b.cert === r4.cert,
    `再确认 → ${againOk}，结果 ${r4b.status}`,
  );
  await VeilDevice.acceptCert(storeA4, alice.name, nl4.identityKey, r4.cert);
  const a4 = device(alice, httpA4, { identity: false, store: storeA4 });
  await a4.init();
  const A4 = await open(a4, room);
  const a4joined = await waitFor(() => !!A4.state && same([A1, A2, A3, A4, B1]));
  check("确认后的设备自动入群", a4joined, `alice 设备数 ${B1.deviceCount(alice.name)}`);

  const mine = await a1.myDevices();
  const theirs = await b1.json<any>("GET", `/api/users/${alice.name}/devices`);
  check(
    "设备列表：自己能看到名字和时间；别人只看到公钥和证书，看不到设备名",
    mine.devices.length === 4 && mine.current === a1.id && mine.devices.some((d) => d.label === "Tablet") &&
      theirs.devices.length === 4 && !JSON.stringify(theirs).includes("Tablet"),
    mine.devices.map((d) => d.label).join(", "),
  );

  // 4b. Chat history for a new device: sent by one of my other devices,
  // encrypted to the new device; the server only sees ciphertext.
  const httpA5 = await loggedIn(alice);
  const a5 = device(alice, httpA5, { label: "New laptop" });
  await a5.init();
  const fake = await httpA5.fetch(`${BASE}/api/devices/history-request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pub: Buffer.alloc(32, 7).toString("base64"), sig: Buffer.alloc(64, 1).toString("base64") }),
  });
  const forgedSeen = (await a1.historyRequests()).some((r) => r.device === a5.id);
  check("历史记录请求的公钥签名不对时，旧设备不理它", fake.ok && !forgedSeen && a5.isNew);
  await a5.requestHistory();
  const reqs = await a1.historyRequests();
  const req5 = reqs.find((r) => r.device === a5.id);
  const bobSees = (await b1.historyRequests()).length;
  const bobUpload = await bob.http.fetch(`${BASE}/api/devices/history/${a5.id}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(100),
  });
  check("新设备请求历史记录：自己的其他设备看得到；别人看不到，也不能往里发", !!req5 && req5.label === "New laptop" && bobSees === 0 && bobUpload.status === 403, `bob 上传 → ${bobUpload.status}`);
  // A tampered upload (one bit flipped) is dropped by the new device.
  const { sealHistory } = await import("../src/client/history.ts");
  const good = await sealHistory(a1.impl, { to: a5.id, toPub: req5!.pub, from: a1.id, signKey: (a1 as any).deviceKey.signKey }, await a1.exportHistory("x"));
  const badBlob = good.slice();
  badBlob[badBlob.length - 5] ^= 1;
  await alice.http.fetch(`${BASE}/api/devices/history/${a5.id}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: badBlob });
  const fromBad = await a5.receiveHistory();
  check("被篡改的历史记录被新设备丢弃", fromBad.length === 0 && (await a5.wantsHistory()));
  const sent = await a1.sendHistory(req5!);
  {
    // What R2 holds is ciphertext: the plaintext never appears in it.
    const list = await httpA5.fetch(`${BASE}/api/devices/history`).then((r) => r.json() as any);
    const raw = new Uint8Array(await httpA5.fetch(`${BASE}/api/devices/history/${list.items[0].id}`).then((r) => r.arrayBuffer()));
    const leak = Buffer.from(raw).toString("latin1").includes("before a2") || Buffer.from(raw).toString("utf8").includes("多设备测试");
    check("服务器上存的历史记录是密文", !leak && raw.length > 100, `${raw.length} 字节，${sent.rooms} 个群 ${sent.messages} 条`);
  }
  const payloads = await a5.receiveHistory();
  const A5 = await open(a5, room);
  for (const p of payloads) for (const r of p.rooms) if (r.id === room) await A5.importHistory(r.messages, r.name, p.from);
  await waitFor(() => !!A5.state);
  await B1.sendText("after history");
  const a5got = await waitFor(() => texts(A5).includes(`${bob.name}:after history`));
  const old = texts(A5);
  check(
    "新设备导入历史记录：能看到加入之前的消息，之后的消息照常收到，没有重复",
    payloads.length === 1 && old.includes(`${alice.name}:before a2`) && old.includes(`${bob.name}:bob before a2`) && a5got &&
      new Set(A5.messages.map((m) => m.id)).size === A5.messages.length && notes(A5).some((n) => n.includes("来自你的另一台设备")) &&
      !(await a5.wantsHistory()) && (await a1.historyRequests()).every((r) => r.device !== a5.id),
    `导入后 ${A5.messages.length} 条；之前的 ${old.filter((t) => t.includes("before a2")).length} 条`,
  );
  // Reload: the imported history is in the store too.
  const A5b = new VeilClient({ device: a5, room });
  await A5b.init();
  check("导入的历史记录存在本地，刷新后还在", texts(A5b).includes(`${alice.name}:before a2`));

  // 5. Revoke the tablet: logged out, out of both groups, cannot come back.
  let revokedSeen = false;
  a3.onRevoked = () => (revokedSeen = true);
  const apiA1 = { baseUrl: BASE, fetch: alice.http.fetch, authenticator: alice.authn };
  const self = await a1.revokeDevice(a1.id, await account.stepUp(apiA1)).then(() => "ok", (e) => String(e.status));
  const other = await b1
    .revokeDevice(a3.id, await account.stepUp({ baseUrl: BASE, fetch: bob.http.fetch, authenticator: bob.authn }))
    .then(() => "ok", (e) => String(e.status));
  // Without a passkey confirmation, with someone else's, or reusing one: refused.
  const noProof = await a1.revokeDevice(a3.id).then(() => "ok", (e) => String(e.status));
  const bobProof = await account.stepUp({ baseUrl: BASE, fetch: bob.http.fetch, authenticator: bob.authn });
  const wrongUser = await a1.revokeDevice(a3.id, bobProof).then(() => "ok", (e) => String(e.status));
  // alice's flow answered by bob's passkey (a different account's credential)
  const opts = await alice.http
    .fetch(`${BASE}/api/auth/stepup/options`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    .then((r) => r.json() as any);
  const bobAssert = await bob.authn.get({ ...opts.options, allowCredentials: [] }).catch(() => null);
  const foreignKey = bobAssert ? await a1.revokeDevice(a3.id, { flowId: opts.flowId, response: bobAssert }).then(() => "ok", (e) => String(e.status)) : "no-cred";
  const stillThere = (await a1.myDevices()).devices.find((d) => d.id === a3.id)?.revokedAt == null;
  check(
    "移除设备必须当场用 passkey 确认：没有确认、用别人的确认、用别的账号的 passkey 都被拒（401）",
    noProof === "401" && wrongUser === "401" && foreignKey === "401" && stillThere,
    `没确认 → ${noProof}，别人的确认 → ${wrongUser}，别的账号的 passkey → ${foreignKey}`,
  );
  const proof = await account.stepUp(apiA1);
  await a1.revokeDevice(a3.id, proof);
  const reuse = await a1.revokeDevice(a4.id, proof).then(() => "ok", (e) => String(e.status));
  check("passkey 确认只能用一次", reuse === "401", `再用一次 → ${reuse}`);
  const out = await waitFor(() => revokedSeen && !A1.leaves.some((l) => l.device === a3.id) && !A1r2.leaves.some((l) => l.device === a3.id));
  const sessionGone = (await account.me(apiA3)) === null;
  const agree = await waitFor(() => same([A1, A2, A4, B1]) && same([C1, A1r2, A2r2]));
  await A1.sendText("after revoke");
  await waitFor(() => texts(B1).includes(`${alice.name}:after revoke`));
  await new Promise((r) => setTimeout(r, 500));
  check(
    "吊销设备：立刻断线并退出登录，从所有群里移除，之后的消息它收不到",
    out && sessionGone && agree && !texts(A3).includes(`${alice.name}:after revoke`) && notes(B1).some((n) => n.includes(`{@${alice.name}} 的一台设备已移出群聊`)),
    `群 1 alice 剩 ${B1.deviceCount(alice.name)} 台；群 2 剩 ${C1.deviceCount(alice.name)} 台`,
  );
  check("不能吊销正在用的这台设备，也不能吊销别人的设备", self === "400" && other === "404", `自己 → ${self}，别人的 → ${other}`);
  // The removed device's key asks to be approved again: refused up front
  // (the page then makes a new key), not left to fail at "already registered".
  const httpRe = await loggedIn(alice);
  const reAsk = await account
    .requestApproval({ baseUrl: BASE, fetch: httpRe.fetch }, keyA3, "Tablet", new account.NewDeviceLink(keyA3).commit)
    .then(() => 200, (e) => e.status);
  check("被移除设备的密钥不能再请求确认（410，页面会换新密钥）", reAsk === 410, `→ ${reAsk}`);
  const httpA3b = await loggedIn(alice);
  const back = await device(alice, httpA3b, { identity: false, store: storeA3 })
    .init()
    .then(() => "ok", (e) => (e instanceof DeviceRevokedError ? "revoked" : String(e)));
  check("被吊销的设备即使重新登录也不能再用原来的密钥", back === "revoked", back);
  const kpsLeft = await b1.claimKeyPackages(alice.name, [a3.id]).then((r) => r.kps.length, (e) => (e instanceof HttpError ? e.status : -1));
  check("被吊销设备的 KeyPackage 被删掉，没人能再把它加回群", kpsLeft === 404, `领取 → ${kpsLeft}`);

  // 6. What the server refuses.
  // bob is a plain member: he may add alice's new devices, but not remove one she still uses.
  const removeActive = await (B1 as any)
    .commit(async () => ({ proposals: [], removeDevices: [{ user: alice.name, device: a2.id }] }))
    .then(() => "ok", (e: Error) => e.message);
  await Promise.all([A1, B1].map((c) => c.idle()));
  check("普通成员不能移除别人正在用的设备（服务端拒绝）", removeActive.includes("不能移除别人正在使用的设备") && same([A1, A2, A4, B1]), removeActive);
  const kpOfA2 = await a2.newKeyPackage();
  const wrongDevice = await alice.http.fetch(`${BASE}/api/keypackages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyPackages: [Buffer.from(encode(keyPackageEncoder, kpOfA2.publicPackage)).toString("base64")] }),
  });
  check("不能用一台设备的登录上传另一台设备的 KeyPackage（403）", wrongDevice.status === 403, `status=${wrongDevice.status}`);
  const link2 = await a1.createLink();
  const k5 = await VeilDevice.pendingKey(new MemoryStore());
  await account.claimLink({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch }, link2.id, k5, "evil");
  const forged = await sign(carol.keyPair, certMessage(alice.name, fromB64(k5)));
  const bad = await a1.json("POST", `/api/devices/links/${link2.id}/approve`, { cert: forged }).then(() => 200, (e) => e.status);
  check("用别人的身份密钥签的设备证书被拒（403）", bad === 403, `status=${bad}`);

  // Linking with a server in the middle (formal/README.md, findings 1 and 2).
  const outdated = await a1.linkCode(await linkOf(a1, link2.id));
  const link3 = await a1.createLink();
  const k6 = await VeilDevice.pendingKey(new MemoryStore());
  const api6 = { baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch };
  const nl6 = new account.NewDeviceLink(k6);
  const c6 = await account.claimLink(api6, link3.id, k6, "mitm", nl6.commit);
  // The server tells the new device some other identity key: the codes differ.
  nl6.start(link3.id, await exportPublic(carol.keyPair), c6.secret);
  await a1.linkCode(await linkOf(a1, link3.id));
  await nl6.poll(api6);
  const l6 = await linkOf(a1, link3.id);
  const v6 = await a1.linkCode(l6);
  // The server swaps the new device's revealed value: it no longer matches the commitment.
  const v6bad = await a1.linkCode({ ...l6, nonceB: linkNonce() });
  // ... or the key, keeping the commitment: same.
  const v6key = await a1.linkCode({ ...l6, sigKey: k5 });
  // ... or makes its own commitment for its own key, but must fix it before
  // it sees the approving device's value: the code then is a fresh guess.
  const nS = linkNonce();
  const v6own = await a1.linkCode({ ...l6, sigKey: k5, commit: linkCommit(k5, nS), nonceB: nS });
  await nl6.cancel(api6);
  const gone = !(await a1.pendingLinks()).some((l) => l.id === link3.id);
  check(
    "中间人：旧版新设备页面不给码；换掉身份公钥、新设备的随机数或公钥，安全码都对不上；新设备点「不一致」后请求消失",
    outdated.state === "outdated" && v6.state === "code" && v6.code !== nl6.code && v6bad.state === "bad" && v6key.state === "bad" &&
      v6own.state === "code" && v6own.code !== nl6.code && v6own.code === linkCode(await exportPublic(alice.keyPair), k5, (l6.nonceA as string), nS) && gone,
    `${outdated.state} / ${v6.state} / ${v6bad.state} / ${v6key.state} / ${v6own.state} / 消失 ${gone}`,
  );

  const errs = [A1, A2, A4, B1, C1, A1r2, A2r2].flatMap((c) => c.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));

  for (const c of [A1, A2, A3, A4, A5, B1, C1, A1r2, A2r2, A3r2]) c.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
