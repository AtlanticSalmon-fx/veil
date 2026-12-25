// Who may be in the post-quantum successor after a ReInit upgrade
// (client/upgrade.ts joinNewGroup). A member who was in the old group holds
// its resumption PSK, so they can build a *resumed* successor whose Welcome
// honest members join without being asked. The only thing that stops such a
// member (or a malicious server relaying their commit) from smuggling an extra
// account into the group is the check that the new group's devices are a
// subset of the old group's. This test drives both sides of that check through
// the same manual-injection path, so the rejection is unambiguous:
//   - a successor that smuggles in a stranger (eve) is refused: the honest
//     owner stays suspended on the old (classic) group and eve never appears;
//   - a clean successor (only the old members) is joined: the owner moves to
//     the post-quantum suite with the same two members and no eve.
// Run: npm run dev  (in another shell), then npm run test:reinit-admit
import { encode, mlsMessageEncoder, reinitCreateNewGroup } from "ts-mls";
import { VeilClient, VeilDevice, CIPHERSUITE, PQ_CIPHERSUITE, SUITE_ID } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { type RoomFrame, handle } from "../src/client/incoming.ts";
import { pqGroupId } from "../src/client/upgrade.ts";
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
async function device(p: Person, classic = false) {
  const d = new VeilDevice({
    name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store: new MemoryStore(),
    ...(classic ? { groupSuite: CIPHERSUITE, upgradeGroups: false } : {}),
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
const frame = (c: VeilClient, f: RoomFrame) => c.enqueue(() => handle(c, f));
const PQ = SUITE_ID[PQ_CIPHERSUITE];
const CLASSIC = SUITE_ID[CIPHERSUITE];

/** A real member `b` founds a resumed successor to the group `old` holds, with the given extra key packages. Returns the Welcome for `owner`. */
async function buildSuccessor(b: VeilDevice, bState: unknown, room: string, members: { kp: unknown }[]) {
  const ctx = b.ctxFor(PQ);
  const bobKp = await b.newKeyPackage(PQ_CIPHERSUITE);
  const r = await reinitCreateNewGroup({
    context: ctx,
    state: bState as never,
    keyPackage: bobKp.publicPackage,
    privateKeyPackage: bobKp.privatePackage,
    memberKeyPackages: members.map((m) => m.kp) as never,
    groupId: pqGroupId(room),
    cipherSuite: PQ_CIPHERSUITE,
    ratchetTreeExtension: true,
  });
  return r.welcome!;
}

async function scenario(smuggle: boolean) {
  const [alice, bob, eve] = [await person(), await person(), await person()];
  const a = await device(alice, true); // classic group, no auto-upgrade: we drive the ReInit
  const b = await device(bob, true);
  const e = await device(eve); // publishes post-quantum key packages
  await e.topUpKeyPackages();
  await b.topUpKeyPackages();

  const room = await a.createRoom();
  const A = await open(a, room);
  await A.createGroup("老群");
  await A.add(bob.name);
  const B = await open(b, room);
  await waitFor(() => !!B.state && B.members.length === 2);

  // The owner starts the ReInit; everyone is suspended on the classic group.
  await A.commit(async () => ({ proposals: [], reinit: { group: pqGroupId(room) } }));
  await waitFor(() => A.upgrading && B.upgrading);

  // Bob founds the resumed successor. In the smuggle case it also carries eve.
  const aliceKp = (await b.claimKeyPackages(alice.name, undefined, room, PQ)).kps[0].kp;
  const members: { kp: unknown }[] = [{ kp: aliceKp }];
  if (smuggle) members.push({ kp: (await b.claimKeyPackages(eve.name, undefined, undefined, PQ)).kps[0].kp });
  const welcome = await buildSuccessor(b, (B as unknown as { state: unknown }).state, room, members);

  // The server hands the owner that Welcome (as if it were the successor's).
  // A smuggled successor makes joinNewGroup throw; the real client swallows
  // that in its queue, so we do too and then check the owner stayed put.
  await frame(A, { t: "welcome", seq: A.since + 1, data: toB64(encode(mlsMessageEncoder, welcome)) }).catch(() => {});
  await waitFor(() => !A.upgrading, 4000);
  await sleep(200);

  const res = { joined: !A.upgrading, suite: A.suite, hasEve: A.members.includes(eve.name), members: A.members.length, successor: !!(A as unknown as { successor: unknown }).successor };
  for (const x of [A, B]) x.disconnect();
  return res;
}

async function main() {
  const bad = await scenario(true);
  check(
    "ReInit 后继群里偷塞陌生账号：诚实群主拒绝加入，陌生账号没进群",
    !bad.joined && bad.suite === CLASSIC && !bad.hasEve && !bad.successor,
    `joined=${bad.joined} suite=${bad.suite} hasEve=${bad.hasEve}`,
  );
  const good = await scenario(false);
  check(
    "干净的后继群（只有原成员）正常加入，升级到抗量子",
    good.joined && good.suite === PQ && !good.hasEve && good.members === 2,
    `joined=${good.joined} suite=${good.suite} members=${good.members}`,
  );
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((x) => { console.error(x); process.exit(1); });
