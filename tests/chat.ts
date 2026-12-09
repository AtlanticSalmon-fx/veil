// Replies, @mentions and read receipts (src/shared/chat.ts, VeilClient).
//   - a reply carries which message it answers, and the start of its text
//     for members who do not have the original; not while a timer is on
//   - a mention names members by ID inside the encrypted message
//   - a read receipt is an ordinary sealed MLS message: every member learns
//     how far the sender has read, the server sees one more ciphertext with
//     no sender, and nobody gets a notification for it
// Run: npm run dev  (in another shell), then npm run test:chat
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { cleanMentions, cleanQuote, mentionParts, mentionQuery } from "../src/shared/chat.ts";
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
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  const acct = await account.register(api, "");
  return { authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person, store = new MemoryStore()) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store });
const find = (c: VeilClient, text: string) => c.messages.find((m) => m.kind === "text" && m.text === text);
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);

async function main() {
  // 1. Helpers.
  const parts = mentionParts("@小周 和 @小周末 看下，@无关", [{ user: "u1", names: ["小周", "u1"] }, { user: "u2", names: ["小周末"] }]);
  check(
    "提到的名字切分：长名字优先，没被提到的 @ 保持原样",
    JSON.stringify(parts) === JSON.stringify([{ text: "@小周", user: "u1" }, { text: " 和 " }, { text: "@小周末", user: "u2" }, { text: " 看下，@无关" }]),
    JSON.stringify(parts),
  );
  check(
    "输入中的 @：紧跟在中文后面也识别，带空格就不算",
    mentionQuery("你好@周", 4)?.query === "周" && mentionQuery("你好@周", 4)?.start === 2 && mentionQuery("@a b", 4) === null && mentionQuery("没有", 2) === null && mentionQuery("@", 1)?.query === "",
  );
  check(
    "收到的引用和提到名单只认规定的形状",
    cleanQuote({ id: "12", sender: "abc", text: "x".repeat(500) })!.text!.length === 141 && cleanQuote({ id: "1.2", sender: "abc" }) === undefined &&
      cleanQuote({ id: "3", sender: "A B" }) === undefined && cleanMentions(["ab", "ab", 3, "A!", "cd"]).join() === "ab,cd" && cleanMentions("x").length === 0,
  );

  const [a, b, c] = [await person(), await person(), await person()];
  const storeA = new MemoryStore();
  const [dA, dB, dC] = [deviceFor(a, storeA), deviceFor(b), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("回复和已读测试");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);

  // 2. Reply.
  await A.sendText("周五发版可以吗？");
  await waitFor(() => !!find(B, "周五发版可以吗？"));
  const orig = find(B, "周五发版可以吗？")!;
  await B.sendText("可以", { re: orig.id });
  await waitFor(() => !!find(A, "可以"));
  const reA = find(A, "可以")!.re;
  check("回复：带上原消息的编号、作者和开头", reA?.id === orig.id && reA?.sender === a.name && reA?.text === "周五发版可以吗？", JSON.stringify(reA));
  check("回复的人自己这边也一样", JSON.stringify(find(B, "可以")!.re) === JSON.stringify(reA));

  // 3. Someone who joined later does not have the original, but sees the quote.
  await A.add(c.name);
  await C.connect();
  await waitFor(() => !!C.state && B.epoch === A.epoch && C.epoch === A.epoch);
  await B.sendText("再确认一下", { re: orig.id });
  await waitFor(() => !!find(C, "再确认一下"));
  const reC = find(C, "再确认一下")!.re;
  check("后加入的成员没有原消息，但能看到引用的开头", !C.messages.some((m) => m.id === orig.id) && reC?.text === "周五发版可以吗？" && reC?.sender === a.name);
  await B.sendText("没有的编号", { re: "999999" });
  await waitFor(() => !!find(A, "没有的编号"));
  check("回复一条本机没有的消息：当普通消息发出", find(A, "没有的编号")!.re === undefined);

  // 4. Mentions.
  await A.sendText(`@某人 看一下`, { at: [b.name, b.name, "Not An Id"] });
  await waitFor(() => !!find(B, "@某人 看一下") && !!find(C, "@某人 看一下"));
  check(
    "提到成员：名单随消息加密送达所有人，去重、丢掉不合法的",
    [A, B, C].every((x) => JSON.stringify(find(x, "@某人 看一下")!.at) === JSON.stringify([b.name])),
    JSON.stringify(find(C, "@某人 看一下")!.at),
  );
  check("没提到人的消息不带名单", find(B, "可以")!.at === undefined);

  // 5. Read receipts.
  const last = find(A, "@某人 看一下")!;
  const before = { msgs: A.messages.length, log: (await dump(ROOM)).log.length as number };
  await B.sendRead(last.seq);
  const got = await waitFor(() => [A, B, C].every((x) => x.reads.get(b.name) === last.seq));
  check("已读回执：全群知道 B 读到了哪一条", got, String(A.reads.get(b.name)));
  check(
    "已读名单：只算读到这条的其他成员，不算作者和自己",
    A.readBy(last.seq, a.name).join() === b.name && A.readBy(orig.seq, a.name).join() === b.name && C.readBy(last.seq, a.name).join() === b.name &&
      B.readBy(last.seq, a.name).length === 0 && A.readBy(last.seq + 1, a.name).length === 0,
  );
  const d1 = await dump(ROOM);
  const row = d1.log.at(-1);
  check(
    "回执在服务器上只是一条没有发送者的密文，不是聊天消息",
    d1.log.length === before.log + 1 && row.kind === "app" && !row.sender && !row.device && A.messages.length === before.msgs && !JSON.stringify(row).includes('"read"'),
    JSON.stringify({ kind: row.kind, sender: row.sender }),
  );
  await B.sendRead(last.seq);
  await B.sendRead(orig.seq);
  await B.idle();
  await new Promise((r) => setTimeout(r, 300));
  check("同一位置或更早的位置不重复发", (await dump(ROOM)).log.length === d1.log.length);
  await C.sendRead(10 ** 9);
  await waitFor(() => (A.reads.get(c.name) ?? 0) > 0);
  const claimed = A.reads.get(c.name)!;
  check("回执不能声称读到了还不存在的消息", claimed <= (await dump(ROOM)).log.at(-1).seq && claimed < 10 ** 9, String(claimed));
  check("都读了：两人已读", A.readBy(last.seq, a.name).sort().join() === [b.name, c.name].sort().join());

  // 6. Receipts survive a restart (they are in the saved room state).
  await A.flush();
  A.disconnect();
  const dA2 = deviceFor(a, storeA);
  await dA2.init();
  const A2 = new VeilClient({ device: dA2, room: ROOM });
  await A2.init();
  check("重新打开后已读状态和回复、提到都还在", A2.reads.get(b.name) === last.seq && find(A2, "可以")!.re?.id === orig.id && find(A2, "@某人 看一下")!.at?.[0] === b.name);
  await A2.connect();

  // 7. A removed member no longer counts.
  await A2.remove(c.name);
  await waitFor(() => !B.members.includes(c.name));
  check("被移出的成员不再算在已读里", B.readBy(last.seq, a.name).length === 0 && A2.readBy(last.seq, a.name).join() === b.name);

  // 8. With a timer on, a quote carries no text (it must not outlive the original).
  await A2.setTimer(300);
  await waitFor(() => B.timer === 300);
  await A2.sendText("会消失的原话");
  await waitFor(() => !!find(B, "会消失的原话"));
  await B.sendText("回复会消失的", { re: find(B, "会消失的原话")!.id });
  await waitFor(() => !!find(A2, "回复会消失的"));
  const reT = find(A2, "回复会消失的")!.re;
  check("开了定时消失：引用只带编号，不带原文", reT?.id === find(B, "会消失的原话")!.id && reT?.text === undefined, JSON.stringify(reT));

  const errs = [A, A2, B, C].flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of [A2, B, C]) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
