// Changing who is in the group, for VeilClient (veil.ts): building a commit
// and getting the room to accept it (one commit wins per epoch; the others
// catch up and rebuild), and bringing members' devices in line with the
// directory (new devices added, revoked ones removed).
import { type ClientState, type KeyPackage, type Proposal, createCommit, createGroup, defaultProposalTypes, encode, mlsMessageEncoder, processKeyPackage, reinitCreateNewGroup, reinitGroup } from "ts-mls";
import { $t } from "../shared/i18n/index.js";
import { PQ_CIPHERSUITE, SUITE_ID } from "./device.js";
import { suspended, waitUpgrade } from "./upgrade.js";
import { toB64 } from "../shared/b64.js";
import type { VeilClient } from "./veil.js";
import { HttpError } from "./device.js";
import type { DeviceRef, Leaf } from "./messages.js";
import { leavesOf } from "./commit.js";
import { sendToken } from "./sealed.js";
import { afterAdd } from "./people.js";
import { allowed, removalNote } from "./roster.js";

const te = new TextEncoder();

export type Verdict = { ok: true } | { ok: false; error?: string };
/** A commit of ours waiting for the room's answer. */
export type Pending = { resolve: (v: Verdict) => void; newState: ClientState; consumed: Uint8Array[]; before: Leaf[]; out: string[]; newGroup?: boolean };
/** What a commit should do: extra proposals, devices to add (with a claimed key package), users and devices to remove. */
export type Built = {
  proposals: Proposal[];
  adds?: { user: string; device: string; kp: KeyPackage }[];
  removes?: string[];
  removeDevices?: DeviceRef[];
  /** End the group with a ReInit to the post-quantum suite and this group id (upgrade.ts). */
  reinit?: { group: Uint8Array };
  /** Start the group a ReInit announced, with `adds` in it (upgrade.ts). */
  newGroup?: { group: Uint8Array };
};

export const removeProposal = (leafIndex: number) => ({ proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } }) as Proposal;

/**
 * Build a commit on the current epoch and ask the room to accept it.
 * If someone else's commit won the epoch, catch up and rebuild. `build`
 * may return null when, on the current state, there is nothing to do.
 */
