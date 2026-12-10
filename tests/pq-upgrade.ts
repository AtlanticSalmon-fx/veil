// Post-quantum key exchange (docs/pq.md), steps 2 and 3:
//   - new groups use X-Wing by default (the server says so)
//   - a group of the original suite is upgraded with a ReInit by its owner,
//     but only once every device in it has X-Wing key packages
//   - plain members cannot commit a ReInit; the room refuses it
//   - members keep writing during the upgrade: what is written meanwhile goes
//     out from the new group
//   - a member who was offline joins the new group when back (the Welcome
//     waits until their client gets to the ReInit)
//   - a new device after the upgrade joins with X-Wing
//   - if the device that ended the group goes away before starting the new
//     one, an admin starts it; the device joins when it comes back
// Run: npm run dev  (in another shell), then npm run test:pq-upgrade
import { VeilClient, VeilDevice, CIPHERSUITE, PQ_CIPHERSUITE, SUITE_ID } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { pqGroupId, timing } from "../src/client/upgrade.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const PQ = SUITE_ID[PQ_CIPHERSUITE];
const CLASSIC = SUITE_ID[CIPHERSUITE];
let failures = 0;
// An admin takes over after 1–2 s here (minutes would be too slow for a test).
timing.takeoverMs = [1000, 2000];

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean, ms = 30000) {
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
  const acct = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, "");
  return { authn, http, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
type Browser = ReturnType<typeof browserLikeFetch>;

/** classic: makes groups of the original suite and does not upgrade (an older app, as far as groups go). */
const device = (p: Person, http: Browser = p.http, o: { classic?: boolean } = {}) =>
  new VeilDevice({
    name: p.name,
    baseUrl: BASE,
    identityKey: p.keyPair,
    fetch: http.fetch,
    wsHeaders: http.wsHeaders,
    store: new MemoryStore(),
    ...(o.classic ? { groupSuite: CIPHERSUITE, upgradeGroups: false } : {}),
  });

async function loggedIn(p: Person): Promise<Browser> {
  const http = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: http.fetch, authenticator: p.authn });
  return http;
}

async function open(d: VeilDevice, room: string) {
  const c = new VeilClient({ device: d, room, autoReconnect: true });
  await c.init();
  await c.connect();
  return c;
}

const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => `${m.sender}:${m.text}`);
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);
const same = (cs: VeilClient[]) => new Set(cs.map((c) => `${c.suite}/${c.epoch}/${c.fingerprint}`)).size === 1;
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);
const pqRefs = (d: VeilDevice) => [...d.kps].filter(([, kp]) => kp.publicPackage.cipherSuite === PQ).map(([ref]) => ref);

