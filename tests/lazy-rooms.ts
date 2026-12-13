// Only the rooms in use are connected (src/client/lazy.ts, design: "Veil
// 只连活跃群的连接方式"). A device keeps one Sync socket; a room it is not
// connected to ("cold") tells it through that socket when there is news,
// and it connects for a moment to catch up.
//   - added to a room: there without polling
//   - many rooms: starting connects only those with news, and not for long
//   - a message in a cold room arrives within 3 seconds
//   - a cold room that fell epochs behind: sending there just works
//   - nobody connected: a member's new device is still added, a revoked one removed
//   - push: a device in front of someone gets none for a cold room; away, it does
//   - a room that keeps waking stays connected; rooms opened recently too
// Run: npm run dev  (in another shell), then npm run test:lazy-rooms
import { VeilClient, VeilDevice, SyncSocket, LazyRooms } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUN = Date.now().toString(36);
const N = (n: string) => `${n}-${RUN}`;
const ROOMS = 12;
/** Timings far shorter than the real ones, so the test does not take minutes. */
const FAST = { idleMs: 1500, briefMs: 500, hotMs: 9000, sweepMs: 200 };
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

// ---- fake push service ---------------------------------------------------------
const pushed: string[] = [];
const server = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    pushed.push(req.url ?? "");
    res.writeHead(201).end();
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const PUSH = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
async function pushKeys() {
  const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  return { p256dh: Buffer.from(pub).toString("base64url"), auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url") };
}

// ---- people and devices ----------------------------------------------------------
type Browser = ReturnType<typeof browserLikeFetch>;

async function person(name: string) {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, name);
  return { name, authn, http, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;

const device = (p: Person, http: Browser, label?: string) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store: new MemoryStore(), label });

async function loggedIn(p: Person): Promise<Browser> {
  const http = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http.fetch, authenticator: p.authn });
  return http;
}

/** What the web page does (web/session): a client per room, connected only while in use. */
function lazyDevice(d: VeilDevice) {
  const clients = new Map<string, VeilClient>();
  const heard: { t: string; room: string }[] = [];
  const lazy = new LazyRooms({ heads: () => d.roomHeads(), get: (id) => clients.get(id), all: () => clients.values(), ...FAST });
  let refreshing: Promise<void> = Promise.resolve();
  const refresh = () =>
    (refreshing = refreshing.then(async () => {
      for (const info of await d.listRooms()) {
        if (clients.has(info.id)) continue;
        const c = new VeilClient({ device: d, room: info.id, autoReconnect: true });
        await c.init();
        clients.set(info.id, c);
        lazy.add(c);
        if (!c.state) lazy.wake(info.id);
      }
    }));
  const sock = new SyncSocket(
    d,
    {
      onEvent: (t) => t === "rooms" && refresh(),
      onOpen: () => refresh().then(() => lazy.check()),
      onRoom: (room, seq) => (heard.push({ t: "room", room }), lazy.roomEvent(room, seq)),
      onWork: (room, user) => (heard.push({ t: "work", room }), lazy.workEvent(room, user)),
    },
    true,
  );
  return {
    d,
    clients,
    lazy,
    sock,
    heard,
    refresh,
    start() {
      lazy.start();
      sock.start();
    },
    /** The page's "away": told to the Sync socket, and to rooms as they connect. */
    setAway(away: boolean) {
      sock.setAway(away);
      for (const c of clients.values()) c.setAway(away);
    },
    c: (room: string) => clients.get(room)!,
    get open() {
      return lazy.connected;
    },
    /** Make a room (as the page does: its client is one of this device's). */
    async create(name: string) {
      const id = await d.createRoom();
      await refresh();
      const c = clients.get(id)!;
      await c.connect();
      await c.createGroup(name);
      return c;
    },
  };
}

const texts = (c: Pick<VeilClient, "messages">) => c.messages.filter((m) => m.kind === "text").map((m) => m.text);
const call = (http: Browser, method: string, path: string, body?: unknown) =>
  http.fetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as any }));

