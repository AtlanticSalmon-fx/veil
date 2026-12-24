// Findings from the pre-release security review (docs/security-review.md).
//   - a plain member cannot hide a removal or an add inside an encrypted
//     commit: the room records what it allowed, members refuse anything more
//   - commits the room did allow still work (owner removes, member rotates)
//   - claiming someone's key packages is rate limited (pool draining)
//   - security headers on the page and on /api
// Run: npm run dev  (in another shell), then npm run test:security
import { createCommit, defaultProposalTypes, encode, mlsMessageEncoder, type Proposal } from "ts-mls";
import { VeilClient, VeilDevice, checkCommit } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { sendToken } from "../src/client/sealed.ts";
import * as account from "../src/client/account.ts";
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
const removeProposal = (leafIndex: number) => ({ proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } }) as Proposal;

/** Build a commit on X's current state and send it over X's socket, declaring `declared`. */
async function rogueCommit(X: VeilClient, dev: VeilDevice, proposals: Proposal[], declared: Record<string, unknown> = {}) {
  const r = await createCommit({ context: X.ctx, state: X.state!, extraProposals: proposals, ratchetTreeExtension: true });
  const { hash } = await sendToken(X, r.newState);
  (X as any).send({ t: "commit", id: crypto.randomUUID(), epoch: X.epoch, data: toB64(encode(mlsMessageEncoder, r.commit)), token: hash, ...declared });
}

async function main() {
  // 1. The check itself, without a server.
  const before = [
    { index: 0, user: "alice", device: "dA" },
    { index: 1, user: "bob", device: "dB" },
  ];
  const none = { adds: [], removes: [], removeDevices: [] };
  check(
    "checkCommit：未声明的移除被拒，声明过的放行，旧提交（无记录）放行，未知提案类型被拒",
    checkCommit(before, none, "dB", 1, [removeProposal(0)])?.includes("did not allow") === true &&
      checkCommit(before, { ...none, removes: ["alice"] }, "dB", 1, [removeProposal(0)]) === null &&
      checkCommit(before, { ...none, removeDevices: [{ user: "alice", device: "dA" }] }, "dB", 1, [removeProposal(0)]) === null &&
      checkCommit(before, undefined, "dB", 1, [removeProposal(0)]) === null &&
      checkCommit(before, none, "dB", 1, [{ proposalType: defaultProposalTypes.reinit } as Proposal]) !== null &&
      checkCommit(before, none, "dA", 1, []) !== null &&
      checkCommit(before, none, null, undefined, []) !== null,
  );
  const phone = { index: 2, user: "alice", device: "dA2" };
  check(
    "checkCommit：声明要移除的人或设备没有真的被移除，被拒；已经不在群里的不算",
    checkCommit(before, { ...none, removes: ["alice"] }, "dB", 1, [])?.includes("does not") === true &&
      checkCommit([...before, phone], { ...none, removes: ["alice"] }, "dB", 1, [removeProposal(0)]) !== null &&
      checkCommit([...before, phone], { ...none, removes: ["alice"] }, "dB", 1, [removeProposal(0), removeProposal(2)]) === null &&
      checkCommit([...before, phone], { ...none, removeDevices: [{ user: "alice", device: "dA2" }] }, "dB", 1, []) !== null &&
      checkCommit([...before, phone], { ...none, removeDevices: [{ user: "alice", device: "dA2" }] }, "dB", 1, [removeProposal(2)]) === null &&
      checkCommit(before, { ...none, removes: ["dave"], removeDevices: [{ user: "alice", device: "old" }] }, "dB", 1, []) === null,
  );

  // 2. A real group: alice owns it, bob and carol are plain members.
  const [a, b, c] = [await person(), await person(), await person()];
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("安全审查测试");
  await A.add(b.name);
  await A.add(c.name);
  await B.connect();
  await C.connect();
  await A.sendText("开始");
  check("三人群建好", await waitFor(() => texts(B).includes(`${a.name}:开始`) && texts(C).includes(`${a.name}:开始`)));

  // 3. Bob (plain member) declares a removal: the room refuses, as before.
  const aliceLeaf = A.leaves.find((l) => l.device === dA.id)!.index;
  const declared = await new Promise<string>((resolve) => {
    const ws = (B as any).ws as WebSocket;
    const on = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.t === "reject") (ws.removeEventListener("message", on), resolve(m.error ?? m.reason));
    };
    ws.addEventListener("message", on);
    rogueCommit(B, dB, [removeProposal(aliceLeaf)], { removes: [a.name] }).catch((e) => resolve(String(e)));
  });
  check("普通成员声明移除群主：服务器拒绝", /群主|管理员/.test(declared), declared);

  // 4. Bob hides the same removal and declares nothing. The room cannot see
  // inside the commit and orders it; alice and carol must refuse it.
  const errsA = A.errors.length;
  const errsC = C.errors.length;
  await rogueCommit(B, dB, [removeProposal(aliceLeaf)]);
  const refused = await waitFor(() => A.errors.length > errsA && C.errors.length > errsC, 5000);
  const why = String(C.errors.at(-1) ?? "");
  check(
    "普通成员把移除藏进加密提交：群主和其他成员都拒绝，群主没有被移出",
    refused && !A.removed && A.leaves.some((l) => l.device === dA.id) && C.leaves.some((l) => l.device === dA.id) && /refusing commit/.test(why),
    why.slice(0, 160),
  );

  // 5. Allowed commits still go through (fresh group, so the stuck one above does not matter).
  const ROOM2 = await dA.createRoom();
  const [A2, B2, C2] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM2 }));
  for (const x of [A2, B2, C2]) await x.init();
  await A2.connect();
  await A2.createGroup("正常操作");
  await A2.add(b.name);
  await A2.add(c.name);
  await B2.connect();
  await C2.connect();
  await B2.rotate();
  await A2.remove(c.name);
  const ok = await waitFor(() => C2.removed && B2.leaves.every((l) => l.user !== c.name));
  await A2.sendText("还好吗");
  const still = await waitFor(() => texts(B2).includes(`${a.name}:还好吗`));
  check(
    "允许的提交照常：成员更新密钥、群主移人，之后照常收发",
    ok && still && A2.errors.length === 0 && B2.errors.length === 0,
    `errors A=${A2.errors.length} B=${B2.errors.length}`,
  );

  // 6. Key package claims are rate limited per claimer.
  let limited = 0;
  for (let i = 0; i < 70 && !limited; i++) {
    const r = await b.http.fetch(`${BASE}/api/keypackages/${encodeURIComponent(c.name)}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (r.status === 429) limited = i + 1;
  }
  check("领取别人的 KeyPackage 有频率限制（防止被别人领光）", limited > 0, `第 ${limited} 次被限`);

  // 7. Security headers.
  const page = await fetch(`${BASE}/`);
  const csp = page.headers.get("content-security-policy") ?? "";
  const api = await b.http.fetch(`${BASE}/api/rooms`);
  check(
    "网页有 CSP（只许本站脚本、禁止被嵌入），/api 有 nosniff 和 no-referrer",
    /script-src 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp) && /object-src 'none'/.test(csp) &&
      page.headers.get("x-content-type-options") === "nosniff" &&
      api.headers.get("x-content-type-options") === "nosniff" && api.headers.get("referrer-policy") === "no-referrer",
    csp.slice(0, 120),
  );

  for (const x of [A, B, C, A2, B2, C2]) x.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
