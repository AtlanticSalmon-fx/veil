// What arrives over the room's socket, for VeilClient (veil.ts): the member
// list, Welcomes, the log (commits and sealed chat messages), and answers to
// our own requests. Everything here runs one at a time in the client's queue.
// Decrypted chat payloads go on to apply.ts.
import { type IncomingMessageCallback, decode, joinGroup, mlsMessageDecoder, processMessage, wireformats, zeroOutUint8Array } from "ts-mls";
import { fromB64, toB64 } from "../shared/b64.js";
import { $t } from "../shared/i18n/index.js";
import type { VeilClient } from "./veil.js";
import * as people from "./people.js";
import { type Leaf, type Role, parsePayload, timerText } from "./messages.js";
import { type CommitChanges, checkCommit } from "./commit.js";
import { applyHookItem, applyPayload, dropDeadHooks, noteMembership } from "./apply.js";
import { readFor } from "./older.js";
import { noteRoster, outsider, readRemovalNote } from "./roster.js";
import { cleanProof } from "../shared/admit.js";
import { claimed, noteStrays } from "./admit.js";
import { finishUpgrade, joinNewGroup, scheduleTakeover, suspended } from "./upgrade.js";

/** A log entry as the room sends it (in the backlog, or live as a "msg" frame). */
export type LogItem = Parameters<typeof handleLogItem>[1];

/** What the room sends over the socket (room.ts). Fields are read as the server wrote them. */
export type RoomFrame =
  | { t: "members"; members: { user: string; role: Role }[]; hooks?: unknown[]; rotate?: boolean }
  | { t: "welcome"; seq: number; data: string }
  | { t: "accepted"; user: string; by?: string; proof?: unknown }
  | { t: "devices"; user: string }
  | { t: "retention"; days?: number; room?: number | null; server?: number; vanish?: number }
  /** more: a page; the rest comes when asked for with { t: "more", after: next } (socket.ts). */
  | { t: "backlog"; items: LogItem[]; expired?: boolean; more?: boolean; next?: number }
  | ({ t: "msg" } & LogItem)
  | { t: "ok"; id: string }
  | { t: "reject"; id: string; reason?: string; error?: string }
  | { t: "error"; id?: string; error?: string };

export async function handle(c: VeilClient, msg: RoomFrame) {
  switch (msg.t) {
    case "members":
      c.roles = new Map((msg.members as { user: string; role: Role }[]).map((m) => [m.user, m.role]));
      // With it, the webhooks the room still takes notifications for (a
      // server from before that says nothing). On connecting this comes
      // before the backlog, which may hold the message that deleted one:
      // looked at after it.
      c.liveHooks = Array.isArray(msg.hooks) ? msg.hooks.map(String) : undefined;
      if (c.liveHooks && c.connected) dropDeadHooks(c, c.liveHooks);
      // The room waits for a new epoch (someone's account was locked): one
      // of us makes a commit that changes nobody (membership.ts syncOnce).
      c.epochDue = msg.rotate === true;
      if (c.epochDue) c.scheduleDeviceSync();
      c.onChange?.();
      return;
    case "welcome":
      return handleWelcome(c, msg.seq, msg.data);
    case "accepted":
      // Someone accepted an invite to this group, or opened a link to it (we are owner or admin).
      claimed(c, String(msg.user), String(msg.by ?? ""), cleanProof(msg.proof));
      return;
    case "devices":
      // Someone's devices changed: add the new one / remove the revoked one.
      c.scheduleDeviceSync(msg.user);
      noteStrays(c, msg.user);
      // Stop accepting messages from a revoked device right away.
      c.device
        .devicesOf(msg.user, true)
        .then((d) => d.revoked.forEach((id) => c.revokedDevices.add(id)))
        .catch(() => {});
      return;
    case "retention":
      c.retention = { days: Number(msg.days) || 0, room: msg.room ?? null, server: Number(msg.server) || 0, vanish: Number(msg.vanish) || 0 };
      c.onChange?.();
      return;
    case "backlog":
      if (msg.expired && c.state && c.since > 0) {
        const days = c.retention?.days;
        const vanish = c.retention?.vanish || c.timer;
        c.system(
          c.since,
          99,
          vanish
            ? $t("这台设备离线期间，有一部分消息已经到了定时消失的时间（{timer}）或服务器的保留期限，已从服务器删除，所以没能收到。", { timer: timerText(vanish) })
            : days
              ? $t("这台设备离线期间，有一部分消息超过了服务器的保留期限（{days} 天），已从服务器删除，所以没能收到。其他设备上已经收到的记录不受影响。", { days })
              : $t("这台设备离线期间，有一部分消息超过了服务器的保留期限，已从服务器删除，所以没能收到。其他设备上已经收到的记录不受影响。"),
        );
      }
      for (const item of msg.items) await handleLogItem(c, item);
      if (msg.more) return; // the last page is still to come
      if (c.liveHooks && c.state) dropDeadHooks(c, c.liveHooks);
      noteStrays(c);
      // Saved outbox entries the server never stored: send them again.
      for (const id of c.restoredOutbox) {
        const p = c.pendingApp.get(id);
        c.pendingApp.delete(id);
        if (p && c.state && !c.removed) c.enqueue(() => c.sendAppNow(p.payload)).catch((e) => c.fail(e));
      }
      c.restoredOutbox.clear();
      return;
    case "msg":
      return handleLogItem(c, msg);
    case "ok": {
      const op = c.pendingOps.get(msg.id);
      c.pendingOps.delete(msg.id);
      op?.resolve();
      return;
    }
    case "reject": {
      const p = c.pending.get(msg.id);
      if (p) {
        c.pending.delete(msg.id);
        c.stats.commitRejects++;
        p.consumed.length = 0; // nothing to wipe: new state was never used
        // We stay on the old state, so keys consumed meanwhile can go now.
        c.deferredWipe.forEach(zeroOutUint8Array);
        c.deferredWipe = [];
        p.resolve(msg.reason === "forbidden" ? { ok: false, error: msg.error } : { ok: false });
      }
      const app = c.pendingApp.get(msg.id);
      if (app) {
        c.pendingApp.delete(msg.id);
        c.stats.appRejects++;
        // Epoch moved under us; the commit that moved it is already queued
        // ahead of us, so re-encrypting now uses the new epoch.
        c.enqueue(() => c.sendAppNow(app.payload)).catch((e) => c.fail(e));
      }
      return;
    }
    case "error": {
      const op = msg.id && c.pendingOps.get(msg.id);
      if (msg.id && op) {
        c.pendingOps.delete(msg.id);
        return op.reject(new Error(msg.error));
      }
      c.fail(new Error(msg.error));
    }
  }
}

