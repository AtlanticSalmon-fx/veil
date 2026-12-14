// Staying connected and logged in on a phone (docs/mobile-audit.md, M3 and M4).
//   - a session that is being used gets its 30 days back once a day (same
//     token, new expiry in the row and the cookie); unused for 30 days it ends
//   - the room answers a heartbeat ("ping" -> "pong")
//   - a client whose socket died without a close event (a phone froze the
//     page) notices and catches up: at once on resume(), or by the heartbeat
// Run: npm run dev  (in another shell), then npm run test:resume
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
const has = (c: VeilClient, text: string) => c.messages.some((m) => m.kind === "text" && m.text === text);

async function main() {
  const [a, b] = [await person(), await person()];

  // ---- 1. sessions renew while in use ----
  const token = () => [...a.http.jar.values()][0];
  const first = token();
  // Raw fetch, so the Set-Cookie header can be looked at.
  const get = () => fetch(`${BASE}/api/users/${a.name}`, { headers: a.http.wsHeaders() });
  const age = (days: number) => a.http.fetch(`${BASE}/api/debug/session-age?days=${days}`, { method: "POST" });
  let res = await get();
  check("刚登录的会话：请求不会重发 Cookie", res.status === 200 && res.headers.getSetCookie().length === 0, res.headers.getSetCookie().join(" | "));
  await age(2);
  res = await get();
  const sc = res.headers.getSetCookie().join(" | ");
  check("用了一天以上：续期，Cookie 还是同一个、有效期重新算 30 天", res.status === 200 && sc.includes(`=${first};`) && /Max-Age=2592000/.test(sc) && /HttpOnly/.test(sc) && /SameSite=Strict/.test(sc), sc);
  await age(29); // 2 + 29 days: gone, had it not been renewed
  res = await get();
  check("续期后又过 29 天：还在登录状态", res.status === 200, String(res.status));
  await age(31);
  res = await get();
  check("30 天没用：会话结束", res.status === 401, String(res.status));
  await account.login(a.api);
  check("重新登录拿到新的会话", !!token() && token() !== first);

  // ---- 2. heartbeat ----
  const [dA, dB] = [deviceFor(a), deviceFor(b)];
  for (const d of [dA, dB]) await d.init();
  const ROOM = await dA.createRoom();
  const A = new VeilClient({ device: dA, room: ROOM });
  const B = new VeilClient({ device: dB, room: ROOM, autoReconnect: true });
  for (const x of [A, B]) await x.init();
  await A.connect();
  await A.createGroup("重连测试");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);

  const raw = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${ROOM}/ws`, { headers: a.http.wsHeaders() } as unknown as string[]);
  const got: string[] = [];
  raw.onmessage = (ev) => got.push(String(ev.data));
  await new Promise((r) => (raw.onopen = r));
  raw.send("ping");
  check("心跳：服务器对 ping 回 pong", await waitFor(() => got.includes("pong"), 5000), got.join(","));
  raw.close();

  await A.sendText("第一条");
  check("正常收消息", await waitFor(() => has(B, "第一条")));

  // ---- 3. the socket died and nobody said so ----
  // Closed underneath the client, with no close event: what a frozen page wakes up to.
  let ws = (B as any).ws as WebSocket;
  ws.onclose = ws.onmessage = null;
  ws.close();
  await waitFor(() => ws.readyState === 3, 5000);
  await A.sendText("后台时错过的");
  await new Promise((r) => setTimeout(r, 300));
  check("连接悄悄断了：客户端自己不知道，也收不到消息", B.connected && !has(B, "后台时错过的"));
  let t = Date.now();
  B.resume();
  check("回到前台（resume）：马上重连并补上错过的消息", await waitFor(() => has(B, "后台时错过的"), 5000), `${Date.now() - t}ms`);
  check("重连后状态是已连接", await waitFor(() => B.connected, 3000));

  // Still "open" but deaf: nothing arrives any more, not even the pong.
  ws = (B as any).ws as WebSocket;
  ws.onmessage = null;
  await A.sendText("连接假死时发的");
  t = Date.now();
  B.resume();
  const back = await waitFor(() => has(B, "连接假死时发的"), 12000);
  check("连接看着还开着但没有回音：几秒内放弃旧连接、重连、补上消息", back && Date.now() - t >= 4000 && (B as any).ws !== ws, `${Date.now() - t}ms`);

  await A.sendText("最后一条");
  check("之后照常收发", await waitFor(() => has(B, "最后一条")) && B.errors.length === 0, B.errors.map(String).join("; "));

  A.disconnect();
  B.disconnect();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
