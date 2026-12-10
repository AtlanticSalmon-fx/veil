// Post-quantum key exchange (docs/pq.md), first step: every device supports
// both cipher suites, groups can use either.
//   - devices keep key packages of both suites waiting; the server counts them
//     apart, hands out the group's suite, refuses unknown suites
//   - an X-Wing group works like any other: adding people, a person's new
//     device joining by itself, messages both ways; the original suite still
//     works next to it on the same devices
//   - history for a new device is sealed to its X-Wing key (format v2)
//   - commits up to MAX_COMMIT_FRAME are accepted (X-Wing makes them bigger)
//   - metadata B: a device that joined tells the room, which deletes its
//     Welcome; a Welcome for several devices is stored once
//   - metadata A: after the retention period the room forgets who sent a
//     commit; a device that was away still processes it, with the right note
// Run: npm run dev  (in another shell), then npm run test:pq
import { VeilClient, VeilDevice, CIPHERSUITE, PQ_CIPHERSUITE, SUITE_ID } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { blobVersion } from "../src/client/history.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const PQ = SUITE_ID[PQ_CIPHERSUITE];
const CLASSIC = SUITE_ID[CIPHERSUITE];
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

async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, "");
  return { authn, http, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
type Browser = ReturnType<typeof browserLikeFetch>;

const device = (p: Person, http: Browser = p.http, o: { pq?: boolean; label?: string } = {}) =>
  new VeilDevice({
    name: p.name,
    baseUrl: BASE,
    identityKey: p.keyPair,
    fetch: http.fetch,
    wsHeaders: http.wsHeaders,
    store: new MemoryStore(),
    label: o.label,
    groupSuite: o.pq ? PQ_CIPHERSUITE : undefined,
    // Groups are upgraded in tests/pq-upgrade.ts; here the classic one stays classic.
    upgradeGroups: false,
  });

async function loggedIn(p: Person): Promise<Browser> {
  const http = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http.fetch, authenticator: p.authn });
  return http;
}

async function open(d: VeilDevice, room: string) {
  const c = new VeilClient({ device: d, room, autoReconnect: true });
  await c.init();
  await c.connect();
  return c;
}

const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);
const same = (cs: VeilClient[]) => new Set(cs.map((c) => `${c.epoch}/${c.fingerprint}`)).size === 1;
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);