export async function handleWelcome(c: VeilClient, seq: number, data: string) {
  if (c.removed) return;
  const m = decode(mlsMessageDecoder, fromB64(data));
  const welcome = m?.wireformat === wireformats.mls_welcome ? m.welcome : undefined;
  if (c.state) {
    // A Welcome to the group that follows ours after a ReInit (upgrade.ts)
    // is joined from the suspended group: now, or once we get to the ReInit.
    const next = suspended(c)
      ? (c.state.groupActiveState as { reinit: { cipherSuite: number } }).reinit.cipherSuite
      : seq > c.since ? -1 : undefined;
    const forNext = welcome && next !== undefined && welcome.cipherSuite !== c.suite && (next === -1 || welcome.cipherSuite === next);
    if (!forNext) {
      // Joined already (the room keeps Welcomes until told): let it forget.
      ackWelcome(c, seq);
      return;
    }
    if (!suspended(c)) {
      c.stashedWelcome = { seq, data };
      return;
    }
  }
  if (!m || !welcome) throw new Error("bad welcome");
  // The Welcome names which of our key packages it was built for.
  const found = c.device.keyPackageFor(welcome.secrets.map((x) => toB64(x.newMember)));
  if (!found) throw new Error("welcome is not for any key package this device holds");
  const [ref, kp] = found;
  if (welcome.cipherSuite !== kp.publicPackage.cipherSuite) throw new Error("welcome and key package use different cipher suites");
  if (c.state) {
    if (!(await joinNewGroup(c, seq, data, welcome, kp as never))) return;
    await c.saving;
    await c.device.dropKeyPackage(ref);
    ackWelcome(c, seq);
    c.device.topUpKeyPackages().catch((e) => c.fail(e));
    return;
  }
  c.state = await joinGroup({
    context: c.device.ctxFor(welcome.cipherSuite),
    welcome: welcome,
    keyPackage: kp.publicPackage,
    privateKeys: kp.privatePackage,
  });
  c.since = seq; // the commit that added us is already reflected
  c.joinSeq = seq;
  c.joinEpoch = c.epoch;
  c.joinedAt = Date.now();
  c.removed = false;
  const otherOfMine = c.leaves.some((l) => l.user === c.name && l.device !== c.device.id);
  c.system(
    seq,
    0,
    otherOfMine
      ? $t("这台设备加入了群聊。加入之前的消息不是加密给这台设备的（MLS 只加密给当时在群里的设备），可以由你的其他设备加密同步过来。")
      : $t("你加入了群聊。加入之前的消息看不到：那些消息不是加密给你的。"),
  );
  c.save();
  await c.saving; // state on disk before the key package is forgotten
  await c.device.dropKeyPackage(ref); // single use
  ackWelcome(c, seq);
  c.device.topUpKeyPackages().catch((e) => c.fail(e));
  c.log(`[${c.name}] joined ${c.room} at epoch ${c.epoch}`);
  c.onChange?.();
  c.scheduleDeviceSync();
  // Introduce myself: nobody here has seen my display name yet.
  people.scheduleProfile(c);
}

