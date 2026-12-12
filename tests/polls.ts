// Polls and forwarding (VeilClient, shared/poll.ts).
//   - a poll is a text message that spells it out (what an older client
//     shows) with the poll alongside; votes are their own payload
//   - one vote per member, which a later one replaces; empty takes it back;
//     choices outside the poll, or several in a one-choice poll, are cut down
//   - ending is for whoever started it, the owner and admins; after that no
//     vote counts; a poll cannot be edited; recalling takes it away
//   - forwarding: a new message of mine in another group, naming who first
//     wrote it; an attachment is uploaded again under the new group
// Run: npm run dev  (in another shell), then npm run test:polls
import { VeilClient, VeilDevice, parsePayload, pollText } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { cleanMessage } from "../src/client/history.ts";
import { cleanChoice, cleanForwarded, cleanPoll, tally } from "../src/shared/poll.ts";
import { pad } from "../src/shared/pad.ts";
import * as account from "../src/client/account.ts";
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
/** Send a payload as-is, the way a modified client could. */
const forge = (c: VeilClient, payload: unknown) => (c as any).enqueue(() => (c as any).sendAppNow(payload)) as Promise<void>;
const settle = () => new Promise((r) => setTimeout(r, 400));
const enc = (v: unknown) => pad(new TextEncoder().encode(JSON.stringify(v)));

function offline() {
  // Cleaning what comes off the wire.
  const p = cleanPoll({ q: "  午饭？ ", opts: ["面", "饭", "饺子", ...Array(20).fill("x")], multi: true, extra: 1 });
  check("投票：问题去空白，最多 10 个选项", p?.q === "午饭？" && p.opts.length === 10 && p.multi === true && !("extra" in p));
  check("投票：少于两个选项或有空选项不算投票", !cleanPoll({ q: "x", opts: ["a"] }) && !cleanPoll({ q: "x", opts: ["a", " "] }) && !cleanPoll({ q: "", opts: ["a", "b"] }) && !cleanPoll("x"));
  check("投票：控制字符和换行在选项里去掉", cleanPoll({ q: "a‮b", opts: ["x\ny", "z"] })?.opts[0] === "x y" && cleanPoll({ q: "a‮b", opts: ["x", "z"] })?.q === "ab");
  check("选择：单选只留一个，越界、重复、非整数去掉", JSON.stringify(cleanChoice([2, 1], { opts: ["a", "b", "c"] })) === "[1]" && JSON.stringify(cleanChoice([5, -1, 1.5, "1", 0, 0, 2], { opts: ["a", "b", "c"], multi: true })) === "[0,2]" && cleanChoice("0", { opts: ["a", "b"] }).length === 0);
  check("转发来源：名字截短，时间要是数字", cleanForwarded({ from: "a".repeat(100), ts: "x" })?.from.length === 64 && cleanForwarded({ from: "a", ts: "x" })?.ts === 0 && !cleanForwarded({ from: " " }) && cleanForwarded({ from: "AI", ts: 1, ai: true })?.ai === true);

  // The text an older client shows.
  const t = pollText({ q: "周五聚餐去哪", opts: ["火锅", "烧烤"] });
  check("旧版客户端看到的文字写出了问题和选项", t.includes("周五聚餐去哪") && t.includes("1. 火锅") && t.includes("2. 烧烤"), t);
  const parsed = parsePayload(enc({ type: "text", text: t, ts: 1, poll: { q: "周五聚餐去哪", opts: ["火锅", "烧烤"] }, fwd: { from: "x", ts: 1 } }));
  check("新版解析出投票和转发来源", parsed.type === "text" && !!parsed.poll && !!parsed.fwd);
  const v = parsePayload(enc({ type: "vote", target: "12", choice: [1, 1, 30], ts: 1 }));
  check("投票负载：选项去重，明显越界的去掉", v.type === "vote" && JSON.stringify(v.choice) === "[1]", JSON.stringify(v));
  check("投票负载：目标不是消息 id 就丢掉", parsePayload(enc({ type: "vote", target: "x", choice: [0] })).type === "unknown" && parsePayload(enc({ type: "pollEnd", target: {} })).type === "unknown");

  // History sent to a new device of mine.
  const m = cleanMessage({ id: "5", seq: 5, kind: "text", sender: "a", text: "x", epoch: 1, ts: 1, poll: { q: "q", opts: ["a", "b"], votes: { bob: [1, 1, 9], "BAD ID": [0], carol: [] }, closed: { by: "bob", ts: 3 } }, fwd: { from: "老王", ts: 2 } });
  check("聊天记录同步带上投票结果和转发来源", JSON.stringify(m?.poll?.votes) === '{"bob":[1]}' && m?.poll?.closed?.by === "bob" && m?.fwd?.from === "老王", JSON.stringify(m));
  check("计票", JSON.stringify(tally({ q: "q", opts: ["a", "b", "c"], multi: true, votes: { x: [0, 1], y: [1] } })) === '{"counts":[1,2,0],"voters":2}');
}

