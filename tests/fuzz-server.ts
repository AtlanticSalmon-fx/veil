// Fuzzing the server and the clients' handling of what other members send,
// against a real local Worker (needs a server: npm run dev, or test:all).
//
// The attacker here is "mallory", a plain member of a group with alice
// (owner) and bob. Everything mallory does must leave alice's and bob's
// clients working, the room's members and roles as they were, and the
// server answering without a 5xx:
//
//   1. hostile payloads inside real MLS messages ({"text":{"toString":1}},
//      "null", not JSON at all, ...): the others skip them and keep going
//   2. random HTTP requests to every API route, logged in as mallory and
//      logged out, with random paths, bodies and parameters
//   3. random WebSocket frames on mallory's room socket: wrong types, odd
//      values, other people's roles, membership changes mallory may not make
//   4. well-framed MLS messages with garbage inside, at the current epoch:
//      the server stores them (it cannot look inside), the others skip them
//
// Run: npm run dev (in another shell), then npm run test:fuzz-server
//      FUZZ_RUNS=2000 for more requests and frames, FUZZ_SEED=<n> to repeat a run.
import fc from "fast-check";
import { encode, mlsMessageEncoder, wireformats, contentTypes, protocolVersions } from "ts-mls";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { toB64 } from "../src/shared/b64.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUNS = Number(process.env.FUZZ_RUNS) || 300;
const SEED = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : Date.now() % 2 ** 31;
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
const deviceFor = (p: Person) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store: new MemoryStore() });
const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);

// ---- generators -------------------------------------------------------------------

const hostile = fc.oneof(
  fc.constant({ toString: 1, valueOf: 1 }),
  fc.constantFrom(null, true, false, 0, -1, 1.5, 1e308, -1e308, 2 ** 53 + 2, Number.MAX_SAFE_INTEGER),
  fc.constantFrom("", "__proto__", "constructor", "../", "..%2F..%2F", "%00", "\u0000", "\ud800", "' OR 1=1 --", "<script>", "x".repeat(5000)),
  fc.string({ maxLength: 40 }),
  fc.jsonValue({ maxDepth: 2 }),
);

// Every API route (as mounted in worker.ts). Left out on purpose: /api/auth/logout
// (mallory would just be logged out for the rest of the run) and the test-only
// /debug routes (they wipe and age data; production never has them).
const ROUTES: [string, string][] = [
  ["GET", "/api/auth/me"], ["GET", "/api/auth/registration"], ["POST", "/api/auth/login/options"], ["POST", "/api/auth/login/verify"],
  ["POST", "/api/auth/passkey/options"], ["POST", "/api/auth/passkey/verify"], ["POST", "/api/auth/recover/options"], ["POST", "/api/auth/recover/verify"],
  ["POST", "/api/auth/register/options"], ["POST", "/api/auth/register/verify"], ["POST", "/api/auth/stepup/options"],
  ["GET", "/api/keypackages"], ["POST", "/api/keypackages"], ["DELETE", "/api/keypackages"], ["POST", "/api/keypackages/:user/claim"],
  ["GET", "/api/rooms/:room/files/:id"], ["POST", "/api/rooms/:room/files"],
  ["GET", "/api/avatars/:id"], ["POST", "/api/avatars"], ["DELETE", "/api/avatars"],
  ["GET", "/api/ai"], ["POST", "/api/rooms/:room/ai"],
  ["GET", "/api/devices"], ["POST", "/api/devices"], ["DELETE", "/api/devices/:id"], ["GET", "/api/users/:name/devices"],
  ["GET", "/api/devices/links"], ["POST", "/api/devices/links"], ["POST", "/api/devices/links/:id/approve"], ["POST", "/api/devices/links/:id/claim"],
  ["POST", "/api/devices/links/:id/deny"], ["POST", "/api/devices/links/:id/poll"], ["POST", "/api/devices/requests"],
  ["GET", "/api/devices/history"], ["GET", "/api/devices/history/:id"], ["DELETE", "/api/devices/history/:id"], ["GET", "/api/devices/history-requests"],
  ["POST", "/api/devices/history-request"], ["POST", "/api/devices/history-requests/:device/decline"], ["POST", "/api/devices/history/:to"],
  ["GET", "/api/push/key"], ["GET", "/api/push/mutes"], ["PUT", "/api/push/mutes/:room"], ["PUT", "/api/push/subscription"], ["DELETE", "/api/push/subscription"],
  ["GET", "/api/invites"], ["POST", "/api/invites"], ["DELETE", "/api/invites/:id"],
  ["GET", "/api/admin/users"], ["PUT", "/api/admin/users/:name"], ["GET", "/api/admin/status"], ["POST", "/api/admin/alert-test"], ["POST", "/api/admin/backup"],
  ["GET", "/api/health"],
  ["GET", "/api/room-invites"], ["GET", "/api/rooms/:room/invites"], ["POST", "/api/room-invites/:room/accept"], ["POST", "/api/room-invites/:room/decline"],
  ["POST", "/api/rooms/:room/invite"], ["PUT", "/api/me/add-policy"],
  ["GET", "/api/room-links/:code"], ["GET", "/api/rooms/:room/links"], ["POST", "/api/rooms/:room/links"], ["DELETE", "/api/rooms/:room/links/:id"],
  ["POST", "/api/dm"], ["POST", "/api/room-links/join"],
  ["GET", "/api/rooms"], ["POST", "/api/rooms"], ["GET", "/api/users/:name"], ["POST", "/api/rooms/:room/send"], ["POST", "/api/rooms/:room/hooks/:hook"],
  ["GET", "/.well-known/assetlinks.json"],
];

