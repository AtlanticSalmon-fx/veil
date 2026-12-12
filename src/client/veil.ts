// Veil client for one room: one MLS group, talking to the room's Durable
// Object over a WebSocket. Runs unchanged in browsers and Node 22+.
// Several rooms share one VeilDevice (device.ts): key packages, the device's
// MLS signature key and the pinned directory belong to the device.
//
// Multi-device: every device of every member is its own leaf in the MLS
// group. Adding someone adds all their devices. When a member gets a new
// device (or revokes one), the room tells everyone, and members' clients add
// the new device (or remove the revoked one) with an ordinary commit; see
// syncDevices(). A device only reads what was sent after it joined.
//
// Group state, the read position and the plaintext history are saved to the
// device's store after every change, so a reload picks up where it left off
// (and our own messages, which MLS does not let us decrypt, stay readable).
//
// The class holds the room's state and the operations the interface calls.
// The machinery behind them lives beside it, as functions that take the
// client: socket.ts (connection), incoming.ts (what arrives), apply.ts
// (what each payload changes), sealed.ts (sending), membership.ts (commits,
// devices) and persist.ts (what is saved). Members those files use are not
// `private` but marked @internal: they are not for the interface.
import { type ClientState, type MlsContext, createGroup, decode, encode, clientStateEncoder, clientStateDecoder, zeroOutUint8Array } from "ts-mls";
import { toB64 } from "../shared/b64.js";
import { VeilDevice, HttpError, PQ_CIPHERSUITE, SUITE_ID, type VeilDeviceOptions } from "./device.js";
import { type FileRef, type VoiceInfo, encryptFile, decryptFile } from "./files.js";
import { type AvatarRef } from "../shared/avatar.js";
import type { HistoryHook, HistoryProfile } from "./history.js";
import { type Quote, QUOTE_MAX, cleanMentions, shorten } from "../shared/chat.js";
import { type Saved, type SavedDraft, FAVS_MAX, PINS_MAX, PIN_TEXT_MAX, cut, savedKey } from "./saved.js";

export { CIPHERSUITE, PQ_CIPHERSUITE, SUITE_ID, VeilDevice, HttpError, DeviceRevokedError } from "./device.js";
export type { FileRef, VoiceInfo } from "./files.js";
export type { Quote } from "../shared/chat.js";
export type { Saved } from "./saved.js";
export type { Task } from "../shared/tasks.js";
import { cleanTaskOp, sortTasks, TASKS_SYNC_MAX, type Task } from "../shared/tasks.js";
import { type Hook, HOOKS_MAX, cleanHookName, formatHookConfig, hookTokenHash, newHook } from "../shared/hook.js";
export type { Hook, HookLevel, HookNote } from "../shared/hook.js";
import { $t } from "../shared/i18n/index.js";

const te = new TextEncoder();

export * from "./messages.js";
export { checkCommit, type CommitChanges } from "./commit.js";
export { SyncSocket, type SyncEvent, type SyncHandlers } from "./sync.js";
export { LazyRooms, type LazyOptions } from "./lazy.js";
import {
  type AiMeta, type ChatMessage, type Leaf, type Notice, type OutgoingItem, type Payload, type Profile, type Role, type TeamAi,
  AI_QUESTION_MAX, AI_SHARED_MAX, EDIT_WINDOW_DEFAULT, NOTICE_MAX,
  cleanEditWindow, cleanReaction, cleanTeamAi, cleanTimer, editWindowText, fileLabel, hasAllTag, pollText, previewText,
} from "./messages.js";
import { type Forwarded, type Poll, cleanChoice, cleanForwarded, cleanPoll } from "../shared/poll.js";
export * from "../shared/poll.js";
import { leavesOf } from "./commit.js";
import { retryHookStash } from "./apply.js";
import { type LoadedRoom, type SavedRoom, loadHistory, msgKey, restoreRoom, snapshotRoom } from "./persist.js";
import * as older from "./older.js";
export { loadRooms, type LoadedRoom } from "./persist.js";
import * as socket from "./socket.js";
import * as sealed from "./sealed.js";
import * as membership from "./membership.js";
import * as upgrade from "./upgrade.js";
import { type Built, type Pending, removeProposal } from "./membership.js";

export type VeilClientOptions = {
  room: string;
  log?: (...a: unknown[]) => void;
  /**
   * Reconnect after the socket drops, and connect by itself when something
   * is to be sent while the room is not connected (browser UI, where most
   * rooms are only connected while they are in use: lazy.ts). Default false.
   */
  autoReconnect?: boolean;
  /**
   * How long to wait before adding a member's new device (or removing a
   * revoked one), so that usually one member does it rather than all at
   * once. Default: the device's own user first, then owner / admins, then
   * everyone else.
   */
  deviceSyncDelay?: (user: string | undefined, me: VeilClient) => number;
} & ({ device: VeilDevice } | VeilDeviceOptions);

/** How long the server keeps this room's messages (days; 0 = forever). */
export interface Retention {
  days: number;
  /** The owner's setting, or null for the server default. */
  room: number | null;
  server: number;
  /**
   * The disappearing-message timer as the server knows it (seconds; 0 =
   * off): it deletes ciphertext and attachments that much sooner. Clients
   * go by the encrypted setting (`timer`), not this.
   */
  vanish: number;
}


