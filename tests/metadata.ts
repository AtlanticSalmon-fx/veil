// Metadata protection (docs/metadata.md).
//   - sealed sender: chat messages are posted without login; the server
//     stores and forwards them with no sender, members read it from MLS
//   - send tokens: wrong token refused; a removed member's old token stops
//     working at once
//   - length padding: short and longer messages look the same size
//   - retention: owner sets it (shorter than the server's only); old
//     messages and attachments are deleted; a device that was offline gets
//     a note and keeps working
//   - cleanup: rate-limit counters keep a hash of the IP and are deleted
//     within the hour; expired sessions are deleted by the daily job;
//     unanswered group invites expire after 30 days; "last opened" by day
// Run: npm run dev  (in another shell), then npm run test:metadata
import { createApplicationMessage, encode, mlsMessageEncoder } from "ts-mls";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { sendToken } from "../src/client/sealed.ts";
import * as account from "../src/client/account.ts";
import { toB64 } from "../src/shared/b64.ts";
import { messageBucket, fileBucket, pad, unpad } from "../src/shared/pad.ts";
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
const deviceFor = (p: Person) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store: new MemoryStore() });
const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);
const sealed = (room: string, body: unknown) =>
  fetch(`${BASE}/api/rooms/${room}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(
    async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as any }),
  );

async function main() {
  // 1. Padding helpers.
  const te = new TextEncoder();
  const legacy = te.encode('{"type":"text","text":"x"}');
  check(
    "长度填充：按档位补齐，解开后原样；没补齐的旧消息也能读",
    messageBucket(1) === 256 && messageBucket(257) === 512 && messageBucket(70000) === 131072 &&
      pad(te.encode("hi")).length === 256 && new TextDecoder().decode(unpad(pad(te.encode("hi")))) === "hi" &&
      unpad(legacy) === legacy && fileBucket(300_001) === 524288 && fileBucket(3 * 1024 * 1024 + 1) === 3.25 * 1024 * 1024,
  );

  const [a, b, c] = [await person(), await person(), await person()];
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("元数据测试");

  // 2. First message in a new room: nobody registered the send token yet.
  await A.sendText("只有我");
  const solo = await waitFor(() => texts(A).includes(`${a.name}:只有我`) && A.outbox.length === 0);
  check("新群第一条消息：先登记发送令牌再匿名发出", solo, `outbox=${A.outbox.length}`);

  await A.add(b.name);
  await A.add(c.name);
  await B.connect();
  await C.connect();
  await A.sendText("ok");
  await B.sendText("x".repeat(150));
  const got = await waitFor(() => texts(C).includes(`${a.name}:ok`) && texts(C).includes(`${b.name}:${"x".repeat(150)}`));
  check("匿名发送：成员从 MLS 里认出发送者（服务器没给）", got, texts(C).join(" | ").slice(0, 120));

  // 3. What the server stored.
  const d1 = await dump(ROOM);
  const apps = d1.log.filter((r: any) => r.kind === "app");
  const commits = d1.log.filter((r: any) => r.kind === "commit");
  check(
    "服务器存的聊天消息没有发送者和设备（提交仍有，用于权限检查）",
    apps.length >= 3 && apps.every((r: any) => r.sender === "" && r.device === null) && commits.every((r: any) => r.sender === a.name),
    `消息 ${apps.length} 条，提交 ${commits.length} 条`,
  );
  const lens = apps.slice(-2).map((r: any) => r.data.length);
  check("「ok」和 150 字的消息在服务器上一样长（长度填充）", lens.length === 2 && lens[0] === lens[1], lens.join(" / "));

  // 4. The sealed route itself.
  const fakeTok = toB64(crypto.getRandomValues(new Uint8Array(32)));
  const okFrame = apps.at(-1).data as string;
  const wrong = await sealed(ROOM, { id: "x1", epoch: A.epoch, data: okFrame, token: fakeTok });
  const garbage = await sealed(ROOM, { id: "x2", epoch: A.epoch, data: "AAAA", token: fakeTok });
  const noRoom = await sealed("no-such-room-" + Date.now(), { id: "x3", epoch: 0, data: okFrame, token: fakeTok });
  check(
    "匿名发送接口：令牌不对 403，帧不对 400，群不存在 404",
    wrong.status === 403 && garbage.status === 400 && noRoom.status === 404,
    `${wrong.status} ${garbage.status} ${noRoom.status}`,
  );

  // 5. A removed member's token stops working with the removal.
  const old = { state: C.state!, epoch: C.epoch, tok: await sendToken(C) };
  await A.remove(c.name);
  await waitFor(() => C.removed);
  const ghost = await createApplicationMessage({ context: dC.ctxFor(old.state.groupContext.cipherSuite), state: old.state, message: pad(te.encode(JSON.stringify({ type: "text", text: "我还在", ts: 1 }))) });
  const late = await sealed(ROOM, { id: "x4", epoch: old.epoch, data: toB64(encode(mlsMessageEncoder, ghost.message)), token: old.tok.token });
  check("被移出的成员拿旧令牌发不进来（移除时上一个 epoch 立即关闭）", late.status === 200 && late.body.reason === "stale-epoch", JSON.stringify(late));

  // 6. Retention settings.
  await waitFor(() => !!A.retention && !!B.retention);
  const def = A.retention?.days;
  const notOwner = await B.setRetention(7).then(() => "ok", (e) => String(e.message));
  const tooLong = await A.setRetention(400).then(() => "ok", (e) => String(e.message));
  await A.setRetention(7);
  const seven = await waitFor(() => A.retention?.days === 7 && B.retention?.days === 7);
  check(
    "保留时间：默认 30 天；只有群主能改，只能比服务器的短；改了所有人都看到",
    def === 30 && notOwner !== "ok" && tooLong.includes("30") && seven,
    `默认=${def}；非群主=${notOwner}；400 天=${tooLong}`,
  );

  // 7. Expiry while a member is offline.
  B.disconnect();
  for (const t of ["旧1", "旧2", "旧3"]) await A.sendText(t);
  const file = await A.sendFile(new Uint8Array(5000), "旧.bin");
  await waitFor(() => texts(A).includes(`${a.name}:旧3`));
  const aged = (await fetch(`${BASE}/api/rooms/${ROOM}/debug/age?days=8`, { method: "POST" }).then((r) => r.json())) as any;
  const d2 = await dump(ROOM);
  check(
    "超过保留时间的消息和附件从服务器删除（提交保留）",
    aged.pruned > 0 && aged.files >= 1 && d2.log.every((r: any) => r.kind === "commit") && d2.log.length === commits.length + 1,
    `删除到 #${aged.pruned}，附件 ${aged.files} 个`,
  );
  const gone = await A.fetchFile(file).then(() => "ok", (e) => String(e.status ?? e.message));
  check("过期附件下载 404", gone === "404", gone);
  await A.sendText("新的");
  await B.connect();
  const caught = await waitFor(() => texts(B).includes(`${a.name}:新的`));
  check(
    "离线超过保留时间的设备：收到提示，过期的收不到，之后的照常收",
    caught && !texts(B).some((t) => t.includes("旧")) && B.messages.some((m) => m.kind === "system" && m.text.includes("保留期限（7 天）")),
    B.messages.filter((m) => m.kind === "system").at(-1)?.text,
  );
  await B.sendText("我回来了");
  const back = await waitFor(() => texts(A).includes(`${b.name}:我回来了`));
  check("之后双方照常收发", back);

  await A.setRetention(null);
  check("恢复服务器默认", await waitFor(() => A.retention?.days === 30 && A.retention.room === null));

  // 5. Bookkeeping rows are deleted on a clock (src/server/tidy.ts).
  const tidy = (now = Date.now()) =>
    fetch(`${BASE}/api/debug/tidy?now=${now}`, { method: "POST" }).then((r) => r.json() as Promise<{ deleted: Record<string, number>; rateLimitKeys: string[] }>);
  let t = await tidy();
  const ipKeys = t.rateLimitKeys.filter((k) => k.includes(":ip:"));
  check(
    "限流计数：按 IP 的键存的是哈希，看不到 IP 本身",
    ipKeys.length > 0 && ipKeys.every((k) => !/(127\.0\.0\.1|::1|:local$)/.test(k) && /:ip:[A-Za-z0-9+/]{16}$/.test(k)),
    ipKeys.join(", "),
  );
  const d = await person();
  await d.http.fetch(`${BASE}/api/debug/session-age?days=31`, { method: "POST" });
  t = await tidy();
  const expiredS = (await fetch(`${BASE}/api/rooms`, { headers: d.http.wsHeaders() })).status;
  const kept = (await fetch(`${BASE}/api/rooms`, { headers: a.http.wsHeaders() })).status;
  check("每日清理：删掉过期的会话，还在用的不动", t.deleted.sessions >= 1 && expiredS === 401 && kept === 200, `${JSON.stringify(t.deleted)} ${expiredS} ${kept}`);
  t = await tidy(Date.now() + 2 * 3600_000);
  check(
    "按 IP 的限流计数一小时后删掉",
    !t.rateLimitKeys.some((k) => k.includes(":ip:")) && t.deleted.rateLimits >= ipKeys.length,
    t.rateLimitKeys.join(", "),
  );

  const devs = (await (await a.http.fetch(`${BASE}/api/devices`)).json()) as { devices: { lastSeen: number | null }[] };
  check(
    "设备「最近打开」只记到日期",
    devs.devices.length > 0 && devs.devices.every((x) => x.lastSeen !== null && x.lastSeen % 86400_000 === 0),
    JSON.stringify(devs.devices.map((x) => x.lastSeen)),
  );
  const e = await person();
  await deviceFor(e).init(); // seeing invitations needs a registered device
  await e.http.fetch(`${BASE}/api/me/add-policy`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ policy: "ask" }) });
  const inv = await a.http.fetch(`${BASE}/api/rooms/${ROOM}/invite`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user: e.name }),
  });
  const pendingNow = (await (await e.http.fetch(`${BASE}/api/room-invites`)).json()) as { invites: unknown[] };
  const t29 = await tidy(Date.now() + 29 * 86400_000);
  const t31 = await tidy(Date.now() + 31 * 86400_000);
  check(
    "群邀请没人理：29 天还在，30 天后作废",
    inv.ok && pendingNow.invites.length === 1 && t29.deleted.roomInvites === 0 && t31.deleted.roomInvites >= 1,
    `${inv.status} ${pendingNow.invites.length} ${t29.deleted.roomInvites} ${t31.deleted.roomInvites}`,
  );

  const errs = [A, B].flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of [A, B, C]) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