/**
 * Tell the room this device is in the group (its state is saved), so the
 * room deletes the Welcome: nobody needs it any more, and it would record
 * which device joined when (docs/metadata.md, B).
 */
function ackWelcome(c: VeilClient, seq: number) {
  try {
    c.send({ t: "joined", seq });
  } catch {
    // Not connected: the room sends the Welcome again next time, and we answer then.
  }
}

export async function handleLogItem(c: VeilClient, item: {
  seq: number;
  kind: string;
  sender: string;
  device?: string | null;
  data: string;
  id?: string;
  epoch: number;
  at?: number;
  /** Commits: the membership changes the room allowed (absent on commits from before this check). */
  changes?: CommitChanges;
}) {
  if (item.seq <= c.since) return;
  if (!c.state || c.removed) return; // not a member (yet / anymore)
  if (item.kind !== "commit" && item.kind !== "app") {
    // A webhook's notification: not MLS, so it does not wait for anything
    // the group is in the middle of. Any other kind is from a newer server:
    // skipped, so this device does not stop here.
    if (item.kind === "hook") await applyHookItem(c, item);
    c.since = item.seq;
    c.save();
    return;
  }
  const ours = item.kind === "commit" && item.id ? c.pending.get(item.id) : undefined;
  if (ours?.newGroup) {
    // We started the group a ReInit announced (upgrade.ts).
    c.pending.delete(item.id!);
    c.state = ours.newState;
    finishUpgrade(c, item.seq, ours.before);
    ours.resolve({ ok: true });
    return;
  }
  if (suspended(c)) {
    // The old group is over and we are not in the new one yet: nothing
    // here is for us. Our Welcome comes with (or after) its first commit.
    c.since = item.seq;
    c.save();
    return;
  }

  // Commits are sent over our logged-in socket, so the server says which
  // device sent them. Chat messages are sealed (no sender on the server):
  // we recognise our own by the random id we sent with them, and learn
  // everyone else's sender from MLS when decrypting.
  // The room forgets who sent a commit after a while (docs/metadata.md, A):
  // then only the id we sent it with can tell it is ours.
  const mine =
    item.kind === "commit" &&
    (item.device ? item.device === c.device.id : item.sender ? item.sender === c.name : !!item.id && c.pending.has(item.id));
  if (mine && item.id) {
    const p = c.pending.get(item.id);
    if (p) {
      c.pending.delete(item.id);
      c.state = p.newState;
      p.consumed.forEach(zeroOutUint8Array);
      // The adopted state shares key buffers with the state those keys came
      // from, so zeroing them now would corrupt its previous-epoch keys.
      c.deferredWipe = [];
      c.since = item.seq;
      c.prevLeaves = { epoch: c.epoch - 1, leaves: p.before };
      noteRoster(c, p.before, p.out);
      noteMembership(c, item.seq, c.name, p.before, true);
      c.save();
      p.resolve({ ok: true });
      c.onChange?.();
      if (suspended(c)) await afterReinit(c);
      return;
    }
  }
  if (item.kind === "app" && item.id) {
    const app = c.pendingApp.get(item.id);
    if (app) {
      c.pendingApp.delete(item.id);
      c.since = item.seq;
      await readFor(c, app.payload).catch((e) => c.log(`[${c.name}/${c.room}] older history: ${e}`));
      applyPayload(c, item.seq, item.epoch, c.name, app.payload, item.at);
      c.save();
      return;
    }
  }
  if (item.kind === "app" && item.epoch < c.joinEpoch) {
    // Sent (within the server's grace window) under an epoch before we
    // joined: it was never encrypted for us. Skip it.
    c.since = item.seq;
    c.stats.skippedPreJoin++;
    c.save();
    return;
  }
  if (item.kind === "app" && item.device === c.device.id) {
    // (Logs from before sealed sender.) Our own message whose echo we
    // missed: MLS does not let us decrypt our own ciphertext.
    c.since = item.seq;
    c.save();
    return;
  }

  const m = decode(mlsMessageDecoder, fromB64(item.data));
  if (!m || (m.wireformat !== wireformats.mls_private_message && m.wireformat !== wireformats.mls_public_message)) {
    throw new Error("bad frame");
  }
  const before = c.leaves;
  const beforeEpoch = c.epoch;
  let res;
  // A commit may only change what the room checked and allowed. Without
  // this, a plain member could hide a removal inside the encrypted commit
  // and declare nothing to the server.
  let refused: string | null = null;
  // Who committed, from the MLS signature (the room's copy may be gone).
  let committer = item.sender;
  const callback: IncomingMessageCallback | undefined =
    item.kind === "commit"
      ? (incoming) => {
          if (incoming.kind !== "commit") return "reject";
          committer = before.find((l) => l.index === incoming.senderLeafIndex)?.user ?? committer;
          refused = checkCommit(before, item.changes, item.device || null, incoming.senderLeafIndex, incoming.proposals.map((p) => p.proposal));
          const stranger = outsider(c, incoming.proposals.map((p) => p.proposal));
          if (!refused && stranger) {
            refused = `adds ${stranger} to a one-to-one chat`;
            // Seen again on every connection, said once.
            if (!c.messages.some((x) => x.id === `${item.seq}.0`)) c.system(item.seq, 0, $t("有人想把第三个人加进这个私聊，这台设备已拒绝。这个聊天不能继续使用，请和对方用别的方式确认。"));
          }
          return refused ? "reject" : "accept";
        }
      : undefined;
  try {
    res = await processMessage({ context: c.ctx, state: c.state, message: m, callback });
  } catch (e) {
    if (item.kind === "app") {
      // A chat message we cannot open: one of our own whose echo we
      // missed (MLS never lets the sender decrypt it), or one whose keys
      // are gone (sent long ago, the messages before it expired on the
      // server). Skip it rather than get stuck; the group state is fine.
      c.log(`[${c.name}/${c.room}] skipping message #${item.seq} (epoch ${item.epoch}): ${e}`);
      c.since = item.seq;
      c.stats.undecryptable++;
      c.save();
      return;
    }
    throw new Error(
      `${c.name} @epoch ${c.epoch}: cannot process ${item.kind} #${item.seq} from ${item.sender} (epoch ${item.epoch}): ${e}`,
    );
  }
  if (refused) {
    // Everyone honest refuses the same commit, so the group cannot move on
    // from here; better stuck and loud than quietly changed.
    throw new Error(`${c.name} @epoch ${c.epoch}: refusing commit #${item.seq} from ${item.sender}: ${refused}`);
  }
  c.state = res.newState;
  c.wipe(res.consumed);
  c.since = item.seq;
  c.stats.processed++;
  if (res.kind === "applicationMessage") {
    const leaf = leafAt(c, item.epoch, res.senderLeafIndex);
    if (!leaf) c.log(`[${c.name}/${c.room}] message #${item.seq} from unknown leaf ${res.senderLeafIndex}`);
    else if (c.revokedDevices.has(leaf.device)) {
      c.log(`[${c.name}/${c.room}] dropping message #${item.seq} from revoked device ${leaf.device}`);
      c.stats.fromRevoked++;
    } else {
      // The group state has already moved past this message: whatever is
      // inside it must not stop us from recording that (and saving).
      try {
        const p = parsePayload(res.message);
        // A change to an older message not read yet: read it first.
        await readFor(c, p);
        applyPayload(c, item.seq, item.epoch, leaf.user, p, item.at);
      } catch (e) {
        c.log(`[${c.name}/${c.room}] ignoring message #${item.seq}: ${e}`);
      }
    }
  } else {
    c.prevLeaves = { epoch: beforeEpoch, leaves: before };
    if (!c.leaves.some((l) => l.device === c.device.id)) c.markRemoved();
    noteRoster(c, before, readRemovalNote(res.aad), item.changes);
    noteMembership(c, item.seq, committer, before, false);
    c.onChange?.();
  }
  c.save();
  if (suspended(c)) await afterReinit(c);
}

/** We just processed a ReInit (upgrade.ts): join the new group if its Welcome is here, or wait. */
export async function afterReinit(c: VeilClient) {
  const w = c.stashedWelcome;
  c.stashedWelcome = undefined;
  if (w && w.seq > c.since) return handleWelcome(c, w.seq, w.data);
  scheduleTakeover(c);
}

/** Who held a leaf in a given epoch (the current one, or the one before). */
export function leafAt(c: VeilClient, epoch: number, index: number): Leaf | undefined {
  const leaves = epoch !== c.epoch && c.prevLeaves?.epoch === epoch ? c.prevLeaves.leaves : c.leaves;
  return leaves.find((l) => l.index === index);
}