async function main() {
  offline();
  if (process.argv.includes("--offline")) return finish([]);

  const [a, b, c] = [await person(), await person(), await person()];
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b), deviceFor(c)];
  for (const x of [dA, dB, dC]) await x.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("投票测试");
  await A.add(b.name);
  await A.add(c.name);
  await B.connect();
  await C.connect();
  await waitFor(() => !!B.state && !!C.state && B.epoch === A.epoch && C.epoch === A.epoch);
  const all = [A, B, C];
  const pollOf = (x: VeilClient, q: string) => x.messages.find((m) => m.poll?.q === q);

  // 1. A poll, and votes.
  await C.sendPoll({ q: "周五聚餐去哪", opts: ["火锅", "烧烤", "日料"] });
  await waitFor(() => all.every((x) => !!pollOf(x, "周五聚餐去哪")));
  const id = pollOf(A, "周五聚餐去哪")!.id;
  check("发起投票：所有人都收到，正文写出了选项", all.every((x) => pollOf(x, "周五聚餐去哪")?.text.includes("2. 烧烤")));
  await A.vote(id, [0]);
  await B.vote(id, [1]);
  await C.vote(id, [1]);
  const votesOf = (x: VeilClient) => JSON.stringify(x.messages.find((m) => m.id === id)?.poll?.votes ?? {});
  await waitFor(() => all.every((x) => Object.keys(x.messages.find((m) => m.id === id)?.poll?.votes ?? {}).length === 3));
  check("每个人都看到同样的结果", new Set(all.map(votesOf)).size === 1 && JSON.stringify(tally(pollOf(B, "周五聚餐去哪")!.poll!).counts) === "[1,2,0]", votesOf(A));
  await A.vote(id, [2]);
  await B.vote(id, []);
  await waitFor(() => all.every((x) => { const v = x.messages.find((m) => m.id === id)?.poll?.votes ?? {}; return v[a.name]?.[0] === 2 && !(b.name in v); }));
  check("改票和撤回投票", all.every((x) => { const v = x.messages.find((m) => m.id === id)?.poll?.votes ?? {}; return v[a.name]?.[0] === 2 && !(b.name in v) && Object.keys(v).length === 2; }));
  await forge(B, { type: "vote", target: id, choice: [0, 1, 2], ts: Date.now() });
  await waitFor(() => all.every((x) => !!x.messages.find((m) => m.id === id)?.poll?.votes?.[b.name]));
  check("单选投票里选了多个：只算第一个", all.every((x) => JSON.stringify(x.messages.find((m) => m.id === id)?.poll?.votes?.[b.name]) === "[0]"));

  // 2. Editing and ending.
  check("投票不能编辑", !C.can("edit", pollOf(C, "周五聚餐去哪")!) && (await C.editText(id, "改掉").then(() => false, () => true)));
  await forge(C, { type: "edit", target: id, text: "被改了", ts: Date.now() });
  await settle();
  check("改投票的编辑指令被忽略", all.every((x) => !!pollOf(x, "周五聚餐去哪")));
  check("普通成员不能结束别人的投票", !B.canEndPoll(pollOf(B, "周五聚餐去哪")!) && (await B.endPoll(id).then(() => false, () => true)));
  await forge(B, { type: "pollEnd", target: id, ts: Date.now() });
  await settle();
  check("别人伪造的结束指令被忽略", all.every((x) => !pollOf(x, "周五聚餐去哪")!.poll!.closed));
  await C.endPoll(id);
  await waitFor(() => all.every((x) => !!pollOf(x, "周五聚餐去哪")?.poll?.closed));
  check("发起人结束投票", all.every((x) => pollOf(x, "周五聚餐去哪")?.poll?.closed?.by === c.name));
  await forge(A, { type: "vote", target: id, choice: [1], ts: Date.now() });
  await settle();
  check("结束后的投票不算", all.every((x) => pollOf(x, "周五聚餐去哪")?.poll?.votes?.[a.name]?.[0] === 2) && (await A.vote(id, [1]).then(() => false, () => true)));

  // 3. Multiple choice; the owner ends someone else's poll.
  await B.sendPoll({ q: "哪几天有空", opts: ["周一", "周二", "周三"], multi: true });
  await waitFor(() => all.every((x) => !!pollOf(x, "哪几天有空")));
  const id2 = pollOf(A, "哪几天有空")!.id;
  await C.vote(id2, [2, 0]);
  await waitFor(() => all.every((x) => x.messages.find((m) => m.id === id2)?.poll?.votes?.[c.name]?.length === 2));
  check("多选", all.every((x) => JSON.stringify(x.messages.find((m) => m.id === id2)?.poll?.votes?.[c.name]) === "[0,2]"));
  check("群主可以结束别人的投票", A.canEndPoll(pollOf(A, "哪几天有空")!));
  await A.endPoll(id2);
  await waitFor(() => all.every((x) => !!pollOf(x, "哪几天有空")?.poll?.closed));
  check("群主结束了投票", all.every((x) => pollOf(x, "哪几天有空")?.poll?.closed?.by === a.name));

  // 4. Recall.
  await B.recall(id2);
  await waitFor(() => all.every((x) => x.messages.find((m) => m.id === id2)?.recalled === true));
  check("撤回投票：结果也没了", all.every((x) => { const m = x.messages.find((y) => y.id === id2)!; return m.kind === "system" && !m.poll; }));

  // 5. Survives a restart.
  await A.flush();
  A.disconnect();
  const A2 = new VeilClient({ device: dA, room: ROOM });
  await A2.init();
  check("重新打开后投票结果还在", votesOf(A2) === votesOf(B) && !!A2.messages.find((m) => m.id === id)?.poll?.closed);
  await A2.connect();

  // 6. Forwarding, to another group (B is not in it).
  const ROOM2 = await dA.createRoom();
  const [X, Y] = [new VeilClient({ device: dA, room: ROOM2 }), new VeilClient({ device: dC, room: ROOM2 })];
  for (const x of [X, Y]) await x.init();
  await X.connect();
  await X.createGroup("转发目标");
  await X.add(c.name);
  await Y.connect();
  await waitFor(() => !!Y.state && Y.epoch === X.epoch);
  await B.sendText("**周五** 记得带电脑");
  await waitFor(() => !!A2.messages.find((m) => m.text === "**周五** 记得带电脑"));
  const orig = A2.messages.find((m) => m.text === "**周五** 记得带电脑")!;
  await X.sendText(orig.text, { fwd: { from: "老王", ts: orig.ts } });
  await waitFor(() => !!Y.messages.find((m) => m.fwd));
  const f = Y.messages.find((m) => m.fwd)!;
  check("转发文字：对方看到原文和原作者", f.text === orig.text && f.fwd?.from === "老王" && f.fwd.ts === orig.ts && f.sender === a.name);

  const bytes = new TextEncoder().encode("季度报告内容");
  await B.sendFile(bytes, "报告.txt", "text/plain");
  await waitFor(() => !!A2.messages.find((m) => m.kind === "file"));
  const fm = A2.messages.find((m) => m.kind === "file")!;
  const data = await A2.fetchFile(fm.file!);
  await X.sendFile(data, fm.file!.name, fm.file!.mime, fm.file!.voice, { from: "老王", ts: fm.ts });
  await waitFor(() => !!Y.messages.find((m) => m.kind === "file"));
  const ff = Y.messages.find((m) => m.kind === "file")!;
  const got = new TextDecoder().decode(await Y.fetchFile(ff.file!));
  check("转发附件：在新群里重新上传，用新密钥，能打开", got === "季度报告内容" && ff.fwd?.from === "老王" && ff.file!.id !== fm.file!.id && ff.file!.key !== fm.file!.key);
  const r = await dB.fetch(B.api(`/files/${encodeURIComponent(ff.file!.id)}`).replace(ROOM, ROOM2), { credentials: "same-origin" }).catch(() => null);
  check("不在新群里的人下载不了转发后的附件", !r || !r.ok, String(r?.status));

  finish([A, A2, B, C, X, Y]);
}

function finish(clients: VeilClient[]) {
  const errs = clients.flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of clients) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
