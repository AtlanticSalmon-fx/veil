// Checking a commit against what the room allowed. The room orders commits
// and checks who may add or remove whom, but it cannot read a commit: only
// what the committer declared. Every member checks the decrypted commit here.
import { type ClientState, type Proposal, defaultProposalTypes, nodeTypes } from "ts-mls";
import { decodeIdentity, deviceId } from "../shared/identity.js";
import { toB64 } from "../shared/b64.js";
import type { Leaf } from "./messages.js";

export function userOf(identity: Uint8Array): string {
  return decodeIdentity(identity)?.u ?? "?";
}

/** Every device in the group, with its MLS leaf index. */
export function leavesOf(state: ClientState): Leaf[] {
  const out: Leaf[] = [];
  state.ratchetTree.forEach((n, i) => {
    if (i % 2 !== 0 || n?.nodeType !== nodeTypes.leaf) return;
    out.push({
      index: i / 2,
      user: userOf((n.leaf.credential as { identity: Uint8Array }).identity),
      device: deviceId(n.leaf.signaturePublicKey),
    });
  });
  return out;
}

/** The users whose devices a commit's proposals add. */
export function addedUsers(proposals: Proposal[]): string[] {
  return proposals.flatMap((p) =>
    p.proposalType === defaultProposalTypes.add
      ? [userOf(((p as Extract<Proposal, { add: unknown }>).add.keyPackage.leafNode.credential as { identity: Uint8Array }).identity)]
      : [],
  );
}

/** What the room allowed a commit to change (server: room.ts CommitChanges). */
export type CommitChanges = {
  adds: { user: string; device: string }[];
  removes: string[];
  removeDevices: { user: string; device: string }[];
  /** A ReInit to this suite and group id (base64), which only owners and admins may commit. */
  reinit?: { suite: number; group: string };
  newGroup?: true;
};

/**
 * Does a commit's (decrypted) content stay within what the room allowed?
 * The room checks who may add and remove people, but it cannot read the
 * commit, only what the committer declared. Here every member checks that
 * the commit adds no device and removes no leaf beyond that declaration,
 * and that whoever it says it removes is really out: the room drops them from
 * its list, and nobody would notice that they still get the group's keys.
 * `before`: the group's leaves before the commit. `changes` absent: a commit
 * from before the room recorded this; accepted as before. Returns why the
 * commit is refused, or null.
 */
export function checkCommit(
  before: Leaf[],
  changes: CommitChanges | undefined,
  senderDevice: string | null,
  senderLeafIndex: number | undefined,
  proposals: Proposal[],
): string | null {
  if (senderLeafIndex === undefined) return "commit not sent by a member";
  const sender = before.find((l) => l.index === senderLeafIndex);
  if (!sender) return "commit from an unknown leaf";
  if (senderDevice && sender.device !== senderDevice) return "commit signed by another device than the one that sent it";
  if (!changes) return null;
  for (const p of proposals) {
    if (p.proposalType === defaultProposalTypes.update) continue;
    if (p.proposalType === defaultProposalTypes.add) {
      const leaf = (p as Extract<Proposal, { add: unknown }>).add.keyPackage.leafNode;
      const user = userOf((leaf.credential as { identity: Uint8Array }).identity);
      const device = deviceId(leaf.signaturePublicKey);
      if (!changes.adds.some((a) => a.user === user && a.device === device)) return `adds ${user}/${device}, which the room did not allow`;
      continue;
    }
    if (p.proposalType === defaultProposalTypes.remove) {
      const removed = (p as Extract<Proposal, { remove: unknown }>).remove.removed;
      const leaf = before.find((l) => l.index === removed);
      if (!leaf) return "removes an empty leaf";
      if (!changes.removes.includes(leaf.user) && !changes.removeDevices.some((d) => d.device === leaf.device && d.user === leaf.user)) {
        return `removes ${leaf.user}/${leaf.device}, which the room did not allow`;
      }
      continue;
    }
    if (p.proposalType === defaultProposalTypes.reinit) {
      // Moving the group to another suite (upgrade.ts): only as the room allowed.
      const r = (p as Extract<Proposal, { reinit: unknown }>).reinit;
      if (!changes.reinit || r.cipherSuite !== changes.reinit.suite || toB64(r.groupId) !== changes.reinit.group) return "a ReInit the room did not allow";
      continue;
    }
    return `proposal type ${p.proposalType} is not used by Veil`;
  }
  const gone = new Set(proposals.flatMap((p) => (p.proposalType === defaultProposalTypes.remove ? [(p as Extract<Proposal, { remove: unknown }>).remove.removed] : [])));
  const kept = before.find((l) => !gone.has(l.index) && (changes.removes.includes(l.user) || changes.removeDevices.some((d) => d.device === l.device)));
  if (kept) return `says it removes ${kept.user}/${kept.device}, but does not`;
  // The room thinks the group is ending: it must really be.
  if (changes.reinit && !proposals.some((p) => p.proposalType === defaultProposalTypes.reinit)) return "the room expected a ReInit";
  return null;
}
