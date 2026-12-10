// Changing who is in the group, for VeilClient (veil.ts): building a commit
// and getting the room to accept it (one commit wins per epoch; the others
// catch up and rebuild), and bringing members' devices in line with the
// directory (new devices added, revoked ones removed).
import { type ClientState, type KeyPackage, type Proposal, createCommit, defaultProposalTypes, encode, mlsMessageEncoder, processKeyPackage } from "ts-mls";
import { toB64 } from "../shared/b64.js";
import type { VeilClient } from "./veil.js";
import { HttpError } from "./device.js";
import type { DeviceRef, Leaf } from "./messages.js";
import { leavesOf } from "./commit.js";
import { sendToken } from "./sealed.js";

export type Verdict = { ok: true } | { ok: false; error?: string };
/** A commit of ours waiting for the room's answer. */
export type Pending = { resolve: (v: Verdict) => void; newState: ClientState; consumed: Uint8Array[]; before: Leaf[] };
/** What a commit should do: extra proposals, devices to add (with a claimed key package), users and devices to remove. */
export type Built = { proposals: Proposal[]; adds?: { user: string; device: string; kp: KeyPackage }[]; removes?: string[]; removeDevices?: DeviceRef[] };

export const removeProposal = (leafIndex: number) => ({ proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } }) as Proposal;

/**
 * Build a commit on the current epoch and ask the room to accept it.
 * If someone else's commit won the epoch, catch up and rebuild. `build`
 * may return null when, on the current state, there is nothing to do.
 */
export function commit(c: VeilClient, build: (s: ClientState) => Promise<Built | null>) {
  const run = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { done } = await c.enqueue(async () => {
        if (!c.state || c.removed) throw new Error("not in a group");
        const b = await build(c.state);
        if (!b) return { done: Promise.resolve({ ok: true } as Verdict) };
        const proposals = [...b.proposals];
        for (const a of b.adds ?? []) {
          proposals.push(await processKeyPackage({ context: c.device.ctx, state: c.state, keyPackage: a.kp }));
        }
        for (const r of b.removeDevices ?? []) {
          const leaf = leavesOf(c.state).find((l) => l.device === r.device);
          if (leaf) proposals.push(removeProposal(leaf.index));
        }
        const r = await createCommit({
          context: c.device.ctx,
          state: c.state,
          extraProposals: proposals,
          ratchetTreeExtension: true,
        });
        const id = crypto.randomUUID();
        const done = new Promise<Verdict>((resolve) =>
          c.pending.set(id, { resolve, newState: r.newState, consumed: r.consumed, before: c.leaves }),
        );
        const adds = (b.adds ?? []).map(({ user, device }) => ({ user, device }));
        const welcome = adds.length && r.welcome ? toB64(encode(mlsMessageEncoder, r.welcome)) : undefined;
        // The new epoch's send token (its hash), so members can post sealed right away.
        const { hash: token } = await sendToken(c, r.newState);
        c.stats.commitsSent++;
        try {
          c.send({
            t: "commit",
            id,
            epoch: c.epoch,
            data: toB64(encode(mlsMessageEncoder, r.commit)),
            welcome,
            adds,
            removes: b.removes ?? [],
            removeDevices: b.removeDevices ?? [],
            token,
          });
        } catch (e) {
          c.pending.delete(id);
          throw e;
        }
        return { done }; // wrapped so the queue does not wait for the verdict
      });
      const v = await done;
      if (v.ok) return attempt;
      if (v.error) throw new Error(v.error);
      // Rejected: the winning commit is already in our queue. Retry after it.
    }
    throw new Error("commit kept losing; giving up");
  };
  const p = c.commitLock.then(run);
  c.commitLock = p.catch(() => {});
  return p;
}

export async function syncOnce(c: VeilClient) {
  if (!c.state || c.removed || !c.connected) return;
  // Everyone the room lists as a member, including members whose devices
  // were all removed (they may have a new one now).
  const users = [...new Set([...c.members, ...c.roles.keys()])];
  const have = new Set(c.leaves.map((l) => l.device));
  const toAdd: { user: string; devices: string[] }[] = [];
  const revoked = new Set<string>();
  for (const u of users) {
    const d = await c.device.devicesOf(u);
    const missing = [...d.active.keys()].filter((id) => !have.has(id));
    if (missing.length) toAdd.push({ user: u, devices: missing });
    for (const id of d.revoked) {
      c.revokedDevices.add(id);
      if (have.has(id)) revoked.add(id);
    }
  }
  if (!toAdd.length && !revoked.size) return;
  const claimed: { user: string; device: string; kp: KeyPackage }[] = [];
  for (const a of toAdd) {
    try {
      const { kps } = await c.device.claimKeyPackages(a.user, a.devices, c.room);
      claimed.push(...kps.map((k) => ({ user: a.user, device: k.device, kp: k.kp })));
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
      // No key packages yet: the device announces itself again once it has some.
    }
  }
  if (!claimed.length && !revoked.size) return;
  let added = 0;
  await c.commit(async (state) => {
    // Re-check against the group as it is now: someone may have beaten us to it.
    const now = leavesOf(state);
    const present = new Set(now.map((l) => l.device));
    const adds = claimed.filter((c) => !present.has(c.device));
    const removeDevices = now.filter((l) => revoked.has(l.device) && l.device !== c.device.id).map(({ user, device }) => ({ user, device }));
    added = adds.length;
    if (!adds.length && !removeDevices.length) return null;
    return { proposals: [], adds, removeDevices };
  });
  if (added) await c.afterAdd();
}
