// Findings from the second security review (docs/security-review.md, part 2).
//   - an admin cannot disconnect the owner's devices by listing them under a
//     member being removed; a commit may not name the same device twice
//   - a session bound to one device cannot switch to another existing device
//     (that would revoke the first without a passkey confirmation)
//   - storage caps per room; anonymous sends need a real room and a length
//   - claiming key packages "for" a room needs the claimer to be in it
//   - oversized key packages and non-JSON bodies are refused (400/413, not 500)
//   - group links count registrations on invite-only deployments
//   - passkeys: adding needs the device's signature, removing a passkey confirmation
//   - a username listed in ADMINS cannot be registered
//   - a room given up takes its attachments with it
//   - binding a session to a device takes that device's signature
//   - a removed member does not rejoin through an invite link
//   - VEIL_DEBUG=1 answers on this machine's addresses only
// Run: npm run dev  (in another shell), then npm run test:audit
import { request as httpRequest } from "node:http";
import { createCommit, encode, mlsMessageEncoder } from "ts-mls";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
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

async function person(headers: Record<string, string> = {}, invite = "") {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...headers } });
  const api = { baseUrl: BASE, fetch: f, authenticator: authn };
  const acct = await account.register(api, "", invite);
  return { authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person, http = p.http) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store: new MemoryStore() });
