// Moving a group of the original suite to the post-quantum one (docs/pq.md),
// for VeilClient (veil.ts). A cipher suite is fixed for a group's life, so
// MLS does it with a ReInit (RFC 9420 §11.2):
//   1. an owner or admin commits a ReInit proposal (new suite, new group
//      id). Every member's group is then suspended: nobody can send in it.
//   2. the same device (or, if it went away, another owner or admin) starts
//      the new group, adding every device of the old one with a key package
//      of the new suite. The commit carries a resumption PSK from the old
//      group, so joining checks that the new group really follows it.
//   3. each device joins from its Welcome (joinGroupFromReinit) and carries on.
// The room (room.ts) accepts nothing in between, and only frames of the new
// group afterwards. Chat messages written meanwhile wait (sealed.ts) and go
// out once the new group is there. Devices that could not be added at once
// (offline, or no key package of the new suite yet) are added like any new
// device later, by syncDevices().
import { type ClientState, type Welcome, joinGroup, joinGroupFromReinit } from "ts-mls";
import { toB64 } from "../shared/b64.js";
import { $t } from "../shared/i18n/index.js";
import type { VeilClient } from "./veil.js";
import { HttpError, PQ_CIPHERSUITE, SUITE_ID } from "./device.js";
import { leavesOf } from "./commit.js";
import { noteLeftOut } from "./roster.js";
import type { Leaf } from "./messages.js";
import type { KeyPackage } from "ts-mls";

const te = new TextEncoder();
/** How long other owners and admins wait for the device that ended the group to start the new one (tests shorten it). */
export const timing = { takeoverMs: [20_000, 40_000] as [number, number] };

/** The group ended with a ReInit and this device is not in its successor yet. */
export function suspended(c: VeilClient): boolean {
  return c.state?.groupActiveState.kind === "suspendedPendingReinit";
}

/** Group id of the post-quantum group that follows a room's first group. */
export const pqGroupId = (room: string) => te.encode(`${room}/pq1`);

/**
 * Called after each device sync: upgrade this group if it is of the
 * original suite, we may (owner or admin, upgrades on), and every device in
 * it can join a post-quantum group (else later: the next sync tries again).
 */
export async function maybeUpgrade(c: VeilClient): Promise<void> {
  if (!c.device.upgradeGroups || !c.state || c.removed || !c.connected) return;
  if (suspended(c)) return scheduleTakeover(c);
  if (c.postQuantum || !c.canManage) return;
  const missing = await c.device.pqMissing(c.room, c.leaves.map(({ user, device }) => ({ user, device })));
  if (missing.length) {
    c.log(`[${c.name}/${c.room}] not upgrading yet: ${missing.length} device(s) without post-quantum key packages`);
    return;
  }
  if (!c.state || c.postQuantum || suspended(c)) return;
  c.log(`[${c.name}/${c.room}] upgrading the group to ${PQ_CIPHERSUITE}`);
  await c.commit(async (state) => {
    if (state.groupContext.cipherSuite === SUITE_ID[PQ_CIPHERSUITE]) return null;
    return { proposals: [], reinit: { group: pqGroupId(c.room) } };
  });
  if (suspended(c)) await startNewGroup(c);
}

/**
 * Step 2: start the new group with every device of the old one we can get
 * a key package for. Whoever's commit the room takes first wins; for the
 * others it is rejected and their Welcome is on its way.
 */
