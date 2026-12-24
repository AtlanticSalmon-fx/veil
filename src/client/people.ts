// Who is in the group, for VeilClient (veil.ts): adding members (directly
// or once they accept an invitation), removing them, telling newcomers what
// they cannot read from before they joined, my display name, and keeping
// members' devices in line with the directory (membership.ts does the commits).
import { $t } from "../shared/i18n/index.js";
import { HttpError } from "./device.js";
import { EDIT_WINDOW_DEFAULT } from "./messages.js";
import { leavesOf } from "./commit.js";
import { removeProposal } from "./membership.js";
import * as membership from "./membership.js";
import * as upgrade from "./upgrade.js";
import * as lists from "./lists.js";
import { allowed } from "./roster.js";
import type { VeilClient } from "./veil.js";

export async function add(c: VeilClient, user: string): Promise<{ devices: number; missing: number }> {
  if (c.members.includes(user)) throw new Error($t("{user} 已经在群里", { user }));
  if (!allowed(c, user)) throw new Error($t("私聊不能加人"));
  const { kps, missing } = await c.device.claimKeyPackages(user, undefined, c.room, c.suite);
  let added = 0;
  await c.commit(async (state) => {
    // Someone else (another admin) may have added them meanwhile.
    const present = new Set(leavesOf(state).map((l) => l.device));
    const adds = kps.filter((k) => !present.has(k.device)).map((k) => ({ user, device: k.device, kp: k.kp }));
    added = adds.length;
    return adds.length ? { proposals: [], adds } : null;
  });
  if (added) await afterAdd(c);
  return { devices: added, missing: missing.length };
}

export async function invite(c: VeilClient, user: string): Promise<{ added: true; devices: number; missing: number } | { added: false; accepted: boolean }> {
  if (c.members.includes(user)) throw new Error($t("{user} 已经在群里", { user }));
  // A member already, whose devices are all gone from the group: just add the new ones.
  if (c.roles.has(user)) return { added: true, ...(await c.add(user)) };
  const res = await c.device.http("POST", `/api/rooms/${encodeURIComponent(c.room)}/invite`, { user });
  const body = (await res.json().catch(() => ({}))) as { direct?: boolean; pending?: boolean; accepted?: boolean; error?: string };
  if (!res.ok) throw new HttpError(res.status, body.error ?? `HTTP ${res.status}`);
  if (body.direct) return { added: true, ...(await c.add(user)) };
  if (body.accepted) addAccepted(c, user, c.name);
  return { added: false, accepted: !!body.accepted };
}

/**
 * `user` accepted an invite to this group: add them, if nobody else does
 * first. The one who invited them goes first; other owners and admins wait
 * a little, then check whether it is still needed.
 */
export function addAccepted(c: VeilClient, user: string, by: string) {
  if (!c.canManage || c.addingAccepted.has(user) || !allowed(c, user)) return;
  c.addingAccepted.add(user);
  const delay = by === c.name ? Math.random() * 300 : 1500 + Math.random() * 2500;
  setTimeout(() => {
    const already = c.members.includes(user) || c.leaves.some((l) => l.user === user);
    (already || !c.state || c.removed ? Promise.resolve() : c.add(user).then(() => {}))
      .catch((e) => c.log(`[${c.name}] adding ${user} after they accepted: ${e}`))
      .finally(() => c.addingAccepted.delete(user));
  }, delay);
}

/**
 * New members and devices cannot read anything from before they joined, so
 * tell them the group's name (and, from the owner, the settings) again.
 */
export async function afterAdd(c: VeilClient) {
  if (c.groupName || (c.canManage && c.groupAvatar)) await resendMeta(c);
  if (c.role === "owner" && hasSettings(c)) await c.updateSettings({});
  if (c.canManage && c.timer) await resendTimer(c);
  await lists.resendPins(c);
  await lists.syncTasks(c);
  if (c.canManage && c.notice?.text) await resendNotice(c);
  if (c.canManage) await c.resendHooks();
  await c.syncProfile(true);
  c.onAdded?.();
}

/** Tell the group the timer again, unchanged (new members cannot read the earlier one). */
export function resendTimer(c: VeilClient): Promise<void> {
  return c.post({ type: "timer", seconds: c.timer, ts: Date.now(), repeat: true });
}

/** Settings differ from what a new member's client assumes, so they need telling. */
export function hasSettings(c: VeilClient): boolean {
  return c.aiEnabled || !!c.teamAi || c.editWindow !== EDIT_WINDOW_DEFAULT;
}

/** The announcement again, for members and devices that just joined. */
export function resendNotice(c: VeilClient): Promise<void> {
  const n = c.notice!;
  return c.post({ type: "notice", text: n.text, ts: n.ts, by: n.by, repeat: true });
}

/** The group's name and avatar again, for members and devices that just joined. */
export function resendMeta(c: VeilClient): Promise<void> {
  return c.post({ type: "meta", name: c.groupName, ts: Date.now(), repeat: true, ...(c.canManage ? { avatar: c.groupAvatar } : {}) });
}

export async function remove(c: VeilClient, user: string) {
  return c.commit(async (state) => {
    const theirs = leavesOf(state).filter((l) => l.user === user);
    if (!theirs.length && !c.roles.has(user)) throw new Error($t("{user} 不在群里", { user }));
    return { proposals: theirs.map((l) => removeProposal(l.index)), removes: [user] };
  });
}

export async function syncProfile(c: VeilClient, force = false): Promise<void> {
  const p = c.device.profile;
  if (!p.ts || !c.state || c.removed || !c.connected) return;
  if (!force && c.profileSent >= p.ts) return;
  const before = c.profileSent;
  c.profileSent = Math.max(c.profileSent, p.ts);
  try {
    await c.post({ type: "profile", name: p.name, ts: p.ts, ...(p.avatar ? { avatar: p.avatar } : {}) });
  } catch (e) {
    c.profileSent = before; // not sent: try again on the next connect
    throw e;
  }
}

/**
 * Someone new (a member or a device) just joined: introduce myself again,
 * soon, encrypted for the group as it is now. Several of my devices may be
 * online; if one of them already did it at this epoch or later, the
 * others skip it.
 */
export function scheduleProfile(c: VeilClient) {
  if (!c.device.profile.ts) return;
  c.profileDueEpoch = Math.max(c.profileDueEpoch, c.epoch);
  if (c.profileTimer) return;
  c.profileTimer = setTimeout(() => {
    c.profileTimer = undefined;
    if (c.profileEpoch >= c.profileDueEpoch) return;
    c.syncProfile(true).catch((e) => c.log(`[${c.name}/${c.room}] profile: ${e}`));
  }, 200 + Math.random() * 1500);
}

export function scheduleDeviceSync(c: VeilClient, user?: string) {
  if (user) c.device.forgetDevices(user);
  if (!c.state || c.removed) return;
  if (c.syncTimer) return;
  c.syncTimer = setTimeout(() => {
    c.syncTimer = undefined;
    c.syncDevices().catch((e) => c.log(`[${c.name}/${c.room}] device sync: ${e}`));
  }, c.syncDelay(user, c));
}

export function syncDevices(c: VeilClient): Promise<void> {
  if (c.syncing) {
    c.syncAgain = true;
    return c.syncing;
  }
  c.syncing = (async () => {
    try {
      do {
        c.syncAgain = false;
        await membership.syncOnce(c);
      } while (c.syncAgain);
      // Then, if it is time, move the group to the post-quantum suite.
      await upgrade.maybeUpgrade(c);
    } finally {
      c.syncing = undefined;
    }
  })();
  return c.syncing;
}
