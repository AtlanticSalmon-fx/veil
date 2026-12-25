// End-to-end test: accounts (passkey + recovery key), key package pool, and
// 3 members in a real room Durable Object (wrangler dev / workerd).
// Run: npm run dev  (in another shell), then npm test
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { decryptFile } from "../src/client/files.ts";
import { fileBucket } from "../src/shared/pad.ts";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUN = Date.now().toString(36);
// Rooms get random ids from the server; tests that only need "some room id" use this.
const SOME_ROOM = `nosuchroom-${RUN}`;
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
/** This person's browser: one device with its own (in-memory) store. */
const deviceFor = (p: Person, store = new MemoryStore()) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store });
const clientFor = (d: VeilDevice, room: string) => new VeilClient({ device: d, room });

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
    wsStatus(`${BASE}/api/rooms/${SOME_ROOM}/ws`),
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
  // A recovery key nobody registered finds no account.
  const { newRecoveryPhrase } = await import("../src/shared/recovery.ts");
  const wrong = await account.recover(api3, newRecoveryPhrase()).then(() => "ok", (e) => String(e.status));
  const rec = await account.recover(api3, erin.phrase);
  const meH = await account.me(api3);
  const sameKey = meH?.identityKey === meA?.identityKey;
  const unlocked = await account.unlockWithPhrase(erin.phrase, meH!.identityKey).then(() => true, () => false);
  const relogin = await account.login({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: newPhone });
  check(
    "丢了 passkey：用 24 词找回，绑定新 passkey，身份密钥不变",
    wrong === "404" && rec.name === erin.name && sameKey && unlocked && relogin === erin.name,
    `没注册过的恢复密钥 → ${wrong}；找回后身份公钥一致=${sameKey}；新 passkey 可登录=${relogin === erin.name}`,
  );

  // I. Debug endpoint follows VEIL_DEBUG (on for npm run dev, off when deployed).
  const dbg = await fetch(`${BASE}/api/rooms/${SOME_ROOM}/debug/dump`);
  const expectDebug = process.env.VEIL_EXPECT_DEBUG !== "0";
  check(`调试接口${expectDebug ? "仅在本地开发开启" : "在线上关闭（404）"}`, expectDebug ? dbg.ok : dbg.status === 404, `status=${dbg.status}`);
}