export async function startNewGroup(c: VeilClient): Promise<void> {
  if (!suspended(c) || !c.canManage) return;
  const old = c.state!;
  const reinit = (old.groupActiveState as Extract<ClientState["groupActiveState"], { kind: "suspendedPendingReinit" }>).reinit;
  if (reinit.cipherSuite !== SUITE_ID[PQ_CIPHERSUITE]) throw new Error(`cannot move to cipher suite ${reinit.cipherSuite}`);
  const others = leavesOf(old).filter((l) => l.device !== c.device.id);
  const byUser = new Map<string, string[]>();
  for (const l of others) byUser.set(l.user, [...(byUser.get(l.user) ?? []), l.device]);
  const adds: { user: string; device: string; kp: KeyPackage }[] = [];
  for (const [user, devices] of byUser) {
    try {
      const { kps } = await c.device.claimKeyPackages(user, devices, c.room, reinit.cipherSuite);
      adds.push(...kps.map((k) => ({ user, device: k.device, kp: k.kp })));
    } catch (e) {
      // Their devices are added later, once they have key packages for it.
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
  }
  await c.commit(async () => ({ proposals: [], adds, newGroup: { group: reinit.groupId } }), true);
}

/** Other owners and admins: if the new group does not come, start it ourselves. */
export function scheduleTakeover(c: VeilClient) {
  if (c.takeoverTimer || !c.canManage || !c.device.upgradeGroups) return;
  const [a, b] = timing.takeoverMs;
  c.takeoverTimer = setTimeout(() => {
    c.takeoverTimer = undefined;
    if (!suspended(c) || !c.connected) return;
    c.log(`[${c.name}/${c.room}] the new group did not come: starting it`);
    startNewGroup(c).catch((e) => c.log(`[${c.name}/${c.room}] upgrade: ${e}`));
  }, a + Math.random() * (b - a));
}

/**
 * A Welcome to the group that follows ours (we are suspended). Normally it
 * is the one that starts it, which proves that with a key from the old
 * group. A device that was left out at first gets a later ordinary add,
 * which proves nothing: anyone can make a group and say it is this one. So
 * the person is asked (c.successor). Returns whether we are in the group.
 */
export async function joinNewGroup(c: VeilClient, seq: number, data: string, welcome: Welcome, kp: { publicPackage: KeyPackage; privatePackage: never }): Promise<boolean> {
  const old = c.state!;
  const reinit = (old.groupActiveState as Extract<ClientState["groupActiveState"], { kind: "suspendedPendingReinit" }>).reinit;
  if (welcome.cipherSuite !== reinit.cipherSuite) throw new Error("the welcome is not for the group the ReInit announced");
  const context = c.device.ctxFor(welcome.cipherSuite);
  let state: ClientState;
  let resumed = true;
  try {
    state = await joinGroupFromReinit({ context, suspendedState: old, welcome, keyPackage: kp.publicPackage, privateKeyPackage: kp.privatePackage });
  } catch (e) {
    // Added after the new group started: an ordinary Welcome (no
    // resumption PSK). A Welcome that is neither fails both ways.
    try {
      state = await joinGroup({ context, welcome, keyPackage: kp.publicPackage, privateKeys: kp.privatePackage });
      resumed = false;
    } catch {
      throw e;
    }
  }
  if (resumed) {
    // The new group starts with devices of the old one only (the room
    // checked they belong to its members; this checks they were in it).
    const before = new Set(leavesOf(old).map((l) => l.device));
    const extra = leavesOf(state).filter((l) => !before.has(l.device));
    if (extra.length) throw new Error(`the new group has devices that were not in the old one: ${extra.map((l) => `${l.user}/${l.device}`).join(", ")}`);
  }
  if (toB64(state.groupContext.groupId) !== toB64(reinit.groupId)) throw new Error("the welcome is for another group");
  if (!resumed && !(c.successor?.ok && c.successor.data === data)) {
    c.successor = { seq, data, members: [...new Set(leavesOf(state).map((l) => l.user))] };
    c.onChange?.();
    return false;
  }
  c.state = state;
  finishUpgrade(c, seq, leavesOf(old));
  return true;
}

/**
 * The person agreed to go into c.successor. The room sends that Welcome
 * again when we connect; the log is read again from there, since a device
 * that waits passes over what is not for it.
 */
export async function rejoin(c: VeilClient): Promise<void> {
  const s = c.successor;
  if (!s || !suspended(c)) return;
  c.disconnect();
  await c.idle();
  c.successor = { ...s, ok: true };
  c.since = s.seq;
  await c.connect();
}

/** We are in the new group (joined it, or started it at `seq`). `before`: the devices of the old one. */
export function finishUpgrade(c: VeilClient, seq: number, before: Leaf[]) {
  c.successor = undefined;
  noteLeftOut(c, before);
  c.since = seq;
  c.joinEpoch = c.epoch; // nothing of this group before now was for us
  c.prevLeaves = undefined;
  c.tokenCache = undefined;
  c.stashedWelcome = undefined;
  if (c.takeoverTimer) clearTimeout(c.takeoverTimer);
  c.takeoverTimer = undefined;
  c.system(seq, 0, $t("群聊已升级为抗量子加密（X-Wing）。"));
  c.save();
  c.log(`[${c.name}/${c.room}] in the post-quantum group at epoch ${c.epoch}`);
  for (const w of c.upgradeWaiters.splice(0)) w();
  // What was written meanwhile goes out now.
  for (const id of c.parked.splice(0)) {
    const p = c.pendingApp.get(id);
    c.pendingApp.delete(id);
    if (p) c.enqueue(() => c.sendAppNow(p.payload, p.tries)).catch((e) => c.fail(e));
  }
  c.onChange?.();
  // Devices that could not join at once.
  c.scheduleDeviceSync();
}

/** Resolves once the group is upgraded, or after `ms` (whichever is first). */
export function waitUpgrade(c: VeilClient, ms = 60_000): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      resolve();
    }
    c.upgradeWaiters.push(done);
  });
}