export class VeilClient {
  readonly device: VeilDevice;
  readonly name: string;
  readonly room: string;
  state: ClientState | undefined;
  removed = false;
  connected = false;
  /** Group name, as members set it (encrypted, the server never sees it). */
  groupName = "";
  /** The group's avatar (set by the owner or an admin), if it has one. */
  groupAvatar: AvatarRef | null = null;
  /**
   * Whether the owner allows @AI in this group (off by default). Set by an
   * encrypted message from the owner; clients refuse to ask the AI while off.
   */
  aiEnabled = false;
  /** The owner's shared AI key for this group, if any. */
  teamAi: TeamAi | null = null;
  /**
   * Disappearing messages: new messages are deleted from every device this
   * many seconds after they reach the room (0 = off). Set by the owner or an
   * admin in an encrypted message.
   */
  timer = 0;
  /** How long authors may edit or recall their messages (seconds; 0 = no limit). Set by the owner. */
  editWindow = EDIT_WINDOW_DEFAULT;
  /** The group's announcement (null, or empty text: none). Set by the owner or an admin. */
  notice: Notice | null = null;
  /** A new announcement arrived (not one repeated for new members, not my own). */
  onNotice?: (n: Notice) => void;
  private sweepTimer?: ReturnType<typeof setTimeout>;
  private sweepDue = Infinity;
  /** Called with the messages that just disappeared (to drop cached attachments). */
  onExpire?: (gone: ChatMessage[]) => void;
  /** Highest log seq applied; used to resume after reconnect. */
  since = 0;
  /**
   * The newest part of the history, in log order; the rest is still in the
   * store (`older`), read back by loadOlder() / loadBack() / loadAll().
   */
  messages: ChatMessage[] = [];
  /** @internal Store keys of older messages not read yet, in log order (older.ts). */
  older: string[] = [];
  /** @internal Deadlines of disappearing messages among `older`, by key. */
  olderExp = new Map<string, number>();
  /** @internal Older messages read for a look only (pinned ones), not part of `messages`. */
  peeked = new Map<string, ChatMessage>();
  /** @internal */
  olderWork: Promise<void> = Promise.resolve();
  /** @internal The store may hold messages that disappear (undefined: not known yet). */
  timed?: boolean;
  /** Server-side roles (who may add / remove). */
  roles = new Map<string, Role>();
  /** Display names members announced in this group (encrypted; the server never sees them). */
  profiles = new Map<string, Profile>();
  /**
   * Read receipts: how far each member has read (log seq), as they told the
   * group inside MLS. The server cannot tell a receipt from any other message.
   */
  reads = new Map<string, number>();
  /**
   * Pinned messages, oldest pin first. Every member's devices hold the same
   * list; the server only ever saw ciphertext. In the room that holds only
   * my own devices (`personal`), these are my favourites.
   */
  pins: Saved[] = [];
  /** My own room: nobody to tell about a pin, and room for more of them. */
  personal = false;
  /** @internal Log seq at which this device joined: pins from before it reach us as a list sent again. */
  joinSeq = 0;
  /** The group's to-dos, by id (the log seq that created each). */
  tasks = new Map<string, Task>();
  /**
   * The group's webhooks, by id, with the keys that open their
   * notifications (shared/hook.ts). Deleted ones stay, marked `gone`, so
   * their earlier notifications keep a name. See hookList.
   */
  hooks = new Map<string, Hook>();
  /** @internal Ids of notifications already shown (a replayed copy is dropped). */
  hookSeen: string[] = [];
  /** @internal Notifications whose webhook this device has not heard of yet. */
  hookStash: { seq: number; sender: string; data: string; at?: number }[] = [];
  /** Another device of mine read up to here (log seq). */
  onSelfRead?: (upTo: number) => void;
  /** @internal */
  profileSent = 0;
  private profileTimer?: ReturnType<typeof setTimeout>;
  /** @internal Epoch of the last announcement of my display name (from any device of mine). */
  profileEpoch = -1;
  /** Members or devices joined at this epoch and have not heard my name yet. */
  private profileDueEpoch = -1;
  /** When we joined (Date.now()), for the "earlier messages are hidden" note. */
  joinedAt = 0;
  stats = { commitsSent: 0, commitRejects: 0, appRejects: 0, processed: 0, skippedPreJoin: 0, undecryptable: 0, fromRevoked: 0, expiredOnArrival: 0 };
  /** How long the server keeps this room's messages. */
  retention: Retention | null = null;
  onMessage?: (m: ChatMessage) => void;
  onChange?: () => void;
  /** This page is in the background and push notifications are on: the server may push to this device. */
  away = false;
  errors: unknown[] = [];

  /** @internal */
  ws: WebSocket | undefined;
  /** @internal */
  wantOpen = false;
  /** @internal connect() in progress: resolves once the backlog is in (socket.ts). */
  opening?: Promise<void>;
  /** @internal */
  openFailed?: () => void;
  /** An entry arrived over the socket (lazy.ts: this room is in use). */
  onActivity?: () => void;
  /** @internal */
  autoReconnect: boolean;
  /** @internal */
  retryMs = 1000;
  /** @internal */
  retryTimer?: ReturnType<typeof setTimeout>;
  /** @internal When the server was last heard from on the current socket. */
  heardAt = 0;
  /** @internal */
  beatTimer?: ReturnType<typeof setInterval>;
  /** @internal */
  probeTimer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  /** @internal */
  pending = new Map<string, Pending>();
  /** @internal */
  pendingApp = new Map<string, { payload: Payload; tries?: number }>();
  /** @internal Sealed sends go out one after another, so they reach the room in order. */
  postChain: Promise<unknown> = Promise.resolve();
  /** @internal Send token per epoch (sealed sender), derived from the MLS exporter. */
  tokenCache?: { epoch: number; token: string; hash: string };
  /** @internal The group's devices in the epoch before the current one (for messages sent in the grace window). */
  prevLeaves?: { epoch: number; leaves: Leaf[] };
  /** @internal Devices their owners revoked: their messages are dropped even before a commit removes them. */
  revokedDevices = new Set<string>();
  /** Attachments being encrypted and uploaded (before their message goes out). */
  private uploading = new Map<string, string>();
  /** @internal Outbox entries loaded from disk; any not in the backlog never reached the server. */
  restoredOutbox = new Set<string>();
  /** @internal */
  pendingOps = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  /** @internal */
  commitLock: Promise<unknown> = Promise.resolve();
  /** @internal Keys consumed while a commit of ours was in flight; see wipe(). */
  deferredWipe: Uint8Array[] = [];
  /** @internal */
  log: (...a: unknown[]) => void;
  /** @internal Epoch at which we joined; earlier-epoch messages were never meant for us. */
  joinEpoch = -1;
  /** @internal A Welcome to the group that follows ours after a ReInit, kept until we get to the ReInit (upgrade.ts). */
  stashedWelcome?: { seq: number; data: string };
  /** @internal Called once the upgraded group is there (upgrade.ts). */
  upgradeWaiters: (() => void)[] = [];
  /** @internal Outbox entries written while the group was being upgraded (ids in pendingApp). */
  parked: string[] = [];
  /** @internal upgrade.ts */
  takeoverTimer?: ReturnType<typeof setTimeout>;
  private ownDevice: boolean;
  private syncDelay: (user: string | undefined, me: VeilClient) => number;
  private syncTimer?: ReturnType<typeof setTimeout>;
  private syncing?: Promise<void>;
  private syncAgain = false;
  private leafCache?: { state: ClientState; leaves: Leaf[] };

  constructor(o: VeilClientOptions) {
    this.ownDevice = !("device" in o);
    this.device = "device" in o ? o.device : new VeilDevice(o);
    this.name = this.device.name;
    this.room = o.room;
    this.log = o.log ?? this.device.log;
    this.autoReconnect = o.autoReconnect ?? false;
    this.syncDelay = o.deviceSyncDelay ?? defaultSyncDelay;
  }

  get epoch(): number {
    return this.state ? Number(this.state.groupContext.epoch) : -1;
  }

  /** The group's MLS cipher suite id (SUITE_ID), or undefined before joining. */
  get suite(): number | undefined {
    return this.state?.groupContext.cipherSuite;
  }

  /** Whether the group's key exchange is post-quantum (X-Wing). */
  get postQuantum(): boolean {
    return this.suite === SUITE_ID[PQ_CIPHERSUITE];
  }

  /** MLS context for this group's suite. */
  get ctx(): MlsContext {
    return this.device.ctxFor(this.suite);
  }

  /** Hash that all members must agree on after each commit. */
  get fingerprint(): string {
    if (!this.state) return "";
    return toB64(this.state.groupContext.confirmedTranscriptHash).slice(0, 16);
  }

  /** Devices in the MLS group (what our keys actually encrypt to). */
  get leaves(): Leaf[] {
    if (!this.state) return [];
    if (this.leafCache?.state !== this.state) this.leafCache = { state: this.state, leaves: leavesOf(this.state) };
    return this.leafCache.leaves;
  }

  /** Members according to the MLS group: users with at least one device in it. */
  get members(): string[] {
    return [...new Set(this.leaves.map((l) => l.user))];
  }

  /** How many of `user`'s devices are in the group. */
  deviceCount(user: string): number {
    return this.leaves.filter((l) => l.user === user).length;
  }

  get role(): Role | undefined {
    return this.roles.get(this.name);
  }

  /** We were added to an existing group (so earlier messages are not ours to read). */
  get joinedLater(): boolean {
    return this.joinSeq > 0;
  }