async function main() {
  const [alice, bob, carol] = await Promise.all(["alice", "bob", "carol"].map((n) => person(N(n))));
  const [a1, b1, c1] = [device(alice, alice.http, "Laptop"), device(bob, bob.http, "Laptop"), device(carol, carol.http)];
  await Promise.all([a1.init(), b1.init(), c1.init()]);

  // 1. Bob's device is running. Alice makes the rooms and adds bob: each
  //    appears on his device at once (no polling), and he joins it.
  const LA = lazyDevice(a1);
  let LB = lazyDevice(b1);
  LA.start();
  LB.start();
  await waitFor(() => LB.sock.connected && LA.sock.connected);
  const rooms: string[] = [];
  let slowest = 0;
  for (let i = 0; i < ROOMS; i++) {
    const c = await LA.create(`群 ${i}`);
    const id = c.room;
    const t = Date.now();
    await c.add(bob.name);
    if (!(await waitFor(() => !!LB.clients.get(id)?.state, 8000))) break;
    slowest = Math.max(slowest, Date.now() - t);
    rooms.push(id);
  }
  check(`被加进 ${ROOMS} 个群：不用轮询就出现并能读`, rooms.length === ROOMS && slowest < 5000, `${rooms.length} 个，最慢 ${slowest}ms`);
  const settled = await waitFor(() => LB.open.length === 0 && LA.open.length === 0, 20000);
  check("之后都断开：没有打开的群时，一条群连接也不留", settled, `bob ${LB.open.length}，alice ${LA.open.length}`);
  check("同步连接一直在", LB.sock.connected && LA.sock.connected);

  //    Bob closes the page; two rooms get messages; he opens it again. Only
  //    those two are connected, and only until they have caught up.
  LB.lazy.stop();
  LB.sock.stop();
  for (const c of LB.clients.values()) (await c.flush(), c.disconnect());
  await LA.c(rooms[1]).sendText("关着页面时 1");
  await LA.c(rooms[2]).sendText("关着页面时 2");
  await sleep(1200);
  LB = lazyDevice(b1);
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, LB.open.length)), 20);
  const t0 = Date.now();
  LB.start();
  const caught = await waitFor(() => texts(LB.c(rooms[1]) ?? { messages: [] }).includes("关着页面时 1") && texts(LB.c(rooms[2]) ?? { messages: [] }).includes("关着页面时 2"), 8000);
  check(`重新打开（${ROOMS} 个群）：只连有新内容的群来补齐`, caught && LB.lazy.warmed === 2 && most <= 2, `${Date.now() - t0}ms，叫醒 ${LB.lazy.warmed} 个，同时最多 ${most} 条连接`);
  check("补齐后断开", await waitFor(() => LB.open.length === 0, 8000), String(LB.open.length));
  clearInterval(watch);
  await waitFor(() => LA.open.length === 0, 8000);

  const heads = await b1.roomHeads();
  const carolHeads = await c1.roomHeads();
  check(
    "群进度接口：只列自己的群，序号和本机一致",
    rooms.every((r) => heads[r]?.seq === LB.c(r).since) && Object.keys(carolHeads).length === 0,
    JSON.stringify(rooms.map((r) => [heads[r]?.seq, LB.c(r).since])),
  );
  const anon = await fetch(`${BASE}/api/rooms/heads`);
  check("群进度接口：没登录不能问", anon.status === 401, String(anon.status));

  // 2. A message in a cold room.
  const R = rooms[3];
  const warmedBefore = LB.lazy.warmed;
  const t1 = Date.now();
  await LA.c(R).sendText("冷群里的消息");
  const got = await waitFor(() => texts(LB.c(R)).includes("冷群里的消息"), 3000);
  check("冷群里有人发消息：3 秒内收到", got, `${Date.now() - t1}ms`);
  check("是同步连接叫醒的，只连了这一个群", LB.heard.some((e) => e.t === "room" && e.room === R) && LB.lazy.warmed === warmedBefore + 1 && LB.open.every((r) => r === R), `${LB.lazy.warmed - warmedBefore}，${LB.open.length}`);
  check("发的人自己那边：发之前自动连上（没被退回）", LA.c(R).stats.appRejects === 0);
  check("空闲后又断开", await waitFor(() => LB.open.length === 0 && LA.open.length === 0, 8000), `bob ${LB.open.length}，alice ${LA.open.length}`);

  // 3. Bob's device misses everything for a while (its Sync socket is down):
  //    the room moves several epochs on. Sending there still just works.
  const S = rooms[5];
  LB.sock.stop();
  const A5 = LA.c(S);
  await A5.add(carol.name);
  await A5.rename("改过名的群");
  await A5.rotate();
  await A5.rotate();
  await A5.sendText("bob 不在时发的");
  await A5.idle();
  const B5 = LB.c(S);
  check("同步连接断着：冷群没动", !B5.open && B5.epoch < A5.epoch - 1, `bob ${B5.epoch}，alice ${A5.epoch}`);
  await B5.sendText("落后几个 epoch 后发的");
  const seen5 = await waitFor(() => texts(A5).includes("落后几个 epoch 后发的"));
  check("落后的冷群里直接发消息：先补齐再发，对方收到", seen5 && B5.epoch === A5.epoch && B5.stats.appRejects === 0 && B5.errors.length === 0, `rejects ${B5.stats.appRejects}，errors ${B5.errors.join(";")}`);
  check("补齐时收到了错过的内容", texts(B5).includes("bob 不在时发的") && B5.groupName === "改过名的群" && B5.members.includes(carol.name));
  await waitFor(() => !B5.open, 8000);
  const m5 = A5.messages.find((m) => m.text === "落后几个 epoch 后发的")!;
  await B5.react(m5.id, "👍");
  await B5.pin(m5.id);
  await B5.addTask("冷群里建的待办");
  const all5 = await waitFor(() => !!A5.messages.find((m) => m.id === m5.id)?.reactions?.["👍"]?.includes(bob.name) && A5.pins.some((p) => p.id === m5.id) && A5.taskList.some((t) => t.text === "冷群里建的待办"), 45000);
  // (Nobody is notified about these, so the room tells cold devices at most every 30 seconds.)
  check("冷群里表情回应、置顶、建待办：都成功，对方 30 秒内收到", all5 && B5.stats.appRejects === 0, `rejects ${B5.stats.appRejects} ${JSON.stringify([A5.messages.find((m) => m.id === m5.id)?.reactions, A5.pins.length, A5.taskList.length, B5.open, B5.connected, A5.open, B5.errors.map(String), A5.errors.map(String)])}`);
  LB.sock.start();
  await waitFor(() => LB.sock.connected);
  await waitFor(() => LB.open.length === 0 && LA.open.length === 0, 10000);

  // 4. Nobody is connected to any room. Bob gets a second device: one of
  //    the devices that hear about it adds it to the groups.
  const httpB2 = await loggedIn(bob);
  const b2 = device(bob, httpB2, "Phone");
  LB.heard.length = LA.heard.length = 0;
  await b2.init();
  const LB2 = lazyDevice(b2);
  LB2.start();
  const added = await waitFor(() => rooms.every((r) => !!LB2.clients.get(r)?.state), 40000);
  check("全员都没连着时加新设备：新设备被加进所有群", added, `${rooms.filter((r) => LB2.clients.get(r)?.state).length}/${ROOMS}`);
  check("是「待处理」事件叫醒的：本人的旧设备和群主都收到", LB.heard.some((e) => e.t === "work") && LA.heard.some((e) => e.t === "work"), `bob ${JSON.stringify(LB.heard.map((e) => e.t))}，alice ${JSON.stringify(LA.heard.map((e) => e.t))}`);
  await LA.c(R).sendText("新设备能读吗");
  check("新设备能读之后的消息", await waitFor(() => texts(LB2.c(R)).includes("新设备能读吗"), 5000));
  await waitFor(() => LB.open.length === 0 && LA.open.length === 0 && LB2.open.length === 0, 15000);

  check("群主这边也都断开了", LA.open.length === 0, String(LA.open.length));

  //    Revoked while bob's other device is off: the owner's device removes it.
  LB.sock.stop();
  const proof = await account.stepUp({ baseUrl: BASE, fetch: bob.http.fetch, authenticator: bob.authn });
  await b1.revokeDevice(b2.id, proof);
  const removed = await waitFor(() => rooms.every((r) => !LA.c(r).leaves.some((l) => l.device === b2.id)), 40000);
  check("全员都没连着时吊销设备：群主的设备把它移出所有群", removed, `${rooms.filter((r) => !LA.c(r).leaves.some((l) => l.device === b2.id)).length}/${ROOMS} ${JSON.stringify(rooms.map((r, i) => [i, LA.c(r).open, LA.c(r).busy, LA.c(r).epoch]).filter((_, i) => LA.c(rooms[i]).leaves.some((l) => l.device === b2.id)))} ${JSON.stringify(LA.heard.map((e) => e.t + rooms.indexOf(e.room)))}`);
  LB2.lazy.stop();
  LB2.sock.stop();
  LB.sock.start();
  await waitFor(() => LB.sock.connected);
  check("旧设备回来后补齐，也看到它被移出了", await waitFor(() => rooms.every((r) => !LB.c(r).leaves.some((l) => l.device === b2.id)), 30000));
  await waitFor(() => LB.open.length === 0 && LA.open.length === 0, 15000);

  // 6. Push. Bob's page is in front: no push for a cold room. In the
  //    background: one. Carol's device is an old client (connects to every
  //    room itself, and is not connected now): pushed as before.
  const P = rooms[8];
  await LA.c(P).add(carol.name);
  const subB = await call(bob.http, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/bob`, keys: await pushKeys() });
  const subC = await call(carol.http, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/carol`, keys: await pushKeys() });
  if (subB.status !== 200 || subC.status !== 200) throw new Error(`subscribe: ${subB.status} ${subC.status}`);
  const oldSync = new SyncSocket(c1, { onEvent: () => {} });
  oldSync.start();
  await waitFor(() => oldSync.connected);
  await waitFor(() => LB.open.length === 0, 10000);
  pushed.length = 0;
  await LA.c(P).sendText("在前台");
  await waitFor(() => texts(LB.c(P)).includes("在前台"), 4000);
  await sleep(1500);
  check("页面在前台、群是冷的：不推送（消息照样收到）", !pushed.includes("/bob") && texts(LB.c(P)).includes("在前台"), pushed.join(","));
  check("老客户端（自己连每个群、现在没连）：照旧推送", pushed.includes("/carol"), pushed.join(","));
  await waitFor(() => LB.open.length === 0, 10000);
  LB.setAway(true);
  await sleep(300);
  pushed.length = 0;
  await LA.c(P).sendText("在后台");
  check("页面在后台：推送", await waitFor(() => pushed.includes("/bob"), 4000), pushed.join(","));
  LB.setAway(false);
  await waitFor(() => LB.open.length === 0, 10000);
  await sleep(300);
  pushed.length = 0;
  await LA.c(P).sendText("回到前台");
  await waitFor(() => texts(LB.c(P)).includes("回到前台"), 4000);
  await sleep(1500);
  check("回到前台：又不推送", !pushed.includes("/bob"), pushed.join(","));
  oldSync.stop();

  // 7. A room that keeps waking becomes hot and stays connected.
  const H = rooms[7];
  await waitFor(() => LB.open.length === 0, 10000);
  // The three wakes have to fall within hotMs (9 s here). Between them the
  // test used to wait for the room to go idle; but each connect also starts
  // a device sync after a random 2.5-6 s (defaultSyncDelay, for a member),
  // and the room counts as busy until it has run, so two rounds took 7-14 s
  // and the first wake was sometimes too old by the third. Here the device
  // sync runs at once and the sweep runs as if idleMs had passed: what is
  // tested is the counting, not the timers.
  LB.c(H).syncDelay = () => 0;
  // Alice keeps the room open, so that her sends do not wait for her side to connect.
  LA.lazy.setActive(H);
  await waitFor(() => LA.c(H).connected);
  const trace: string[] = [];
  const t7 = Date.now();
  for (let i = 0; i < 3; i++) {
    const h0 = LB.heard.length, w0 = LB.lazy.warmed;
    trace.push(`${i}@${Date.now() - t7}ms:${LB.c(H).open ? "open" : "closed"}`);
    await LA.c(H).sendText(`吵 ${i}`);
    trace.push(`sent@${Date.now() - t7}`);
    await waitFor(() => texts(LB.c(H)).includes(`吵 ${i}`), 4000);
    trace.push(`got@${Date.now() - t7} heard ${LB.heard.slice(h0).filter((e) => e.room === H).map((e) => e.t).join("+") || "-"} warmed +${LB.lazy.warmed - w0}`);
    if (i < 2) {
      await waitFor(() => (LB.lazy.sweep(Date.now() + FAST.idleMs + 1), !LB.c(H).open), 8000);
    }
  }
  LA.lazy.setActive("");
  await sleep(FAST.idleMs + 1500);
  check("10 分钟内被叫醒 3 次的群：升为热群，不再断开", LB.c(H).open && LB.c(H).connected, trace.join(" "));

  // 8. The room on screen stays connected; the one before it stays hot.
  LB.lazy.setActive(rooms[0]);
  await waitFor(() => LB.c(rooms[0]).connected);
  LB.lazy.setActive(rooms[1]);
  await waitFor(() => LB.c(rooms[1]).connected);
  await sleep(FAST.idleMs + 1500);
  check("当前打开的群和刚离开的群保持连接", LB.c(rooms[1]).connected && LB.c(rooms[0]).connected);
  for (const r of [rooms[2], rooms[4], rooms[6], rooms[9]]) {
    LB.lazy.setActive(r);
    await waitFor(() => LB.c(r).connected);
  }
  await sleep(FAST.idleMs + 1500);
  check("热群最多 4 个：连接数不超过 当前 1 + 热 4", LB.open.length <= 5 && LB.c(rooms[9]).connected, String(LB.open.length));
  LB.lazy.setActive("");
  check("热群过了时间也断开", await waitFor(() => LB.open.length === 0, FAST.hotMs + 8000), String(LB.open.length));

  const errs = [...LA.clients.values(), ...LB.clients.values()].flatMap((c) => c.errors);
  check("全程没有解密或处理错误", errs.length === 0, errs.map(String).join("; "));

  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
