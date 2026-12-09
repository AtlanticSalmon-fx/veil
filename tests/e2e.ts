// End-to-end test: accounts (passkey + recovery key), key package pool, and
// 3 members in a real room Durable Object (wrangler dev / workerd).
// Run: npm run dev  (in another shell), then npm test
import { VeilClient } from "../src/client/veil.ts";
import * as account from "../src/client/account.ts";
import http from "node:http";
import https from "node:https";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUN = Date.now().toString(36);
const ROOM = `poc-${RUN}`;
// User names are global in the directory, so make them unique per run.
const N = (n: string) => `${n}-${RUN}`;
let failures = 0;
const results: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
  console.log(results[results.length - 1]);
}

async function waitFor(cond: () => boolean, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

const texts = (c: VeilClient) => new Set(c.messages.map((m) => `${m.sender}:${m.text}`));
const same = (cs: VeilClient[]) => {
  const fps = new Set(cs.map((c) => `${c.epoch}/${c.fingerprint}`));
  return fps.size === 1;
};

/** A person: their phone (authenticator), their browser (cookie jar), and their account. */
async function person(name: string) {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  const acct = await account.register(api, name);
  return { name, authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const clientFor = (p: Person, room = ROOM) =>
  new VeilClient({ name: p.name, baseUrl: BASE, room, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders });

/** HTTP status of a WebSocket upgrade attempt (fetch cannot send Upgrade). */
function wsStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).request(url, {
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    req.on("response", (r) => (resolve(r.statusCode!), r.resume()));
    req.on("upgrade", (r, sock) => (resolve(r.statusCode!), sock.destroy()));
    req.on("error", reject);
    req.end();
  });
}

async function accountTests() {
  // A. Register: passkey + 24-word recovery key; session cookie is locked down.
  const http = browserLikeFetch(BASE);
  const authn = new SoftAuthenticator(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  let setCookie = "";
  const spy: typeof fetch = async (i, init) => {
    const r = await http.fetch(i, init);
    setCookie = r.headers.getSetCookie().join() || setCookie;
    return r;
  };
  const erin = await account.register({ ...api, fetch: spy }, N("erin"));
  const words = erin.phrase.split(" ").length;
  const meA = await account.me(api);
  check(
    "注册：passkey + 24 词恢复密钥，登录态写进 HttpOnly Cookie",
    words === 24 && meA?.name === erin.name && /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie) && /Path=\//.test(setCookie),
    `恢复密钥 ${words} 词；Cookie 属性：${setCookie.split(";").slice(1).map((s) => s.trim()).join(", ")}`,
  );

  // B. Same name again is refused.
  let dup = "";
  try {
    await account.register({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: new SoftAuthenticator(BASE) }, erin.name);
  } catch (e) {
    dup = String((e as account.ApiError).status);
  }
  check("同名重复注册被拒（409）", dup === "409", `status=${dup}`);

  // C. Without a session nothing but login works.
  const anon = browserLikeFetch(BASE).fetch;
  const codes = await Promise.all([
    anon(`${BASE}/api/users/${erin.name}`).then((r) => r.status),
    anon(`${BASE}/api/keypackages`).then((r) => r.status),
    anon(`${BASE}/api/keypackages/${erin.name}/claim`, { method: "POST" }).then((r) => r.status),
    wsStatus(`${BASE}/api/rooms/${ROOM}/ws`),
  ]);
  check("未登录访问目录 / KeyPackage / WebSocket 都是 401", codes.every((c) => c === 401), codes.join(","));

  // D. Cross-site request with a valid cookie is refused.
  const evil = await fetch(`${BASE}/api/keypackages`, {
    method: "DELETE",
    headers: { cookie: [...http.jar].map(([k, v]) => `${k}=${v}`).join("; "), origin: "https://evil.example" },
  });
  check("跨站请求（Origin 不符）即使带着 Cookie 也被拒（403）", evil.status === 403, `status=${evil.status}`);

  // E. Logout kills the session server-side, not just the cookie.
  const stolen = [...http.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  await account.logout(api);
  const after = await fetch(`${BASE}/api/keypackages`, { headers: { cookie: stolen } });
  check("退出后旧 Cookie 失效", (await account.me(api)) === null && after.status === 401, `旧 Cookie 访问接口 → ${after.status}`);

  // F. Log in again with the passkey on a fresh browser.
  const http2 = browserLikeFetch(BASE);
  const name = await account.login({ baseUrl: BASE, fetch: http2.fetch, authenticator: authn });
  check("用 passkey 重新登录", name === erin.name && (await account.me({ baseUrl: BASE, fetch: http2.fetch }))?.name === erin.name, name);

  // G. Passkey without user verification (no PIN / biometrics) is refused.
  let uv = "";
  try {
    await account.register({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: new SoftAuthenticator(BASE, false) }, N("noUV".toLowerCase()));
  } catch (e) {
    uv = String((e as account.ApiError).status);
  }
  check("没有用户验证（指纹 / PIN）的 passkey 被拒", uv === "400", `status=${uv}`);

  // H. Lost phone: recover with the 24 words, on a new authenticator.
  const newPhone = new SoftAuthenticator(BASE);
  const http3 = browserLikeFetch(BASE);
  const api3 = { baseUrl: BASE, fetch: http3.fetch, authenticator: newPhone };
  const wrong = await account.recover(api3, erin.name, (await person(N("frank"))).phrase).then(() => "ok", (e) => String(e.status));
  const rec = await account.recover(api3, erin.name, erin.phrase);
  const meH = await account.me(api3);
  const sameKey = meH?.identityKey === meA?.identityKey;
  const unlocked = await account.unlockWithPhrase(erin.phrase, meH!.identityKey).then(() => true, () => false);
  const relogin = await account.login({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: newPhone });
  check(
    "丢了 passkey：用 24 词找回，绑定新 passkey，身份密钥不变",
    wrong === "403" && rec.name === erin.name && sameKey && unlocked && relogin === erin.name,
    `别人的恢复密钥 → ${wrong}；找回后身份公钥一致=${sameKey}；新 passkey 可登录=${relogin === erin.name}`,
  );

  // I. Debug endpoint follows VEIL_DEBUG (on for npm run dev, off when deployed).
  const dbg = await fetch(`${BASE}/api/rooms/${ROOM}/debug/dump`);
  const expectDebug = process.env.VEIL_EXPECT_DEBUG !== "0";
  check(`调试接口${expectDebug ? "仅在本地开发开启" : "在线上关闭（404）"}`, expectDebug ? dbg.ok : dbg.status === 404, `status=${dbg.status}`);
}

async function main() {
  await accountTests();

  const people = await Promise.all(["alice", "bob", "carol"].map((n) => person(N(n))));
  const [pAlice, pBob, pCarol] = people;
  const all = people.map((p) => clientFor(p));
  const [alice, bob, carol] = all;

  // 1. Setup: create group, add 2 members via the room.
  let t = performance.now();
  for (const c of all) await c.init();
  const counts = await Promise.all(people.map((p) => p.http.fetch(`${BASE}/api/keypackages`).then((r) => r.json())));
  check("每人登录后在 D1 预存 5 个 KeyPackage", counts.every((c: any) => c.count === 5), counts.map((c: any) => c.count).join(","));
  for (const c of all) await c.connect();
  await alice.createGroup(ROOM);
  await alice.add(N("bob"));
  await alice.add(N("carol"));
  const joined = await waitFor(() => bob.epoch === 2 && carol.epoch === 2);
  check("3 人建群（创建 + 两次 Add/Welcome）", joined && same(all), `epoch=${alice.epoch} 用时 ${(performance.now() - t).toFixed(0)}ms`);

  // 2. Basic messaging.
  await alice.sendText("hi from alice");
  await bob.sendText("hi from bob");
  await carol.sendText("hi from carol");
  const got = await waitFor(() => all.every((c) => c.messages.length === 3));
  check("三人互相收发加密消息", got, all.map((c) => `${c.name}:${c.messages.length}`).join(" "));

  // 3. Concurrent commits: everybody rotates keys at the same moment.
  t = performance.now();
  const ROUNDS = 10;
  for (let i = 0; i < ROUNDS; i++) await Promise.all(all.map((c) => c.rotate()));
  await Promise.all(all.map((c) => c.idle()));
  await waitFor(() => same(all));
  const rejects = all.reduce((n, c) => n + c.stats.commitRejects, 0);
  check(
    `并发提交 ${ROUNDS} 轮 × 3 人同时换密钥`,
    same(all) && alice.epoch === 2 + ROUNDS * 3,
    `最终 epoch=${alice.epoch}（期望 ${2 + ROUNDS * 3}），被拒后重试 ${rejects} 次，指纹一致=${same(all)}，用时 ${(performance.now() - t).toFixed(0)}ms`,
  );

  // 4. Chaos: random interleaving of messages and commits.
  t = performance.now();
  const sent: string[] = [];
  const ops: Promise<unknown>[] = [];
  for (let i = 0; i < 60; i++) {
    const c = all[Math.floor(Math.random() * 3)];
    if (Math.random() < 0.3) ops.push(c.rotate());
    else {
      const s = `chaos-${i}`;
      sent.push(`${c.name}:${s}`);
      ops.push(c.sendText(s));
    }
    if (Math.random() < 0.3) await new Promise((r) => setTimeout(r, Math.random() * 15));
  }
  await Promise.all(ops);
  const chaosOk = await waitFor(() =>
    all.every((c) => sent.every((s) => texts(c).has(s))) && same(all),
  );
  const appRejects = all.reduce((n, c) => n + c.stats.appRejects, 0);
  check(
    "随机交错 60 个操作（消息 + 提交混发）",
    chaosOk,
    `所有消息都送达且三方状态一致；消息因 epoch 变化被退回重加密 ${appRejects} 次；用时 ${(performance.now() - t).toFixed(0)}ms`,
  );

  // 5. Offline catch-up.
  bob.disconnect();
  await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 5; i++) await alice.sendText(`while-bob-away-${i}`);
  await carol.rotate();
  await alice.rotate();
  await carol.sendText("after rotations");
  await waitFor(() => alice.messages.some((m) => m.text === "after rotations"));
  await bob.connect();
  const caught = await waitFor(() => texts(bob).has(`${N("carol")}:after rotations`) && same(all));
  check("掉线重连后补拉（5 条消息 + 2 次换密钥）", caught, `bob epoch=${bob.epoch}`);

  // 6. Persist + restore client state (what IndexedDB would hold).
  const bytes = alice.exportState();
  alice.importState(bytes);
  await alice.sendText("after restore");
  const restored = await waitFor(() => texts(bob).has(`${N("alice")}:after restore`) && texts(carol).has(`${N("alice")}:after restore`));
  check("群状态序列化/恢复后继续使用", restored, `状态大小 ${bytes.length} 字节`);

  // 7. Server stores only ciphertext. With the debug dump (local dev) we read
  // the DO's tables directly; in production we read the same log through the
  // WebSocket backlog, which is everything the server hands out.
  const mallory = await person(N("mallory"));
  const backlog = await new Promise<any[]>((res) => {
    const w = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${ROOM}/ws`, { headers: mallory.http.wsHeaders() } as any);
    w.onopen = () => w.send(JSON.stringify({ t: "hello", since: 0 }));
    w.onmessage = (e) => {
      const m = JSON.parse(e.data as string);
      if (m.t === "backlog") (w.close(), res(m.items));
    };
  });
  const dumpRes = await fetch(`${BASE}/api/rooms/${ROOM}/debug/dump`);
  const dump = dumpRes.ok ? await dumpRes.json() : { log: backlog };
  const blob = JSON.stringify(dump);
  const decoded = (dump.log as { data: string }[]).map((r) => atob(r.data)).join("");
  const leaks = ["hi from", "chaos-", "while-bob-away", "after restore"].filter((s) => blob.includes(s) || decoded.includes(s));
  check(
    "服务端只存密文",
    leaks.length === 0 && dump.log.length > 0,
    `${dumpRes.ok ? "调试接口" : "WebSocket 补拉"}：日志 ${dump.log.length} 条，明文命中 ${leaks.length}`,
  );

  // 8. Remove a member: they must not read later messages.
  await alice.remove(N("carol"));
  await waitFor(() => carol.removed && bob.members.length === 2);
  await alice.sendText("secret after carol left");
  await waitFor(() => texts(bob).has(`${N("alice")}:secret after carol left`));
  check(
    "移除成员后对方读不到新消息",
    carol.removed && texts(bob).has(`${N("alice")}:secret after carol left`) && !texts(carol).has(`${N("alice")}:secret after carol left`),
    `成员=${alice.members.join(",")}`,
  );

  // 9. Server refuses a frame whose MLS header lies about the epoch.
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${ROOM}/ws`, { headers: mallory.http.wsHeaders() } as any);
  const reply = await new Promise<any>((res) => {
    ws.onopen = () => {
      ws.send(JSON.stringify({ t: "hello", user: N("alice"), since: 1e9 }));
      const real = dump.log.find((r: any) => r.kind === "commit");
      ws.send(JSON.stringify({ t: "commit", id: "x", epoch: alice.epoch, data: real.data }));
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data as string);
      if (m.t !== "backlog") res(m);
    };
  });
  ws.close();
  check("服务端拒绝 epoch 与 MLS 头不符的旧提交（重放）", reply.t === "error", JSON.stringify(reply));

  // 10. Late joiner while traffic is flowing (grace window + pre-join skip).
  const pDave = await person(N("dave"));
  const dave = clientFor(pDave);
  await dave.init();
  await dave.connect();
  const spam = Array.from({ length: 20 }, (_, i) => bob.sendText(`during-join-${i}`));
  await alice.add(N("dave"));
  await Promise.all(spam);
  // A message bob encrypts before he has processed the Add is (correctly)
  // not readable by dave, so bob first waits until he sees dave.
  await waitFor(() => bob.members.includes(dave.name));
  await bob.sendText("welcome dave");
  const daveOk = await waitFor(() => texts(dave).has(`${N("bob")}:welcome dave`) && same([alice, bob, dave]));
  check("新成员在消息洪流中加入", daveOk, `dave 跳过加入前的消息 ${dave.stats.skippedPreJoin} 条，三方一致=${same([alice, bob, dave])}`);

  // 10b. The socket speaks as its session user, whatever the client claims:
  // mallory says hello as dave but must not get dave's Welcome.
  const ws2 = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${ROOM}/ws`, { headers: mallory.http.wsHeaders() } as any);
  const got2: string[] = [];
  await new Promise<void>((res) => {
    ws2.onopen = () => ws2.send(JSON.stringify({ t: "hello", user: pDave.name, since: 0 }));
    ws2.onmessage = (e) => {
      const m = JSON.parse(e.data as string);
      got2.push(m.t);
      if (m.t === "backlog") res();
    };
  });
  ws2.close();
  check("WebSocket 身份来自登录会话：自称别人拿不到对方的 Welcome", !got2.includes("welcome"), `收到 ${got2.join(",")}`);

  // 11. Key package pool: single use, refs agree, joiner tops up.
  const claim = (p: Person, who: string) =>
    p.http.fetch(`${BASE}/api/keypackages/${who}/claim`, { method: "POST" }).then((r) => ({ status: r.status, ref: r.headers.get("x-key-package-ref") }));
  const daveCount = await pDave.http.fetch(`${BASE}/api/keypackages`).then((r) => r.json() as any);
  const c1 = await claim(pAlice, pBob.name);
  const c2 = await claim(pAlice, pBob.name);
  const bobRefs = new Set([...(bob as any).kps.keys()]);
  check(
    "KeyPackage 单次使用：两次领取拿到不同的包，服务端算的 ref 与客户端一致",
    c1.status === 200 && c2.status === 200 && c1.ref !== c2.ref && bobRefs.has(c1.ref!) && bobRefs.has(c2.ref!),
    `ref1=${c1.ref?.slice(0, 8)} ref2=${c2.ref?.slice(0, 8)}`,
  );
  check("新成员入群用掉一个后自动补满 5 个", daveCount.count === 5 || (await waitFor(() => dave.keyPackagesHeld === 5)), `dave 剩 ${daveCount.count}`);
  await pBob.http.fetch(`${BASE}/api/keypackages`, { method: "DELETE" });
  const none = await claim(pAlice, pBob.name);
  check("对方没有可用 KeyPackage 时返回 404", none.status === 404, `status=${none.status}`);
  const big = await bob.publishKeyPackages(20).then(() => bob.publishKeyPackages(20)).then(() => bob.publishKeyPackages(20));
  check("每人最多预存 50 个 KeyPackage", big.status === 409, `第 3 批 status=${big.status}`);

  // 12. Server refuses a key package in someone else's name: mallory, logged
  // in as herself, uploads key packages whose credential says "bob".
  const impostor = new VeilClient({ name: pBob.name, baseUrl: BASE, room: ROOM, identityKey: mallory.keyPair, fetch: mallory.http.fetch });
  await impostor.init();
  const kpStatus = (await impostor.publishKeyPackages(1)).status;
  // ...and mallory cannot slip her own key package into bob's pool either.
  const own = clientFor(mallory);
  await own.init();
  const malloryRefs = new Set([...(own as any).kps.keys()]);
  const stolen = await claim(pAlice, pBob.name);
  check(
    "用别人的名字上传 KeyPackage 被服务端拒绝（403）",
    kpStatus === 403 && impostor.keyPackagesHeld === 0 && !malloryRefs.has(stolen.ref!),
    `status=${kpStatus}`,
  );

  // 12b. A key package whose signature does not verify (tampered) is refused.
  const { encode, keyPackageEncoder } = await import("ts-mls");
  const good = encode(keyPackageEncoder, (await (own as any).newKeyPackage()).publicPackage);
  const bad = good.slice();
  bad[10] ^= 1; // inside the init key, covered by the signature
  const tampered = await mallory.http.fetch(`${BASE}/api/keypackages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyPackages: [Buffer.from(bad).toString("base64")] }),
  });
  check("被篡改（签名不对）的 KeyPackage 被拒", tampered.status === 403, `status=${tampered.status} ${await tampered.text()}`);

  // 13. Clients refuse forged credentials even if the server were malicious.
  const auth = (alice as any).authService;
  const forgedLeaf = (await (impostor as any).newKeyPackage()).publicPackage.leafNode;
  const realBob = [...(bob as any).kps.values()][0].publicPackage.leafNode;
  const r1 = await auth.validateCredentialBatch([[{ credential: forgedLeaf.credential, signaturePublicKey: forgedLeaf.signaturePublicKey }]]);
  const r2 = await auth.validateCredentialBatch([[{ credential: realBob.credential, signaturePublicKey: forgedLeaf.signaturePublicKey }]]);
  const r3 = await auth.validateCredentialBatch([[{ credential: realBob.credential, signaturePublicKey: realBob.signaturePublicKey }]]);
  check(
    "客户端校验：伪造身份 / 盗用证书配别的设备密钥都被拒",
    r1.kind === "error" && r2.kind === "error" && r3.kind === "ok",
    `伪造=${r1.error}；盗用证书=${r2.error}；真 bob=${r3.kind}`,
  );

  all.push(dave);
  const errs = all.flatMap((c) => c.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));

  for (const c of all) c.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