  /** The group is being moved to the post-quantum suite: messages wait until it is done (upgrade.ts). */
  get upgrading(): boolean {
    return upgrade.suspended(this);
  }

  get canManage(): boolean {
    return this.role === "owner" || this.role === "admin";
  }

  /** Messages and files we sent that the server has not confirmed yet. */
  get outbox(): OutgoingItem[] {
    const out: OutgoingItem[] = [];
    for (const { payload: p } of this.pendingApp.values()) {
      if (p.type === "text") out.push({ kind: "text", text: p.text });
      else if (p.type === "file") out.push({ kind: "file", text: p.file.name });
      else if (p.type === "ai") out.push({ kind: "ai", text: p.text });
    }
    for (const name of this.uploading.values()) out.push({ kind: "file", text: name, uploading: true });
    return out;
  }

  /**
   * Load saved state and history for this room (and set up the device if this
   * client owns it). `loaded`: both already read from the store, as the web
   * app does for every room at once when it starts (see loadRooms()).
   */
  async init(loaded?: LoadedRoom) {
    if (this.ownDevice) await this.device.init();
    const saved = loaded ? loaded.saved : await this.device.store.get<SavedRoom>(`room:${this.room}`);
    if (saved) restoreRoom(this, saved);
    // Only the newest part of the history (also history imported from
    // another of our devices before we joined); the rest is read when wanted.
    const hist = loaded ?? (await loadHistory(this.device.store, this.room));
    const all = hist.messages;
    this.older = hist.older ?? [];
    // Whatever disappeared while the page was closed goes before anyone sees it.
    const now = Date.now();
    const gone = all.filter((m) => m.expiresAt !== undefined && m.expiresAt <= now);
    for (const m of gone) await this.device.store.del(msgKey(this.room, m));
    this.messages = all.filter((m) => !gone.includes(m));
    await older.peekPins(this);
    // Older ones that disappear: found in the background, after starting.
    if (this.older.length && this.timed !== false) {
      const t = setTimeout(() => older.scanOlder(this).catch((e) => this.log(`[${this.name}/${this.room}] older history: ${e}`)), 3000);
      (t as { unref?: () => void }).unref?.();
    }
    this.scheduleSweep();
  }

  // ---- older history (older.ts) ---------------------------------------------------

  /** Older messages are still in the store, not read yet. */
  get hasOlder(): boolean {
    return this.older.length > 0;
  }

  /** Read the next page of older messages into `messages`. Returns how many came in. */
  loadOlder(n?: number): Promise<number> {
    return older.loadOlder(this, n);
  }

  /** Read back as far as message `id` (if it is an older one), and everything after it. */
  loadBack(id: string): Promise<number> {
    return older.loadBack(this, id);
  }

  /** Read the whole history into `messages` (search, the room's files). */
  loadAll(): Promise<number> {
    return older.loadAll(this);
  }

  /** The message is on this device, read into `messages` or not yet. */
  has(id: string): boolean {
    return older.stored(this, id);
  }

  /** This device's copy of a message: in `messages`, or an older pinned one read for a look. */
  peek(id: string): ChatMessage | undefined {
    return this.messages.find((m) => m.id === id) ?? this.peeked.get(id);
  }

  // ---- disappearing messages ----------------------------------------------------