const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);
const json = async (f: typeof fetch, path: string, method = "GET", body?: unknown) => {
  const r = await f(`${BASE}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

/** Send a real (empty) commit over X's socket with `declared` changes; resolves with the room's answer. */
async function declare(X: VeilClient, dev: VeilDevice, declared: Record<string, unknown>): Promise<string> {
  const r = await createCommit({ context: X.ctx, state: X.state!, extraProposals: [], ratchetTreeExtension: true });
  const { hash } = await sendToken(X, r.newState);
  const id = crypto.randomUUID();
  return new Promise<string>((resolve) => {
    const ws = (X as any).ws as WebSocket;
    const on = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if ((m.t === "reject" || m.t === "error") && m.id === id) (ws.removeEventListener("message", on), resolve(m.error ?? m.reason));
      if (m.t === "msg" && m.id === id) (ws.removeEventListener("message", on), resolve("accepted"));
    };
    ws.addEventListener("message", on);
    (X as any).send({ t: "commit", id, epoch: X.epoch, data: toB64(encode(mlsMessageEncoder, r.commit)), token: hash, ...declared });
  });
}

async function main() {
  // ---- a group: alice owns it, bob is an admin, carol a plain member ----------
  const [a, b, c] = [await person(), await person(), await person()];
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("审查第二轮");
  await A.add(b.name);
  await A.add(c.name);
  await B.connect();
  await C.connect();
  await A.setRole(b.name, "admin");
  await A.sendText("开始");
  check("三人群建好，bob 是管理员", await waitFor(() => texts(B).includes(`${a.name}:开始`) && texts(C).includes(`${a.name}:开始`) && B.roles.get(b.name) === "admin"));

  // 1. Bob (admin) removes carol and slips alice's device in under carol's name.
  const kick = await declare(B, dB, { removes: [c.name], removeDevices: [{ user: c.name, device: dA.id }] });
  check("管理员移人时把群主的设备写在被移的人名下：服务器拒绝，群主没被断开", kick !== "accepted" && /对不上/.test(kick) && !A.removed, kick);

  // 2. A commit naming the same device twice (each add stores a Welcome).
  const dup = await declare(B, dB, { adds: [{ user: b.name, device: dB.id }, { user: b.name, device: dB.id }], welcome: "AAAA" });
  check("同一台设备在一次提交里出现两次：拒绝", dup === "bad device list", dup);

  // 3. Room storage cap: a tiny cap refuses new messages; back to normal after.
  const limits = (q: string) => json(a.http.fetch, `/api/rooms/${ROOM}/debug/limits?${q}`, "POST");
  await limits("max=0.0001");
  const errs = A.errors.length;
  await A.sendText("满了").catch(() => {});
  const full = await waitFor(() => A.errors.length > errs, 5000);
  check("群存储到上限：新消息被拒并说明原因", full && /存储空间/.test(String(A.errors.at(-1))), String(A.errors.at(-1) ?? "").slice(0, 80));
  await limits("max=0");
  await A.sendText("恢复了");
  check("上限恢复后照常收发", await waitFor(() => texts(C).includes(`${a.name}:恢复了`)));

  // 4. Anonymous sends: only to rooms that exist, only with a length.
  const fake = await fetch(`${BASE}/api/rooms/NoSuchRoomAtAll123/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "x", epoch: 0, data: "AAAA", token: "0".repeat(64) }),
  });
  const chunked = await fetch(`${BASE}/api/rooms/${ROOM}/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({ start: (ctl) => (ctl.enqueue(new TextEncoder().encode("{}")), ctl.close()) }),
    duplex: "half",
  } as RequestInit);
  check("匿名发送：不存在的群 404（不再新建存储），没有长度的请求 413", fake.status === 404 && chunked.status === 413, `${fake.status} ${chunked.status}`);

  // 5. A session bound to one device cannot take over another existing one.
  const http2 = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http2.fetch, authenticator: a.authn });
  const dA2 = deviceFor(a, http2);
  await dA2.init();
  const other = { sigKey: toB64((dA2 as any).deviceKey.publicKey), cert: (dA2 as any).cert };
  const sw = await json(a.http.fetch, "/api/devices", "POST", other);
  const mine = await json(a.http.fetch, "/api/devices");
  const alive = (id: string) => mine.body.devices?.some((d: any) => d.id === id && !d.revokedAt);
  check("已绑定设备的登录不能切换到另一台已有设备（否则只凭 cookie 就能吊销设备）", sw.status === 409 && alive(dA.id) && alive(dA2.id), `${sw.status} ${JSON.stringify(sw.body)}`);

  // 6. Key packages "for" a room the claimer is not in.
  const ROOM2 = await dB.createRoom();
  const claim = await json(c.http.fetch, `/api/keypackages/${encodeURIComponent(b.name)}/claim`, "POST", { room: ROOM2 });
  check("以自己不在的群为由领取别人的 KeyPackage：拒绝", claim.status === 403, `${claim.status} ${JSON.stringify(claim.body)}`);

  // 7. Oversized key packages, bodies that are not JSON.
  const big = await json(a.http.fetch, "/api/keypackages", "POST", { keyPackages: ["A".repeat(40_000)] });
  const notJson = await json(fetch, "/api/auth/recover/options", "POST", "{not json");
  check("过大的 KeyPackage 413；不是 JSON 的请求 400（不算服务器错误）", big.status === 413 && notJson.status === 400, `${big.status} ${notJson.status}`);

  // 8. Invite-only: a group link lets at most max_uses people register.
  const link = await json(a.http.fetch, `/api/rooms/${ROOM}/links`, "POST", { days: 1 });
  const code = String(link.body.code ?? "");
  const INV = { "x-veil-registration": "invite" };
  const viaLink = await person(INV, code).then(() => "ok", (e) => String(e?.message ?? e));
  const list = await json(a.http.fetch, `/api/rooms/${ROOM}/links`);
  const row = (list.body.links ?? []).find((l: any) => l.id === link.body.id);
  check("邀请制下用群链接注册：可以注册，并单独计入链接的注册次数（不再是无限次注册码）", link.status === 200 && viaLink === "ok" && row?.registrations === 1 && row?.uses === 0, `${link.status} ${viaLink} ${JSON.stringify(row ?? list.body).slice(0, 160)}`);

  // 9. Passkeys: adding one needs this device's signature; listing; removing needs a passkey confirmation.
  const api = { baseUrl: BASE, fetch: a.http.fetch, authenticator: a.authn };
  const noSig = await account.addPasskey(api, async () => "AAAA").then(() => "ok", (e) => String(e.status));
  await account.addPasskey(api, (ch) => VeilDevice.signAddPasskey(dA.store, a.name, ch));
  const two = await account.passkeys(api);
  const plain = await json(a.http.fetch, `/api/auth/passkeys/${encodeURIComponent(two[0].id)}`, "DELETE", {});
  await account.removePasskey(api, two[0].id);
  const one = await account.passkeys(api);
  const last = await account.removePasskey(api, one[0].id).then(() => "ok", (e) => String(e.status));
  check(
    "passkey：只有 cookie 不能添加；能列出；删除要 passkey 确认；最后一个不能删",
    noSig === "403" && two.length === 2 && plain.status === 403 && one.length === 1 && one[0].id === two[1].id && last === "409",
    `${noSig} ${two.length} ${plain.status} ${one.length} ${last}`,
  );

  // 10. A username listed in ADMINS cannot be registered (whoever took it first would be an admin).
  const reserved = `boss-${Math.random().toString(36).slice(2, 8)}`;
  const adminsHdr = { "x-veil-admins": `someone-else,${reserved}` };
  const regAs = async (name: string, hdr: Record<string, string>) => {
    const h = browserLikeFetch(BASE);
    const f: typeof fetch = (url, init) => h.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...hdr } });
    return account.register({ baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) }, name).then((r) => r.name, (e) => String(e?.status ?? e));
  };
  const taken = await regAs(reserved, adminsHdr);
  const otherName = await regAs(`${reserved}-x`, adminsHdr);
  check("ADMINS 里写的用户名不能注册；别的用户名照常", taken === "409" && otherName === `${reserved}-x`, `${taken} ${otherName}`);

  // 11. My own room, given up (all my devices lost): its attachments go with it.
  const self = await json(a.http.fetch, "/api/dm", "POST", { user: a.name });
  const selfRoom = String(self.body.id ?? "");
  const up = await a.http.fetch(`${BASE}/api/rooms/${selfRoom}/files`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(1000) });
  const before = await json(fetch, `/api/rooms/${selfRoom}/debug/files`);
  const fresh = await json(a.http.fetch, "/api/dm", "POST", { user: a.name, fresh: true });
  const after = await json(fetch, `/api/rooms/${selfRoom}/debug/files`);
  check(
    "放弃的房间：附件（D1 记录和 R2 对象）随房间删除",
    up.status === 200 && before.body.rows === 1 && before.body.objects === 1 && fresh.body.id !== selfRoom && after.body.rows === 0 && after.body.objects === 0,
    `${up.status} ${JSON.stringify(before.body)} ${fresh.status} ${JSON.stringify(after.body)}`,
  );

  // 12. Binding a session to a device takes a signature by that device's key.
  const http3 = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http3.fetch, authenticator: a.authn });
  const listed = (await json(http3.fetch, `/api/users/${a.name}/devices`)).body.devices?.find((d: any) => d.id === dA.id);
  const bare = await json(http3.fetch, "/api/devices", "POST", { sigKey: listed?.sigKey, cert: listed?.cert });
  const wrong = await json(http3.fetch, "/api/devices", "POST", { sigKey: listed?.sigKey, cert: listed?.cert, proof: toB64(new Uint8Array(64)) });
  const asked = await json(http3.fetch, "/api/devices", "POST", { sigKey: listed?.sigKey, cert: listed?.cert, asks: true });
  const still = await json(http3.fetch, "/api/rooms");
  check(
    "登记设备：还没绑定设备的登录要带这台设备的签名",
    bare.status === 401 && bare.body.proof === true && typeof bare.body.challenge === "string" && wrong.status === 401 && asked.body.proof === true && !asked.body.id && still.status === 403,
    `${bare.status} ${wrong.status} ${still.status}`,
  );
  // The device itself (it has the key) still registers after signing in again.
  const dA3 = new VeilDevice({ name: a.name, baseUrl: BASE, identityKey: a.keyPair, fetch: http3.fetch, wsHeaders: http3.wsHeaders, store: (dA as any).store });
  await dA3.init();
  check("登记设备：持有设备密钥的浏览器重新登录后照常登记", dA3.id === dA.id && (await json(http3.fetch, "/api/rooms")).status === 200, dA3.id);

  // 13. Someone removed from a group does not come back through an invite link.
  const d13 = await person();
  const dD = deviceFor(d13);
  await dD.init();
  const link13 = await json(a.http.fetch, `/api/rooms/${ROOM}/links`, "POST", {});
  const join1 = await json(d13.http.fetch, "/api/room-links/join", "POST", { code: link13.body.code });
  const inGroup = await waitFor(() => A.members.includes(d13.name));
  await A.remove(d13.name);
  await waitFor(() => !A.members.includes(d13.name));
  const join2 = await json(d13.http.fetch, "/api/room-links/join", "POST", { code: link13.body.code });
  const decline13 = await json(d13.http.fetch, `/api/room-invites/${ROOM}/decline`, "POST", {});
  const join3 = await json(d13.http.fetch, "/api/room-links/join", "POST", { code: link13.body.code });
  await new Promise((r) => setTimeout(r, 4500)); // longer than the wait before owners and admins add someone
  check(
    "被移出群的人打开邀请链接不会自己回来",
    join1.status === 200 && inGroup && join2.status === 403 && join2.body.removed === true && decline13.status === 200 && join3.status === 403 && !A.members.includes(d13.name),
    `${join1.status} ${inGroup} ${join2.status} ${join3.status} ${A.members.includes(d13.name)}`,
  );
  // An owner or admin inviting them again lifts it.
  const again13 = await json(a.http.fetch, `/api/rooms/${ROOM}/invite`, "POST", { user: d13.name });
  const join4 = await json(d13.http.fetch, "/api/room-links/join", "POST", { code: link13.body.code });
  check("群主或管理员重新邀请后可以再进群", again13.status === 200 && join4.status === 200 && (await waitFor(() => A.members.includes(d13.name))), `${again13.status} ${JSON.stringify(again13.body)} ${join4.status}`);

  // 14. VEIL_DEBUG=1 (which this test server runs with) is honoured for this machine's own addresses only.
  const elsewhere = await new Promise<number>((resolve, reject) => {
    const u = new URL(BASE);
    const req = httpRequest({ host: u.hostname, port: u.port, path: "/api/health", headers: { host: "veil.example" } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
    req.on("error", reject);
    req.end();
  });
  check("VEIL_DEBUG=1：用本机以外的地址访问一律拒绝", elsewhere === 500 && (await fetch(`${BASE}/api/health`)).status === 200, String(elsewhere));

  for (const x of [A, B, C]) x.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
