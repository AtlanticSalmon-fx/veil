// Webhooks: one-way encrypted notifications into a group (src/shared/hook.ts).
//   - the owner or an admin adds one; the room gets only the hash of its
//     delivery token, members get its name and key inside MLS
//   - a sender with the configuration string encrypts a notification and
//     posts it without login; the server stores ciphertext, members read it
//   - a wrong token, a deleted webhook, a replayed or moved ciphertext and a
//     plain member's "webhook" are all refused (by the room or by devices)
//   - pages from before webhooks get an entry they skip instead
// Run: npm run dev  (in another shell), then npm run test:hooks
import { createServer } from "node:http";
import { applyHookItem } from "../src/client/apply.ts";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { parsePayload, hookBody } from "../src/client/messages.ts";
import {
  HOOK_BUCKETS, HOOK_OVERHEAD, HOOK_PREFIX, cleanHookOp, cleanNote, formatHookConfig, hookBearer, hookIdFor, hookTokenHash, newHook, openNote, parseHookConfig, postNote, sealNote,
} from "../src/shared/hook.ts";
import { toB64 } from "../src/shared/b64.ts";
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "hook");
const note = (c: VeilClient, title: string) => notes(c).find((m) => m.hook?.title === title);
const sys = (c: VeilClient, part: string) => c.messages.some((m) => m.kind === "system" && m.text.includes(part));
const deliver = (room: string, hook: string, token: string, body: Uint8Array, headers: Record<string, string> = {}) =>
  fetch(`${BASE}/api/rooms/${room}/hooks/${hook}`, { method: "POST", headers: { authorization: `Bearer ${token}`, ...headers }, body: body as Uint8Array<ArrayBuffer> });

