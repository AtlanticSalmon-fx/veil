// Who the owner's and admins' devices add without asking (src/client/admit.ts):
// people the group has a record of, or who show that they hold an invite
// link. Everyone else waits for an owner or admin to say yes. The server's
// frames are handed to the client as written here.
// Run: npm run dev  (in another shell), then npm run test:admit
import { VeilClient, VeilDevice, CIPHERSUITE } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { type RoomFrame, handle } from "../src/client/incoming.ts";
import { applyPayload } from "../src/client/apply.ts";
import { parsePayload } from "../src/client/messages.ts";
import { reasonFor } from "../src/client/admit.ts";
import { snapshotRoom, restoreRoom } from "../src/client/persist.ts";
import * as account from "../src/client/account.ts";
import { checkProof, cleanAdmitOp, newLinkKey, proveLink } from "../src/shared/admit.ts";
import { exportPublic } from "../src/shared/identity.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 15000) {
  for (const t0 = Date.now(); !cond(); await sleep(25)) if (Date.now() - t0 > ms) return false;
  return true;
}

async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, "");
  return { authn, http, publicKey: await exportPublic(acct.keyPair), ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
async function device(p: Person, o: { classic?: boolean; again?: boolean } = {}) {
  const http = o.again ? browserLikeFetch(BASE) : p.http;
  if (o.again) await account.login({ baseUrl: BASE, fetch: http.fetch, authenticator: p.authn });
  const d = new VeilDevice({
    name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store: new MemoryStore(),
    ...(o.classic ? { groupSuite: CIPHERSUITE, upgradeGroups: false } : {}),
  });
  await d.init();
  return d;
}
async function open(d: VeilDevice, room: string) {
  const c = new VeilClient({ device: d, room, autoReconnect: true, deviceSyncDelay: () => 50 });
  await c.init();
  await c.connect();
  return c;
}
/** As if the server had sent it. */
const frame = (c: VeilClient, f: RoomFrame) => c.enqueue(() => handle(c, f));

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

async function main() {
  const ppl = await Promise.all(Array.from({ length: 7 }, () => person()));
  const [alice, bob, carol, dave, eve, fay, gus] = ppl;
  const [a, b, cd, d, , , g] = await Promise.all(ppl.map((p) => device(p)));
  // Everyone here is asked before being added, as in production.
  const api = async (p: Person, method: string, path: string, body?: unknown) => {
    const r = await p.http.fetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as { room?: string; invites?: { user: string }[] } };
  };
  await Promise.all(ppl.map((p) => api(p, "PUT", "/api/me/add-policy", { policy: "ask" })));
  const room = await a.createRoom();
  const A = await open(a, room);
  await A.createGroup("组");
  const accept = (p: Person) => api(p, "POST", `/api/room-invites/${room}/accept`, {});
  const openLink = async (p: Person, l: { code: string; key: string }, withKey = true) =>
    api(p, "POST", "/api/room-links/join", { code: l.code, ...(withKey ? { proof: await proveLink(l.key, p.name, p.publicKey) } : {}) });

  // ---- the proof
  const { key, pk } = await newLinkKey();
  const proof = await proveLink(key, bob.name, bob.publicKey);
  check("链接签名只对本人和本人的公钥有效", (await checkProof(pk, bob.name, proof)) && !(await checkProof(pk, eve.name, proof)) && !(await checkProof(pk, bob.name, { ...proof, ik: eve.publicKey })) && !(await checkProof((await newLinkKey()).pk, bob.name, proof)));
  check("格式不对的记录不收", !cleanAdmitOp({ op: "user", user: "x", ik: "short" }) && !cleanAdmitOp({ op: "link", id: "a", pk, exp: "9" }) && !cleanAdmitOp(null) && parsePayload(bytes({ type: "admit", op: "nope" })).type === "unknown");

  // ---- the server alone says someone accepted
  await frame(A, { t: "accepted", user: eve.name, by: alice.name });
  check("只有服务器说已同意的人：不自动加，等群主决定", (await waitFor(() => A.requests.has(eve.name), 8000)) && !A.members.includes(eve.name), String(A.requests.get(eve.name)?.why));
  await A.answerRequest(eve.name, false);
  check("忽略后提示消失，人没进来", !A.requests.size && !A.members.includes(eve.name));

  // ---- invited by ID
  await A.invite(bob.name);
  await accept(bob);
  const B = await (async () => ((await waitFor(() => A.members.includes(bob.name))) ? open(b, room) : null))();
  check("按 ID 邀请：对方同意后自动进群，没有多余的提示", !!B && !A.requests.size && !A.admission.users.size);
  await waitFor(() => !!B!.state);

  // ---- a second admin's device goes by the same records
  await A.setRole(bob.name, "admin");
  await waitFor(() => B!.canManage);
  await A.invite(carol.name);
  A.disconnect();
  await accept(carol);
  check("邀请人不在线时，另一位管理员也能自动加人", await waitFor(() => B!.members.includes(carol.name)));
  await A.connect();
  const C = await open(cd, room);
  await waitFor(() => !!C.state);

  // ---- identity key swapped since the invitation
  A.admission.users.set(fay.name, eve.publicKey);
  await frame(A, { t: "accepted", user: fay.name, by: alice.name });
  await waitFor(() => A.requests.has(fay.name), 8000);
  await A.answerRequest(fay.name, true);
  check("身份密钥和邀请时的不一样：不加，也不能点同意", A.requests.get(fay.name)?.why === "key" && !A.members.includes(fay.name));
  await A.answerRequest(fay.name, false);
  A.admission.users.delete(fay.name);

  // ---- links
  const link = await A.createLink(7);
  await openLink(dave, link);
  check("打开链接：自动进群", await waitFor(() => A.members.includes(dave.name)));
  const D = await open(d, room);
  await waitFor(() => !!D.state);
  await openLink(fay, link, false);
  await waitFor(() => A.requests.has(fay.name) && B!.requests.has(fay.name), 9000);
  check("没带密钥的链接（旧链接、旧页面）：管理员看到申请", A.requests.get(fay.name)?.why === "unknown" && !A.members.includes(fay.name));
  await A.answerRequest(fay.name, true);
  check("点同意后进群，另一位管理员那里的提示也消失", (await waitFor(() => A.members.includes(fay.name) && B!.members.includes(fay.name))) && !A.requests.size && !B!.requests.size);

  // ---- ordinary members' records do not count
  const say = (c: VeilClient, sender: string, epoch: number, op: object) => applyPayload(c, c.since, epoch, sender, parsePayload(bytes({ type: "admit", ts: 1, ...op })));
  say(A, carol.name, A.epoch, { op: "user", user: eve.name, ik: eve.publicKey });
  check("普通成员发的记录不算", !A.admission.users.has(eve.name));

  // ---- removed
  await waitFor(() => D.epoch === A.epoch);
  const before = A.epoch;
  await A.remove(dave.name);
  await waitFor(() => D.removed && B!.epoch === A.epoch);
  const p = await proveLink(link.key, dave.name, dave.publicKey);
  check("被移出的人：链接不能让他自动回来", (await reasonFor(A, dave.name, p)) === "unknown" && (await reasonFor(B!, dave.name, p)) === "unknown");
  say(A, bob.name, before, { op: "user", user: dave.name, ik: dave.publicKey });
  say(A, bob.name, before, { op: "sync", users: [{ user: dave.name, ik: dave.publicKey }], links: [], out: [] });
  check("移出之前的邀请记录晚到，也不算", (await reasonFor(A, dave.name, null)) === "unknown");
  await A.invite(dave.name);
  check("重新按 ID 邀请才算数，别的管理员也知道", (await waitFor(() => A.admission.users.has(dave.name) && B!.admission.users.has(dave.name))) && (await reasonFor(A, dave.name, null)) === "yes");

  // ---- saved, and handed to a newcomer
  const again = new VeilClient({ device: a, room: "copy" });
  restoreRoom(again, JSON.parse(JSON.stringify({ ...snapshotRoom(A), state: undefined })));
  check("记录会存到本机", again.admission.users.has(dave.name) && again.admission.links.has(link.id));
  await A.invite(gus.name);
  await accept(gus);
  await waitFor(() => A.members.includes(gus.name));
  const G = await open(g, room);
  check("新成员也收到现有的记录", await waitFor(() => G.admission.users.has(dave.name) && G.admission.links.has(link.id)));

  // ---- revoked, while someone waits
  A.disconnect();
  B!.disconnect();
  await A.connect();
  await A.revokeLink(link.id);
  await B!.connect();
  await waitFor(() => !!B!.admission.links.get(link.id)?.gone);
  const pe = await proveLink(link.key, eve.name, eve.publicKey);
  check("撤销后链接的签名不再有效，旧记录也不能让它复活", (await reasonFor(B!, eve.name, pe)) === "unknown" && (say(B!, alice.name, B!.epoch, { op: "sync", users: [], links: [{ id: link.id, pk: "A".repeat(43) + "=", exp: Date.now() + 1e8, by: alice.name }], out: [] }), !!B!.admission.links.get(link.id)?.gone));
  const link2 = await A.createLink(1);
  A.disconnect();
  B!.disconnect();
  await openLink(eve, link2);
  const linksUrl = `/api/rooms/${room}/links/${link2.id}`;
  await api(alice, "DELETE", linksUrl);
  const left = (await api(alice, "GET", `/api/rooms/${room}/invites`)).body.invites ?? [];
  check("撤销链接时，还在等着进群的人也一起取消", !left.some((i) => i.user === eve.name));
  const nope = await api(carol, "DELETE", `/api/rooms/${room}/invites/${dave.name}`);
  check("普通成员不能取消别人的邀请", nope.status === 403);

  // ---- away for a while: what was missed comes in pages, and names who waits after the first
  const late = await person();
  await api(late, "PUT", "/api/me/add-policy", { policy: "ask" });
  await device(late);
  await A.connect();
  await A.invite(late.name);
  await waitFor(() => A.admission.users.has(late.name));
  A.disconnect();
  await C.connect();
  for (let i = 0; i < 6; i++) await C.sendText(`错过的 ${i}`);
  await waitFor(() => C.messages.some((m) => m.text === "错过的 5"));
  await accept(late);
  await fetch(`${BASE}/api/rooms/${room}/debug/limits?page=1`, { method: "POST" });
  await A.connect();
  check("离线消息分批到达时，等着进群的人不会漏掉", (await waitFor(() => A.members.includes(late.name))) && A.messages.some((m) => m.text === "错过的 5"));

  // ---- the records survive an encryption upgrade
  const [op, oq] = [await person(), await person()];
  const od = await device(op, { classic: true });
  const oldRoom = await od.createRoom();
  const O = await open(od, oldRoom);
  await O.createGroup("老群");
  O.admission.users.set(oq.name, oq.publicKey);
  O.admission.out.set(eve.name, 40);
  od.upgradeGroups = true;
  await O.syncDevices();
  await waitFor(() => O.postQuantum);
  check("升级加密方式后记录还在，移出的标记按新群重新算", O.postQuantum && O.admission.users.has(oq.name) && O.admission.out.get(eve.name) === 0);

  for (const x of [A, B!, C, D, G, O]) x.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
