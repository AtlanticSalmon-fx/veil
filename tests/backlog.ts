// What a device missed, and D1's copy of the member list.
//   - a long backlog comes in pages, each asked for; what is sent meanwhile
//     arrives in order; the group's state (commits) is right at the end
//   - a page that does not know pages gets it all at once, as before
//   - a failed copy of the member list to D1 is made again, and one that is
//     out of date (a restored backup) is put right when someone connects
//   - attachments of a room with disappearing messages are not cached
// Run: npm run dev  (in another shell), then npm run test:backlog
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 15000) {
  for (const t0 = Date.now(); !(await cond()); await new Promise((r) => setTimeout(r, 50))) if (Date.now() - t0 > ms) return false;
  return true;
}
async function person() {
  const http = browserLikeFetch(BASE);
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: new SoftAuthenticator(BASE) }, "");
  const device = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store: new MemoryStore() });
  await device.init();
  return { name: acct.name, http, device };
}
type Person = Awaited<ReturnType<typeof person>>;
async function open(p: Person, room: string) {
  const c = new VeilClient({ device: p.device, room });
  await c.init();
  await c.connect();
  return c;
}
const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => m.text);
const inRooms = async (p: Person, room: string) => JSON.stringify(await p.http.fetch(`${BASE}/api/rooms`).then((r) => r.json())).includes(room);

/** The frames a raw socket gets after hello with these caps. */
async function raw(p: Person, room: string, caps: string[] | undefined, until: (got: any[]) => boolean) {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${room}/ws`, { headers: p.http.wsHeaders() } as unknown as string[]);
  const got: any[] = [];
  ws.onmessage = (ev) => got.push(JSON.parse(String(ev.data)));
  ws.onopen = () => ws.send(JSON.stringify({ t: "hello", since: 0, joined: true, caps }));
  await waitFor(() => until(got), 8000);
  return { ws, got };
}

async function main() {
  const [a, b, c] = [await person(), await person(), await person()];
  const ROOM = await a.device.createRoom();
  const limits = (q: string) => fetch(`${BASE}/api/rooms/${ROOM}/debug/limits?${q}`, { method: "POST" }).then((r) => r.json());
  const A = await open(a, ROOM);
  await A.createGroup("积压");
  await A.add(b.name);
  const B = await open(b, ROOM);
  await waitFor(() => !!B.state);

  // ---- pages
  B.disconnect();
  await limits("page=6000");
  const want: string[] = [];
  for (let i = 0; i < 20; i++) {
    await A.sendText(`第 ${i} 条`);
    want.push(`第 ${i} 条`);
    if (i === 9) await A.add(c.name); // a commit in the middle
  }
  await waitFor(() => A.pendingApp.size === 0);
  let pages = 0;
  const back = B.connect();
  const ws = B.ws!;
  let during: Promise<unknown> | undefined;
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(String((ev as MessageEvent).data));
    if (m.t !== "backlog") return;
    // Sent while B is still reading: must not reach it ahead of the rest.
    if (++pages === 1) during = A.sendText("读的时候发的");
  });
  await back;
  await during;
  want.push("读的时候发的");
  check("离线期间的消息分几批收到", pages > 2, `${pages} 批`);
  check("一条不少，顺序不变，读的过程中新发的也在", await waitFor(() => texts(B).join("|") === want.join("|")), texts(B).join("|").slice(0, 200));
  check("中间的成员变更也跟上了", B.epoch === A.epoch && B.members.length === 3 && !B.errors.length, String(B.errors[0] ?? ""));
  await B.sendText("我回来了");
  await A.sendText("欢迎");
  check("之后照常收发", await waitFor(() => texts(A).includes("我回来了") && texts(B).includes("欢迎")));

  const old = await raw(b, ROOM, ["hook"], (g) => g.some((m) => m.t === "backlog"));
  const whole = old.got.filter((m) => m.t === "backlog");
  check("不认识分批的旧页面还是一次收完", whole.length === 1 && !whole[0].more && whole[0].items.length > 20, `${whole[0]?.items.length} 条`);
  old.ws.close();

  // Waiting between two pages: nothing new is sent ahead; asking again brings it.
  const mid = await raw(b, ROOM, ["hook", "pages"], (g) => g.some((m) => m.t === "backlog"));
  await A.sendText("夹在中间");
  await waitFor(() => texts(B).includes("夹在中间"));
  const first = mid.got.find((m) => m.t === "backlog");
  check("没收完时新消息不会插到前面", first.more === true && !mid.got.some((m) => m.t === "msg"));
  const seqs: number[] = first.items.map((x: any) => x.seq);
  for (let last = first; last.more; ) {
    const n = mid.got.length;
    mid.ws.send(JSON.stringify({ t: "more", after: last.next }));
    await waitFor(() => mid.got.slice(n).some((m) => m.t === "backlog"));
    last = mid.got.slice(n).find((m) => m.t === "backlog");
    seqs.push(...last.items.map((x: any) => x.seq));
  }
  check("各批之间不重不漏", seqs.every((s, i) => s === seqs[0] + i), seqs.join(","));
  await A.sendText("收完以后");
  check("收完后新消息直接到", await waitFor(() => mid.got.some((m) => m.t === "msg")));
  mid.ws.close();

  // ---- D1's copy of the member list
  check("carol 的群列表里有这个群", await inRooms(c, ROOM));
  await limits("mirrorFails=1");
  await A.remove(c.name);
  check("数据库这次没写进去：移人照常完成", A.members.length === 2 && (await inRooms(c, ROOM)));
  B.disconnect();
  await B.connect();
  check("有设备连上来时补写", await waitFor(async () => !(await inRooms(c, ROOM))));
  const l = await a.http.fetch(`${BASE}/api/rooms/${ROOM}/links`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json() as any);
  const code = l.code ?? l.link?.code;
  const rejoin = await c.http.fetch(`${BASE}/api/room-links/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  check("移出记录也补上了（邀请链接回不来）", !!code && rejoin.status === 403, `${rejoin.status}`);

  await limits("mirrorFails=1");
  await A.setRole(b.name, "admin");
  // The alarm, as if the wait were over (?ms= runs it; the retry is due in 30 s, so once more after that).
  const alarmed = await waitFor(async () => {
    await fetch(`${BASE}/api/rooms/${ROOM}/debug/age?ms=1`, { method: "POST" });
    const rooms = (await b.http.fetch(`${BASE}/api/rooms`).then((r) => r.json())) as any;
    return JSON.stringify(rooms).includes('"admin"');
  }, 45000);
  check("没人连上来时由定时器补写", alarmed);

  await fetch(`${BASE}/api/rooms/${ROOM}/debug/unmirror`, { method: "POST" });
  check("（模拟恢复了旧备份：bob 看不到群）", !(await inRooms(b, ROOM)));
  A.disconnect();
  await A.connect();
  check("有人打开群后按实际成员校正", await waitFor(() => inRooms(b, ROOM)));

  // ---- attachments
  const up = (await a.http.fetch(`${BASE}/api/rooms/${ROOM}/files`, { method: "POST", body: new Uint8Array(1040) }).then((r) => r.json())) as any;
  const cache = async () => (await a.http.fetch(`${BASE}/api/rooms/${ROOM}/files/${up.id}`)).headers.get("cache-control") ?? "";
  check("平时附件可以缓存", (await cache()).includes("immutable"), await cache());
  await A.setTimer(3600);
  check("开了定时消失后不缓存", await waitFor(async () => (await cache()).includes("no-store")), await cache());

  A.disconnect();
  B.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
