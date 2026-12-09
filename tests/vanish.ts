// Disappearing messages (docs/vanish.md).
//   - only the owner and admins set the timer; it travels inside MLS, the
//     server gets its own copy; a timeline note on every device
//   - each message carries its timer; receivers apply the group's too, so a
//     client that leaves it out does not get to keep messages
//   - when the time is up: gone from the timeline and the device's store,
//     the server's ciphertext and the attachment are deleted
//   - new members hear the setting; history sync leaves out what is gone
//   - turning it off: new messages stay
// Run: npm run dev  (in another shell), then npm run test:vanish
import { VeilClient, VeilDevice, effectiveTtl, cleanTimer, timerText, type ChatMessage } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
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
const find = (c: VeilClient, text: string) => c.messages.find((m) => m.kind === "text" && m.text === text);
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);
const age = (room: string, ms: number) => fetch(`${BASE}/api/rooms/${room}/debug/age?ms=${ms}`, { method: "POST" }).then((r) => r.json() as Promise<any>);

/** Run `fn` as if `ms` had passed (only the client's clock). */
async function later<T>(ms: number, fn: () => Promise<T> | T): Promise<T> {
  const real = Date.now;
  Date.now = () => real() + ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

async function main() {
  // 1. Helpers.
  check(
    "计时规则：取消息自带和群设置中较短的；没带就用群的；最短 30 秒",
    effectiveTtl(undefined, 300) === 300 && effectiveTtl(0, 300) === 300 && effectiveTtl(86400, 300) === 300 &&
      effectiveTtl(60, 300) === 60 && effectiveTtl(60, 0) === 60 && effectiveTtl(undefined, 0) === 0 &&
      cleanTimer(5) === 30 && cleanTimer(-1) === 0 && cleanTimer("x") === 0 && timerText(604800) === "1 周" && timerText(300) === "5 分钟",
  );

  const [a, b, c, e] = [await person(), await person(), await person(), await person()];
  const storeB = new MemoryStore();
  const [dA, dB, dC, dE] = [deviceFor(a), deviceFor(b, storeB), deviceFor(c), deviceFor(e)];
  for (const d of [dA, dB, dC, dE]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C, E] = [dA, dB, dC, dE].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C, E]) await x.init();
  await A.connect();
  await A.createGroup("定时消失测试");
  await A.add(b.name);
  await A.add(c.name);
  await B.connect();
  await C.connect();
  await A.sendText("开之前");
  await waitFor(() => !!find(C, "开之前"));

  // 2. Who may set it.
  const asMember = await B.setTimer(300).then(() => "ok", (err) => String(err.message));
  await A.setRole(c.name, "admin");
  await waitFor(() => C.canManage);
  await C.setTimer(300);
  const on = await waitFor(() => [A, B, C].every((x) => x.timer === 300 && x.retention?.vanish === 300));
  check("普通成员不能设；管理员能设，全群（MLS）和服务器都收到 5 分钟", asMember !== "ok" && on, `成员=${asMember}；${[A, B, C].map((x) => `${x.timer}/${x.retention?.vanish}`).join(" ")}`);
  check(
    "时间线上有提示（设置者是谁、多长时间）",
    notes(A).some((t) => t.includes("消息定时消失设为 5 分钟")) && notes(C).some((t) => t.startsWith("你把消息定时消失设为 5 分钟")),
    `${notes(A).at(-1)} || ${notes(C).at(-1)}`,
  );

  // 3. Messages carry a deadline; earlier ones do not.
  await A.sendText("会消失");
  const file = await A.sendFile(new Uint8Array(3000), "会消失.bin");
  await waitFor(() => !!find(B, "会消失") && B.messages.some((m) => m.kind === "file"));
  const m1 = find(B, "会消失")!;
  const mine = find(A, "会消失")!;
  check(
    "开启后的新消息带到期时间（从送达服务器算），之前的不带",
    !!m1.expiresAt && m1.ttl === 300 && Math.abs(m1.expiresAt - Date.now() - 300_000) < 10_000 && !!mine.expiresAt && !find(B, "开之前")!.expiresAt,
    `剩 ${Math.round(((m1.expiresAt ?? 0) - Date.now()) / 1000)} 秒`,
  );

  // 4. A client that leaves the timer out (or asks for longer) still gets the group's.
  await (B as any).enqueue(() => (B as any).sendAppNow({ type: "text", text: "不带计时", ts: Date.now(), exp: 0 }));
  await (B as any).enqueue(() => (B as any).sendAppNow({ type: "text", text: "要一年", ts: Date.now(), exp: 365 * 86400 }));
  await waitFor(() => !!find(A, "要一年"));
  check("改过的客户端不带计时或要更长，接收方仍按群设置删", find(A, "不带计时")?.ttl === 300 && find(A, "要一年")?.ttl === 300);

  // 5. A non-admin cannot change it by sending the message directly.
  await (B as any).enqueue(() => (B as any).sendAppNow({ type: "timer", seconds: 0, ts: Date.now() }));
  await B.sendText("之后");
  await waitFor(() => !!find(A, "之后"));
  check("普通成员直接发设置消息会被忽略", A.timer === 300 && C.timer === 300 && !!find(A, "之后")?.expiresAt);

  // 6. A new member hears the setting from whoever adds them.
  await C.add(e.name);
  await E.connect();
  const eHeard = await waitFor(() => E.timer === 300);
  check("新成员入群后收到设置和说明", eHeard && notes(E).some((t) => t.startsWith("本群开启了消息定时消失")), notes(E).join(" | ").slice(0, 160));

  // 7. History sync carries the deadline, and what is gone stays gone.
  const hist = await dA.exportHistory("A");
  const hm = hist.rooms[0].messages;
  check("历史同步包里定时消息带着到期时间", hm.some((m) => m.text === "会消失" && m.expiresAt === mine.expiresAt) && hm.some((m) => m.text === "开之前" && !m.expiresAt));
  const histLater = await later(301_000, () => dA.exportHistory("A"));
  check("到期后的历史同步包里没有它们", !histLater.rooms[0].messages.some((m) => m.text === "会消失" || m.text === "之后") && histLater.rooms[0].messages.some((m) => m.text === "开之前"));
  const expiredCopy: ChatMessage = { ...mine, id: "999999", seq: 999999, text: "过期的", expiresAt: Date.now() - 1 };
  const added = await E.importHistory([expiredCopy], "", "");
  check("导入时已经过期的消息不导入", added <= 0 && !find(E, "过期的"));

  // 8. Time is up: gone from the timeline and the store, on every device.
  const stored = async () => (await storeB.list<ChatMessage>(`msg:${ROOM}:`)).map(([, m]) => m.text);
  await B.flush();
  const before = await stored();
  const dropped: ChatMessage[] = [];
  B.onExpire = (g) => dropped.push(...g);
  const n = await later(301_000, () => B.sweep());
  await B.flush();
  const after = await stored();
  check(
    "到时间后从时间线和本地存储删除，附件回调也收到",
    before.includes("会消失") && n >= 4 && !find(B, "会消失") && !after.includes("会消失") && !after.includes("之后") && after.includes("开之前") &&
      dropped.some((m) => m.kind === "file"),
    `删了 ${n} 条，存储里还剩 ${after.length} 条`,
  );

  // 9. A reload after the time is up shows nothing that should be gone.
  await A.flush();
  const A2 = new VeilClient({ device: dA, room: ROOM });
  await later(301_000, () => A2.init());
  check("关掉页面期间到期的，重新打开时直接删掉", !find(A2, "会消失") && !!find(A2, "开之前") && !A2.messages.some((m) => m.kind === "file"));

  // 10. The server forgets them as soon.
  const d1 = await dump(ROOM);
  const apps1 = d1.log.filter((r: any) => r.kind === "app").length;
  await age(ROOM, 301_000);
  const d2 = await dump(ROOM);
  const gone = await A.fetchFile(file).then(() => "ok", (err) => String(err.status ?? err.message));
  check(
    "服务器上的密文和附件到时间也删掉（提交保留）",
    apps1 > 0 && d2.log.every((r: any) => r.kind === "commit") && gone === "404",
    `之前 ${apps1} 条密文；附件 ${gone}`,
  );

  // 11. An offline device that missed them gets a note and does not show them.
  B.disconnect();
  await A.sendText("离线期间");
  await waitFor(() => !!find(A, "离线期间"));
  await age(ROOM, 301_000);
  await A.sendText("回来后");
  await B.connect();
  const caught = await waitFor(() => !!find(B, "回来后"));
  check(
    "离线超过定时的设备：收不到已消失的，有说明，之后照常",
    caught && !find(B, "离线期间") && notes(B).some((t) => t.includes("定时消失的时间")),
    notes(B).at(-1),
  );

  // 12. Off again: new messages stay.
  await A.setTimer(0);
  const off = await waitFor(() => [A, B, C, E].every((x) => x.timer === 0 && x.retention?.vanish === 0));
  await E.sendText("关了之后");
  await waitFor(() => !!find(B, "关了之后"));
  check(
    "关闭后全群同步、有提示，新消息不再带到期时间",
    off && !find(B, "关了之后")!.expiresAt && notes(B).some((t) => t.includes("关闭了消息定时消失")),
  );

  const errs = [A, B, C, E].flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of [A, B, C, E]) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