/** A page from before webhooks: says hello without `caps`. Collects what the room sends it. */
function oldPage(p: Person, room: string, since: number) {
  const got: any[] = [];
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${room}/ws`, { headers: p.http.wsHeaders() } as unknown as string[]);
  ws.onopen = () => ws.send(JSON.stringify({ t: "hello", since, joined: true }));
  ws.onmessage = (ev) => typeof ev.data === "string" && ev.data !== "pong" && got.push(JSON.parse(ev.data));
  return { got, close: () => ws.close(), items: () => got.flatMap((m) => (m.t === "backlog" ? m.items : m.t === "msg" ? [m] : [])) };
}

async function main() {
  // 1. The configuration string and the encryption, without a server.
  const h0 = await newHook();
  const cfg0 = { url: "https://chat.example.com", room: "Room_1-x", hook: h0.id, key: h0.key, token: h0.token };
  const s0 = formatHookConfig(cfg0);
  const back = parseHookConfig(`  ${s0}\n`);
  check(
    "配置串：以 veilhook1: 开头，能原样读回服务器地址、群、编号和两把密钥",
    s0.startsWith(HOOK_PREFIX) && back.url === cfg0.url && back.room === cfg0.room && back.hook === cfg0.hook && toB64(back.key) === toB64(h0.key) && toB64(back.token) === toB64(h0.token),
  );
  const throws = (s: string) => {
    try {
      parseHookConfig(s);
      return false;
    } catch (e) {
      return /not a Veil webhook configuration string/.test(String(e));
    }
  };
  check("配置串：写错、截断、换了前缀都报清楚的错", throws("") && throws("veilhook2:abc") && throws(s0.slice(0, -9)) && throws(HOOK_PREFIX + "e30") && throws(HOOK_PREFIX + "!!!"));
  const ct0 = await sealNote(cfg0, { title: "构建通过", body: "main @ 3f2a9c1\n用时 4 分 12 秒", url: "https://github.com/acme/app/actions/runs/1", level: "ok" });
  const n0 = await openNote(h0.key, cfg0.room, cfg0.hook, ct0);
  check(
    "加密再解密：标题、正文、链接、级别都在，自动带上随机编号和时间",
    !!n0 && n0.title === "构建通过" && n0.body.includes("4 分 12 秒") && n0.url === "https://github.com/acme/app/actions/runs/1" && n0.level === "ok" && /^[\w-]{16}$/.test(n0.id) && Math.abs(n0.ts - Date.now()) < 5000,
    JSON.stringify(n0),
  );
  check("密文长度只有固定几档（看不出通知多长）", HOOK_BUCKETS.includes(ct0.length - HOOK_OVERHEAD) && ct0.length === 256 + HOOK_OVERHEAD);
  const other = await newHook();
  const flipped = ct0.slice();
  flipped[40] ^= 1;
  check(
    "换一把密钥、换个群、换个 Webhook 编号、改一个字节：都解不开",
    (await openNote(other.key, cfg0.room, cfg0.hook, ct0)) === null &&
      (await openNote(h0.key, "Room_2", cfg0.hook, ct0)) === null &&
      (await openNote(h0.key, cfg0.room, other.id, ct0)) === null &&
      (await openNote(h0.key, cfg0.room, cfg0.hook, flipped)) === null &&
      (await openNote(h0.key, cfg0.room, cfg0.hook, new Uint8Array(5))) === null,
  );
  const long = await sealNote(cfg0, { title: "很长", body: "日志".repeat(9000) });
  const longBack = await openNote(h0.key, cfg0.room, cfg0.hook, long);
  check("太长的正文截到最大一档（8 KB），结尾标出省略", long.length === 8192 + HOOK_OVERHEAD && !!longBack && longBack.body.endsWith("…") && longBack.body.length > 2000, String(longBack?.body.length));
  check(
    "通知只认规定的形状：没有标题和正文的、编号不对的不要；链接只收 http(s)；控制字符去掉",
    cleanNote({ id: "abcdefgh", title: "", body: " " }) === null &&
      cleanNote({ id: "x", title: "a" }) === null &&
      cleanNote(null) === null &&
      cleanNote({ id: "abcdefgh", title: "a", url: "javascript:alert(1)" })!.url === undefined &&
      // What is before an "@" is not where a link goes.
      cleanNote({ id: "abcdefgh", title: "a", url: "https://github.com@evil.example/acme/app" })!.url === undefined &&
      cleanNote({ id: "abcdefgh", title: "a", url: "https://github.com:x@evil.example/" })!.url === undefined &&
      cleanNote({ id: "abcdefgh", title: "a", url: "https://github.com/acme/app?x=@y" })!.url === "https://github.com/acme/app?x=@y" &&
      cleanNote({ id: "abcdefgh", title: "a‮b\u0007", body: "x", level: "boom", ts: "nope" })!.title === "ab" &&
      cleanNote({ id: "abcdefgh", title: "a", level: "boom" })!.level === undefined &&
      cleanNote({ id: "abcdefgh", title: { toString: 1 }, body: "x" })!.title === "",
  );
  const k = toB64(h0.key);
  check(
    "群里的 Webhook 消息只认规定的形状",
    cleanHookOp({ op: "add", id: h0.id, name: "  CI  ", key: k, extra: 1 })!.op === "add" &&
      (cleanHookOp({ op: "add", id: h0.id, name: "  CI  ", key: k }) as { name: string }).name === "CI" &&
      cleanHookOp({ op: "add", id: h0.id, name: "CI", key: "short" }) === undefined &&
      cleanHookOp({ op: "add", id: "bad id", name: "CI", key: k }) === undefined &&
      cleanHookOp({ op: "add", id: h0.id, name: " ", key: k }) === undefined &&
      cleanHookOp({ op: "del", id: 5 }) === undefined &&
      (cleanHookOp({ op: "sync", hooks: [{ id: h0.id, name: "CI", key: k, by: "u1", ts: 1 }, { id: h0.id, name: "CI", key: k, by: "Not A User" }, 7] }) as { hooks: unknown[] }).hooks.length === 1 &&
      cleanHookOp({ op: "sync", hooks: [] }) === undefined &&
      cleanHookOp({ op: "nope" }) === undefined &&
      parsePayload(new TextEncoder().encode(JSON.stringify({ type: "hook", op: "add", id: h0.id, name: "CI", key: 1 }))).type === "unknown",
  );

  // 2. A group of two (owner A, member B); A adds a webhook.
  const [a, b, c] = [await person(), await person(), await person()];
  const storeB = new MemoryStore();
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b, storeB), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("通知测试");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);
  await A.sendText("聊天里的秘密");
  await waitFor(() => B.messages.some((m) => m.text === "聊天里的秘密"));

  const config = await A.addHook("  CI 通知 ");
  await waitFor(() => B.hookList.length === 1);
  const cfg = parseHookConfig(config);
  const hk = A.hookList[0];
  check(
    "群主添加 Webhook：得到配置串（本站地址、本群、编号），两边都记下名字和密钥",
    cfg.url === BASE && cfg.room === ROOM && cfg.hook === hk.id && hk.name === "CI 通知" && hk.by === a.name && toB64(cfg.key) === hk.key && JSON.stringify(B.hookList) === JSON.stringify(A.hookList),
    JSON.stringify({ ...hk, key: "…" }),
  );
  check("聊天里有一条说明：谁添加了哪个 Webhook，它能发通知、读不到聊天", sys(A, "你添加了 Webhook「CI 通知」") && sys(B, `{@${a.name}}添加了 Webhook「CI 通知」`) && sys(B, "读不到聊天"));
  const d1 = await dump(ROOM);
  const raw1 = JSON.stringify(d1);
  check(
    "服务器只存 Webhook 编号、投递令牌的 SHA-256、创建时间和是谁加的：没有令牌、密钥、名字",
    d1.hooks.length === 1 && d1.hooks[0].id === hk.id && d1.hooks[0].hash === (await hookTokenHash(cfg.token)) && Object.keys(d1.hooks[0]).sort().join() === "at,by,hash,id" && d1.hooks[0].by === a.name &&
      !raw1.includes(hookBearer(cfg.token)) && !raw1.includes(toB64(cfg.token)) && !raw1.includes(hk.key) && !raw1.includes("CI 通知"),
  );

  // 3. A notification: posted without login, read by members.
  const sent = await postNote(cfg, { title: "构建失败", body: "main @ 3f2a9c1\n3 个测试没过 @所有人", url: "https://github.com/acme/app/actions/runs/2", level: "fail" });
  const sentBody = (await sent.json()) as { ok?: boolean };
  await waitFor(() => !!note(A, "构建失败") && !!note(B, "构建失败"));
  const nB = note(B, "构建失败")!;
  check("投递：不带登录，服务器收下（200）", sent.status === 200 && sentBody.ok === true, `${sent.status}`);
  check(
    "成员收到通知：标题、正文、链接、级别；不算任何成员发的，@ 不生效",
    !!nB && nB.kind === "hook" && nB.sender === "" && nB.hook!.id === hk.id && hookBody(nB) === "main @ 3f2a9c1\n3 个测试没过 @所有人" && nB.text.startsWith("构建失败\n") &&
      nB.hook!.url === "https://github.com/acme/app/actions/runs/2" && nB.hook!.level === "fail" && nB.at === undefined && nB.all === undefined && Math.abs(nB.hook!.sent - Date.now()) < 10_000 &&
      JSON.stringify(note(A, "构建失败")) === JSON.stringify(nB),
    JSON.stringify(nB),
  );
  const d2 = await dump(ROOM);
  const row = d2.log.at(-1);
  check(
    "服务器上是一条密文：种类 hook、Webhook 编号、到达时间、补齐后的大小；没有内容",
    row.kind === "hook" && row.sender === hk.id && !row.device && row.at > 0 && String(row.seq) === nB.id && HOOK_BUCKETS.includes(atob(row.data).length - HOOK_OVERHEAD) &&
      !JSON.stringify(d2).includes("构建失败") && !JSON.stringify(d2).includes("3f2a9c1"),
    JSON.stringify({ kind: row.kind, sender: row.sender, len: atob(row.data).length }),
  );
  check("发送方手里的密钥解不开聊天：服务器上的聊天消息是 MLS 密文，配置串里没有群密钥", (await openNote(cfg.key, ROOM, hk.id, Uint8Array.from(atob(d2.log.find((r: any) => r.kind === "app").data), (ch) => ch.charCodeAt(0)))) === null);

  // 4. What the room refuses.
  const good = await sealNote(cfg, { title: "不该出现" });
  const stranger = await newHook();
  const st = async (r: Promise<Response>) => (await r).status;
  check(
    "服务器拒绝：令牌不对、Webhook 不存在、群不存在（同一个回答 403）",
    (await st(deliver(ROOM, hk.id, hookBearer(stranger.token), good))) === 403 &&
      (await st(deliver(ROOM, stranger.id, hookBearer(cfg.token), good))) === 403 &&
      (await st(deliver("no-such-room-000000000", hk.id, hookBearer(cfg.token), good))) === 403,
  );
  check(
    "服务器拒绝：没带令牌（401）、没补齐的大小（400）、超过上限（413）",
    (await st(fetch(`${BASE}/api/rooms/${ROOM}/hooks/${hk.id}`, { method: "POST", body: good as Uint8Array<ArrayBuffer> }))) === 401 &&
      (await st(deliver(ROOM, hk.id, hookBearer(cfg.token), good.subarray(0, 200)))) === 400 &&
      (await st(deliver(ROOM, hk.id, hookBearer(cfg.token), new Uint8Array(20_000)))) === 413,
  );
  check("成员用自己手里的密钥（没有令牌）投递不了", (await st(deliver(ROOM, hk.id, hookBearer(Uint8Array.from(atob(hk.key), (ch) => ch.charCodeAt(0))), good))) === 403);
  const bHook = await newHook();
  const bErr = await B.op({ t: "hook", hook: bHook.id, hash: await hookTokenHash(bHook.token) }).then(() => "", (e) => String(e.message));
  check("普通成员不能在服务器上登记 Webhook", bErr.includes("只有群主和管理员"), bErr);
  await B.post({ type: "hook", op: "add", id: bHook.id, name: "假的", key: toB64(bHook.key), ts: Date.now() });
  await B.post({ type: "hook", op: "del", id: hk.id, ts: Date.now() });
  await B.sendText("b-marker-1");
  await waitFor(() => A.messages.some((m) => m.text === "b-marker-1"));
  check("普通成员在群里发的「添加 / 删除 Webhook」消息：所有设备都不认", A.hookList.length === 1 && B.hookList.length === 1 && A.hookList[0].id === hk.id && !sys(A, "假的"));
  check("以上被拒绝的都没有进群", !note(A, "不该出现") && !note(B, "不该出现") && (await dump(ROOM)).log.filter((r: any) => r.kind === "hook").length === 1);

  // 5. Replay, and a ciphertext moved to another webhook.
  const once = await sealNote(cfg, { title: "只该出现一次" });
  await deliver(ROOM, hk.id, hookBearer(cfg.token), once);
  await deliver(ROOM, hk.id, hookBearer(cfg.token), once);
  const cfg2 = parseHookConfig(await A.addHook("部署"));
  await waitFor(() => B.hookList.length === 2);
  const moved = await sealNote(cfg, { title: "挪过来的" });
  const movedSt = await st(deliver(ROOM, cfg2.hook, hookBearer(cfg2.token), moved));
  await postNote(cfg2, { title: "部署完成", level: "ok" });
  await waitFor(() => !!note(A, "部署完成") && !!note(B, "部署完成"));
  check("同一条密文投两次（重放）：只显示一次", notes(A).filter((m) => m.hook!.title === "只该出现一次").length === 1 && notes(B).filter((m) => m.hook!.title === "只该出现一次").length === 1);
  check("把一个 Webhook 的密文投到另一个 Webhook：服务器分不出来（收下），设备解不开，丢弃", movedSt === 200 && !note(A, "挪过来的") && !note(B, "挪过来的") && B.stats.undecryptable >= 1);
  check("第二个 Webhook 的通知归在它名下", note(B, "部署完成")!.hook!.id === cfg2.hook && B.hooks.get(cfg2.hook)!.name === "部署" && note(B, "部署完成")!.hook!.level === "ok");

  // 6. A page from before webhooks.
  const sinceOld = Number(note(B, "构建失败")!.id) - 1;
  const old = oldPage(b, ROOM, sinceOld);
  await waitFor(() => old.got.some((m) => m.t === "backlog"));
  await postNote(cfg, { title: "旧页面在线时来的" });
  await waitFor(() => !!note(B, "旧页面在线时来的") && old.got.some((m) => m.t === "msg"));
  const oldItems = old.items();
  const hookSeqs = new Set(notes(B).map((m) => m.seq));
  const shims = oldItems.filter((i) => hookSeqs.has(i.seq));
  check(
    "旧版页面（hello 不带 caps）：补收和在线时都收不到种类 hook 的条目，换成它会静默跳过的占位条目（位置照样前进）",
    oldItems.length > 3 && !oldItems.some((i) => i.kind === "hook") && shims.length === hookSeqs.size && shims.every((i) => i.kind === "app" && i.epoch === -1 && i.data === "" && !i.id) &&
      // (The member list names the webhooks' ids, which such a page ignores.)
      !JSON.stringify(old.got.filter((m) => m.t !== "members")).includes(cfg.hook),
    JSON.stringify(shims.slice(0, 2)),
  );
  old.close();

  // 7. Offline: caught up from the backlog. After a reload: webhooks and seen ids are kept.
  B.disconnect();
  await postNote(cfg, { title: "离线时来的", body: "第二行" });
  await A.sendText("b-marker-2");
  const B2 = new VeilClient({ device: dB, room: ROOM });
  await B2.init();
  check("重新打开页面：Webhook（名字、密钥）和之前的通知都还在", JSON.stringify(B2.hookList) === JSON.stringify(A.hookList) && !!note(B2, "构建失败") && B2.hookSeen.length === B.hookSeen.length);
  await B2.connect();
  await waitFor(() => B2.messages.some((m) => m.text === "b-marker-2"));
  check("离线期间的通知，上线后补收到，顺序在后来的聊天消息之前", !!note(B2, "离线时来的") && note(B2, "离线时来的")!.seq < B2.messages.find((m) => m.text === "b-marker-2")!.seq);
  await deliver(ROOM, hk.id, hookBearer(cfg.token), once);
  await postNote(cfg, { title: "marker-3" });
  await waitFor(() => !!note(B2, "marker-3"));
  check("重新打开页面后，重放的旧密文仍然不显示", notes(B2).filter((m) => m.hook!.title === "只该出现一次").length === 1);

  // 8. Replying to a notification.
  await B2.sendText("我来看", { re: note(B2, "构建失败")!.id });
  await waitFor(() => A.messages.some((m) => m.text === "我来看"));
  const re = A.messages.find((m) => m.text === "我来看")!.re;
  check("可以回复通知：引用里标明是通知，没有发送者", !!re && re.hook === true && re.sender === "" && re.id === nB.id && re.text!.startsWith("构建失败"), JSON.stringify(re));
  const pinErr = await A.pin(nB.id).then(() => "", (e) => String(e.message));
  check("通知不能置顶（不是谁的消息）", !!pinErr && A.pins.length === 0, pinErr);

  // 9. Someone who joins later gets the webhooks from whoever added them.
  await A.add(c.name);
  await C.connect();
  await waitFor(() => !!C.state && C.hookList.length === 2);
  check("后加入的成员：拿到现有的 Webhook（名字、密钥、谁建的），聊天里没有多出说明", JSON.stringify(C.hookList.map(({ seq: _s, ...h }) => h)) === JSON.stringify(A.hookList.map(({ seq: _s, ...h }) => h)) && !sys(C, "添加了 Webhook"));
  await postNote(cfg, { title: "C 也能看到" });
  await waitFor(() => !!note(C, "C 也能看到"));
  check("后加入的成员能读之后的通知，读不到之前的", !!note(C, "C 也能看到") && !note(C, "构建失败"));

  // 10. A notification that arrives before its key (a device that just joined) waits for it.
  C.hooks.delete(cfg2.hook);
  await postNote(cfg2, { title: "先到的通知" });
  await postNote(cfg, { title: "marker-4" });
  await waitFor(() => !!note(C, "marker-4"));
  const waiting = !note(C, "先到的通知") && C.hookStash.length === 1;
  await A.resendHooks();
  await waitFor(() => !!note(C, "先到的通知"));
  const order = notes(C).map((m) => m.hook!.title);
  check("通知比密钥先到：先留着，密钥到了再显示，位置按原来的顺序", waiting && !!note(C, "先到的通知") && C.hookStash.length === 0 && order.indexOf("先到的通知") < order.indexOf("marker-4"), order.join());

  // 11. Disappearing messages cover notifications.
  await A.setTimer(30);
  await waitFor(() => B2.timer === 30 && C.timer === 30);
  await postNote(cfg, { title: "会消失的通知" });
  await waitFor(() => !!note(B2, "会消失的通知"));
  const nv = note(B2, "会消失的通知")!;
  check("开了定时消失：通知也带到期时间，到时间从设备上删除", !!nv.expiresAt && nv.expiresAt <= Date.now() + 31_000 && nv.ttl === 30);
  B2.sweep(nv.expiresAt! + 1);
  check("到时间：通知删除，之前的还在", !note(B2, "会消失的通知") && !!note(B2, "构建失败"));
  await A.setTimer(0);
  await waitFor(() => B2.timer === 0);

  // 12. Deleting a webhook.
  await A.removeHook(cfg2.hook);
  await waitFor(() => B2.hookList.length === 1 && C.hookList.length === 1);
  const afterDel = await postNote(cfg2, { title: "删了还发" });
  check(
    "删除 Webhook：服务器删掉登记，旧配置串再投递被拒绝；全群收到说明；它以前的通知还在、还有名字",
    afterDel.status === 403 && (await dump(ROOM)).hooks.length === 1 && sys(B2, "删除了 Webhook「部署」") && !!note(B2, "部署完成") && B2.hooks.get(cfg2.hook)!.name === "部署" && B2.hooks.get(cfg2.hook)!.gone! > 0,
  );
  const again = await A.op({ t: "hook", hook: cfg2.hook, hash: await hookTokenHash(cfg2.token) }).then(() => "ok", (e) => String(e.message));
  const revived = await postNote(cfg2, { title: "服务器偷偷恢复后发的" });
  await postNote(cfg, { title: "marker-5" });
  await waitFor(() => !!note(B2, "marker-5"));
  check("删掉的 Webhook 的编号不能再登记，旧配置串还是被拒绝", again !== "ok" && revived.status === 403 && (await dump(ROOM)).hooks.length === 1, `${again} ${revived.status}`);
  // A server that took its notifications again anyway: devices do not show them.
  for (const x of [A, B2]) await applyHookItem(x, { seq: x.since + 1_000_000, sender: cfg2.hook, data: toB64(await sealNote(cfg2, { title: "服务器偷偷恢复后发的" })), at: Date.now() });
  check("即使服务器又收下了已删除 Webhook 的通知，设备也不显示", !note(B2, "服务器偷偷恢复后发的") && !note(A, "服务器偷偷恢复后发的"));

  // 12b. Another device of mine gets the webhooks with the history it asks for.
  await B2.saving;
  const hist = (await dB.exportHistory("旧设备")).rooms.find((r) => r.id === ROOM)!;
  const F = new VeilClient({ device: deviceFor(b), room: ROOM });
  await F.importHistory(hist.messages, hist.name, "旧设备", hist.profiles, hist.avatar, hist.hooks);
  check(
    "同步聊天记录给自己的新设备：Webhook（名字、密钥）一起带过去，删掉的仍标成已删除",
    hist.hooks!.length === 2 && F.hookList.length === 1 && F.hookList[0].id === hk.id && F.hookList[0].key === hk.key && F.hooks.get(cfg2.hook)!.gone === 0 && !!note(F, "部署完成") && !!note(F, "构建失败"),
    JSON.stringify(hist.hooks!.map((h) => ({ ...h, key: "…" }))),
  );

  // 12c. A webhook lives as long as whoever added it may manage webhooks:
  // they hold its configuration.
  await A.setRole(b.name, "admin");
  await waitFor(() => B2.role === "admin");
  const cfgB = parseHookConfig(await B2.addHook("B 加的"));
  await waitFor(() => !!A.hooks.get(cfgB.hook) && !!C.hooks.get(cfgB.hook));
  check("房间记下是谁添加的", (await dump(ROOM)).hooks.find((h: any) => h.id === cfgB.hook)?.by === b.name);
  // An admin cannot put a webhook under someone else's name through the list for new members.
  const forged = await newHook();
  await B2.op({ t: "hook", hook: forged.id, hash: await hookTokenHash(forged.token) });
  await B2.post({ type: "hook", op: "sync", ts: Date.now(), hooks: [{ id: forged.id, name: "冒名的", key: toB64(forged.key), by: a.name, ts: Date.now() }] });
  await B2.sendText("b-marker-6");
  await waitFor(() => C.messages.some((m) => m.text === "b-marker-6") && A.messages.some((m) => m.text === "b-marker-6"));
  check("管理员补发列表时把 Webhook 写成别人加的：设备不认", !C.hooks.has(forged.id) && !A.hooks.has(forged.id));
  // An admin takes over someone else's webhook: has the room forget its
  // token, then registers a token of their own under the same id. Members
  // keep the key they had (the admin has it too), and nobody is told.
  const victimCfg = parseHookConfig(await A.addHook("群主的发布通知"));
  await waitFor(() => !!C.hooks.get(victimCfg.hook) && !!B2.hooks.get(victimCfg.hook));
  const own = await newHook();
  await B2.op({ t: "hook", hook: victimCfg.hook, hash: null });
  const retake = await B2.op({ t: "hook", hook: victimCfg.hook, hash: await hookTokenHash(own.token) }).then(() => "ok", (e) => String((e as Error).message));
  const posed = await postNote({ ...victimCfg, token: own.token }, { title: "冒充群主的 Webhook" });
  await B2.sendText("b-marker-7");
  await waitFor(() => C.messages.some((m) => m.text === "b-marker-7") && A.messages.some((m) => m.text === "b-marker-7"));
  check(
    "管理员让房间删掉别人的 Webhook、再用同一个编号登记自己的令牌：登记不上，不能顶着它的名字发通知",
    retake !== "ok" && posed.status === 403 && !note(C, "冒充群主的 Webhook") && !note(A, "冒充群主的 Webhook"),
    `重新登记：${retake}，投递：${posed.status}，群主那边${note(A, "冒充群主的 Webhook") ? "收到了，显示成自己加的 Webhook 发的" : "没收到"}`,
  );
  // The same after the room has long forgotten that the id was used (it
  // remembers the newest thousand): the admin adds and deletes webhooks of
  // their own until the victim's id has fallen off that list, while some
  // members' devices are away and never see it missing.
  const churnStart = Date.now();
  for (let i = 0; i < 1001; i++) {
    const x = await newHook();
    const hash = await hookTokenHash(x.token);
    await B2.op({ t: "hook", hook: x.id, hash });
    await B2.op({ t: "hook", hook: x.id, hash: null });
  }
  const retake2 = await B2.op({ t: "hook", hook: victimCfg.hook, hash: await hookTokenHash(own.token) }).then(() => "ok", (e) => String((e as Error).message));
  const posed2 = await postNote({ ...victimCfg, token: own.token }, { title: "冒充群主的 Webhook 2" });
  check(
    "先登记再删掉一千多个别的 Webhook，让房间忘了这个编号用过：还是登记不上（编号由令牌算出，别的令牌对不上）",
    retake2 !== "ok" && posed2.status === 403,
    `重新登记：${retake2}，投递：${posed2.status}，用时 ${Date.now() - churnStart}ms`,
  );
  const loose = await newHook();
  const looseErr = await B2.op({ t: "hook", hook: (await newHook()).id, hash: await hookTokenHash(loose.token) }).then(() => "", (e) => String((e as Error).message));
  check("编号不是由令牌算出来的 Webhook 登记不上", looseErr.includes("bad webhook") && (await hookIdFor(await hookTokenHash(loose.token))) === loose.id, looseErr);
  check("添加者还是管理员时照常能发", (await postNote(cfgB, { title: "B 的通知" })).status === 200 && (await waitFor(() => !!note(C, "B 的通知"))));
  await A.setRole(b.name, "member");
  await waitFor(() => A.hooks.get(cfgB.hook)?.gone !== undefined && C.hooks.get(cfgB.hook)?.gone !== undefined && B2.hooks.get(cfgB.hook)?.gone !== undefined);
  const demoted = await postNote(cfgB, { title: "降级后还发" });
  const left = (await dump(ROOM)).hooks.map((h: any) => h.id);
  check(
    "添加者不再是管理员：他加的 Webhook 立刻停用（服务器拒收、各设备标成已删除并有说明），别人加的不受影响",
    demoted.status === 403 && !left.includes(cfgB.hook) && !left.includes(forged.id) && left.includes(hk.id) &&
      A.hooks.get(cfgB.hook)?.gone !== undefined && C.hooks.get(cfgB.hook)?.gone !== undefined && sys(C, "Webhook「B 加的」已停用") && A.hooks.get(hk.id)!.gone === undefined && !!note(C, "B 的通知"),
    JSON.stringify(left),
  );
  await A.setRole(c.name, "admin");
  await waitFor(() => C.role === "admin");
  const cfgC = parseHookConfig(await C.addHook("C 加的"));
  await waitFor(() => !!A.hooks.get(cfgC.hook));
  await A.remove(c.name);
  await waitFor(() => A.hooks.get(cfgC.hook)?.gone !== undefined && B2.hooks.get(cfgC.hook)?.gone !== undefined);
  check("添加者被移出群：他加的 Webhook 停用", (await postNote(cfgC, { title: "移出后还发" })).status === 403 && A.hooks.get(cfgC.hook)?.gone !== undefined && B2.hooks.get(cfgC.hook)?.gone !== undefined && A.hooks.get(hk.id)!.gone === undefined);
  // Reopening a device that was away meanwhile: it learns from the room's list.
  await B2.saving;

  // 12d. All of a room's webhooks together have a daily allowance of their own.
  const limits = (q: string) => fetch(`${BASE}/api/rooms/${ROOM}/debug/limits?${q}`, { method: "POST" });
  await limits("hook=1");
  const over = await postNote(cfg, { title: "超了今天的量" });
  const overBody = (await over.json()) as { error?: string };
  await limits("hook=0");
  const under = await postNote(cfg, { title: "没超" });
  check("全群的 Webhook 每天有单独的总量上限：超过回 429，不占聊天的额度", over.status === 429 && /Webhook/.test(overBody.error ?? "") && under.status === 200, `${over.status} ${overBody.error} ${under.status}`);

  // 13. Retention.
  const before = (await dump(ROOM)).log.filter((r: any) => r.kind === "hook").length;
  await fetch(`${BASE}/api/rooms/${ROOM}/debug/age?days=31`, { method: "POST" });
  const after = (await dump(ROOM)).log;
  check("过了保留期：通知的密文和聊天消息一起从服务器删除", before > 3 && !after.some((r: any) => r.kind === "hook" || r.kind === "app") && after.some((r: any) => r.kind === "commit"), `${before} -> ${after.filter((r: any) => r.kind === "hook").length}`);

  // 14. The limit is per webhook: 30 a minute.
  const cfg3 = parseHookConfig(await A.addHook("刷屏"));
  const results: number[] = [];
  for (let i = 0; i < 34; i++) results.push((await postNote(cfg3, { title: `刷屏 ${i}` })).status);
  const okN = results.filter((s) => s === 200).length;
  check("限流：一个 Webhook 每分钟最多 30 条，超过的回 429", okN === 30 && results.slice(30).every((s) => s === 429), `${okN} 条通过`);
  await sleep(300);

  // 15. The server's own alerts (src/server/ops.ts) into a group: ALERT_WEBHOOK holds a
  // webhook's configuration string, and the Worker encrypts like any other sender.
  const ops = (q: string) => fetch(`${BASE}/api/debug/ops?${q}`, { method: "POST" }).then((r) => r.json() as Promise<any>);
  const alertConfig = await A.addHook("Veil 报警", { server: true });
  const alertCfg = parseHookConfig(alertConfig);
  await waitFor(() => !!B2.hooks.get(alertCfg.hook));
  check("添加时标明「由本站服务器发送」，成员都看得到这个标记", A.hooks.get(alertCfg.hook)?.srv === true && B2.hooks.get(alertCfg.hook)?.srv === true);
  await ops(`reset=1&errors=25&run=1&backup=off&webhook=${encodeURIComponent(alertConfig)}`);
  const isAlert = (m: { hook?: { id: string } }) => m.hook?.id === alertCfg.hook;
  await waitFor(() => notes(B2).some(isAlert));
  const al = notes(B2).find(isAlert);
  const alRow = (await dump(ROOM)).log.at(-1);
  check(
    "报警发进群：成员收到（标成失败、带数字），服务器日志里只有密文",
    !!al && al.hook!.level === "fail" && al.hook!.title.includes("25") && alRow.kind === "hook" && alRow.sender === alertCfg.hook && !JSON.stringify(alRow).includes("25 "),
    al?.hook?.title,
  );
  await ops(`run=1&backup=off&webhook=${encodeURIComponent(alertConfig)}`);
  await sleep(300);
  check("同一种报警不会马上重复", notes(B2).filter(isAlert).length === 1);
  // A group on another Veil server: delivered over HTTP, in the same format.
  const far: { path: string; auth: string; body: Buffer }[] = [];
  const farServer = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => {
      far.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", body: Buffer.concat(parts) });
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => farServer.listen(0, "127.0.0.1", r));
  const farHook = await newHook();
  const farCfg = { url: `http://127.0.0.1:${(farServer.address() as { port: number }).port}`, room: "RoomOnAnotherServer_1", hook: farHook.id, key: farHook.key, token: farHook.token };
  await ops(`reset=1&ai=600&run=1&backup=off&webhook=${encodeURIComponent(formatHookConfig(farCfg))}`);
  const farNote = far[0] && (await openNote(farHook.key, farCfg.room, farCfg.hook, new Uint8Array(far[0].body)));
  check(
    "群在另一台 Veil 服务器上：经 HTTP 投递，格式和别的发送方一样",
    far.length === 1 && far[0].path === `/api/rooms/${farCfg.room}/hooks/${farCfg.hook}` && far[0].auth === `Bearer ${hookBearer(farHook.token)}` && !!farNote && farNote.title.includes("600") && farNote.level === "fail",
    JSON.stringify(farNote),
  );
  farServer.close();
  // Deleted, or not a configuration string at all: nothing arrives and nothing breaks.
  await A.removeHook(alertCfg.hook);
  const gone = await ops(`reset=1&errors=25&run=1&backup=off&webhook=${encodeURIComponent(alertConfig)}`);
  const broken = await ops(`reset=1&errors=25&run=1&backup=off&webhook=${encodeURIComponent("veilhook1:AAAA")}`);
  await sleep(300);
  check("Webhook 删掉后、或配置串残缺时：发不出去，但定时检查照常跑完", gone.ok === true && broken.ok === true && notes(B2).filter(isAlert).length === 1);

  const errs = [A, B, B2, C].flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of [A, B2, C]) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
