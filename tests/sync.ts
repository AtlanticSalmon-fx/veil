// Sync: one socket per device to the user's Sync Durable Object, which says
// when the group list, new-device requests or history requests changed, so
// the web page does not poll for them (src/server/sync.ts).
//   - who may connect (logged in, with a registered device)
//   - "rooms" when I am added to or removed from a group, my role changes,
//     or I get an invitation
//   - "links" when a new device asks to be approved, and when it is answered
//   - "history" when a new device asks for chat history and when it is sent
//   - nothing for other people's changes; nothing echoed to the device that acted
//   - a revoked device's socket is closed (4010) and it cannot reconnect
// Run: npm run dev  (in another shell), then npm run test:sync
import { VeilClient, VeilDevice, SyncSocket, type SyncEvent } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import http from "node:http";
import https from "node:https";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUN = Date.now().toString(36);
const N = (n: string) => `${n}-${RUN}`;
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean, ms = 10000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HTTP status of a WebSocket upgrade attempt. */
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

async function loggedIn(p: Person): Promise<Browser> {
  const http = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http.fetch, authenticator: p.authn });
  return http;
}

/** A device's sync socket, recording what it hears. */
function listen(d: VeilDevice) {
  const heard: SyncEvent[] = [];
  let opens = 0;
  let revoked = false;
  d.onRevoked = () => (revoked = true);
  const sock = new SyncSocket(d, { onEvent: (t) => heard.push(t), onOpen: () => opens++ });
  sock.start();
  return {
    sock,
    heard,
    get opens() {
      return opens;
    },
    get revoked() {
      return revoked;
    },
    /** Forget what was heard so far. */
    clear: () => void heard.splice(0),
    has: (t: SyncEvent) => heard.includes(t),
  };
}