async function main() {
  const [alice, bob, carol, dave] = [await person(), await person(), await person(), await person()];

  // 1. New groups: X-Wing, because the server says so.
  const d0 = device(dave);
  await d0.init();
  const pool = await d0.json<{ pq?: boolean }>("GET", "/api/keypackages");
  const r0 = await d0.createRoom();
  const R0 = await open(d0, r0);
  await R0.createGroup("默认");
  check("服务器默认开抗量子，新群用 X-Wing", pool.pq === true && d0.upgradeGroups && R0.postQuantum, `pq=${pool.pq} suite=${R0.suite}`);
  R0.disconnect();

  // 2. A group from before: the original suite, alice owner, bob (two
  //    devices) and carol members.
  const a1 = device(alice, await loggedIn(alice), { classic: true });
  const b1 = device(bob, bob.http, { classic: true });
  const b2 = device(bob, await loggedIn(bob), { classic: true });
  const c1 = device(carol, carol.http, { classic: true });
  await Promise.all([a1, b1, b2, c1].map((d) => d.init()));
  const room = await a1.createRoom();
  const A = await open(a1, room);
  await A.createGroup("老群");
  await A.add(bob.name);
  await A.add(carol.name);
  const [B1, B2, C] = [await open(b1, room), await open(b2, room), await open(c1, room)];
  check("老群是原套件", await waitFor(() => same([A, B1, B2, C])) && A.suite === CLASSIC && A.leaves.length === 4, `${A.suite} ${A.leaves.length}`);
  await A.sendText("before");
  await waitFor(() => texts(C).includes(`${alice.name}:before`));

  // A plain member may not end the group.
  const denied = await B1.commit(async () => ({ proposals: [], reinit: { group: pqGroupId(room) } })).then(
    () => "ok",
    (e) => String(e.message),
  );
  check("普通成员提交 ReInit 被服务器拒绝", denied.includes("群主和管理员"), denied);

  // 3. One of bob's devices has no X-Wing key packages (as if its app were
  //    older): the owner does not upgrade yet.
  await b2.http("DELETE", "/api/keypackages", { refs: pqRefs(b2) });
  a1.upgradeGroups = true;
  const missing = await a1.pqMissing(room, A.leaves.map(({ user, device }) => ({ user, device })));
  await A.syncDevices();
  await sleep(500);
  check(
    "有设备没有 X-Wing KeyPackage 时不升级",
    missing.length === 1 && missing[0].device === b2.id && !A.postQuantum && !A.upgrading && (await dump(room)).reinit === 0,
    JSON.stringify(missing),
  );

  // 4. It gets some (it was updated). Carol is offline. The owner upgrades;
  //    bob writes while it happens.
  await b2.topUpKeyPackages();
  C.disconnect();
  await sleep(200);
  const upgrading = A.syncDevices();
  await waitFor(() => B1.upgrading || B1.postQuantum, 10000);
  const during = B1.sendText("during");
  await upgrading;
  await during;
  check(
    "群主升级：在线设备都进了 X-Wing 新群",
    await waitFor(() => [A, B1, B2].every((c) => c.postQuantum) && same([A, B1, B2])),
    [A, B1, B2].map((c) => `${c.suite}/${c.epoch}`).join(" "),
  );
  check("新群里还是原来那几台设备", A.leaves.length === 4 && B1.leaves.length === 4, String(A.leaves.length));
  check("升级过程中写的消息从新群发出、大家收到", await waitFor(() => texts(A).includes(`${bob.name}:during`) && texts(B2).includes(`${bob.name}:during`)), texts(A).join(" / "));
  check("提示群已升级", notes(A).some((n) => n.includes("抗量子")) && notes(B1).some((n) => n.includes("抗量子")));
  const d1 = await dump(room);
  check("服务器只认新群的帧（记下新群 id），ReInit 已结束", d1.reinit === 0 && typeof d1.gid === "string" && d1.gid.length > 0, `${d1.reinit} ${d1.gid}`);
  await A.sendText("after");
  check("升级后互发消息", await waitFor(() => texts(B1).includes(`${alice.name}:after`)));

  // 5. Carol comes back: the ReInit, then her Welcome to the new group.
  const C2 = await open(c1, room);
  check("离线成员回来后加入新群", await waitFor(() => C2.postQuantum && same([A, C2])), `${C2.suite}/${C2.epoch} vs ${A.suite}/${A.epoch}`);
  check("她能读到升级后的消息", await waitFor(() => texts(C2).includes(`${alice.name}:after`)), texts(C2).join(" / "));
  await C2.sendText("carol back");
  check("她发的大家收到", await waitFor(() => texts(B2).includes(`${carol.name}:carol back`)));
  await sleep(300);
  check("所有 Welcome 都已删除", (await dump(room)).welcome.length === 0, String((await dump(room)).welcome.length));

  // 6. A new device of carol's after the upgrade joins with X-Wing.
  const c3 = device(carol, await loggedIn(carol));
  await c3.init();
  const C3 = await open(c3, room);
  check("升级后新设备用 X-Wing 自动加入", await waitFor(() => !!C3.state && C3.postQuantum && same([A, C2, C3])), `${C3.suite}`);

  // 7. Takeover: another old group, bob is an admin. Alice ends the group
  //    and goes away before starting the new one; bob starts it.
  const room2 = await a1.createRoom();
  a1.upgradeGroups = false;
  const A2 = await open(a1, room2);
  await A2.createGroup("接手");
  await A2.add(bob.name);
  await A2.add(carol.name);
  const [B21, C21] = [await open(b1, room2), await open(c1, room2)];
  await waitFor(() => same([A2, B21, C21]));
  await A2.setRole(bob.name, "admin");
  await waitFor(() => B21.canManage);
  b1.upgradeGroups = true;
  await A2.commit(async () => ({ proposals: [], reinit: { group: pqGroupId(room2) } }));
  A2.disconnect();
  check("ReInit 后群主离开，管理员接手建新群", await waitFor(() => B21.postQuantum && C21.postQuantum && same([B21, C21])), `${B21.suite} ${C21.suite}`);
  const A2b = await open(a1, room2);
  check("群主回来后也加入新群", await waitFor(() => A2b.postQuantum && same([A2b, B21])), `${A2b.suite}`);
  await A2b.sendText("back");
  check("之后照常收发", await waitFor(() => texts(C21).includes(`${alice.name}:back`)));

  for (const c of [A, B1, B2, C2, C3, A2b, B21, C21]) c.disconnect();
  const errs = [A, B1, B2, C2, C3, A2b, B21, C21].flatMap((c) => c.errors);
  check("没有客户端报错", errs.length === 0, errs.map(String).join(" | "));
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