async function main() {
  const [alice, bob, carol] = [await person(), await person(), await person()];
  const a1 = device(alice, alice.http, { pq: true, label: "Laptop" });
  const b1 = device(bob);
  const c1 = device(carol);
  const c2 = device(carol, await loggedIn(carol), { label: "carol 2" });
  await Promise.all([a1.init(), b1.init(), c1.init(), c2.init()]);

  // 1. Key packages of both suites.
  const pool = await a1.json<{ count: number; counts: Record<string, number>; refs: string[] }>("GET", "/api/keypackages");
  check(
    "每台设备两种套件的 KeyPackage 各备 5 个，count 仍只算原套件（旧客户端读它）",
    a1.suites.length === 2 && pool.counts[CLASSIC] === 5 && pool.counts[PQ] === 5 && pool.count === 5 && pool.refs.length === 10,
    JSON.stringify(pool.counts),
  );
  const bad = await b1.http("POST", `/api/keypackages/${encodeURIComponent(carol.name)}/claim`, { suite: 4242 });
  check("领取不认识的套件被拒", bad.status === 400, `HTTP ${bad.status}`);

  // 2. An X-Wing group.
  const room = await a1.createRoom();
  const A1 = await open(a1, room);
  await A1.createGroup("抗量子测试");
  check("新群用 X-Wing 套件", A1.postQuantum && A1.suite === PQ, String(A1.suite));
  await A1.add(bob.name);
  const B1 = await open(b1, room);
  await waitFor(() => !!B1.state);
  check("对方用 X-Wing KeyPackage 加入", !!B1.state && B1.postQuantum && same([A1, B1]), String(B1.suite));
  const pool2 = await b1.json<{ counts: Record<string, number> }>("GET", "/api/keypackages");
  // (bob's device tops up after joining: wait for it)
  await new Promise((r) => setTimeout(r, 300));
  const pool3 = await b1.json<{ counts: Record<string, number> }>("GET", "/api/keypackages");
  check("领走的是 X-Wing 的，原套件的没动", pool2.counts[CLASSIC] === 5 && pool3.counts[PQ] === 5, `${JSON.stringify(pool2.counts)} → ${JSON.stringify(pool3.counts)}`);

  await A1.sendText("pq hello");
  await B1.sendText("pq hi");
  check(
    "X-Wing 群里互发消息",
    await waitFor(() => texts(B1).includes(`${alice.name}:pq hello`) && texts(A1).includes(`${bob.name}:pq hi`)),
    texts(B1).join(" / "),
  );

  // Metadata B: bob's device said it joined, so its Welcome is gone.
  check(
    "设备入群后服务器删掉它的 Welcome",
    await waitFor(() => false, 300).then(async () => {
      const d = await dump(room);
      return d.welcome.length === 0;
    }),
  );

  // 3. A classic group on the same devices, side by side.
  b1.groupSuite = CIPHERSUITE;
  const room2 = await b1.createRoom();
  const B2 = await open(b1, room2);
  await B2.createGroup("原套件");
  await B2.add(alice.name);
  const A2 = await open(a1, room2);
  await waitFor(() => !!A2.state);
  await B2.sendText("classic");
  check(
    "同一台设备上原套件的群照常工作",
    await waitFor(() => texts(A2).includes(`${bob.name}:classic`)) && !A2.postQuantum && A2.suite === CLASSIC,
    String(A2.suite),
  );

  // 4. Alice's second device joins the X-Wing group by itself, and asks for history.
  const httpA = await loggedIn(alice);
  const a3 = device(alice, httpA, { label: "Phone" });
  await a3.init();
  const A3 = await open(a3, room);
  check("新设备自动加入 X-Wing 群", await waitFor(() => !!A3.state && same([A1, A3, B1])), `${A3.epoch} ${A1.epoch}`);

  await a3.requestHistory();
  const reqs = await a1.historyRequests();
  const req = reqs.find((r) => r.device === a3.id);
  check("历史请求带 X-Wing 公钥，签名有效", !!req?.pub2, JSON.stringify(Object.keys(req ?? {})));
  await a1.sendHistory(req!);
  const items = (await a3.json<{ items: { id: string }[] }>("GET", "/api/devices/history")).items;
  const blob = new Uint8Array(await (await httpA.fetch(`${BASE}/api/devices/history/${items[0]?.id}`)).arrayBuffer());
  check("聊天记录按 v2（X-Wing）加密", items.length === 1 && blobVersion(blob) === 2, `${items.length} 个，${blob.length} 字节`);
  const got = await a3.receiveHistory();
  const synced = got.flatMap((p) => p.rooms).find((r) => r.id === room);
  check("新设备解开聊天记录", !!synced?.messages.some((m) => m.text === "pq hello"), String(synced?.messages.length));

  // 5. Bigger commits than chat messages may be. A frame of 300 KB fails on its
  //    content (it is not MLS), not on its size.
  const big = await new Promise<string>((resolve) => {
    const ws = A1.ws as WebSocket;
    const id = "big-" + Date.now();
    const on = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.id === id && m.error) (ws.removeEventListener("message", on), resolve(m.error));
    };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify({ t: "commit", id, epoch: A1.epoch, data: "A".repeat(300_000) }));
    setTimeout(() => resolve("timeout"), 5000);
  });
  check("300 KB 的提交不因大小被拒（X-Wing 提交更大）", big === "frame header does not match", big);
  const huge = await new Promise<string>((resolve) => {
    const ws = A1.ws as WebSocket;
    const id = "huge-" + Date.now();
    const on = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.id === id && m.error) (ws.removeEventListener("message", on), resolve(m.error));
    };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify({ t: "commit", id, epoch: A1.epoch, data: "A".repeat(1_100_000) }));
    setTimeout(() => resolve("timeout"), 5000);
  });
  check("超过 1 MB 的提交仍被拒", huge === "frame too large", huge);

  // 6. Metadata A: bob is away, alice adds carol; then the room forgets who
  //    sent that commit. Bob still processes it, and knows alice did it.
  B1.disconnect();
  await waitFor(() => false, 200);
  await A1.add(carol.name);
  const w0 = await dump(room);
  check("一个提交加两台设备：Welcome 内容只存一份", w0.welcome.length === 2 && w0.welcomeData === 1, `${w0.welcome.length} 行，${w0.welcomeData} 份`);
  const C1 = await open(c1, room);
  await waitFor(() => !!C1.state);
  await waitFor(() => false, 300);
  const w1 = await dump(room);
  check("一台入群后只删它那一行，另一台的还在", w1.welcome.length === 1 && w1.welcome[0].device === c2.id && w1.welcomeData === 1, `${w1.welcome.length} 行，${w1.welcomeData} 份`);
  const C2 = await open(c2, room);
  await waitFor(() => !!C2.state);
  await waitFor(() => false, 300);
  const w2 = await dump(room);
  check("都入群后 Welcome 全部删除", w2.welcome.length === 0 && w2.welcomeData === 0, `${w2.welcome.length} 行，${w2.welcomeData} 份`);
  const before = (await dump(room)).log.filter((r: any) => r.kind === "commit");
  check("刚提交时服务器记着提交人", before.at(-1)?.sender === alice.name && !!before.at(-1)?.device);
  await fetch(`${BASE}/api/rooms/${room}/debug/age?days=31`, { method: "POST" });
  const after = (await dump(room)).log.filter((r: any) => r.kind === "commit");
  check("超过保留期后提交人（账号和设备）被清空", after.length > 0 && after.every((r: any) => r.sender === "" && !r.device), `${after.length} 个提交`);
  const B1b = await open(b1, room);
  const caught = await waitFor(() => same([A1, B1b, C1]) && B1b.members.includes(carol.name));
  check(
    "离线设备回来后照常处理没有提交人的提交，系统提示里的邀请人来自 MLS",
    caught && B1b.deviceCount(carol.name) === 2 && notes(B1b).some((n) => n.includes(`{@${alice.name}} 邀请 {@${carol.name}}`)),
    notes(B1b).slice(-2).join(" / "),
  );
  await C1.sendText("carol here");
  check("之后照常收发", await waitFor(() => texts(B1b).includes(`${carol.name}:carol here`) && texts(A3).includes(`${carol.name}:carol here`)));

  for (const c of [A1, A2, A3, B2, B1b, C1, C2]) c.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