async function main() {
  const [alice, bob] = await Promise.all(["alice", "bob"].map((n) => person(N(n))));
  const a1 = device(alice, alice.http, { label: "Laptop" });
  const b1 = device(bob, bob.http);
  await Promise.all([a1.init(), b1.init()]);

  // 1. Who may connect.
  const url = `${BASE}/api/sync/ws`;
  const anon = await wsStatus(url, { origin: BASE });
  const noDevice = await wsStatus(url, { ...(await loggedIn(alice)).wsHeaders() });
  const otherSite = await wsStatus(url, { ...alice.http.wsHeaders(), origin: "https://evil.example" });
  check("没登录、没登记设备、别的网站都连不上同步连接", anon === 401 && noDevice === 409 && otherSite === 403, `未登录 ${anon}，无设备 ${noDevice}，跨站 ${otherSite}`);

  const A1 = listen(a1);
  const B1 = listen(b1);
  check("登录并登记了设备就能连上", await waitFor(() => A1.sock.connected && B1.sock.connected), `alice ${A1.sock.connected}，bob ${B1.sock.connected}`);

  // 2. Groups: being added, a role change, being removed.
  const room = await b1.createRoom();
  const Bc = new VeilClient({ device: b1, room, autoReconnect: true });
  await Bc.init();
  await Bc.connect();
  await Bc.createGroup("同步测试");
  check("自己建群：自己的设备收到 rooms", await waitFor(() => B1.has("rooms")), B1.heard.join(","));
  A1.clear();
  B1.clear();
  await Bc.add(alice.name);
  check("被拉进群：收到 rooms", await waitFor(() => A1.has("rooms")), A1.heard.join(","));
  check("拉人的一方不因别人进群收到 rooms", !B1.has("rooms"), B1.heard.join(","));
  A1.clear();
  await Bc.setRole(alice.name, "admin");
  check("角色变了：收到 rooms", await waitFor(() => A1.has("rooms")), A1.heard.join(","));
  A1.clear();
  await Bc.remove(alice.name);
  check("被移出群：收到 rooms", await waitFor(() => A1.has("rooms")), A1.heard.join(","));

  // 3. Invitations (alice wants to be asked first).
  const put = await alice.http.fetch(`${BASE}/api/me/add-policy`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ policy: "ask" }) });
  A1.clear();
  const inv = await bob.http.fetch(`${BASE}/api/rooms/${room}/invite`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: alice.name }) });
  const invBody = (await inv.json()) as { pending?: boolean };
  check("收到入群邀请：收到 rooms", put.ok && !!invBody.pending && (await waitFor(() => A1.has("rooms"))), `${inv.status} ${JSON.stringify(invBody)} / ${A1.heard.join(",")}`);

  // 4. A new device asks to be approved (QR link, not logged in there).
  A1.clear();
  const link = await a1.createLink();
  await sleep(500);
  check("自己生成链接：这台设备不收到自己的事件", !A1.has("links"), A1.heard.join(","));
  const storeA3 = new MemoryStore();
  const httpA3 = browserLikeFetch(BASE);
  const apiA3 = { baseUrl: BASE, fetch: httpA3.fetch };
  const keyA3 = await VeilDevice.pendingKey(storeA3);
  const t0 = Date.now();
  const nl3 = new account.NewDeviceLink(keyA3);
  const claim = await account.claimLink(apiA3, link.id, keyA3, "Tablet", nl3.commit);
  nl3.start(link.id, claim.identityKey, claim.secret);
  const heardClaim = await waitFor(() => A1.has("links"));
  check("新设备扫码：已有设备马上收到 links（不用等轮询）", heardClaim, `${Date.now() - t0}ms`);

  // A second device of alice's hears about the approval done on the first.
  const httpA2 = await loggedIn(alice);
  const a2 = device(alice, httpA2, { label: "Phone" });
  await a2.init();
  const A2 = listen(a2);
  await waitFor(() => A2.sock.connected);
  // The safety code: the approving device sends its random value, the new
  // one reveals its own, and the approving device hears about it at once.
  await a1.linkCode((await a1.pendingLinks()).find((l) => l.id === link.id)!);
  A1.clear();
  await nl3.poll(apiA3);
  check("新设备揭示随机数：已有设备马上收到 links，可以显示安全码", await waitFor(() => A1.has("links")), A1.heard.join(","));
  await sleep(300);
  A1.clear();
  A2.clear();
  const waiting = (await a1.pendingLinks()).find((l) => l.id === link.id);
  await a1.approveLink(waiting!);
  check("在一台设备上确认：另一台收到 links，确认的那台不收到", (await waitFor(() => A2.has("links"))) && !A1.has("links"), `a2 ${A2.heard.join(",")}，a1 ${A1.heard.join(",")}`);
  const res = await nl3.poll(apiA3);
  if (res.status !== "approved") throw new Error("link not approved");
  await VeilDevice.acceptCert(storeA3, alice.name, nl3.identityKey, res.cert);
  const a3 = device(alice, httpA3, { identity: false, store: storeA3, label: "Tablet" });
  await a3.init();
  const A3 = listen(a3);
  await waitFor(() => A3.sock.connected);

  // 5. Chat history for the new device.
  A1.clear();
  A2.clear();
  A3.clear();
  await a3.requestHistory();
  check("新设备请求聊天记录：其他设备收到 history", (await waitFor(() => A1.has("history") && A2.has("history"))) && !A3.has("history"), `a1 ${A1.heard.join(",")}，a3 ${A3.heard.join(",")}`);
  const reqs = await a1.historyRequests();
  const req = reqs.find((r) => r.device === a3.id);
  if (!req) throw new Error("no history request");
  await a1.sendHistory(req);
  check("聊天记录发出后：新设备收到 history", await waitFor(() => A3.has("history")), A3.heard.join(","));

  // 6. Other people's changes are not mine.
  check("别人的设备和记录变化，bob 一条也没收到", !B1.heard.some((t) => t === "links" || t === "history"), B1.heard.join(","));

  // 7. Reconnecting.
  const opens = A1.opens;
  A1.sock.stop();
  check("停掉后不再重连", (await sleep(1500), !A1.sock.connected && A1.opens === opens));
  A1.sock.start();
  check("重新开始：连上，并调用 onOpen（让网页刷新一次）", await waitFor(() => A1.sock.connected && A1.opens === opens + 1), `${A1.opens}`);

  // 8. A revoked device loses its sync socket and cannot come back. Its
  // group sockets close too (4010), also when the group's object was asleep
  // and the revocation is what wakes it (the close alone could stay unsent).
  const roomA3 = await a3.createRoom();
  const Ca3 = new VeilClient({ device: a3, room: roomA3, autoReconnect: true });
  await Ca3.init();
  await Ca3.connect();
  await Ca3.createGroup("吊销测试");
  const proof = await account.stepUp({ baseUrl: BASE, fetch: alice.http.fetch, authenticator: alice.authn });
  await a1.revokeDevice(a3.id, proof);
  check("吊销设备：它的同步连接被关闭（4010）并告诉网页", await waitFor(() => A3.revoked && !A3.sock.connected), `revoked ${A3.revoked}, connected ${A3.sock.connected}, opened ${A3.opens} times`);
  check("吊销设备：它的群连接也被关闭，并且不再重连", await waitFor(() => !Ca3.connected && !Ca3.open, 5000), `connected ${Ca3.connected}, open ${Ca3.open}`);
  const back = await wsStatus(url, { ...httpA3.wsHeaders() });
  check("被吊销的设备连不回来", back === 401, `${back}`);

  for (const s of [A1, A2, A3, B1]) s.sock.stop();
  Bc.disconnect();
  Ca3.disconnect();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
