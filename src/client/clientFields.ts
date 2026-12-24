// The state of a VeilClient (veil.ts): what it knows about its room and the
// bookkeeping of its connection, sends and commits, with the constructor that
// sets it up. VeilClient extends this with the operations. Fields marked
// @internal are used by the modules beside veil.ts, not by the interface.
import type { LinkProof } from "../shared/admit.js";
import { type Admission, type JoinRequest, noAdmission } from "./admit.js";
import type { ClientState } from "ts-mls";
import { VeilDevice, type VeilDeviceOptions } from "./device.js";
import { type AvatarRef } from "../shared/avatar.js";
import { type Saved } from "./saved.js";
import { type Task } from "../shared/tasks.js";
import { type Hook } from "../shared/hook.js";
import type { ChatFlags } from "../shared/chatlist.js";
import { type ChatMessage, type Leaf, type Notice, type Payload, type Profile, type Role, type TeamAi, EDIT_WINDOW_DEFAULT } from "./messages.js";
import { type Pending } from "./membership.js";
import type { VeilClient } from "./veil.js";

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


export class ClientFields {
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
  /** @internal */
  sweepTimer?: ReturnType<typeof setTimeout>;
  /** @internal */
  sweepDue = Infinity;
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
  /** @internal Members with no device in the group now, but not removed from it (roster.ts). */
  absent = new Set<string>();
  /** A one-to-one chat: the people it is for (just me: my own room). null: a group. undefined: not known here (roster.ts). */
  only?: string[] | null;
  /** @internal Who may be added without asking (admit.ts). */
  admission: Admission = noAdmission();
  /** @internal Who the server says accepted an invitation or opened a link, and is not in yet. */
  claims = new Map<string, { by: string; proof: LinkProof | null }>();
  /** Owner and admins: people who want to come in and whom no invitation here covers. The person decides (answerRequest). */
  requests = new Map<string, JoinRequest>();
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
  /** @internal Ids of the webhooks the room takes notifications for, as it last said (apply.ts dropDeadHooks). */
  liveHooks?: string[];
  /** @internal Ids of notifications already shown (a replayed copy is dropped). */
  hookSeen: string[] = [];
  /** @internal Notifications whose webhook this device has not heard of yet. */
  hookStash: { seq: number; sender: string; data: string; at?: number }[] = [];
  /** Another device of mine read up to here (log seq). */
  onSelfRead?: (upTo: number) => void;
  /** In my own room: another device of mine says which chats are pinned or archived (`full`: its whole list). */
  onChats?: (set: ChatFlags, full: boolean) => void;
  /** Members or devices were just added: they have read nothing from before. */
  onAdded?: () => void;
  /** @internal */
  profileSent = 0;
  /** @internal */
  profileTimer?: ReturnType<typeof setTimeout>;
  /** @internal Epoch of the last announcement of my display name (from any device of mine). */
  profileEpoch = -1;
  /** Members or devices joined at this epoch and have not heard my name yet. */
  /** @internal */
  profileDueEpoch = -1;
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
  /** @internal */
  uploading = new Map<string, string>();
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
  /**
   * After an upgrade that left this device out: a group it was invited to
   * since, which cannot prove that it follows the old one. The person looks
   * at who is in it and decides (VeilClient.rejoin).
   */
  successor?: { seq: number; data: string; members: string[]; ok?: boolean };
  /** @internal Called once the upgraded group is there (upgrade.ts). */
  upgradeWaiters: (() => void)[] = [];
  /** @internal Outbox entries written while the group was being upgraded (ids in pendingApp). */
  parked: string[] = [];
  /** @internal upgrade.ts */
  takeoverTimer?: ReturnType<typeof setTimeout>;
  /** @internal */
  ownDevice: boolean;
  /** @internal */
  syncDelay: (user: string | undefined, me: VeilClient) => number;
  /** @internal The room asked for a new epoch (its member list said so): see membership.ts newEpoch. */
  epochDue = false;
  /** @internal */
  syncTimer?: ReturnType<typeof setTimeout>;
  /** @internal */
  syncing?: Promise<void>;
  /** @internal */
  syncAgain = false;

  constructor(o: VeilClientOptions) {
    this.ownDevice = !("device" in o);
    this.device = "device" in o ? o.device : new VeilDevice(o);
    this.name = this.device.name;
    this.room = o.room;
    this.log = o.log ?? this.device.log;
    this.autoReconnect = o.autoReconnect ?? false;
    this.syncDelay = o.deviceSyncDelay ?? defaultSyncDelay;
  }
}

function defaultSyncDelay(user: string | undefined, me: VeilClient): number {
  const jitter = (a: number, b: number) => a + Math.random() * (b - a);
  if (user === me.name) return jitter(0, 300);
  if (me.canManage) return jitter(800, 2000);
  return jitter(2500, 6000);
}