const FIELDS = ["id", "name", "user", "users", "room", "data", "epoch", "token", "quiet", "role", "days", "seconds", "policy", "code", "keyPackages", "device", "label", "pub", "sig", "blob", "endpoint", "keys", "question", "context", "model", "mute", "until", "challenge", "response", "credential", "rawId", "ik", "cert", "to", "size", "type"];

/** encodeURIComponent, but a lone surrogate goes through as raw UTF-8 bytes instead of throwing. */
const enc = (x: string) => {
  try {
    return encodeURIComponent(x);
  } catch {
    return [...new TextEncoder().encode(x)].map((b) => "%" + b.toString(16).padStart(2, "0")).join("");
  }
};

// ---- main ----------------------------------------------------------------------------

async function main() {
  console.log(`种子 ${SEED}（FUZZ_SEED=${SEED} 可重跑同一组输入），每项 ${RUNS} 次`);

  // The group: alice owns it, bob and mallory are plain members.
  const [a, b, m] = [await person(), await person(), await person()];
  const [dA, dB, dM] = [deviceFor(a), deviceFor(b), deviceFor(m)];
  for (const d of [dA, dB, dM]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, M] = [dA, dB, dM].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, M]) await x.init();
  await A.connect();
  await A.createGroup("模糊测试");
  await A.add(b.name);
  await A.add(m.name);
  await B.connect();
  await M.connect();
  await waitFor(() => !!B.state && !!M.state && B.epoch === A.epoch && M.epoch === A.epoch);
  await A.sendText("开始");
  check("准备：三人群建好，消息能收到", await waitFor(() => texts(B).includes(`${a.name}:开始`) && texts(M).includes(`${a.name}:开始`)));
  const roles = () => JSON.stringify([...A.roles].sort());
  const rolesBefore = roles();
  const retentionBefore = JSON.stringify(A.retention);

  // Everything still fine for alice and bob?
  let round = 0;
  async function stillWorks(label: string) {
    round++;
    const t1 = `正常消息 ${round}（来自 alice）`;
    const t2 = `正常消息 ${round}（来自 bob）`;
    await A.sendText(t1);
    await B.sendText(t2);
    const ok = await waitFor(() => texts(B).includes(`${a.name}:${t1}`) && texts(A).includes(`${b.name}:${t2}`), 20000);
    const errs = [...A.errors, ...B.errors].map(String);
    check(`${label}：之后 alice 和 bob 照常收发，客户端没有报错`, ok && !errs.length, errs.slice(0, 3).join(" | "));
    check(`${label}：成员和角色没变`, roles() === rolesBefore, roles());
  }

  // 1. Hostile payloads inside real MLS messages. Before this suite, the
  //    first of these threw while alice's client handled it, after the
  //    group state had already moved on: the rest of that backlog was not
  //    processed and the position was not saved.
  const bad: unknown[] = [
    { type: "text", text: { toString: 1 }, ts: Date.now() },
    { type: "text", text: "x", ts: { toString: 1, valueOf: 1 } },
    { type: "ai", text: "x", ai: { shared: [{ toString: 1 }] }, ts: Date.now() },
    { type: "pin", on: true, item: { id: "1", sender: a.name, text: { toString: 1 } }, ts: Date.now() },
    { type: "notice", text: "公告", ts: "Infinity" },
    { type: "read", upTo: "Infinity", ts: Date.now() },
    null,
    [1, 2, 3],
    "就一个字符串",
  ];
  const seqBefore = A.since;
  // (Non-objects go out through toJSON: mallory's own client looks at .type before sending.)
  for (const p of bad) await M.enqueue(() => M.sendAppNow((p && typeof p === "object" && !Array.isArray(p) ? p : { type: "x", toJSON: () => p }) as never));
  await M.sendText("坏消息之后");
  const got = await waitFor(() => texts(A).includes(`${m.name}:坏消息之后`) && texts(B).includes(`${m.name}:坏消息之后`));
  check("恶意负载（{toString:1}、null、非对象……）之后，后面的消息照常收到", got);
  check("恶意负载没有让收消息的客户端报错", !A.errors.length && !B.errors.length, [...A.errors, ...B.errors].map(String).slice(0, 2).join(" | "));
  check("恶意负载都被跳过：没有空白气泡、没有群公告", !A.messages.some((x) => x.sender === m.name && x.kind === "text" && !x.text.trim()) && !A.notice, JSON.stringify(A.notice));
  check("读到的位置越过了这些消息（重新打开不会再卡在这里）", A.since >= seqBefore + bad.length + 1, `${seqBefore} → ${A.since}`);
  // A device opening the room fresh gets them all in one backlog.
  const dA2 = new VeilDevice({ name: a.name, baseUrl: BASE, identityKey: a.keyPair, fetch: a.http.fetch, wsHeaders: a.http.wsHeaders, store: dA.store });
  await dA2.init();
  await A.flush();
  A.disconnect?.();
  const A2 = new VeilClient({ device: dA2, room: ROOM });
  await A2.init();
  (A2 as any).since = seqBefore; // read the bad ones again, from the log
  await A2.connect().catch(() => {});
  await sleep(1500);
  check("重新连上后从这些消息之前开始读：不报错，读到最新", !A2.errors.length && A2.since >= A.since, `${A2.errors.map(String).slice(0, 2).join(" | ")} since=${A2.since}`);
  A2.disconnect?.();
  await A.connect();
  await stillWorks("恶意负载");

  // 2. HTTP: every route, random everything; logged in as mallory, and not logged in.
  const anon = browserLikeFetch(BASE);
  const fiveHundreds: string[] = [];
  const statuses = new Map<number, number>();
  const param = fc.oneof(fc.constantFrom(ROOM, m.name, a.name, b.name, dM.id ?? "dev", "1", "0", "-1", "abc"), hostile.map((x) => enc(String(typeof x === "object" ? JSON.stringify(x) : x)).slice(0, 300)));
  const body = fc.oneof(
    fc.dictionary(fc.constantFrom(...FIELDS), fc.oneof(hostile, fc.constantFrom(ROOM, m.name, a.name, b.name))).map((x) => JSON.stringify(x)),
    fc.jsonValue().map((x) => JSON.stringify(x)),
    fc.string({ maxLength: 200 }),
    fc.constantFrom("", "{", "null", "[]", '{"__proto__":{"admin":true}}', "x".repeat(200_000)),
  );
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...ROUTES), fc.array(param, { minLength: 4, maxLength: 4 }), body, fc.boolean(), fc.constantFrom("application/json", "text/plain", "application/octet-stream"), async ([method, path], ps, bodyText, loggedIn, ctype) => {
      let i = 0;
      const url = path.replace(/:[a-z]+/g, () => ps[i++ % ps.length]);
      const f = loggedIn ? m.http.fetch : anon.fetch;
      const res = await f(BASE + url, { method, headers: { "content-type": ctype }, body: method === "GET" ? undefined : bodyText }).catch((e) => ({ status: -1, text: async () => String(e) }) as Response);
      statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
      if (res.status >= 500 || res.status < 0) {
        const t = await res.text().catch(() => "");
        fiveHundreds.push(`${method} ${url.slice(0, 120)} (${loggedIn ? "mallory" : "未登录"}, ${ctype}, body ${JSON.stringify(bodyText.slice(0, 120))}) → ${res.status} ${t.slice(0, 200)}`);
      } else await res.arrayBuffer().catch(() => {});
    }),
    { numRuns: RUNS * 3, seed: SEED },
  );
  check(`HTTP：${RUNS * 3} 个随机请求，没有 5xx`, !fiveHundreds.length, `${fiveHundreds.length} 个：\n    ${fiveHundreds.slice(0, 8).join("\n    ")}`);
  console.log(`      状态码分布：${[...statuses].sort((x, y) => x[0] - y[0]).map(([s, n]) => `${s}×${n}`).join(" ")}`);
  const health = await fetch(`${BASE}/api/health`);
  check("HTTP 之后服务器正常（/api/health）", health.ok, String(health.status));
  await stillWorks("随机 HTTP 请求");

  // 3. Random frames on mallory's own room socket.
  M.disconnect?.();
  const wsUrl = `${BASE.replace(/^http/, "ws")}/api/rooms/${ROOM}/ws`;
  const closes: number[] = [];
  const replies: Record<string, number> = {};
  let ws: WebSocket | null = null;
  const open = async () => {
    ws = new WebSocket(wsUrl, { headers: m.http.wsHeaders() } as unknown as string[]);
    ws.onmessage = (ev) => {
      try {
        const r = JSON.parse(String(ev.data));
        const k = `${r.t}${r.error ? ":" + String(r.error).slice(0, 30) : r.reason ? ":" + r.reason : ""}`;
        replies[k] = (replies[k] ?? 0) + 1;
      } catch {}
    };
    ws.onclose = (ev) => closes.push(ev.code);
    await waitFor(() => ws!.readyState === 1 || ws!.readyState === 3, 5000);
    ws.send(JSON.stringify({ t: "hello", since: 1e15, joined: true }));
  };
  await open();
  const T = ["hello", "away", "role", "retention", "vanish", "token", "hook", "commit", "app", "x", "", "__proto__"];
  const frame = fc.oneof(
    { weight: 6, arbitrary: fc.record({ t: fc.constantFrom(...T), rest: fc.dictionary(fc.constantFrom("id", "epoch", "data", "user", "role", "days", "seconds", "since", "joined", "away", "hash", "hook", "caps", "token", "welcome", "adds", "removes", "removeDevices"), fc.oneof(hostile, fc.constantFrom("hook-0000-0000-0001", "a".repeat(64)), fc.constantFrom(a.name, b.name, m.name, "admin", "owner", A.epoch), fc.array(fc.record({ user: fc.constantFrom(a.name, b.name, m.name, "nobody"), device: fc.string() }), { maxLength: 3 }), fc.array(fc.constantFrom(a.name, b.name, m.name), { maxLength: 3 }))) }).map(({ t, rest }) => JSON.stringify({ ...rest, t })) },
    { weight: 1, arbitrary: fc.oneof(fc.string({ maxLength: 100 }), fc.constantFrom("null", "[]", "1", '"x"', "{}", "{", '{"t":null}', '{"t":{"toString":1}}')) },
  );
  let sent = 0;
  await fc.assert(
    fc.asyncProperty(frame, async (f) => {
      if (!ws || ws.readyState !== 1) await open();
      ws!.send(f);
      sent++;
      if (sent % 25 === 0) await sleep(30);
    }),
    { numRuns: RUNS * 2, seed: SEED },
  );
  await sleep(1500);
  const badCloses = closes.filter((c) => c !== 1000 && c !== 1005);
  check(`WebSocket：${sent} 个随机帧，连接没有因为服务器出错而断开`, !badCloses.length, `关闭码 ${badCloses.join(",")}`);
  // room.ts answers "internal error" when handling a frame threw.
  check("WebSocket：服务器处理每个帧都没有出错（没有 internal error）", !replies["error:internal error"], `${replies["error:internal error"]} 次`);
  console.log(`      服务器回复：${Object.entries(replies).sort((x, y) => y[1] - x[1]).slice(0, 12).map(([k, n]) => `${k}×${n}`).join("  ")}`);
  check("WebSocket 之后保留期限和定时消失设置没被普通成员改掉", JSON.stringify(A.retention) === retentionBefore, `${retentionBefore} → ${JSON.stringify(A.retention)}`);
  const hooksNow = ((await (await fetch(`${BASE}/api/rooms/${ROOM}/debug/dump`)).json()) as { hooks: unknown[] }).hooks;
  check("WebSocket 之后普通成员没能登记 Webhook", hooksNow.length === 0, JSON.stringify(hooksNow));
  await stillWorks("随机 WebSocket 帧");

  // 4. Well-framed MLS messages with garbage inside, at the current epoch.
  //    The server cannot tell (it never can read them) and stores them;
  //    everyone else must skip them, not get stuck. (A garbage *commit*
  //    the server accepted would get the group stuck: that is a known limit,
  //    docs/threat-model.md §2.3, so commits here go to a wrong epoch.)
  if (!ws || ws.readyState !== 1) await open();
  const fakeFrame = (epoch: number, kind: "app" | "commit", body: Uint8Array) =>
    toB64(encode(mlsMessageEncoder, {
      version: protocolVersions.mls10,
      wireformat: wireformats.mls_private_message,
      privateMessage: { groupId: A.state!.groupContext.groupId, epoch: BigInt(epoch), contentType: kind === "app" ? contentTypes.application : contentTypes.commit, authenticatedData: new Uint8Array(), encryptedSenderData: body.subarray(0, 20), ciphertext: body },
    } as never));
  const undecBefore = A.stats.undecryptable;
  const garbage = await fc.sample(fc.uint8Array({ minLength: 0, maxLength: 400 }), { numRuns: 20, seed: SEED });
  for (const g of garbage) {
    ws!.send(JSON.stringify({ t: "app", id: crypto.randomUUID(), epoch: A.epoch, data: fakeFrame(A.epoch, "app", g) }));
    ws!.send(JSON.stringify({ t: "commit", id: crypto.randomUUID(), epoch: A.epoch + 7, data: fakeFrame(A.epoch + 7, "commit", g) }));
  }
  check("乱码 MLS 消息：alice 全部跳过", await waitFor(() => A.stats.undecryptable >= undecBefore + garbage.length), `${A.stats.undecryptable - undecBefore}/${garbage.length}`);
  await stillWorks("乱码 MLS 消息");
  ws!.close();

  const health2 = await fetch(`${BASE}/api/health`);
  check("最后服务器正常", health2.ok);
  for (const x of [A, B]) x.disconnect?.();
  console.log(failures ? `\n${failures} 项失败（FUZZ_SEED=${SEED}）` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
