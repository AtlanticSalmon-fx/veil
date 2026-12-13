// Threads, pinned messages and favourites (VeilClient, src/client/saved.ts).
//   - a thread reply is a text message that names the message it hangs off;
//     members who joined later still learn what the thread is about
//   - a pin is an MLS message with a copy of the pinned message: every
//     member's list is the same, late joiners get the list sent again, and
//     the server sees only more ciphertext (no sender, no notification)
//   - favourites are pins in a room that holds only my own devices
// Run: npm run dev  (in another shell), then npm run test:threads
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { FAV_TEXT_MAX, cleanSaved, cleanSavedEntry } from "../src/client/saved.ts";
import type { ChatFlags } from "../src/shared/chatlist.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean, ms = 15000) {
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
type Http = ReturnType<typeof browserLikeFetch>;
const deviceFor = (p: Person, http: Http = p.http, store = new MemoryStore()) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store });
const find = (c: VeilClient, text: string) => c.messages.find((m) => m.kind === "text" && m.text === text);
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);
const pinIds = (c: VeilClient) => c.pins.map((p) => p.id).join(",");
async function open(device: VeilDevice, room: string) {
  const c = new VeilClient({ device, room, autoReconnect: true });
  await c.init();
  await c.connect();
  return c;
}

async function main() {
  // 1. What comes off the wire.
  check(
    "收到的置顶内容只认规定的形状",
    cleanSaved({ id: "7", sender: "abc", text: "x".repeat(5000) })!.text.length === FAV_TEXT_MAX + 1 &&
      cleanSaved({ id: "7.1", sender: "abc", text: "x" }) === null &&
      cleanSaved({ id: "7", sender: "abc", kind: "file", text: "a.png" }) === null &&
      cleanSaved({ id: "7", sender: "abc", text: "x", room: "../x" })!.room === undefined &&
      cleanSavedEntry({ id: "7", sender: "abc", text: "x" }) === null &&
      cleanSavedEntry({ id: "7", sender: "abc", text: "x", by: "abc", seq: 9 })!.seq === 9,
  );

  const [a, b, c] = [await person(), await person(), await person()];
  const storeB = new MemoryStore();
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b, b.http, storeB), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const A = await open(dA, ROOM);
  await A.createGroup("话题和置顶测试");
  await A.add(b.name);
  const B = await open(dB, ROOM);
  await waitFor(() => !!B.state);

  // 2. Threads.
  await A.sendText("发版方案大家看一下");
  await waitFor(() => !!find(B, "发版方案大家看一下"));
  const root = find(B, "发版方案大家看一下")!;
  await B.sendText("我觉得周五太赶", { th: root.id });
  await waitFor(() => !!find(A, "我觉得周五太赶"));
  const r1 = find(A, "我觉得周五太赶")!;
  check("话题回复：带上话题所在的消息（编号、作者、开头）", r1.th?.id === root.id && r1.th?.sender === a.name && r1.th?.text === "发版方案大家看一下", JSON.stringify(r1.th));
  await A.sendText("那就下周一", { th: r1.id, re: r1.id });
  await waitFor(() => !!find(B, "那就下周一"));
  const r2 = find(B, "那就下周一")!;
  check("话题只有一层：回复话题里的消息，仍在同一个话题里", r2.th?.id === root.id && r2.re?.id === r1.id, JSON.stringify(r2.th));
  check("普通消息不带话题", find(B, "发版方案大家看一下")!.th === undefined);
  let refused = false;
  await A.sendText("发到不存在的话题", { th: "999999" }).catch(() => (refused = true));
  check("话题所在的消息不在本机：不发", refused && !find(A, "发到不存在的话题"));

  // 3. Pins.
  const before = (await dump(ROOM)).log.length as number;
  await B.pin(root.id);
  await waitFor(() => A.pins.length === 1 && B.pins.length === 1);
  const pA = A.pins[0];
  check(
    "置顶：所有成员的置顶列表一致，带原文、作者和谁置顶的",
    pinIds(A) === root.id && pinIds(B) === root.id && pA.text === "发版方案大家看一下" && pA.sender === a.name && pA.by === b.name,
    JSON.stringify(pA),
  );
  check("群里有一条「置顶了一条消息」的提示", notes(A).some((n) => n === `{@${b.name}}置顶了一条消息`) && notes(B).some((n) => n === "你置顶了一条消息"), notes(A).at(-1));
  const log = (await dump(ROOM)).log as { kind: string; sender: string; device: string | null }[];
  check("服务器只多了一条没有发送者的密文", log.length === before + 1 && log.at(-1)!.kind === "app" && log.at(-1)!.sender === "" && log.at(-1)!.device === null);
  await A.pin(root.id);
  await A.idle();
  await new Promise((r) => setTimeout(r, 300));
  check("重复置顶同一条：列表里仍是一条，也不再提示", A.pins.length === 1 && B.pins.length === 1 && notes(B).filter((n) => n.includes("置顶了一条消息")).length === 1);

  const file = await A.sendFile(new TextEncoder().encode("第三季度预算"), "预算.txt", "text/plain");
  await waitFor(() => B.messages.some((m) => m.kind === "file"));
  const fileMsg = B.messages.find((m) => m.kind === "file")!;
  await A.pin(fileMsg.id);
  await waitFor(() => B.pins.length === 2);
  check("文件也能置顶，带着打开它的密钥", B.pins[1].kind === "file" && B.pins[1].file?.id === file.id && B.pins[1].file?.key === file.key);

  // 4. Someone who joins later gets the pins sent again (they cannot read the originals).
  await A.add(c.name);
  const C = await open(dC, ROOM);
  await waitFor(() => !!C.state);
  const got = await waitFor(() => C.pins.length === 2, 8000);
  check("后加入的成员收到当前的置顶", got && pinIds(C) === pinIds(A) && !C.messages.some((m) => m.id === root.id), pinIds(C));
  check("后加入的成员能打开置顶的文件", got && new TextDecoder().decode(await C.fetchFile(C.pins[1].file!)) === "第三季度预算");
  check("老成员的列表不因为重发而变化", A.pins.length === 2 && B.pins.length === 2 && A.pins[0].by === b.name);

  // ... and can answer in a thread whose first message they do not have.
  await B.sendText("周一也行", { th: root.id });
  await waitFor(() => !!find(C, "周一也行"));
  await C.sendText("我刚来，同意周一", { th: root.id });
  await waitFor(() => !!find(A, "我刚来，同意周一"));
  check("后加入的成员能在已有的话题里回复", find(A, "我刚来，同意周一")!.th?.id === root.id && find(C, "周一也行")!.th?.text === "发版方案大家看一下");

  await C.pin(root.id, false);
  await waitFor(() => A.pins.length === 1 && B.pins.length === 1 && C.pins.length === 1);
  check("任何成员都能取消置顶，所有人同步", pinIds(A) === fileMsg.id && pinIds(B) === fileMsg.id && pinIds(C) === fileMsg.id);
  check("取消也有提示", notes(A).some((n) => n === `{@${c.name}}取消了一条置顶`));

  // 5. Pins survive a restart.
  await B.flush();
  B.disconnect();
  const B2 = new VeilClient({ device: dB, room: ROOM });
  await B2.init();
  check("置顶存在本机，重开后还在", pinIds(B2) === fileMsg.id);

  // 6. A pin never outlives a disappearing message.
  await A.setTimer(30);
  await waitFor(() => C.timer === 30);
  await A.sendText("半分钟后消失");
  await waitFor(() => !!find(C, "半分钟后消失"));
  await C.pin(find(C, "半分钟后消失")!.id);
  await waitFor(() => A.pins.length === 2);
  check("定时消失的消息可以置顶，带着到期时间", A.pins.length === 2 && A.pins[1].expiresAt !== undefined);
  check("到期时间就是消息自己的", A.pins[1]?.expiresAt === find(A, "半分钟后消失")?.expiresAt);
  // 31 seconds later.
  A.sweep(Date.now() + 31_000);
  C.sweep(Date.now() + 31_000);
  check("消息到期后，它的置顶一起消失", A.pins.length === 1 && C.pins.length === 1 && !find(A, "半分钟后消失"));
  await A.setTimer(0);
  await waitFor(() => C.timer === 0);

  // 7. Favourites: a room with only my own devices.
  const { id: SELF, created } = await dA.openDm(a.name);
  const again = await dA.openDm(a.name);
  check("和自己的房间：每人一个", created && again.id === SELF && !again.created);
  const rooms = await dA.listRooms();
  check("房间列表里标明这是和自己的房间", rooms.find((r) => r.id === SELF)?.dm === a.name && rooms.find((r) => r.id === SELF)?.memberCount === 1);
  const F = await open(dA, SELF);
  F.personal = true;
  await F.createGroup("");
  const long = "长消息".repeat(400);
  await A.sendText(long);
  await waitFor(() => !!find(A, long));
  await F.keep({ ...A.copyOf(find(A, long)!.id, FAV_TEXT_MAX)!, room: ROOM, roomName: A.groupName });
  await F.keep({ ...A.copyOf(fileMsg.id, FAV_TEXT_MAX)!, room: ROOM, roomName: A.groupName });
  await waitFor(() => F.pins.length === 2);
  const favText = (x: VeilClient) => x.pins.find((p) => p.kind === "text");
  const favFile = (x: VeilClient) => x.pins.find((p) => p.kind === "file");
  check(
    "收藏：记下消息全文、来自哪个群",
    favText(F)?.text === long && favText(F)?.room === ROOM && favText(F)?.roomName === "话题和置顶测试" && favFile(F)?.file?.id === file.id,
    `${favText(F)?.text.length} 字`,
  );
  check("收藏不产生群提示", notes(F).every((n) => !n.includes("置顶")));
  let addRefused = false;
  await F.add(b.name).catch(() => (addRefused = true));
  check("收藏房间里加不进别人（服务器拒绝，本机的群也没变）", addRefused && F.members.join() === a.name, F.members.join());

  await F.flush();
  // A second device of mine joins that room and gets the favourites.
  const http2 = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http2.fetch, authenticator: a.authn });
  const dA2 = deviceFor(a, http2);
  await dA2.init();
  const F2 = await open(dA2, SELF);
  F2.personal = true;
  const synced = await waitFor(() => !!F2.state && F2.pins.length === 2, 20000);
  check("我的另一台设备加入后收到全部收藏", synced && favText(F2)?.text === long && favFile(F2)?.file?.key === file.key, `${F2.pins.length} 条`);
  await F2.keep(favText(F2)!, false);
  await waitFor(() => F.pins.length === 1 && F2.pins.length === 1);
  check("在一台设备上取消收藏，另一台同步", F.pins.length === 1 && F2.pins.length === 1 && F.pins[0].kind === "file");
  // Pinned and archived chats travel the same way (docs/chatlist.md).
  const heard: { on: string; set: ChatFlags; full: boolean }[] = [];
  F.onChats = (set, full) => heard.push({ on: "F", set, full });
  F2.onChats = (set, full) => heard.push({ on: "F2", set, full });
  C.onChats = A.onChats = (set, full) => heard.push({ on: "group", set, full });
  const at = Date.now();
  await F.post({ type: "chats", set: { [ROOM]: { pin: true, at } }, ts: at });
  await waitFor(() => heard.some((h) => h.on === "F2"));
  const heardOn2 = heard.find((h) => h.on === "F2");
  check("聊天置顶/归档：我的另一台设备收到", heardOn2?.set[ROOM]?.pin === true && heardOn2.set[ROOM].at === at && !heardOn2.full, JSON.stringify(heardOn2));
  await A.post({ type: "chats", set: { [ROOM]: { arch: true, at: at + 1 } }, ts: at });
  await A.sendText("之后的一条");
  await waitFor(() => !!find(C, "之后的一条"));
  check("在普通群里发的置顶/归档列表没人理会", !heard.some((h) => h.on === "group"));
  const selfLog = (await dump(SELF)).log as { kind: string; sender: string }[];
  check("收藏在服务器上只是没有发送者的密文", selfLog.filter((l) => l.kind === "app").every((l) => l.sender === "") && !JSON.stringify(selfLog).includes("预算"));
  check("置顶/归档哪个聊天，服务器上看不到", !JSON.stringify(selfLog).includes(ROOM) && !JSON.stringify(selfLog).includes("chats"));

  // Pins follow edits and recalls (docs/edit.md).
  await A.sendText("周三上线");
  await waitFor(() => !!find(C, "周三上线"));
  const moving = find(C, "周三上线")!.id;
  await C.pin(moving);
  await waitFor(() => A.pins.some((p) => p.id === moving));
  await A.editText(moving, "改到周四上线");
  await waitFor(() => C.pins.find((p) => p.id === moving)?.text === "改到周四上线");
  check("置顶的消息被编辑：置顶里的副本跟着变", [A, C].every((x) => x.pins.find((p) => p.id === moving)?.text === "改到周四上线"));
  await A.recall(moving);
  await waitFor(() => !C.pins.some((p) => p.id === moving));
  check("置顶的消息被撤回：置顶一起撤下", [A, C].every((x) => !x.pins.some((p) => p.id === moving)));
  await A.recall(fileMsg.id);
  await waitFor(() => C.pins.length === 0);
  check("后加入的成员只有副本，撤回时副本同样撤下", A.pins.length === 0 && C.pins.length === 0 && !C.messages.some((m) => m.id === fileMsg.id), pinIds(C));

  // Lost every device: the old room can be given up for an empty one.
  const fresh = await dA.openDm(a.name, true);
  const other = await dB.openDm(b.name);
  let stolen = 0;
  await b.http.fetch(`${BASE}/api/dm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: a.name, fresh: true }) }).then((r) => r.json()).then((r: any) => (stolen = r.id === fresh.id ? 1 : 0), () => {});
  check(
    "设备全丢了：可以放弃旧的收藏房间，换一个空的（别人的不受影响）",
    fresh.created && fresh.id !== SELF && !(await dA.listRooms()).some((r) => r.id === SELF) && other.id !== fresh.id && !stolen && (await dump(SELF)).log.length === 0,
  );

  for (const x of [A, B2, C, F, F2]) x.disconnect();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