  /** @internal Make sure the next message to disappear does so on time. */
  scheduleSweep() {
    let due = Infinity;
    for (const m of [...this.messages, ...this.pins]) if (m.expiresAt !== undefined && m.expiresAt < due) due = m.expiresAt;
    for (const t of this.olderExp.values()) if (t < due) due = t;
    for (const t of this.tasks.values()) if (t.expiresAt !== undefined && t.expiresAt < due) due = t.expiresAt;
    if (due === this.sweepDue && this.sweepTimer) return;
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = undefined;
    this.sweepDue = due;
    if (due === Infinity) return;
    // setTimeout overflows past ~24.8 days; wake up and look again.
    const wait = Math.min(Math.max(due - Date.now(), 0), 2 ** 31 - 1);
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      this.sweepDue = Infinity;
      this.sweep();
    }, wait);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Delete every message whose time is up: from the timeline, from the
   * pending writes and from the device's store. Returns how many went.
   */
  sweep(now = Date.now()): number {
    const gone = this.messages.filter((m) => m.expiresAt !== undefined && m.expiresAt <= now);
    // Older ones, not read yet, go from the store.
    const goneOlder = older.sweepOlder(this, now);
    if (gone.length) {
      const ids = new Set(gone.map((m) => m.id));
      this.messages = this.messages.filter((m) => !ids.has(m.id));
      this.unsaved = this.unsaved.filter((m) => !ids.has(m.id));
      // After any write of the same messages that is still queued.
      this.saving = this.saving
        .then(async () => {
          for (const m of gone) await this.device.store.del(msgKey(this.room, m));
        })
        .catch((e) => this.fail(e));
      this.onExpire?.(gone);
      this.onChange?.();
    }
    // A pinned copy goes when its message does.
    if (this.pins.some((p) => p.expiresAt !== undefined && p.expiresAt <= now)) {
      this.pins = this.pins.filter((p) => !(p.expiresAt !== undefined && p.expiresAt <= now));
      this.save();
      this.onChange?.();
    }
    // To-dos made while a timer was on go the same way.
    const before = this.tasks.size;
    for (const t of [...this.tasks.values()]) if (t.expiresAt !== undefined && t.expiresAt <= now) this.tasks.delete(t.id);
    if (this.tasks.size !== before) {
      this.save();
      this.onChange?.();
    }
    this.scheduleSweep();
    return gone.length + goneOlder;
  }

  /**
   * Owner or admin: turn disappearing messages on (seconds) or off (0). The
   * server is told too, so it deletes the ciphertext as soon; the setting
   * that clients follow is the encrypted one.
   */
  async setTimer(seconds: number): Promise<void> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能设置定时消失"));
    const s = cleanTimer(seconds);
    await this.op({ t: "vanish", seconds: s });
    await this.post({ type: "timer", seconds: s, ts: Date.now() });
  }

  /**
   * Merge history that another of our devices sent (history.ts): messages
   * from before this device joined, which MLS could never give it. Messages
   * we already have are skipped; the other device's own notes only fill the
   * time before our first message. Returns how many were added.
   */
  async importHistory(msgs: ChatMessage[], name: string, fromLabel: string, profiles: HistoryProfile[] = [], avatar?: AvatarRef, hooks: HistoryHook[] = []): Promise<number> {
    return this.enqueue(async () => {
      // Merged with the whole history (what is here, and where the rest goes).
      await this.loadAll();
      // Webhooks my other device knew: what the group says here wins. One it
      // saw deleted stays deleted (seq 0: nothing after it is shown).
      let learned = false;
      for (const { gone, ...h } of hooks) {
        if (this.hooks.has(h.id)) continue;
        this.hooks.set(h.id, { ...h, seq: 0, ...(gone ? { gone: 0 } : {}) });
        learned = true;
      }
      if (learned && this.hookStash.length) this.enqueue(() => retryHookStash(this)).catch((e) => this.fail(e));
      // Display names and avatars my other device knew; ones announced here win.
      for (const [u, n, a] of profiles) {
        if (!this.profiles.has(u)) this.profiles.set(u, { name: n, seq: 0, ts: 0, ...(a ? { avatar: a } : {}) });
        if (u === this.name && !this.device.profile.ts) await this.device.adoptProfile({ name: n, ts: 1, ...(a ? { avatar: a } : {}) });
      }
      if (avatar && !this.groupAvatar) this.groupAvatar = avatar;
      const have = new Set(this.messages.map((m) => m.id));
      const firstSeq = this.messages.length ? Math.min(...this.messages.map((m) => m.seq)) : Infinity;
      // Messages that disappeared on the other device in the meantime stay gone.
      const now = Date.now();
      const add = msgs.filter((m) => !have.has(m.id) && (m.kind !== "system" || m.seq < firstSeq) && !(m.expiresAt !== undefined && m.expiresAt <= now));
      if (!add.length) {
        if (profiles.length || avatar || learned) (this.save(), this.onChange?.());
        return 0;
      }
      const lastSeq = Math.max(...add.map((m) => m.seq));
      add.push({
        id: `${lastSeq}.h`,
        seq: lastSeq,
        kind: "system",
        sender: "",
        text: fromLabel
          ? $t("以上 {n} 条之前的聊天记录来自你的另一台设备「{label}」，在你的设备之间加密传输，服务器看不到内容。", { n: add.length, label: fromLabel })
          : $t("以上 {n} 条之前的聊天记录来自你的另一台设备，在你的设备之间加密传输，服务器看不到内容。", { n: add.length }),
        epoch: 0,
        ts: Date.now(),
      });
      const key = (m: ChatMessage) => [m.seq, Number(m.id.split(".")[1] ?? -1) || (m.id.endsWith(".h") ? 1e9 : 0)] as const;
      this.messages = [...this.messages, ...add].sort((a, b) => key(a)[0] - key(b)[0] || key(a)[1] - key(b)[1]);
      if (!this.groupName && name) this.groupName = name;
      this.unsaved.push(...add);
      if (add.some((m) => m.expiresAt !== undefined)) this.timed = true;
      this.save();
      this.scheduleSweep();
      this.onChange?.();
      return add.length - 1;
    });
  }

  // ---- persistence ------------------------------------------------------------

  /** @internal */
  saving = Promise.resolve();
  /** @internal */
  unsaved: ChatMessage[] = [];
  private saveQueued = false;

  /** @internal Save state + read position together, after the current step finishes. */
  save() {
    if (this.saveQueued) return;
    this.saveQueued = true;
    this.saving = this.saving.then(async () => {
      this.saveQueued = false;
      // Snapshot synchronously so state and `since` always match.
      const rec = snapshotRoom(this);
      const msgs = this.unsaved.splice(0);
      // History first: if we stop in between, the next start replays from the
      // old position and rewrites the same keys, so nothing is lost.
      for (const m of msgs) await this.device.store.put(msgKey(this.room, m), m);
      await this.device.store.put(`room:${this.room}`, rec);
    }).catch((e) => this.fail(e));
  }

  /** Resolves once everything changed so far is on disk. */
  async flush() {
    await this.idle();
    await this.saving;
  }

  // ---- connection -------------------------------------------------------------

  /** @internal */
  api(path: string) {
    return `${this.device.baseUrl}/api/rooms/${encodeURIComponent(this.room)}${path}`;
  }

  /** Open the room's socket; resolves once the backlog is in. */
  connect(): Promise<void> {
    return socket.connect(this);
  }

  /** Whether the room's socket is meant to be open (connected, connecting or about to reconnect). */
  get open(): boolean {
    return this.wantOpen;
  }

  /**
   * @internal Before anything is sent: a room that is not connected (lazy.ts
   * leaves most of them so) connects and catches up first. Sending from an
   * old epoch would only be bounced.
   */
  ready(): Promise<void> {
    if (this.connected || !this.autoReconnect || this.removed) return Promise.resolve();
    return this.connect().catch(() => {
      throw new Error($t("没有连上服务器"));
    });
  }

  /** @internal Encrypt a payload and send it to the group, connecting first if need be. */
  post(payload: Payload, tries = 0): Promise<void> {
    return this.ready().then(() => this.enqueue(() => this.sendAppNow(payload, tries)));
  }

  /**
   * Something is under way that needs the connection: a send or commit not
   * confirmed yet, an upload, a device sync about to run. (lazy.ts does not
   * disconnect a room while this is true.)
   */
  get busy(): boolean {
    return (
      this.pending.size > 0 || this.pendingApp.size > 0 || this.uploading.size > 0 || this.pendingOps.size > 0 || this.addingAccepted.size > 0 ||
      !!this.opening || !!this.syncTimer || !!this.syncing || !!this.profileTimer || !!this.takeoverTimer || this.upgrading
    );
  }

  /**
   * The page is in front again, or the network is back: reconnect now, or
   * check that the socket that looks open is alive (socket.ts).
   */
  resume() {
    socket.resume(this);
  }

  disconnect() {
    this.wantOpen = false;
    socket.stopBeat(this);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    if (this.takeoverTimer) clearTimeout(this.takeoverTimer);
    this.takeoverTimer = undefined;
    if (this.profileTimer) clearTimeout(this.profileTimer);
    this.profileTimer = undefined;
    this.ws?.close();
    this.ws = undefined;
    this.connected = false;
    // Whoever waits for a connect() that was under way.
    this.openFailed?.();
    this.openFailed = undefined;
  }

  /** Wait until everything received so far has been processed. */
  idle(): Promise<unknown> {
    return this.enqueue(async () => {});
  }

  /** @internal */
  fail(e: unknown) {
    this.errors.push(e);
    this.log(`[${this.name}/${this.room}] ERROR`, e);
  }

  /** @internal */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /** @internal */
  send(obj: unknown) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error($t("没有连上服务器"));
    this.ws.send(JSON.stringify(obj));
  }

  /** @internal */
  markRemoved() {
    if (this.removed) return;
    this.removed = true;
    this.wantOpen = false;
    this.log(`[${this.name}] was removed from ${this.room}`);
    this.save();
  }

  // ---- used by incoming.ts and apply.ts --------------------------------------------

  /** @internal */
  system(seq: number, n: number, text: string) {
    this.push({ id: `${seq}.${n}`, seq, kind: "system", sender: "", text, epoch: this.epoch, ts: Date.now() });
  }

  /**
   * Forward secrecy: zero keys once used. ts-mls states are immutable and
   * share buffers, so while one of our commits is in flight (its new state
   * was derived from an older state) we must not zero anything the pending
   * state may still reference. Found in this PoC: zeroing here breaks
   * decryption of previous-epoch messages after our commit is accepted.
   * @internal
   */
  wipe(keys: Uint8Array[]) {
    if (this.pending.size > 0) this.deferredWipe.push(...keys);
    else keys.forEach(zeroOutUint8Array);
  }

  /** @internal */
  push(m: ChatMessage) {
    if (this.messages.some((x) => x.id === m.id)) return;
    this.messages.push(m);
    this.unsaved.push(m);
    if (m.expiresAt !== undefined) this.timed = true;
    this.save();
    if (m.expiresAt !== undefined && m.expiresAt < this.sweepDue) this.scheduleSweep();
    this.onMessage?.(m);
  }

  /** @internal Tell the group the timer again, unchanged (new members cannot read the earlier one). */
  resendTimer(): Promise<void> {
    return this.post({ type: "timer", seconds: this.timer, ts: Date.now(), repeat: true });
  }

  /** @internal Settings differ from what a new member's client assumes, so they need telling. */
  get hasSettings(): boolean {
    return this.aiEnabled || !!this.teamAi || this.editWindow !== EDIT_WINDOW_DEFAULT;
  }

  /** @internal */
  resendNotice(): Promise<void> {
    const n = this.notice!;
    return this.post({ type: "notice", text: n.text, ts: n.ts, by: n.by, repeat: true });
  }

  // ---- outgoing ------------------------------------------------------------

  /** @internal Encrypt a payload and send it to the group now (sealed.ts). Call through enqueue(). */
  sendAppNow(payload: Payload, tries = 0): Promise<void> {
    return sealed.sendAppNow(this, payload, tries);
  }

  /** Start the MLS group for a room we just created on the server (we are its only member). */
  createGroup(groupName: string) {
    return this.enqueue(async () => {
      if (this.state) throw new Error("already in a group");
      // Our own leaf, never uploaded. The suite is fixed for the group's life.
      const suite = this.device.groupSuite;
      const kp = await this.device.newKeyPackage(suite);
      this.state = await createGroup({
        context: this.device.ctxFor(SUITE_ID[suite]),
        groupId: te.encode(this.room),
        keyPackage: kp.publicPackage,
        privateKeyPackage: kp.privatePackage,
      });
      this.groupName = groupName;
      this.joinEpoch = 0;
      this.joinedAt = Date.now();
      this.save();
      this.onChange?.();
    });
  }

  /**
   * `re`: id of the message this answers. `at`: IDs of the members it
   * mentions (the text holds their names as typed). Both are encrypted with
   * the text.
   */
  sendText(text: string, opts: { re?: string; at?: string[]; all?: boolean; th?: string; fwd?: Forwarded } = {}): Promise<void> {
    const p: Extract<Payload, { type: "text" }> = { type: "text", text, ts: Date.now() };
    const fwd = cleanForwarded(opts.fwd);
    if (fwd) p.fwd = fwd;
    const at = cleanMentions(opts.at);
    if (at.length) p.at = at;
    if (opts.all) {
      if (!this.canManage) return Promise.reject(new Error($t("只有群主和管理员能 @所有人")));
      if (hasAllTag(text)) p.all = true;
    }
    const re = opts.re ? this.quote(opts.re) : undefined;
    if (re) p.re = re;
    // `th`: id of the message whose thread this goes into. A thread has one
    // level: a reply to a reply stays in the same thread.
    const root = opts.th ? this.messages.find((m) => m.id === opts.th) : undefined;
    // (When that message is not on this device, any reply in the thread says what it is.)
    const th = root?.th ?? (opts.th ? this.quote(opts.th) ?? this.messages.find((m) => m.th?.id === opts.th)?.th : undefined);
    if (opts.th && !th) return Promise.reject(new Error($t("这条消息已经不在了")));
    if (th) p.th = th;
    return this.post(p);
  }

  // ---- polls --------------------------------------------------------------------

  /**
   * Start a poll. It travels as a text message that spells it out (what a
   * client from before polls shows), with the poll alongside (shared/poll.ts).
   */
  sendPoll(poll: Poll): Promise<void> {
    const p = cleanPoll(poll);
    if (!p) return Promise.reject(new Error($t("投票要有问题和至少两个选项")));
    return this.post({ type: "text", text: pollText(p), poll: p, ts: Date.now() });
  }

  /** Vote in a poll (choices are option indexes; none takes my vote back). Everyone in the group sees who voted for what. */
  vote(target: string, choice: number[]): Promise<void> {
    const m = this.messages.find((x) => x.id === target);
    if (!m?.poll) return Promise.reject(new Error($t("这条消息已经不在了")));
    if (m.poll.closed) return Promise.reject(new Error($t("投票已经结束")));
    return this.post({ type: "vote", target, choice: cleanChoice(choice, m.poll), ts: Date.now() });
  }

  /** Whether I may end this poll: I started it, or I am the owner or an admin. */
  canEndPoll(m: ChatMessage): boolean {
    return !!m.poll && !m.poll.closed && !!this.state && !this.removed && (m.sender === this.name || this.canManage);
  }

  endPoll(target: string): Promise<void> {
    const m = this.messages.find((x) => x.id === target);
    if (!m || !this.canEndPoll(m)) return Promise.reject(new Error($t("只有发起人、群主和管理员能结束投票")));
    return this.post({ type: "pollEnd", target, ts: Date.now() });
  }

  /** @internal Whether `by` (owner or admin) may take back a message of `author`. */
  canRecallOthers(by: string, author: string): boolean {
    const role = this.roles.get(by);
    return (role === "owner" || role === "admin") && by !== author && this.roles.get(author) !== "owner" && this.members.length > 2;
  }

  /** A message of this room as a quote (for a reply, or as the start of a thread). */
  private quote(id: string): Quote | undefined {
    const orig = this.messages.find((m) => m.id === id && m.kind !== "system");
    if (!orig) return undefined;
    const q: Quote = { id: orig.id, sender: orig.sender };
    if (orig.kind === "ai") q.ai = true;
    if (orig.kind === "hook") q.hook = true;
    // With a timer on, the quote would keep the text past its time: id only.
    if (!this.timer && !orig.expiresAt) q.text = shorten(previewText(orig), QUOTE_MAX);
    return q;
  }

  // ---- pins and favourites --------------------------------------------------------

  /** A message of this room as the copy that gets pinned (or kept as a favourite). */
  copyOf(id: string, max = PIN_TEXT_MAX): SavedDraft | undefined {
    const m = this.messages.find((x) => x.id === id && x.kind !== "system");
    // (A notification is nobody's message: not pinned or kept.)
    if (!m || m.kind === "system" || m.kind === "hook") return undefined;
    const d: SavedDraft = { id: m.id, sender: m.sender, kind: m.kind, text: cut(m.text, max), ts: m.ts };
    const name = this.displayName(m.sender);
    if (name !== m.sender) d.name = name;
    if (m.file) d.file = m.file;
    if (m.expiresAt !== undefined) d.expiresAt = m.expiresAt;
    return d;
  }

  /**
   * Pin a message of this room for everyone in it, or take the pin down.
   * Any member may. Encrypted like a message: the server cannot tell a pin
   * from anything else, or which message it is about.
   */
  pin(id: string, on = true): Promise<void> {
    const have = this.pins.find((p) => !p.room && p.id === id);
    const item = on ? this.copyOf(id) : have;
    if (!item) return on ? Promise.reject(new Error($t("这条消息已经不在了"))) : Promise.resolve();
    return this.keep(item, on);
  }

  /** Put a copy on this room's list, or take it off. (pin() for a message of this room.) */
  keep(item: SavedDraft, on = true): Promise<void> {
    const max = this.personal ? FAVS_MAX : PINS_MAX;
    if (on && !this.pins.some((p) => savedKey(p) === savedKey(item)) && this.pins.length >= max) {
      return Promise.reject(new Error(this.personal ? $t("收藏最多 {max} 条，先删掉几条", { max }) : $t("一个群最多置顶 {max} 条，先取消几条", { max })));
    }
    const { by: _by, seq: _seq, ...draft } = item as Saved;
    return this.post({ type: "pin", on, item: draft, ts: Date.now() });
  }

  /** @internal Tell the group the pins again (new members and devices cannot read the earlier ones). */
  async resendPins(): Promise<void> {
    // A few at a time: a favourite can hold a long text.
    for (let i = 0; i < this.pins.length; i += 8) {
      const list = this.pins.slice(i, i + 8);
      await this.post({ type: "pins", list, ts: Date.now() });
    }
  }

  // ---- to-dos ------------------------------------------------------------------

  /** Open tasks first, then finished ones. */
  get taskList(): Task[] {
    return sortTasks(this.tasks.values());
  }

  /**
   * Create a to-do, optionally for a member (`to`) and from a chat message
   * (`src`: its id). Encrypted like any message.
   */
  addTask(text: string, opts: { to?: string; src?: string } = {}): Promise<void> {
    const op = cleanTaskOp({ op: "add", text, to: opts.to, src: opts.src });
    if (!op) return Promise.reject(new Error($t("待办内容不能为空")));
    // Made from a message that will disappear: the to-do goes when it does.
    const left = this.messages.find((m) => m.id === opts.src)?.expiresAt;
    const exp = left ? { exp: Math.max(30, Math.ceil((left - Date.now()) / 1000)) } : {};
    return this.post({ type: "task", ts: Date.now(), ...exp, ...op });
  }

  /** Tick or untick a to-do, or give it to someone (`to: null` = nobody). */
  setTask(id: string, change: { done?: boolean; to?: string | null }): Promise<void> {
    const op = cleanTaskOp({ op: "set", id, ...change });
    if (!op || !this.tasks.has(id)) return Promise.reject(new Error($t("这条待办已经不在了")));
    return this.post({ type: "task", ts: Date.now(), ...op });
  }

  /** Remove a to-do (its creator, the owner or an admin). */
  delTask(id: string): Promise<void> {
    const t = this.tasks.get(id);
    if (!t) return Promise.reject(new Error($t("这条待办已经不在了")));
    if (t.by !== this.name && !this.canManage) return Promise.reject(new Error($t("只有创建人、群主和管理员能删除待办")));
    return this.post({ type: "task", ts: Date.now(), op: "del", id });
  }

  /** Hand the open to-dos to members who just joined (they cannot read the messages that created them). */
  private async syncTasks(): Promise<void> {
    let tasks = this.taskList.filter((t) => !t.done).slice(-TASKS_SYNC_MAX);
    while (tasks.length > 1 && JSON.stringify(tasks).length > 30_000) tasks = tasks.slice(1);
    if (!tasks.length) return;
    await this.post({ type: "task", ts: Date.now(), op: "sync", tasks });
  }

  // ---- webhooks ----------------------------------------------------------------

  /** The group's webhooks (not the deleted ones), oldest first. */
  get hookList(): Hook[] {
    return [...this.hooks.values()].filter((h) => h.gone === undefined).sort((a, b) => a.seq - b.seq);
  }

  /**
   * Owner or admin: add a webhook, so that a program outside the group can
   * send notifications into it (shared/hook.ts). The room gets the hash of
   * its delivery token; members get its name and key inside MLS. Returns the
   * configuration string for the sender: it is not kept anywhere, so this is
   * the only time it can be read. `server`: it is meant for this Veil
   * server's own alerts, which members are told (the server can then read
   * and write this webhook's notifications).
   */
  async addHook(name: string, opts: { server?: boolean } = {}): Promise<string> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能管理 Webhook"));
    const clean = cleanHookName(name);
    if (!clean) throw new Error($t("给 Webhook 起个名字"));
    if (this.hookList.length >= HOOKS_MAX) throw new Error($t("一个群最多 {n} 个 Webhook", { n: HOOKS_MAX }));
    const h = newHook();
    await this.op({ t: "hook", hook: h.id, hash: await hookTokenHash(h.token) });
    try {
      await this.post({ type: "hook", op: "add", id: h.id, name: clean, key: toB64(h.key), ts: Date.now(), ...(opts.server ? { srv: true as const } : {}) });
    } catch (e) {
      // Members never heard of it: take it back.
      this.op({ t: "hook", hook: h.id, hash: null }).catch(() => {});
      throw e;
    }
    return formatHookConfig({ url: this.device.baseUrl, room: this.room, hook: h.id, key: h.key, token: h.token });
  }

  /** Owner or admin: delete a webhook. The room refuses its token from now on; a leaked configuration is replaced by deleting and adding again. */
  async removeHook(id: string): Promise<void> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能管理 Webhook"));
    if (!this.hooks.has(id) || this.hooks.get(id)!.gone !== undefined) return;
    await this.op({ t: "hook", hook: id, hash: null });
    await this.post({ type: "hook", op: "del", id, ts: Date.now() });
  }

  /** @internal The webhooks again (new members and devices cannot read the messages that added them). */
  async resendHooks(): Promise<void> {
    const hooks = this.hookList.map(({ seq: _seq, gone: _gone, ...h }) => h);
    if (hooks.length) await this.post({ type: "hook", op: "sync", hooks, ts: Date.now() });
  }

  // ---- edit, recall, announcement ------------------------------------------------

  /** Whether I may still edit / recall this message (the group's time limit; owner and admins may recall others'). */
  can(action: "edit" | "recall", m: ChatMessage): boolean {
    if (m.kind === "system" || !this.state || this.removed) return false;
    const inTime = !this.editWindow || Date.now() - (m.recv ?? m.ts) < this.editWindow * 1000;
    if (m.sender === this.name) return inTime && (action === "recall" || (m.kind === "text" && !m.poll));
    return action === "recall" && this.canManage && this.roles.get(m.sender) !== "owner" && this.members.length > 2;
  }

  /** Change the text of a message of mine. Encrypted like any message; others see "已编辑". */
  editText(target: string, text: string, at: string[] = []): Promise<void> {
    const m = this.messages.find((x) => x.id === target);
    if (!m || m.kind !== "text" || m.poll || m.sender !== this.name) return Promise.reject(new Error($t("这条消息不能编辑")));
    if (!this.can("edit", m)) return Promise.reject(new Error($t("发出超过 {limit}的消息不能再编辑", { limit: editWindowText(this.editWindow) })));
    if (!text.trim()) return Promise.reject(new Error($t("内容不能为空")));
    const p: Extract<Payload, { type: "edit" }> = { type: "edit", target, text, ts: Date.now() };
    const ids = cleanMentions(at);
    if (ids.length) p.at = ids;
    return this.post(p);
  }

  /** Take a message back: every device that has it replaces it with a note. */
  recall(target: string): Promise<void> {
    const m = this.messages.find((x) => x.id === target);
    if (!m || m.kind === "system") return Promise.reject(new Error($t("这条消息已经不在了")));
    if (!this.can("recall", m)) {
      return Promise.reject(new Error(m.sender === this.name ? $t("发出超过 {limit}的消息不能再撤回", { limit: editWindowText(this.editWindow) }) : $t("只有群主和管理员能撤回别人的消息")));
    }
    return this.post({ type: "recall", target, ts: Date.now() });
  }

  /** Owner or admin: post the group's announcement (empty text takes it down). */
  setNotice(text: string): Promise<void> {
    if (!this.canManage) return Promise.reject(new Error($t("只有群主和管理员能发群公告")));
    const t = text.trim();
    if ([...t].length > NOTICE_MAX) return Promise.reject(new Error($t("群公告最多 {n} 字", { n: NOTICE_MAX })));
    return this.post({ type: "notice", text: t, ts: Date.now() });
  }

  /** Owner only: how long authors may edit or recall their messages (seconds; 0 = no limit). */
  setEditWindow(seconds: number): Promise<void> {
    return this.updateSettings({ edit: cleanEditWindow(seconds) });
  }

  // ---- read receipts ------------------------------------------------------------

  private readSent = 0;

  /**
   * Tell the group I have read everything up to `upTo` (a log seq). Sent
   * like a chat message: encrypted, without login, no notification. Nothing
   * is sent if this or another device of mine already said so.
   */
  async sendRead(upTo: number): Promise<void> {
    if (!this.state || this.removed || !this.connected) return;
    if (!(upTo > Math.max(this.readSent, this.reads.get(this.name) ?? 0))) return;
    const before = this.readSent;
    this.readSent = upTo;
    try {
      await this.post({ type: "read", upTo, ts: Date.now() });
    } catch (e) {
      this.readSent = before;
      throw e;
    }
  }

  /** Current members (other than me and the sender) who have read the message at `seq`. */
  readBy(seq: number, sender: string): string[] {
    return this.members.filter((u) => u !== this.name && u !== sender && (this.reads.get(u) ?? 0) >= seq);
  }

  /**
   * Post an AI answer to the group. The model was called from this browser;
   * the answer is encrypted like any other message.
   */
  sendAiAnswer(text: string, ai: AiMeta): Promise<void> {
    if (!this.aiEnabled) return Promise.reject(new Error($t("群主没有开启本群的 @AI")));
    const meta: AiMeta = { model: ai.model.slice(0, 100), question: ai.question.slice(0, AI_QUESTION_MAX), shared: ai.shared.slice(0, AI_SHARED_MAX) };
    return this.post({ type: "ai", text, ai: meta, ts: Date.now() });
  }

  /**
   * Send an attachment: encrypt it here with a fresh key, upload the
   * ciphertext to the room's file store, then send the key and name to the
   * group in an MLS message. Resolves once the message is on its way.
   */
  async sendFile(data: Uint8Array, name: string, mime = "", voice?: VoiceInfo, fwd?: Forwarded): Promise<FileRef> {
    if (!this.state || this.removed) throw new Error("not in a group");
    const tmp = crypto.randomUUID();
    this.uploading.set(tmp, voice ? $t("语音消息") : name);
    this.onChange?.();
    try {
      const enc = await encryptFile(data);
      const res = await this.device.fetch(this.api("/files"), {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: enc.data as Uint8Array<ArrayBuffer>,
        credentials: "same-origin",
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!res.ok || !body.id) throw new HttpError(res.status, body.error ?? $t("上传失败（HTTP {status}）", { status: res.status }));
      const file: FileRef = { id: body.id, name, mime, size: data.byteLength, key: enc.key, iv: enc.iv };
      if (voice) file.voice = voice;
      const f = cleanForwarded(fwd);
      await this.post({ type: "file", file, ts: Date.now(), ...(f ? { fwd: f } : {}) });
      return file;
    } finally {
      this.uploading.delete(tmp);
      this.onChange?.();
    }
  }

  /** Download an attachment's ciphertext and decrypt it with the key from its message. */
  async fetchFile(file: FileRef): Promise<Uint8Array> {
    const res = await this.device.fetch(this.api(`/files/${encodeURIComponent(file.id)}`), { credentials: "same-origin" });
    if (!res.ok) {
      const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
      throw new HttpError(res.status, res.status === 404 ? $t("附件不存在（可能已过期或被删除）") : err ?? $t("下载失败（HTTP {status}）", { status: res.status }));
    }
    const plain = await decryptFile(file, new Uint8Array(await res.arrayBuffer()));
    // Padded to a size bucket (files.ts); older files are exactly their size.
    if (plain.byteLength < file.size) throw new Error($t("附件大小不对"));
    return plain.subarray(0, file.size);
  }

  /**
   * React to a message with an emoji, or take the reaction back. Encrypted
   * like any message: the server sees neither the emoji nor which message.
   */
  react(target: string, emoji: string, on = true): Promise<void> {
    const e = cleanReaction(emoji);
    if (!e) return Promise.reject(new Error($t("这不是一个表情")));
    const m = this.messages.find((x) => x.id === target);
    if (!m || m.kind === "system") return Promise.reject(new Error($t("这条消息已经不在了")));
    return this.post({ type: "react", target, emoji: e, on, ts: Date.now() });
  }

  /** Tell the room whether this device counts as away (see `away`). */
  setAway(away: boolean) {
    if (this.away === away) return;
    this.away = away;
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ t: "away", away }));
  }

  /** Rename the group. The name is encrypted like any message. */
  rename(name: string): Promise<void> {
    return this.post({ type: "meta", name, ts: Date.now() });
  }

  /**
   * Give the group an avatar (a picture already cropped and shrunk), or with
   * null take it away. Owner and admins. The picture is encrypted here; the
   * group gets its key inside MLS, like the name.
   */
  async setGroupAvatar(picture: Uint8Array | null): Promise<void> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能换群头像"));
    const avatar = picture ? await this.device.uploadAvatar(picture, this.room) : null;
    await this.post({ type: "meta", name: this.groupName, ts: Date.now(), avatar });
    if (!avatar) await this.device.deleteAvatar(this.room).catch((e) => this.log(`[${this.name}] avatar: ${e}`));
  }

  /** @internal The group's name and avatar again, for members and devices that just joined. */
  resendMeta(): Promise<void> {
    return this.post({ type: "meta", name: this.groupName, ts: Date.now(), repeat: true, ...(this.canManage ? { avatar: this.groupAvatar } : {}) });
  }

  /** A member's avatar as last announced in this group, if they have one. */
  avatarOf(user: string): AvatarRef | undefined {
    return this.profiles.get(user)?.avatar;
  }

  /** @internal Send a request over the socket and wait for its "ok". */
  async op(msg: Record<string, unknown>): Promise<void> {
    await this.ready();
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      this.pendingOps.set(id, { resolve, reject });
      try {
        this.send({ ...msg, id });
      } catch (e) {
        this.pendingOps.delete(id);
        reject(e);
      }
    });
  }

  /**
   * Owner only: keep this room's messages on the server for `days` days
   * (null: the server's default). Can only be shorter than the server's.
   */
  setRetention(days: number | null): Promise<void> {
    if (this.role !== "owner") return Promise.reject(new Error($t("只有群主能设置消息保留时间")));
    return this.op({ t: "retention", days });
  }

  /**
   * Add a member by name: all of their devices, each with one of the key
   * packages it published. Returns how many devices were added and how many
   * could not be (no key package waiting; they join when they come online).
   */
  async add(user: string): Promise<{ devices: number; missing: number }> {
    if (this.members.includes(user)) throw new Error($t("{user} 已经在群里", { user }));
    const { kps, missing } = await this.device.claimKeyPackages(user, undefined, this.room, this.suite);
    let added = 0;
    await this.commit(async (state) => {
      // Someone else (another admin) may have added them meanwhile.
      const present = new Set(leavesOf(state).map((l) => l.device));
      const adds = kps.filter((k) => !present.has(k.device)).map((k) => ({ user, device: k.device, kp: k.kp }));
      added = adds.length;
      return adds.length ? { proposals: [], adds } : null;
    });
    if (added) await this.afterAdd();
    return { devices: added, missing: missing.length };
  }

  /**
   * Owner or admin: add someone, with their consent. People who let anyone
   * add them are added right away; the others get an invitation, and once
   * they accept, an owner or admin who is online adds them (see "accepted").
   */
  async invite(user: string): Promise<{ added: true; devices: number; missing: number } | { added: false; accepted: boolean }> {
    if (this.members.includes(user)) throw new Error($t("{user} 已经在群里", { user }));
    const res = await this.device.http("POST", `/api/rooms/${encodeURIComponent(this.room)}/invite`, { user });
    const body = (await res.json().catch(() => ({}))) as { direct?: boolean; pending?: boolean; accepted?: boolean; error?: string };
    if (!res.ok) throw new HttpError(res.status, body.error ?? `HTTP ${res.status}`);
    if (body.direct) return { added: true, ...(await this.add(user)) };
    if (body.accepted) this.addAccepted(user, this.name);
    return { added: false, accepted: !!body.accepted };
  }

  private addingAccepted = new Set<string>();

  /**
   * `user` accepted an invite to this group: add them, if nobody else does
   * first. The one who invited them goes first; other owners and admins wait
   * a little, then check whether it is still needed.
   * @internal
   */
  addAccepted(user: string, by: string) {
    if (!this.canManage || this.addingAccepted.has(user)) return;
    this.addingAccepted.add(user);
    const delay = by === this.name ? Math.random() * 300 : 1500 + Math.random() * 2500;
    setTimeout(() => {
      const already = this.members.includes(user) || this.leaves.some((l) => l.user === user);
      (already || !this.state || this.removed ? Promise.resolve() : this.add(user).then(() => {}))
        .catch((e) => this.log(`[${this.name}] adding ${user} after they accepted: ${e}`))
        .finally(() => this.addingAccepted.delete(user));
    }, delay);
  }

  /**
   * New members and devices cannot read anything from before they joined, so
   * tell them the group's name (and, from the owner, the settings) again.
   * @internal
   */
  async afterAdd() {
    if (this.groupName || (this.canManage && this.groupAvatar)) await this.resendMeta();
    if (this.role === "owner" && this.hasSettings) await this.updateSettings({});
    if (this.canManage && this.timer) await this.resendTimer();
    await this.resendPins();
    await this.syncTasks();
    if (this.canManage && this.notice?.text) await this.resendNotice();
    if (this.canManage) await this.resendHooks();
    await this.syncProfile(true);
  }

  // ---- display names ----------------------------------------------------------

  /** What to call a member here: their display name, else their ID. */
  displayName(user: string): string {
    return this.profiles.get(user)?.name || user;
  }

  /**
   * Tell this group my display name (the device's current one), if it has
   * not seen it yet, or with force, again (new members cannot read the
   * earlier announcement). Nothing if I never set one.
   */
  async syncProfile(force = false): Promise<void> {
    const p = this.device.profile;
    if (!p.ts || !this.state || this.removed || !this.connected) return;
    if (!force && this.profileSent >= p.ts) return;
    const before = this.profileSent;
    this.profileSent = Math.max(this.profileSent, p.ts);
    try {
      await this.post({ type: "profile", name: p.name, ts: p.ts, ...(p.avatar ? { avatar: p.avatar } : {}) });
    } catch (e) {
      this.profileSent = before; // not sent: try again on the next connect
      throw e;
    }
  }

  /**
   * Someone new (a member or a device) just joined: introduce myself again,
   * soon, encrypted for the group as it is now. Several of my devices may be
   * online; if one of them already did it at this epoch or later, the
   * others skip it.
   * @internal
   */
  scheduleProfile() {
    if (!this.device.profile.ts) return;
    this.profileDueEpoch = Math.max(this.profileDueEpoch, this.epoch);
    if (this.profileTimer) return;
    this.profileTimer = setTimeout(() => {
      this.profileTimer = undefined;
      if (this.profileEpoch >= this.profileDueEpoch) return;
      this.syncProfile(true).catch((e) => this.log(`[${this.name}/${this.room}] profile: ${e}`));
    }, 200 + Math.random() * 1500);
  }

  // ---- devices -------------------------------------------------------------

  /**
   * Soon, bring the group's devices in line with the directory: add members'
   * new devices, remove revoked ones. Several members may try at once; the
   * room accepts one commit per epoch and the others find nothing left to do.
   */
  scheduleDeviceSync(user?: string) {
    if (user) this.device.forgetDevices(user);
    if (!this.state || this.removed) return;
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      this.syncDevices().catch((e) => this.log(`[${this.name}/${this.room}] device sync: ${e}`));
    }, this.syncDelay(user, this));
  }

  /** Add missing devices / remove revoked ones now. */
  syncDevices(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      try {
        do {
          this.syncAgain = false;
          await membership.syncOnce(this);
        } while (this.syncAgain);
        // Then, if it is time, move the group to the post-quantum suite.
        await upgrade.maybeUpgrade(this);
      } finally {
        this.syncing = undefined;
      }
    })();
    return this.syncing;
  }

  /** Owner only: allow or forbid @AI in this group. */
  setAiEnabled(on: boolean): Promise<void> {
    return this.updateSettings({ ai: on });
  }

  /** Owner only: set (or with null, remove) the key the whole group uses for @AI. */
  setTeamAi(team: TeamAi | null): Promise<void> {
    return this.updateSettings({ team });
  }

  /**
   * Owner only: send the group's settings (current values, with any changes).
   * Sending them unchanged is how new members learn them.
   */
  updateSettings(change: { ai?: boolean; team?: TeamAi | null; edit?: number }): Promise<void> {
    if (this.role !== "owner") return Promise.reject(new Error($t("只有群主能改这项设置")));
    const team = change.team === undefined ? this.teamAi : change.team && cleanTeamAi(change.team);
    if (change.team && !team) return Promise.reject(new Error($t("共享 Key 的设置不完整")));
    return this.post({ type: "settings", ai: change.ai ?? this.aiEnabled, team, ts: Date.now(), edit: change.edit ?? this.editWindow });
  }

  /** Remove a member: every one of their devices. */
  async remove(user: string) {
    return this.commit(async (state) => {
      const theirs = leavesOf(state).filter((l) => l.user === user);
      if (!theirs.length && !this.roles.has(user)) throw new Error($t("{user} 不在群里", { user }));
      return { proposals: theirs.map((l) => removeProposal(l.index)), removes: [user] };
    });
  }

  /** Empty commit = rotate our own keys (post-compromise security). */
  async rotate() {
    return this.commit(async () => ({ proposals: [] }));
  }

  /** Owner only: make someone an admin (may add / remove people) or a plain member again. */
  setRole(user: string, role: "admin" | "member"): Promise<void> {
    return this.op({ t: "role", user, role });
  }

  /**
   * @internal Build a commit on the current epoch and get the room to accept
   * it, rebuilding if another commit won the epoch (membership.ts).
   */
  commit(build: (s: ClientState) => Promise<Built | null>, startsGroup = false) {
    return membership.commit(this, build, startsGroup);
  }

  // ---- raw state (tests) -----------------------------------------------------

  exportState(): Uint8Array {
    if (!this.state) throw new Error("no state");
    return encode(clientStateEncoder, this.state);
  }

  importState(bytes: Uint8Array) {
    const s = decode(clientStateDecoder, bytes);
    if (!s) throw new Error("bad state");
    this.state = s;
  }
}




/**
 * Who adds a new device first: its own user's other devices right away, then
 * the owner and admins, then anyone. Whoever is first wins; the rest find
 * nothing to do.
 */
function defaultSyncDelay(user: string | undefined, me: VeilClient): number {
  const jitter = (a: number, b: number) => a + Math.random() * (b - a);
  if (user === me.name) return jitter(0, 300);
  if (me.canManage) return jitter(800, 2000);
  return jitter(2500, 6000);
}