export function commit(c: VeilClient, build: (s: ClientState) => Promise<Built | null>, startsGroup = false) {
  const run = async () => {
    await c.ready();
    for (let attempt = 0; attempt < 50; attempt++) {
      const { done } = await c.enqueue(async () => {
        if (!c.state || c.removed) throw new Error("not in a group");
        // Being upgraded (upgrade.ts): nothing but the new group's first commit until it is there.
        if (suspended(c) !== startsGroup) {
          if (startsGroup) return { done: Promise.resolve({ ok: true } as Verdict) };
          return { done: waitUpgrade(c).then((): Verdict => {
            if (suspended(c)) throw new Error($t("群正在升级加密方式，请稍后再试"));
            return { ok: false };
          }) };
        }
        const b = await build(c.state);
        if (!b) return { done: Promise.resolve({ ok: true } as Verdict) };
        let r: Awaited<ReturnType<typeof createCommit>>;
        if (b.newGroup) {
          const kp = await c.device.newKeyPackage(PQ_CIPHERSUITE);
          r = await reinitCreateNewGroup({
            context: c.device.ctxFor(SUITE_ID[PQ_CIPHERSUITE]),
            state: c.state,
            keyPackage: kp.publicPackage,
            privateKeyPackage: kp.privatePackage,
            memberKeyPackages: (b.adds ?? []).map((a) => a.kp),
            groupId: b.newGroup.group,
            cipherSuite: PQ_CIPHERSUITE,
            ratchetTreeExtension: true,
          });
        } else if (b.reinit) {
          r = await reinitGroup({ context: c.ctx, state: c.state, groupId: b.reinit.group, version: "mls10", cipherSuite: PQ_CIPHERSUITE });
        } else {
          const proposals = [...b.proposals];
          for (const a of b.adds ?? []) {
            proposals.push(await processKeyPackage({ context: c.ctx, state: c.state, keyPackage: a.kp }));
          }
          for (const r of b.removeDevices ?? []) {
            const leaf = leavesOf(c.state).find((l) => l.device === r.device);
            if (leaf) proposals.push(removeProposal(leaf.index));
          }
          r = await createCommit({
            context: c.ctx,
            state: c.state,
            extraProposals: proposals,
            ratchetTreeExtension: true,
            // Removed from the group, or only devices cleaned up (roster.ts).
            ...(b.removes?.length || b.removeDevices?.length ? { authenticatedData: removalNote(b.removes ?? []) } : {}),
          });
        }
        const id = crypto.randomUUID();
        const done = new Promise<Verdict>((resolve) =>
          c.pending.set(id, { resolve, newState: r.newState, consumed: r.consumed, before: c.leaves, out: b.removes ?? [], newGroup: !!b.newGroup }),
        );
        const adds = (b.adds ?? []).map(({ user, device }) => ({ user, device }));
        const welcome = adds.length && r.welcome ? toB64(encode(mlsMessageEncoder, r.welcome)) : undefined;
        // The new epoch's send token (its hash), so members can post sealed right away.
        // (Not after a ReInit: nobody posts until the new group starts.)
        const token = b.reinit ? undefined : (await sendToken(c, r.newState)).hash;
        c.stats.commitsSent++;
        try {
          c.send({
            t: "commit",
            id,
            // The new group's first commit is of its epoch 0.
            epoch: b.newGroup ? 0 : c.epoch,
            ...(b.reinit ? { reinit: { suite: SUITE_ID[PQ_CIPHERSUITE], group: toB64(b.reinit.group) } } : {}),
            ...(b.newGroup ? { newGroup: true } : {}),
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
  if (!c.state || c.removed || !c.connected || suspended(c)) return;
  // Everyone in the encrypted group, and members whose devices were all
  // cleaned up (they may have a new one now). Not the room's own member
  // list: being on it is no reason to encrypt to someone.
  const users = [...new Set([...c.members, ...c.absent])].filter((u) => allowed(c, u));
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
  if (!toAdd.length && !revoked.size) return newEpoch(c);
  const claimed: { user: string; device: string; kp: KeyPackage }[] = [];
  for (const a of toAdd) {
    try {
      const { kps } = await c.device.claimKeyPackages(a.user, a.devices, c.room, c.suite);
      claimed.push(...kps.map((k) => ({ user: a.user, device: k.device, kp: k.kp })));
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
      // No key packages yet: the device announces itself again once it has some.
    }
  }
  if (!claimed.length && !revoked.size) return newEpoch(c);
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
  if (added) await afterAdd(c);
}

/**
 * The room asked for a new epoch: an account was locked by the identity
 * provider, and its devices still hold this epoch's send token (server:
 * room.ts locked()). A commit that changes nobody starts one, and they
 * cannot follow it. Whichever device gets there first does it; the room
 * then stops asking, and the others find nothing to do. (A commit that adds
 * or removes a device does as well, so this is only for when there is none.)
 */
async function newEpoch(c: VeilClient) {
  if (!c.epochDue) return;
  await c.commit(async () => (c.epochDue ? { proposals: [] } : null));
  c.epochDue = false;
}

/** Start the MLS group for a room we just created on the server (VeilClient.createGroup). */
export function startGroup(c: VeilClient, groupName: string, only: string[] | null = null) {
  return c.enqueue(async () => {
    if (c.state) throw new Error("already in a group");
    // Our own leaf, never uploaded. The suite is fixed for the group's life.
    const suite = c.device.groupSuite;
    const kp = await c.device.newKeyPackage(suite);
    c.state = await createGroup({
      context: c.device.ctxFor(SUITE_ID[suite]),
      groupId: te.encode(c.room),
      keyPackage: kp.publicPackage,
      privateKeyPackage: kp.privatePackage,
    });
    c.groupName = groupName;
    c.only = only && [...new Set(only)];
    c.joinEpoch = 0;
    c.joinedAt = Date.now();
    c.save();
    c.onChange?.();
  });
}
