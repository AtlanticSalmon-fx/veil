// Who this device lets into a room, for VeilClient (veil.ts), as far as it
// can know that by itself. The server keeps a member list and says which
// rooms are one-to-one chats, for its own checks; what decides whether this
// device encrypts to someone is what is recorded here:
//
//   absent  members whose last device was cleaned up (they signed out
//           everywhere), not removed from the group. A new device of theirs
//           is added again by itself. Whoever commits a removal says in the
//           commit which of the two it is (its authenticated data, signed
//           and bound to the commit).
//   only    a one-to-one chat (or the room of my own devices): the people
//           it is for. Fixed once known; nobody else is added, and a commit
//           that adds someone else is refused. null: a group.
import type { Proposal } from "ts-mls";
import { asObj } from "../shared/wire.js";
import { $t } from "../shared/i18n/index.js";
import { noteAdmission, resetEpochs } from "./admit.js";
import { type CommitChanges, addedUsers } from "./commit.js";
import type { Leaf } from "./messages.js";
import type { VeilClient } from "./veil.js";

/** A commit's authenticated data: the people it removes from the group (as opposed to devices it cleans up). */
export const removalNote = (out: string[]) => new TextEncoder().encode(JSON.stringify({ v: 1, out }));

/** The people a commit says it removes; null if it says nothing (a client from before this). */
export function readRemovalNote(aad: Uint8Array): string[] | null {
  if (!aad.length) return null;
  try {
    const v = asObj(JSON.parse(new TextDecoder().decode(aad)));
    return v?.v === 1 && Array.isArray(v.out) ? v.out.filter((u): u is string => typeof u === "string") : null;
  } catch {
    return null;
  }
}

/** After a commit: who is still a member without a device. `out`: whom it removed (null: not said, go by the room's record). */
export function noteRoster(c: VeilClient, before: Leaf[], out: string[] | null, changes?: CommitChanges) {
  const now = new Set(c.members);
  const removed = (u: string) => (out ? out.includes(u) : !changes || changes.removes.includes(u));
  for (const u of new Set(before.map((l) => l.user))) if (!now.has(u) && !removed(u)) c.absent.add(u);
  for (const u of [...c.absent]) if (now.has(u) || removed(u)) c.absent.delete(u);
  noteAdmission(c, [...new Set([...before.map((l) => l.user), ...(out ?? changes?.removes ?? [])])].filter((u) => !now.has(u) && removed(u)));
}

/** The group moved to a new one (upgrade.ts): members whose devices could not come along yet. */
export function noteLeftOut(c: VeilClient, before: Leaf[]) {
  const now = new Set(c.members);
  for (const l of before) if (!now.has(l.user)) c.absent.add(l.user);
  resetEpochs(c);
}

/**
 * Once, for a room saved before `absent` was kept: members the server lists
 * who have no device in the group, if they were in it before (they told the
 * group their name, inside MLS).
 */
export function seedAbsent(c: VeilClient) {
  if (!c.absentUnknown || !c.state) return;
  c.absentUnknown = false;
  const now = new Set(c.members);
  for (const u of c.roles.keys()) if (!now.has(u) && c.profiles.has(u)) c.absent.add(u);
  c.save();
}

/** May `user` be in this room, as far as `only` goes? */
export const allowed = (c: VeilClient, user: string) => !c.only || c.only.includes(user);

/** Someone a commit adds who has no place in this room, if any. */
export const outsider = (c: VeilClient, proposals: Proposal[]) => addedUsers(proposals).find((u) => !allowed(c, u));

/** Holds my favourites: they are copies that name the chat they came from. */
const holdsFavorites = (c: VeilClient) => c.pins.some((p) => p.room);
const within = (c: VeilClient, pair: string[]) => c.members.every((u) => pair.includes(u));

function fix(c: VeilClient, pair: string[]) {
  c.only = [...new Set(pair)];
  c.save();
}

/**
 * For a room this device did not start as a one-to-one chat itself (another
 * of my devices or the other person did, or it is from before this was
 * kept): the server says it is one with `peer`. Taken over only when that
 * is what the encrypted group looks like. Alone in it, only if I started it
 * and know the person already; else it stays open until they are in it.
 */
export function settlePair(c: VeilClient, peer: string | null | undefined) {
  if (c.only !== undefined || !peer || !c.state || c.removed) return;
  const pair = [c.name, peer];
  if (!within(c, pair)) return;
  const waiting = c.joinSeq === 0 && !c.groupName && !holdsFavorites(c) && c.device.pinned.has(peer);
  if (peer === c.name || c.members.length === 2 || waiting) fix(c, pair);
}

/** I open the one-to-one chat with `peer`, and this is the room the server gave: refuse it if it is for others. */
export function claimPair(c: VeilClient, peer: string) {
  const pair = [c.name, peer];
  const ok = c.only !== undefined ? !!c.only && c.only.includes(peer) : !c.state || (within(c, pair) && !c.groupName && !holdsFavorites(c));
  if (!ok) throw new Error($t("服务器给出的不是你和对方的私聊，没有打开"));
  if (c.only === undefined && c.state) fix(c, pair);
}