/** Raw socket as `p` into `room`: returns what the server sends up to the backlog. */
function rawSocket(p: Person, room: string, onOpen: (w: WebSocket) => void = (w) => w.send(JSON.stringify({ t: "hello", since: 0 }))) {
  const w = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${room}/ws`, { headers: p.http.wsHeaders() } as any);
  w.onopen = () => onOpen(w);
  return w;
}

async function main() {
  await accountTests();

  const people = await Promise.all(["alice", "bob", "carol"].map((n) => person(N(n))));
  const [pAlice, pBob, pCarol] = people;
  const devices = people.map((p) => deviceFor(p));
  const [dAlice, dBob, dCarol] = devices;

  // 1. Setup: alice creates a room on the server, starts the MLS group, adds 2.
  let t = performance.now();
  for (const d of devices) await d.init();
  const counts = await Promise.all(people.map((p) => p.http.fetch(`${BASE}/api/keypackages`).then((r) => r.json())));
  check("每人登录后在 D1 预存 5 个 KeyPackage", counts.every((c: any) => c.count === 5), counts.map((c: any) => c.count).join(","));
  const ROOM = await dAlice.createRoom();
  const all = devices.map((d) => clientFor(d, ROOM));
  const [alice, bob, carol] = all;
  for (const c of all) await c.init();
  await alice.connect();
  await alice.createGroup("测试群");
  // bob and carol are not members yet: the room refuses them.
  const early = await wsStatus(`${BASE}/api/rooms/${ROOM}/ws`, pBob.http.wsHeaders());
  await alice.add(N("bob"));
  await alice.add(N("carol"));
  await bob.connect();
  await carol.connect();
  const joined = await waitFor(() => bob.epoch === 2 && carol.epoch === 2);
  check("3 人建群（建房间 + 创建 + 两次 Add/Welcome）", joined && same(all), `epoch=${alice.epoch} 用时 ${(performance.now() - t).toFixed(0)}ms`);
  check("被加之前连不上房间（403）", early === 403, `status=${early}`);
  const named = await waitFor(() => bob.groupName === "测试群" && carol.groupName === "测试群");
  check("群名在加密消息里传给新成员（服务端看不到）", named, `bob 看到「${bob.groupName}」，carol 看到「${carol.groupName}」`);
  const lists = await Promise.all(devices.map((d) => d.listRooms()));
  check(
    "群列表：每人都能列出这个群，群主是 alice",
    lists.every((l) => l.some((r) => r.id === ROOM)) && lists[0].find((r) => r.id === ROOM)?.role === "owner" && lists[1].find((r) => r.id === ROOM)?.role === "member",
    lists.map((l, i) => `${people[i].name.split("-")[0]}:${l.find((r) => r.id === ROOM)?.role}`).join(" "),
  );

  // 2. Basic messaging.
  await alice.sendText("hi from alice");
  await bob.sendText("hi from bob");
  await carol.sendText("hi from carol");
  const got = await waitFor(() => all.every((c) => c.messages.filter((m) => m.kind === "text").length === 3));
  check("三人互相收发加密消息", got, all.map((c) => `${c.name}:${c.messages.filter((m) => m.kind === "text").length}`).join(" "));
  const notes = carol.messages.filter((m) => m.kind === "system").map((m) => m.text);
  check("新成员时间线里有「加入前的消息看不到」提示", notes.some((n) => n.includes("加入之前的消息看不到")), notes.join(" / "));

  // 2b. Encrypted attachments: encrypted in the sender's client, ciphertext in
  // R2, key inside the MLS message.
  const plain = new Uint8Array(randomBytes(300_000));
  plain.set(new TextEncoder().encode("VEIL-PLAINTEXT-MARKER"), 1000);
  t = performance.now();
  const ref = await alice.sendFile(plain, "报告.pdf", "application/pdf");
  const gotFile = await waitFor(() => [bob, carol].every((c) => c.messages.some((m) => m.kind === "file" && m.file?.id === ref.id)));
  const fileMsg = bob.messages.find((m) => m.file?.id === ref.id);
  const [bobBytes, carolBytes] = await Promise.all([bob.fetchFile(fileMsg!.file!), carol.fetchFile(fileMsg!.file!)]);
  const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
  check(
    "加密附件：发出后其他成员收到消息，下载解密后和原文件一致",
    gotFile && fileMsg?.text === "报告.pdf" && fileMsg.file?.mime === "application/pdf" && eq(bobBytes, plain) && eq(carolBytes, plain),
    `300KB，上传到对方可解 ${(performance.now() - t).toFixed(0)}ms`,
  );
  check("发送方自己的时间线里也有这个附件", alice.messages.some((m) => m.kind === "file" && m.file?.id === ref.id));
  const raw = new Uint8Array(await (await pBob.http.fetch(`${BASE}/api/rooms/${ROOM}/files/${ref.id}`)).arrayBuffer());
  const marker = Buffer.from(raw).includes(Buffer.from("VEIL-PLAINTEXT-MARKER"));
  check("服务端存的附件是密文（长度 = 原文补齐到档位 + 16 字节 GCM 标签，找不到原文片段）", raw.length === fileBucket(plain.length + 1) + 16 && !marker && !eq(raw.subarray(0, 100), plain.subarray(0, 100)), `${raw.length} 字节`);
  const flipped = raw.slice();
  flipped[5000] ^= 1;
  const tamperErr = await decryptFile(ref, flipped).then(() => "ok", (e) => String(e.message));
  const wrongKey = await decryptFile({ ...ref, key: Buffer.alloc(32, 7).toString("base64") }, raw).then(() => "ok", (e) => String(e.message));
  check("附件被改动一个比特或用错密钥都解不开", tamperErr !== "ok" && wrongKey !== "ok", tamperErr);
  const pEve = await person(N("eve"));
  const eveGet = await pEve.http.fetch(`${BASE}/api/rooms/${ROOM}/files/${ref.id}`).then((r) => r.status);
  const evePut = await pEve.http.fetch(`${BASE}/api/rooms/${ROOM}/files`, { method: "POST", body: new Uint8Array(10) }).then((r) => r.status);
  const anonGet = await fetch(`${BASE}/api/rooms/${ROOM}/files/${ref.id}`).then((r) => r.status);
  check("不是群成员不能下载或上传附件，未登录也不行", eveGet === 403 && evePut === 403 && anonGet === 401, `eve 下载=${eveGet} 上传=${evePut}；未登录=${anonGet}`);
  const bigUp = await pBob.http.fetch(`${BASE}/api/rooms/${ROOM}/files`, { method: "POST", body: new Uint8Array(fileBucket(25 * 1024 * 1024 + 1) + 17) }).then((r) => r.status);
  const xsite = await fetch(`${BASE}/api/rooms/${ROOM}/files`, { method: "POST", body: new Uint8Array(10), headers: { cookie: pBob.http.wsHeaders().cookie, origin: "https://evil.example" } }).then((r) => r.status);
  check("超过 25MB 的附件被拒（413），跨站上传被拒（403）", bigUp === 413 && xsite === 403, `大文件=${bigUp}；跨站=${xsite}`);

  // @AI answers: posted by the asker, encrypted like any message, and they
  // carry which messages were shared with the model.
  const bobMsg = alice.messages.find((m) => m.kind === "text" && m.sender === N("bob"))!;
  const offErr = await alice.sendAiAnswer("x", { model: "m", question: "", shared: [] }).then(() => "ok", (e) => e.message);
  const bobToggle = await bob.setAiEnabled(true).then(() => "ok", (e) => e.message);
  // A modified client sending the settings anyway is ignored by everyone.
  await (bob as any).enqueue(() => (bob as any).sendAppNow({ type: "settings", ai: true, ts: Date.now() }));
  await bob.sendText("after forged settings");
  await waitFor(() => texts(carol).has(`${N("bob")}:after forged settings`) && texts(alice).has(`${N("bob")}:after forged settings`));
  const forgedIgnored = all.every((c) => !c.aiEnabled);
  await alice.setAiEnabled(true);
  const enabled = await waitFor(() => all.every((c) => c.aiEnabled));
  check(
    "@AI 开关：默认关闭、关闭时发不出；只有群主能开，别人伪造的设置被忽略",
    offErr.includes("没有开启") && bobToggle.includes("只有群主") && forgedIgnored && enabled && carol.messages.some((m) => m.text === "群主开启了本群的 @AI"),
    `${offErr} / ${bobToggle}`,
  );
  await alice.sendAiAnswer("AI-ANSWER-MARKER 这是回答", { model: "claude-opus-5-5", question: "总结一下", shared: [bobMsg.id] });
  const gotAi = await waitFor(() => all.every((c) => c.messages.some((m) => m.kind === "ai" && m.text.startsWith("AI-ANSWER-MARKER"))));
  const aiAt = (c: VeilClient) => c.messages.find((m) => m.kind === "ai");
  check(
    "@AI 回答：加密发到群里，所有人看到模型名、提问和被分享的消息",
    gotAi && all.every((c) => aiAt(c)?.sender === N("alice") && aiAt(c)?.ai?.model === "claude-opus-5-5" && aiAt(c)?.ai?.question === "总结一下" && aiAt(c)?.ai?.shared[0] === bobMsg.id) &&
      [bob, carol].every((c) => c.messages.some((m) => m.id === bobMsg.id)),
    `被分享的消息 id ${bobMsg.id}`,
  );

  // Workers AI through this deployment (dev answers from a canned stream).
  const info = await (await pBob.http.fetch(`${BASE}/api/ai`)).json();
  const aiPost = (who: Person, headers: Record<string, string> = {}) =>
    who.http.fetch(`${BASE}/api/rooms/${ROOM}/ai`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ system: "s", user: "bob asks:\n你好" }),
    });
  const wres = await aiPost(pBob);
  const wbody = await wres.text();
  const streamed = wbody.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).text).join("");
  const eveAi = (await aiPost(pEve)).status;
  const anonAi = await fetch(`${BASE}/api/rooms/${ROOM}/ai`, { method: "POST", body: "{}" }).then((r) => r.status);
  check(
    "Workers AI：群成员不用 Key 就能问（流式），非成员和未登录被拒",
    (info.available ? wres.ok && (process.env.VEIL_EXPECT_DEBUG === "0" ? streamed.length > 0 : streamed.includes("收到「你好」")) && eveAi === 403 : wres.status === 404) && anonAi === 401,
    `available=${info.available} model=${info.model} 回答「${streamed}」 eve=${eveAi} 未登录=${anonAi}`,
  );

  // Shared key: the owner sets it once, members receive it inside MLS.
  const bobTeam = await bob.setTeamAi({ provider: "anthropic", baseUrl: "", model: "m", apiKey: "sk-x" }).then(() => "ok", (e) => e.message);
  await alice.setTeamAi({ provider: "anthropic", baseUrl: "", model: "claude-sonnet-5-5", apiKey: "sk-team-1-SECRET" });
  const teamGot = await waitFor(() => [bob, carol].every((c) => c.teamAi?.apiKey === "sk-team-1-SECRET" && c.teamAi.model === "claude-sonnet-5-5"));
  await alice.setTeamAi({ provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-6.2-sol", apiKey: "sk-team-2" });
  const teamChanged = await waitFor(() => [bob, carol].every((c) => c.teamAi?.apiKey === "sk-team-2" && c.teamAi.provider === "openai"));
  check(
    "群主设置共享 AI Key：加密发给所有成员，可以更换；别人不能设",
    bobTeam.includes("只有群主") && teamGot && teamChanged && carol.messages.some((m) => m.text.includes("设置了本群共享的 AI Key")),
    bobTeam,
  );

  // The same key, another address: members' questions (and the messages
  // they tick) would go somewhere else from now on, so the note says where.
  const sysOf = (c: typeof carol) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);
  const setNote = sysOf(carol).filter((x) => x.includes("设置了本群共享的 AI Key")).at(-1) ?? "";
  await alice.setTeamAi({ provider: "openai", baseUrl: "https://relay.example/v1", model: "gpt-6.2-sol", apiKey: "sk-team-2" });
  await waitFor(() => [bob, carol].every((c) => c.teamAi?.baseUrl === "https://relay.example/v1"));
  const movedNote = sysOf(carol).at(-1) ?? "";
  await alice.setTeamAi({ provider: "openai", baseUrl: "https://relay.example/v1", model: "gpt-6-luna", apiKey: "sk-team-2" });
  await waitFor(() => [bob, carol].every((c) => c.teamAi?.model === "gpt-6-luna"));
  const modelNote = sysOf(carol).at(-1) ?? "";
  check(
    "共享 AI Key：设置时写明提问发往哪里；只换接口地址也会提示新地址，不说成换模型",
    setNote.includes("api.openai.com") && movedNote.includes("relay.example") && movedNote.includes("接口地址") && modelNote.includes("AI 模型改成了 gpt-6-luna"),
    `${setNote} | ${movedNote} | ${modelNote}`,
  );

  // 3. Concurrent commits: everybody rotates keys at the same moment.
  t = performance.now();
  const ROUNDS = 10;
  const e0 = alice.epoch;
  for (let i = 0; i < ROUNDS; i++) await Promise.all(all.map((c) => c.rotate()));
  await Promise.all(all.map((c) => c.idle()));
  await waitFor(() => same(all));
  const rejects = all.reduce((n, c) => n + c.stats.commitRejects, 0);
  check(
    `并发提交 ${ROUNDS} 轮 × 3 人同时换密钥`,
    same(all) && alice.epoch === e0 + ROUNDS * 3,
    `最终 epoch=${alice.epoch}（期望 ${e0 + ROUNDS * 3}），被拒后重试 ${rejects} 次，指纹一致=${same(all)}，用时 ${(performance.now() - t).toFixed(0)}ms`,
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

  // 6. "Reload the page": a fresh client on the same device and store picks
  // up the saved group state, read position and history (own messages too).
  await alice.flush();
  alice.disconnect();
  const before = alice.messages.length;
  const alice2 = clientFor(dAlice, ROOM);
  await alice2.init();
  await alice2.connect();
  all[0] = alice2;
  const ownKept = texts(alice2).has(`${N("alice")}:hi from alice`);
  await alice2.sendText("after reload");
  const restored = await waitFor(() => texts(bob).has(`${N("alice")}:after reload`) && texts(carol).has(`${N("alice")}:after reload`));
  check(
    "刷新后从本地恢复群状态和聊天记录，继续收发",
    restored && ownKept && alice2.messages.length >= before && alice2.stats.processed === 0 && same(all),
    `本地恢复 ${before} 条记录（含自己发的）；重连后无需重放旧消息（处理 ${alice2.stats.processed} 条）`,
  );
  // A second browser of the same person (its own session): it is a device of
  // its own, and the two devices' key packages are kept apart.
  const kpBefore = await pAlice.http.fetch(`${BASE}/api/keypackages`).then((r) => r.json() as any);
  const httpB = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: httpB.fetch, authenticator: pAlice.authn });
  const dAliceB = new VeilDevice({ name: pAlice.name, baseUrl: BASE, identityKey: pAlice.keyPair, fetch: httpB.fetch, wsHeaders: httpB.wsHeaders });
  await dAliceB.init();
  const kpAfter = await pAlice.http.fetch(`${BASE}/api/keypackages`).then((r) => r.json() as any);
  const kpB = await httpB.fetch(`${BASE}/api/keypackages`).then((r) => r.json() as any);
  check(
    "换一个浏览器登录：新浏览器是一台新设备，两台设备各有自己的 KeyPackage，互不删除",
    dAliceB.id !== dAlice.id && kpB.count === 5 && kpB.refs.every((r: string) => dAliceB.kps.has(r)) &&
      kpAfter.count === 5 && kpAfter.refs.every((r: string) => kpBefore.refs.includes(r)),
    `第一台 ${kpAfter.count} 个（没变），第二台 ${kpB.count} 个`,
  );

  // 7. Server stores only ciphertext. With the debug dump (local dev) we read
  // the DO's tables directly; in production we read the same log through the
  // WebSocket backlog (as bob, a member), which is everything the server hands out.
  const mallory = await person(N("mallory"));
  const dMallory = deviceFor(mallory);
  await dMallory.init();
  const backlog = await new Promise<any[]>((res) => {
    const w = rawSocket(pBob, ROOM, (w) => w.send(JSON.stringify({ t: "hello", since: 0 })));
    w.onmessage = (e) => {
      const m = JSON.parse(e.data as string);
      if (m.t === "backlog") (w.close(), res(m.items));
    };
  });
  const dumpRes = await fetch(`${BASE}/api/rooms/${ROOM}/debug/dump`);
  const dump = dumpRes.ok ? await dumpRes.json() : { log: backlog };
  const blob = JSON.stringify(dump);
  const decoded = (dump.log as { data: string }[]).map((r) => atob(r.data)).join("");
  const leaks = ["hi from", "chaos-", "while-bob-away", "after reload", "测试群", "AI-ANSWER-MARKER", "sk-team-1-SECRET"].filter((s) => blob.includes(s) || decoded.includes(s));
  check(
    "服务端只存密文（群名也是加密的）",
    leaks.length === 0 && dump.log.length > 0,
    `${dumpRes.ok ? "调试接口" : "WebSocket 补拉"}：日志 ${dump.log.length} 条，明文命中 ${leaks.length}`,
  );
  const outsider = await wsStatus(`${BASE}/api/rooms/${ROOM}/ws`, mallory.http.wsHeaders());
  check("不是成员的登录用户连不上房间（403）", outsider === 403, `status=${outsider}`);

  // 8. Permissions. Plain members cannot add or remove people.
  const denyAdd = await bob.add(mallory.name).then(() => "ok", (e) => String(e.message));
  const denyRemove = await bob.remove(N("carol")).then(() => "ok", (e) => String(e.message));
  await Promise.all(all.map((c) => c.idle()));
  check(
    "普通成员不能加人、不能移人（服务端拒绝，群状态不受影响）",
    denyAdd.includes("只有群主和管理员") && denyRemove.includes("只有群主和管理员") && same(all) && !alice2.members.includes(mallory.name),
    `加人：${denyAdd}；移人：${denyRemove}`,
  );
  const denyRole = await bob.setRole(N("bob"), "admin").then(() => "ok", (e) => String(e.message));
  await alice2.setRole(N("bob"), "admin");
  const promoted = await waitFor(() => bob.role === "admin" && carol.roles.get(N("bob")) === "admin");
  check("只有群主能设管理员；设好后所有人看到新角色", denyRole.includes("只有群主") && promoted, `bob 自己设：${denyRole}；alice 设后 bob 是 ${bob.role}`);
  const denyOwner = await bob.remove(N("alice")).then(() => "ok", (e) => String(e.message));
  check("管理员也不能移除群主", denyOwner.includes("不能移除群主"), denyOwner);

  // 9. An admin removes a member: carol can no longer read, and the room
  // closes her connection and refuses her from now on.
  await bob.remove(N("carol"));
  await waitFor(() => carol.removed && alice2.members.length === 2);
  await alice2.sendText("secret after carol left");
  await waitFor(() => texts(bob).has(`${N("alice")}:secret after carol left`));
  const carolBack = await wsStatus(`${BASE}/api/rooms/${ROOM}/ws`, pCarol.http.wsHeaders());
  const carolRooms = await dCarol.listRooms();
  check(
    "管理员移除成员：对方读不到新消息、连接被断开、再也连不上、群列表里没有了",
    carol.removed && !carol.connected && texts(bob).has(`${N("alice")}:secret after carol left`) &&
      !texts(carol).has(`${N("alice")}:secret after carol left`) && carolBack === 403 && !carolRooms.some((r) => r.id === ROOM),
    `成员=${alice2.members.join(",")}；carol 重连 → ${carolBack}`,
  );
  const carolFile = await carol.fetchFile(ref).then(() => "ok", (e) => String(e.status ?? e.message));
  check("被移出后不能再下载这个群的附件", carolFile === "403", `carol 下载 → ${carolFile}`);

  // 10. Server refuses a frame whose MLS header lies about the epoch (replay).
  const reply = await new Promise<any>((res) => {
    const w = rawSocket(pBob, ROOM, (w) => {
      w.send(JSON.stringify({ t: "hello", since: 1e9 }));
      const real = dump.log.find((r: any) => r.kind === "commit");
      w.send(JSON.stringify({ t: "commit", id: "x", epoch: alice2.epoch, data: real.data }));
    });
    w.onmessage = (e) => {
      const m = JSON.parse(e.data as string);
      if (m.t === "error" || m.t === "reject" || m.t === "msg") (w.close(), res(m));
    };
  });
  check("服务端拒绝 epoch 与 MLS 头不符的旧提交（重放）", reply.t === "error", JSON.stringify(reply));

  // 11. Late joiner while traffic is flowing (grace window + pre-join skip).
  const pDave = await person(N("dave"));
  const dDave = deviceFor(pDave);
  await dDave.init();
  const dave = clientFor(dDave, ROOM);
  await dave.init();
  const spam = Array.from({ length: 20 }, (_, i) => bob.sendText(`during-join-${i}`));
  await alice2.add(N("dave"));
  await dave.connect();
  await Promise.all(spam);
  // A message bob encrypts before he has processed the Add is (correctly)
  // not readable by dave, so bob first waits until he sees dave.
  await waitFor(() => bob.members.includes(dave.name));
  await bob.sendText("welcome dave");
  const daveOk = await waitFor(() => texts(dave).has(`${N("bob")}:welcome dave`) && same([alice2, bob, dave]));
  const daveSawOld = [...texts(dave)].some((s) => s.includes("hi from") || s.includes("chaos-"));
  const daveAi = await waitFor(() => dave.aiEnabled && dave.teamAi?.apiKey === "sk-team-2", 5000);
  check("新成员入群后也拿到 @AI 开关和共享 Key（群主重新加密发送；群主刷新后设置仍在）", daveAi && alice2.teamAi?.apiKey === "sk-team-2", `dave 的共享 Key 模型 ${dave.teamAi?.model}`);
  check(
    "新成员在消息洪流中加入，看不到入群前的消息",
    daveOk && !daveSawOld && dave.groupName === "测试群",
    `dave 跳过加入前的消息 ${dave.stats.skippedPreJoin} 条，三方一致=${same([alice2, bob, dave])}`,
  );

  // 12. Key package pool: single use, refs agree, joiner tops up.
  const claim = (p: Person, who: string) =>
    p.http
      .fetch(`${BASE}/api/keypackages/${who}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      .then(async (r) => ({ status: r.status, ref: ((await r.json()) as any).keyPackages?.[0]?.ref as string | undefined }));
  const daveCount = await pDave.http.fetch(`${BASE}/api/keypackages`).then((r) => r.json() as any);
  const c1 = await claim(pAlice, pBob.name);
  const c2 = await claim(pAlice, pBob.name);
  check(
    "KeyPackage 单次使用：两次领取拿到不同的包，服务端算的 ref 与客户端一致",
    c1.status === 200 && c2.status === 200 && c1.ref !== c2.ref && dBob.kps.has(c1.ref!) && dBob.kps.has(c2.ref!),
    `ref1=${c1.ref?.slice(0, 8)} ref2=${c2.ref?.slice(0, 8)}`,
  );
  check("新成员入群用掉一个后自动补满 5 个", daveCount.count === 5 || (await waitFor(() => dDave.keyPackagesHeld === 5)), `dave 剩 ${daveCount.count}`);
  await pBob.http.fetch(`${BASE}/api/keypackages`, { method: "DELETE" });
  const none = await claim(pAlice, pBob.name);
  check("对方没有可用 KeyPackage 时返回 404", none.status === 404, `status=${none.status}`);
  const big = await dBob.publishKeyPackages(20).then(() => dBob.publishKeyPackages(20)).then(() => dBob.publishKeyPackages(20));
  check("每人最多预存 50 个 KeyPackage", big.status === 409, `第 3 批 status=${big.status}`);

  // 13. Server refuses a key package in someone else's name: mallory, logged
  // in as herself, uploads key packages whose credential says "bob".
  const impostor = new VeilDevice({ name: pBob.name, baseUrl: BASE, identityKey: mallory.keyPair, fetch: mallory.http.fetch });
  await impostor.init().catch(() => {}); // its own top-up is refused too
  const kpStatus = (await impostor.publishKeyPackages(1)).status;
  // ...and mallory cannot slip her own key package into bob's pool either.
  const malloryRefs = new Set(dMallory.kps.keys());
  const stolen = await claim(pAlice, pBob.name);
  check(
    "用别人的名字上传 KeyPackage 被服务端拒绝（403）",
    kpStatus === 403 && impostor.keyPackagesHeld === 0 && !malloryRefs.has(stolen.ref!),
    `status=${kpStatus}`,
  );

  // 13b. A key package whose signature does not verify (tampered) is refused.
  const { encode, keyPackageEncoder } = await import("ts-mls");
  const good = encode(keyPackageEncoder, (await dMallory.newKeyPackage()).publicPackage);
  const bad = good.slice();
  bad[10] ^= 1; // inside the init key, covered by the signature
  const tampered = await mallory.http.fetch(`${BASE}/api/keypackages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyPackages: [Buffer.from(bad).toString("base64")] }),
  });
  check("被篡改（签名不对）的 KeyPackage 被拒", tampered.status === 403, `status=${tampered.status} ${await tampered.text()}`);

  // 14. Clients refuse forged credentials even if the server were malicious.
  const auth = dAlice.authService;
  const forgedLeaf = (await impostor.newKeyPackage()).publicPackage.leafNode;
  const realBob = [...dBob.kps.values()][0].publicPackage.leafNode;
  const r1 = await auth.validateCredentialBatch([[{ credential: forgedLeaf.credential, signaturePublicKey: forgedLeaf.signaturePublicKey }]] as any);
  const r2 = await auth.validateCredentialBatch([[{ credential: realBob.credential, signaturePublicKey: forgedLeaf.signaturePublicKey }]] as any);
  const r3 = await auth.validateCredentialBatch([[{ credential: realBob.credential, signaturePublicKey: realBob.signaturePublicKey }]] as any);
  check(
    "客户端校验：伪造身份 / 盗用证书配别的设备密钥都被拒",
    r1.kind === "error" && r2.kind === "error" && r3.kind === "ok",
    `伪造=${(r1 as any).error}；盗用证书=${(r2 as any).error}；真 bob=${r3.kind}`,
  );

  all.push(dave);
  const errs = [alice, ...all].flatMap((c) => c.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const c of all) c.disconnect();

  // 15. Rate limits (last: they use up this IP's budget for a minute).
  const opt = (path: string, body: unknown) =>
    fetch(`${BASE}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const perName: number[] = [];
  for (let i = 0; i < 6; i++) perName.push((await opt("/recover/options", { name: pDave.name })).status);
  check("同一账号 15 分钟内最多尝试找回 5 次", perName.slice(0, 5).every((s) => s === 200) && perName[5] === 429, perName.join(","));
  let n = 0;
  let last = 0;
  let retry = "";
  while (n < 100) {
    const r = await opt("/login/options", {});
    n++;
    last = r.status;
    if (r.status === 429) {
      retry = r.headers.get("retry-after") ?? "";
      break;
    }
  }
  check("同一 IP 每分钟发起登录 / 注册的次数有上限（429）", last === 429 && n <= 31 && Number(retry) > 0, `第 ${n} 次被拒，retry-after=${retry}s`);

  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
