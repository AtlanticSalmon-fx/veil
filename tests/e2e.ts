// End-to-end PoC test: 3 members against a real room Durable Object
// (wrangler dev / workerd). Run: npm run dev  (in another shell), then npm test
import { VeilClient } from "../src/client/veil.ts";

const BASE = process.env.VEIL_URL ?? "http://127.0.0.1:8787";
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

async function main() {
  const mk = (name: string) => new VeilClient({ name, baseUrl: BASE, room: ROOM });
  const [alice, bob, carol] = ["alice", "bob", "carol"].map((n) => mk(N(n)));
  const all = [alice, bob, carol];

  // 1. Setup: create group, add 2 members via the room.
  let t = performance.now();
  for (const c of all) await c.init();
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

  // 7. Server stores only ciphertext.
  const dump = await (await fetch(`${BASE}/api/rooms/${ROOM}/debug/dump`)).json();
  const blob = JSON.stringify(dump);
  const decoded = (dump.log as { data: string }[]).map((r) => atob(r.data)).join("");
  const leaks = ["hi from", "chaos-", "while-bob-away", "after restore"].filter((s) => blob.includes(s) || decoded.includes(s));
  check("服务端只存密文", leaks.length === 0, `日志 ${dump.log.length} 条，明文命中 ${leaks.length}`);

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
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/rooms/${ROOM}/ws`);
  const reply = await new Promise<any>((res) => {
    ws.onopen = () => {
      ws.send(JSON.stringify({ t: "hello", user: "mallory", since: 1e9 }));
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
  const dave = mk(N("dave"));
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

  // 11. Identity: a name is bound to its first identity key.
  const impostor = new VeilClient({ name: N("bob"), baseUrl: BASE, room: ROOM, skipRegister: true });
  let regStatus = "";
  try {
    await impostor.init(); // generates a new identity key, does not register
    await impostor.register();
  } catch (e) {
    regStatus = String(e);
  }
  check("冒名注册已存在的用户名被拒（409）", regStatus.includes("409"), regStatus.slice(0, 60));

  // 12. Server refuses a key package in someone else's name.
  const kpStatus = await impostor.publishKeyPackage();
  check("用别人的名字上传 KeyPackage 被服务端拒绝（403）", kpStatus === 403, `status=${kpStatus}`);

  // 13. Clients refuse forged credentials even if the server were malicious.
  const auth = (alice as any).authService;
  const forgedLeaf = (impostor as any).kp.publicPackage.leafNode;
  const r1 = await auth.validateCredentialBatch([[{ credential: forgedLeaf.credential, signaturePublicKey: forgedLeaf.signaturePublicKey }]]);
  const realBob = (bob as any).kp.publicPackage.leafNode;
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
