// Who gets into a room is decided by what the members' own devices know, not
// by what the server lists (src/client/roster.ts). The server's frames are
// handed to the client as written here:
//   - a name on the server's member list alone is not added
//   - a member who signed out on their only device comes back with a new one;
//     someone removed from the group does not
//   - a one-to-one chat stays one, whatever the server calls it
//   - after an encryption upgrade, only a group that proves it follows the
//     old one is joined by itself; any other waits for the person
// Run: npm run dev  (in another shell), then npm run test:roster
import { createCommit, createGroup, encode, mlsMessageEncoder, processKeyPackage } from "ts-mls";
import { VeilClient, VeilDevice, CIPHERSUITE, PQ_CIPHERSUITE, SUITE_ID } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { type RoomFrame, handle } from "../src/client/incoming.ts";
import { snapshotRoom } from "../src/client/persist.ts";
import { pqGroupId, startNewGroup } from "../src/client/upgrade.ts";
import * as account from "../src/client/account.ts";
import { toB64 } from "../src/shared/b64.ts";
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
  return { authn, http, ...acct };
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
const fails = (p: Promise<unknown>) => p.then(() => "", (e) => String(e.message ?? e));

async function main() {
  const [alice, bob, eve] = [await person(), await person(), await person()];
  const [a, b, e] = [await device(alice), await device(bob), await device(eve)];

  // ---- the member list
  const room = await a.createRoom();
  const A = await open(a, room);
  await A.createGroup("组");
  await A.add(bob.name);
  const B = await open(b, room);
  await waitFor(() => !!B.state);
  await frame(A, { t: "members", members: [{ user: alice.name, role: "owner" }, { user: bob.name, role: "member" }, { user: eve.name, role: "member" }] });
  a.forgetDevices(eve.name);
  await A.syncDevices();
  check("只在服务器名单里的人不会被加进群", !A.members.includes(eve.name), A.members.length + " 人");
  A.disconnect();
  await A.connect(); // the real list again

  // ---- the only device cleaned up, then a device again
  await B.disconnect();
  await A.commit(async () => ({ proposals: [], removeDevices: [{ user: bob.name, device: b.id }] }));
  check("唯一的设备被清理后，人还算成员", A.deviceCount(bob.name) === 0 && A.absent.has(bob.name));
  check("这一点会存到本机", (snapshotRoom(A).absent ?? []).includes(bob.name));
  const b2 = await device(bob, { again: true });
  const B2 = await open(b2, room);
  a.forgetDevices(bob.name);
  await A.syncDevices();
  check("用新设备登录后自动回到群里", await waitFor(() => !!B2.state && A.members.includes(bob.name) && !A.absent.size));

  // ---- the server hands out someone else's key package, or another device's
  const claim = a.http.bind(a);
  const swap = async (from: string, body: object) => {
    a.http = async (m, p, x) => (p.includes("/claim") ? claim(m, `/api/keypackages/${encodeURIComponent(from)}/claim`, { ...(x as object), devices: undefined, room: undefined, ...body }) : claim(m, p, x));
    const e1 = await fails(a.claimKeyPackages(bob.name, [b2.id], room, A.suite));
    a.forgetDevices(bob.name);
    await A.commit(async () => ({ proposals: [], removeDevices: [{ user: bob.name, device: b2.id }] })).catch(() => {});
    await A.syncDevices().catch(() => {});
    a.http = claim;
    return e1;
  };
  const other = await swap(eve.name, {});
  check("给成员补设备时，服务器换成别人的 KeyPackage：拒绝", other.includes("someone else's key package") && !A.members.includes(eve.name), other);
  a.forgetDevices(bob.name);
  await A.syncDevices();
  await waitFor(() => A.members.includes(bob.name));

  // ---- on the member list, was here before, but this device has no record that they still are
  const known = A.profiles;
  A.profiles = new Map([...known, [eve.name, { name: "旧成员", seq: 1, ts: 1 }]]);
  await frame(A, { t: "members", members: [{ user: alice.name, role: "owner" }, { user: bob.name, role: "member" }, { user: eve.name, role: "member" }] });
  await frame(A, { t: "backlog", items: [] });
  await A.syncDevices();
  check("名单上有、但不确定还是不是成员的人：由群主决定，不自动加", (await waitFor(() => A.requests.has(eve.name), 9000)) && !A.members.includes(eve.name));
  await A.answerRequest(eve.name, false);
  await frame(A, { t: "backlog", items: [] });
  await sleep(200);
  check("忽略后不再反复问", !A.claims.has(eve.name) && !A.requests.has(eve.name));
  A.profiles = known;

  // ---- removed: does not come back by itself, whatever the server lists
  await A.remove(bob.name);
  await waitFor(() => B2.removed);
  await frame(A, { t: "members", members: [{ user: alice.name, role: "owner" }, { user: bob.name, role: "member" }] });
  await A.syncDevices();
  check("被移出群的人不会自动回来", !A.members.includes(bob.name) && !A.absent.has(bob.name));

  // ---- one-to-one chats
  const r2 = await a.createRoom();
  const D = await open(a, r2);
  await D.createGroup("", [alice.name, bob.name]);
  await D.add(bob.name);
  const DB = await open(b2, r2);
  await waitFor(() => !!DB.state);
  DB.settlePair(alice.name);
  check("另一方的设备也记下这是两个人的私聊", DB.only?.length === 2 && DB.only.includes(alice.name) && DB.only.includes(bob.name), String(DB.only));
  await frame(D, { t: "accepted", user: eve.name, by: alice.name });
  await sleep(900);
  D.settlePair(eve.name);
  const refused = await fails(D.add(eve.name));
  check("私聊不加第三个人，换说法也不行", D.members.length === 2 && refused.includes("私聊不能加人") && !D.only!.includes(eve.name), refused);
  D.only = null; // an older client that does not know
  await D.add(eve.name);
  await waitFor(() => DB.errors.length > 0);
  check("别的设备把第三个人加进来时拒绝", DB.members.length === 2 && DB.errors.some((x) => String(x).includes("one-to-one")), String(DB.errors[0]));

  // ---- a room of mine alone: the server cannot name someone into it
  const r3 = await a.createRoom();
  const S = await open(a, r3);
  await S.createGroup("", [alice.name]);
  S.settlePair(eve.name);
  const self = await fails(S.add(eve.name));
  check("自己的房间只有自己的设备", S.only?.length === 1 && S.members.length === 1 && !!self, self);
  check("服务器拿它当和别人的私聊时不打开", !!(await fails(Promise.resolve().then(() => S.claimPair(eve.name)))));
  const r4 = await a.createRoom();
  const N = await open(a, r4);
  await N.createGroup("新群");
  N.settlePair(bob.name);
  check("只有自己的新群不会变成私聊", N.only === null);

  // ---- upgrade: a group that does not follow the old one
  const old = await device(await person(), { classic: true });
  const r5 = await old.createRoom();
  const O = await open(old, r5);
  await O.createGroup("老群");
  await O.commit(async () => ({ proposals: [], reinit: { group: pqGroupId(r5) } }));
  await waitFor(() => O.upgrading);
  const suite = SUITE_ID[PQ_CIPHERSUITE];
  const { kps } = await e.claimKeyPackages(old.name, undefined, undefined, suite);
  const context = e.ctxFor(suite);
  const mine = await e.newKeyPackage(PQ_CIPHERSUITE);
  const state = await createGroup({ context, groupId: pqGroupId(r5), keyPackage: mine.publicPackage, privateKeyPackage: mine.privatePackage });
  const c = await createCommit({ context, state, extraProposals: [await processKeyPackage({ context, state, keyPackage: kps[0].kp })], ratchetTreeExtension: true });
  await frame(O, { t: "welcome", seq: O.since + 1, data: toB64(encode(mlsMessageEncoder, c.welcome!)) });
  check("不能证明来自旧群的新群不会自动加入", O.upgrading && !O.members.includes(eve.name), String(O.suite));
  check("而是列出里面有谁，等人决定", !!O.successor?.members.includes(eve.name) && !O.successor.ok, String(O.successor?.members.length));

  // A device that really was left out: the person says yes, and it is back.
  const [pl, pm] = [await person(), await person()];
  const [l, m] = [await device(pl, { classic: true }), await device(pm, { classic: true })];
  const r6 = await l.createRoom();
  const L = await open(l, r6);
  await L.createGroup("落下一台");
  await L.add(m.name);
  const M = await open(m, r6);
  await waitFor(() => !!M.state);
  const refs = [...m.kps].filter(([, kp]) => kp.publicPackage.cipherSuite === suite).map(([ref]) => ref);
  await m.http("DELETE", "/api/keypackages", { refs });
  await L.commit(async () => ({ proposals: [], reinit: { group: pqGroupId(r6) } }));
  await waitFor(() => L.upgrading && M.upgrading);
  await startNewGroup(L);
  check("升级时带不上的人仍算成员", L.postQuantum && !L.members.includes(m.name) && L.absent.has(m.name));
  await m.topUpKeyPackages();
  l.forgetDevices(m.name);
  await L.syncDevices();
  check("之后补加时先问人", await waitFor(() => !!M.successor) && M.upgrading && M.successor!.members.includes(l.name), String(M.successor?.members));
  await L.sendText("你在吗");
  await sleep(300);
  await M.rejoin();
  const got = await waitFor(() => M.messages.some((x) => x.text === "你在吗"));
  check("确认后重新加入，也收到这期间的消息", got && M.postQuantum && M.fingerprint === L.fingerprint && !M.successor);
  await M.sendText("在");
  check("之后照常收发", (await waitFor(() => L.messages.some((x) => x.text === "在"))) && !M.errors.length && !L.errors.length, [...M.errors, ...L.errors].map(String).join(" | "));

  for (const x of [A, B, B2, D, DB, S, N, O, L, M]) x.disconnect();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
