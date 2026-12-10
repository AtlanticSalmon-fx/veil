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
import {
  type ClientState,
  type KeyPackage,
  type Proposal,
  type IncomingMessageCallback,
  createApplicationMessage,
  createCommit,
  createGroup,
  joinGroup,
  processMessage,
  processKeyPackage,
  defaultProposalTypes,
  nodeTypes,
  encode,
  decode,
  mlsMessageEncoder,
  mlsMessageDecoder,
  clientStateEncoder,
  clientStateDecoder,
  wireformats,
  zeroOutUint8Array,
  mlsExporter,
} from "ts-mls";
import { sha256 } from "@noble/hashes/sha2.js";
import { pad, unpad } from "../shared/pad.js";
import { toB64, fromB64 } from "../shared/b64.js";
import { decodeIdentity, deviceId } from "../shared/identity.js";
import { VeilDevice, HttpError, type VeilDeviceOptions } from "./device.js";
import { type FileRef, type VoiceInfo, encryptFile, decryptFile, parseFileRef, isVoice, formatDuration } from "./files.js";
import { cleanDisplayName } from "../shared/ids.js";
import { cleanAvatar, sameAvatar, type AvatarRef } from "../shared/avatar.js";
import type { HistoryProfile } from "./history.js";
import { type Quote, QUOTE_MAX, cleanMentions, cleanQuote, shorten } from "../shared/chat.js";
import { type Saved, type SavedDraft, FAVS_MAX, PINS_MAX, PIN_TEXT_MAX, cleanSaved, cleanSavedEntry, cut, savedKey } from "./saved.js";

export { CIPHERSUITE, VeilDevice, HttpError } from "./device.js";
export type { FileRef, VoiceInfo } from "./files.js";
export type { Quote } from "../shared/chat.js";
export type { Saved } from "./saved.js";
export type { Task } from "../shared/tasks.js";
import { cleanTaskOp, makeRoom, sortTasks, TASKS_SYNC_MAX, type Task, type TaskOp } from "../shared/tasks.js";
import { $t } from "../shared/i18n/index.js";

const te = new TextEncoder();
const AI_QUESTION_MAX = 300;
const AI_SHARED_MAX = 200;
const td = new TextDecoder();

export type Role = "owner" | "admin" | "member";

/** One device in the MLS group. */
export interface Leaf {
  /** MLS leaf index. */
  index: number;
  user: string;
  device: string;
}
type DeviceRef = { user: string; device: string };

export interface ChatMessage {
  /** Unique within the room: the log seq, plus ".n" for system notes from one commit. */
  id: string;
  seq: number;
  /** "system" for joins, removals and renames. */
  kind: "text" | "system" | "file" | "ai";
  /** For "ai": the member who asked (and whose key paid for it). */
  sender: string;
  /** For "file": the file name (so previews and search have something to show). */
  text: string;
  /** Attachment (kind "file"): where it is and the key that opens it. */
  file?: FileRef;
  /** AI answer (kind "ai"): which model, and what the asker shared with it. */
  ai?: AiMeta;
  epoch: number;
  /** Sender's clock (inside the encryption), ms. */
  ts: number;
  /**
   * Disappearing messages: when this device deletes it (ms), and the timer
   * it was sent under (seconds). Absent: kept until someone deletes it.
   */
  expiresAt?: number;
  ttl?: number;
  /** Emoji reactions: emoji -> who reacted with it, in the order they did. */
  reactions?: Record<string, string[]>;
  /** The message this one answers (kind "text"). */
  re?: Quote;
  /** IDs of the members it mentions (kind "text"). */
  at?: string[];
  /**
   * Set on a reply inside a thread (kind "text"): the message the thread
   * hangs off. Such a message shows in that thread, not in the main chat.
   */
  th?: Quote;
  /** It mentions everyone ("@所有人", from the owner or an admin). */
  all?: boolean;
  /** When the room received it (server clock, ms): what the edit / recall time limit counts from. */
  recv?: number;
  /** Its author changed the text: when (their clock, ms). */
  edited?: number;
  /** Taken back: what is left is a note (kind "system") in its place. */
  recalled?: boolean;
}

/** What a file message shows where only text fits (previews, search, quotes). */
export const fileText = (f: FileRef) => (isVoice(f) ? $t("语音消息 {dur}", { dur: formatDuration(f.voice!.dur) }) : f.name);

/** The same with its kind in front: "[附件] 报告.pdf", "[语音] 0:07". */
export const fileLabel = (m: Pick<ChatMessage, "text" | "file">) =>
  m.file && isVoice(m.file) ? $t("[语音] {dur}", { dur: formatDuration(m.file.voice!.dur) }) : $t("[附件] {text}", { text: m.text });

/** The group's announcement, shown at the top of the chat. Empty text: none. */
export interface Notice {
  text: string;
  /** Who posted it. */
  by: string;
  /** Their clock when they did (ms). */
  ts: number;
  /** Where it sits in the log (so a device can tell a new one from one it has shown). */
  seq: number;
}
export const NOTICE_MAX = 2000;
/** "@everyone": the sender's interface language decides which one is typed; either counts. */
export const ALL_TAGS = ["@所有人", "@all"]; // i18n-ignore
export const allTag = () => $t("@所有人");
export const hasAllTag = (text: string) => ALL_TAGS.some((tag) => text.includes(tag));

/**
 * How long after sending a message its author may still edit or recall it
 * (seconds; 0 = no limit). The owner sets it for the group.
 */
export const EDIT_WINDOW_DEFAULT = 86400;
export const EDIT_WINDOW_CHOICES = [120, 3600, 86400, 0];
export const EDIT_WINDOW_MAX = 365 * 86400;
export function cleanEditWindow(x: unknown): number {
  const n = Math.floor(Number(x));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, EDIT_WINDOW_MAX) : EDIT_WINDOW_DEFAULT;
}
export const editWindowText = (s: number) => (s === 0 ? $t("不限") : s < 3600 ? $t("{n} 分钟", { n: Math.round(s / 60) }) : s <= 86400 ? $t("{n} 小时", { n: Math.round(s / 3600) }) : $t("{n} 天", { n: Math.round(s / 86400) }));

/** Most different emoji one message may collect. */
export const REACTIONS_MAX = 20;

/**
 * A reaction as it comes off the wire: one emoji (it may be several code
 * points: skin tones, flags, joined sequences), nothing else. Returns "" for
 * anything that is not, so text cannot be smuggled in as a "reaction".
 */
export function cleanReaction(x: unknown): string {
  if (typeof x !== "string" || !x || x.length > 32) return "";
  if (!/^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3#*0-9]|[\u{e0020}-\u{e007f}])+$/u.test(x)) return "";
  if (!/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(x)) return "";
  // One grapheme where the browser can tell; otherwise the pattern above has to do.
  const Seg = (Intl as { Segmenter?: new (l?: string, o?: { granularity: "grapheme" }) => { segment(s: string): Iterable<unknown> } }).Segmenter;
  if (Seg && [...new Seg(undefined, { granularity: "grapheme" }).segment(x)].length !== 1) return "";
  return x;
}

/** Payload types that are chat messages: these may trigger push notifications. */
const NOTIFY_TYPES = new Set(["text", "file", "ai"]);
/** Also a new announcement (not one repeated for new members, nor taking one down). */
const notifies = (p: Payload | undefined) => !!p && (NOTIFY_TYPES.has(p.type) || (p.type === "notice" && !p.repeat && !!p.text));

/** Choices offered for the disappearing-message timer (seconds; 0 = off). */
export const TIMER_CHOICES = [0, 300, 3600, 86400, 7 * 86400, 28 * 86400];
/** Longest timer a client accepts (anything above counts as this). */
export const TIMER_MAX = 365 * 86400;

/** A timer as it comes off the wire: whole seconds, 0 (off) to TIMER_MAX. */
export function cleanTimer(x: unknown): number {
  const n = Math.floor(Number(x));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(30, Math.min(n, TIMER_MAX));
}

/** "5 分钟", "1 小时", "1 天", "1 周", "4 周". */
export function timerText(s: number): string {
  if (!s) return $t("关闭@@定时");
  if (s % (7 * 86400) === 0) return $t("{n} 周", { n: s / (7 * 86400) });
  if (s % 86400 === 0) return $t("{n} 天", { n: s / 86400 });
  if (s % 3600 === 0) return $t("{n} 小时", { n: s / 3600 });
  if (s % 60 === 0) return $t("{n} 分钟", { n: s / 60 });
  return $t("{n} 秒", { n: s });
}

/**
 * How long a message lives: the timer it was sent with, but never longer
 * than the group's (a sender whose client leaves the timer out, or sets a
 * longer one, still gets the group's).
 */
export function effectiveTtl(sent: number | undefined, group: number): number {
  const s = cleanTimer(sent);
  if (!group) return s;
  return s ? Math.min(s, group) : group;
}

/**
 * An AI answer, as the asking member posts it to the group. Everyone can see
 * which model answered and exactly which messages were sent to it.
 */
export interface AiMeta {
  model: string;
  /** The question as sent (shortened for display). */
  question: string;
  /** Ids of the chat messages that were shared with the model as context. */
  shared: string[];
}

/**
 * What goes inside an MLS application message. Chat payloads carry `exp`:
 * the sender's disappearing-message timer (seconds) when they sent it.
 */
type Payload =
  | { type: "text"; text: string; ts: number; exp?: number; re?: Quote; at?: string[]; all?: boolean; th?: Quote }
  | { type: "meta"; name: string; ts: number; avatar?: AvatarRef | null; repeat?: boolean }
  | { type: "file"; file: FileRef; ts: number; exp?: number }
  | { type: "ai"; text: string; ai: AiMeta; ts: number; exp?: number }
  /** Disappearing messages for the group (0 = off); only the owner's and admins' count. */
  | { type: "timer"; seconds: number; ts: number; repeat?: boolean }
  /** Group settings; only the owner's count. */
  | { type: "settings"; ai: boolean; team: TeamAi | null; ts: number; edit?: number }
  /** The author's new text for the message with id `target`. */
  | { type: "edit"; target: string; text: string; at?: string[]; ts: number }
  /** Take back the message with id `target`: its author's, or the owner's / an admin's. */
  | { type: "recall"; target: string; ts: number }
  /** The group's announcement (empty = none); only the owner's and admins' count. `by`: on a repeat, who posted it. */
  | { type: "notice"; text: string; ts: number; repeat?: boolean; by?: string }
  /** The sender's display name (empty = none, show their ID). Only the group sees it. */
  | { type: "profile"; name: string; ts: number; avatar?: AvatarRef }
  /** Read receipt: the sender has read everything up to this log seq. Only the group sees it. */
  | { type: "read"; upTo: number; ts: number }
  /** Add (on) or take back the sender's emoji reaction to the message with id `target`. */
  | { type: "react"; target: string; emoji: string; on: boolean; ts: number }
  /** Pin a message for the whole group (with a copy of it), or take the pin down. */
  | { type: "pin"; on: boolean; item: SavedDraft; ts: number }
  /** The pins again, for members and devices that joined after they were made. */
  | { type: "pins"; list: Saved[]; ts: number }
  /** A to-do created, changed or removed (shared/tasks.ts). */
  | ({ type: "task"; ts: number; exp?: number } & TaskOp)
  /** Something a newer client sent that this one does not know: ignored. */
  | { type: "unknown" };

/** A member's display name as last announced in this group. */
export interface Profile {
  name: string;
  avatar?: AvatarRef;
  /** Log seq of the announcement. */
  seq: number;
  /** Sender's clock when they set it (orders changes made on different devices). */
  ts: number;
}

/**
 * In system notes, a member is written as this token; the UI shows their
 * current display name in its place (so a later rename shows up there too).
 */
export const userToken = (u: string) => `{@${u}}`;
export const USER_TOKEN_RE = /\{@([a-z0-9_-]{1,32})\}/g;

/**
 * The group's shared AI key, set by the owner and sent to members inside MLS
 * (the server never sees it). Any member can technically read it.
 */
export interface TeamAi {
  provider: "anthropic" | "openai";
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** Something we are sending that the server has not confirmed yet (for the UI). */
export interface OutgoingItem {
  kind: "text" | "file" | "ai";
  text: string;
  /** Files only: still encrypting / uploading (not yet in the room). */
  uploading?: boolean;
}

type SavedRoom = {
  state?: string;
  since: number;
  joinEpoch: number;
  removed: boolean;
  name: string;
  joinedAt?: number;
  aiEnabled?: boolean;
  teamAi?: TeamAi | null;
  /** Sent but not yet confirmed: kept so a reload neither loses nor duplicates them. */
  outbox?: { id: string; payload: Payload }[];
  profiles?: [string, Profile][];
  /** The group's avatar, if it has one. */
  avatar?: AvatarRef | null;
  /** ts of the newest display name of ours this group has seen. */
  profileSent?: number;
  /** Disappearing-message timer (seconds, 0 = off). */
  timer?: number;
  /** Read receipts: how far each member said they have read (log seq). */
  reads?: [string, number][];
  /** Pinned messages (in my own room: favourites). */
  pins?: Saved[];
  /** Log seq at which this device joined (0: it started the group). */
  joinSeq?: number;
  /** The group's to-dos. */
  tasks?: Task[];
  editWindow?: number;
  notice?: Notice | null;
};

export type VeilClientOptions = {
  room: string;
  log?: (...a: unknown[]) => void;
  /** Reconnect after the socket drops (browser UI). Default false. */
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

type Verdict = { ok: true } | { ok: false; error?: string };
type Pending = { resolve: (v: Verdict) => void; newState: ClientState; consumed: Uint8Array[]; before: Leaf[] };
type Built = { proposals: Proposal[]; adds?: { user: string; device: string; kp: KeyPackage }[]; removes?: string[]; removeDevices?: DeviceRef[] };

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
  messages: ChatMessage[] = [];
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
  /** Log seq at which this device joined: pins from before it reach us as a list sent again. */
  private joinSeq = 0;
  /** The group's to-dos, by id (the log seq that created each). */
  tasks = new Map<string, Task>();
  /** Another device of mine read up to here (log seq). */
  onSelfRead?: (upTo: number) => void;
  private profileSent = 0;
  private profileTimer?: ReturnType<typeof setTimeout>;
  /** Epoch of the last announcement of my display name (from any device of mine). */
  private profileEpoch = -1;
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

  private ws: WebSocket | undefined;
  private wantOpen = false;
  private autoReconnect: boolean;
  private retryMs = 1000;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** When the server was last heard from on the current socket. */
  private heardAt = 0;
  private beatTimer?: ReturnType<typeof setInterval>;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, Pending>();
  private pendingApp = new Map<string, { payload: Payload; tries?: number }>();
  /** Sealed sends go out one after another, so they reach the room in order. */
  private postChain: Promise<unknown> = Promise.resolve();
  /** Send token per epoch (sealed sender), derived from the MLS exporter. */
  private tokenCache?: { epoch: number; token: string; hash: string };
  /** The group's devices in the epoch before the current one (for messages sent in the grace window). */
  private prevLeaves?: { epoch: number; leaves: Leaf[] };
  /** Devices their owners revoked: their messages are dropped even before a commit removes them. */
  private revokedDevices = new Set<string>();
  /** Attachments being encrypted and uploaded (before their message goes out). */
  private uploading = new Map<string, string>();
  /** Outbox entries loaded from disk; any not in the backlog never reached the server. */
  private restoredOutbox = new Set<string>();
  private pendingOps = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  private commitLock: Promise<unknown> = Promise.resolve();
  /** Keys consumed while a commit of ours was in flight; see wipe(). */
  private deferredWipe: Uint8Array[] = [];
  private log: (...a: unknown[]) => void;
  /** Epoch at which we joined; earlier-epoch messages were never meant for us. */
  private joinEpoch = -1;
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
    return this.joinEpoch > 0;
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

  /** Load saved state and history for this room (and set up the device if this client owns it). */
  async init() {
    if (this.ownDevice) await this.device.init();
    const saved = await this.device.store.get<SavedRoom>(`room:${this.room}`);
    if (saved) {
      if (saved.state) {
        const s = decode(clientStateDecoder, fromB64(saved.state));
        if (!s) throw new Error("bad saved state");
        this.state = s;
      }
      this.since = saved.since;
      this.joinEpoch = saved.joinEpoch;
      this.removed = saved.removed;
      this.groupName = saved.name;
      this.groupAvatar = cleanAvatar(saved.avatar) ?? null;
      this.joinedAt = saved.joinedAt ?? 0;
      this.aiEnabled = !!saved.aiEnabled;
      this.teamAi = saved.teamAi ?? null;
      this.profiles = new Map(saved.profiles ?? []);
      this.profileSent = saved.profileSent ?? 0;
      this.timer = cleanTimer(saved.timer);
      this.reads = new Map(saved.reads ?? []);
      this.pins = (saved.pins ?? []).filter((p) => !(p.expiresAt !== undefined && p.expiresAt <= Date.now()));
      this.joinSeq = saved.joinSeq ?? 0;
      const nowT = Date.now();
      this.tasks = new Map((saved.tasks ?? []).filter((t) => !(t.expiresAt && t.expiresAt <= nowT)).map((t) => [t.id, t]));
      this.editWindow = cleanEditWindow(saved.editWindow);
      this.notice = saved.notice ?? null;
      for (const o of saved.outbox ?? []) {
        this.pendingApp.set(o.id, { payload: o.payload });
        this.restoredOutbox.add(o.id);
      }
    }
    // Also history imported from another of our devices before we joined.
    const all = (await this.device.store.list<ChatMessage>(`msg:${this.room}:`)).map(([, m]) => m);
    // Whatever disappeared while the page was closed goes before anyone sees it.
    const now = Date.now();
    const gone = all.filter((m) => m.expiresAt !== undefined && m.expiresAt <= now);
    for (const m of gone) await this.device.store.del(msgKey(this.room, m));
    this.messages = all.filter((m) => !gone.includes(m));
    this.scheduleSweep();
  }

  // ---- disappearing messages ----------------------------------------------------

  /** Make sure the next message to disappear does so on time. */
  private scheduleSweep() {
    let due = Infinity;
    for (const m of [...this.messages, ...this.pins]) if (m.expiresAt !== undefined && m.expiresAt < due) due = m.expiresAt;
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
    return gone.length;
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
    await this.enqueue(() => this.sendAppNow({ type: "timer", seconds: s, ts: Date.now() }));
  }

  /**
   * Merge history that another of our devices sent (history.ts): messages
   * from before this device joined, which MLS could never give it. Messages
   * we already have are skipped; the other device's own notes only fill the
   * time before our first message. Returns how many were added.
   */
  async importHistory(msgs: ChatMessage[], name: string, fromLabel: string, profiles: HistoryProfile[] = [], avatar?: AvatarRef): Promise<number> {
    return this.enqueue(async () => {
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
        if (profiles.length || avatar) (this.save(), this.onChange?.());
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
      this.save();
      this.scheduleSweep();
      this.onChange?.();
      return add.length - 1;
    });
  }

  // ---- persistence ------------------------------------------------------------

  private saving = Promise.resolve();
  private unsaved: ChatMessage[] = [];
  private saveQueued = false;

  /** Save state + read position together, after the current step finishes. */
  private save() {
    if (this.saveQueued) return;
    this.saveQueued = true;
    this.saving = this.saving.then(async () => {
      this.saveQueued = false;
      // Snapshot synchronously so state and `since` always match.
      const rec: SavedRoom = {
        state: this.state ? toB64(encode(clientStateEncoder, this.state)) : undefined,
        since: this.since,
        joinEpoch: this.joinEpoch,
        removed: this.removed,
        name: this.groupName,
        avatar: this.groupAvatar,
        joinedAt: this.joinedAt,
        aiEnabled: this.aiEnabled,
        teamAi: this.teamAi,
        profiles: [...this.profiles],
        profileSent: this.profileSent,
        timer: this.timer,
        reads: [...this.reads],
        pins: this.pins,
        joinSeq: this.joinSeq,
        tasks: [...this.tasks.values()],
        editWindow: this.editWindow,
        notice: this.notice,
        outbox: [...this.pendingApp].map(([id, p]) => ({ id, payload: p.payload })),
      };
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

  private api(path: string) {
    return `${this.device.baseUrl}/api/rooms/${encodeURIComponent(this.room)}${path}`;
  }

  connect(): Promise<void> {
    this.wantOpen = true;
    const url = this.api("/ws").replace(/^http/, "ws");
    // Node's WebSocket (undici) accepts extra headers; browsers send cookies.
    const ws = this.device.wsHeaders
      ? new WebSocket(url, { headers: this.device.wsHeaders() } as unknown as string[])
      : new WebSocket(url);
    this.ws = ws;
    return new Promise((resolve, reject) => {
      let backlogSeen = false;
      ws.onopen = () => {
        ws.send(JSON.stringify({ t: "hello", since: this.since, joined: !!this.state }));
        if (this.away) ws.send(JSON.stringify({ t: "away", away: true }));
      };
      ws.onerror = (e) => {
        if (!backlogSeen) reject(new Error(`cannot connect to room ${this.room}`, { cause: e }));
      };
      ws.onclose = (ev) => this.dropped(ws, ev.code);
      ws.onmessage = (ev) => {
        this.heardAt = Date.now();
        if (ev.data === "pong") return; // answer to a heartbeat, see probe()
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : td.decode(ev.data as ArrayBuffer));
        this.enqueue(() => this.handle(msg)).catch((e) => this.fail(e));
        if (msg.t === "backlog" && !backlogSeen) {
          backlogSeen = true;
          this.retryMs = 1000;
          this.startBeat();
          this.enqueue(async () => {
            this.connected = true;
            this.onChange?.();
          }).then(() => {
            resolve();
            // Devices may have come or gone while we were away.
            this.scheduleDeviceSync();
            // My display name changed while this group was offline.
            this.syncProfile().catch((e) => this.log(`[${this.name}/${this.room}] profile: ${e}`));
          });
        }
      };
    });
  }

  /** The socket is gone (closed by either side, or given up on): tidy up and maybe retry. */
  private dropped(ws: WebSocket, code: number) {
    if (this.ws !== ws) return;
    this.ws = undefined;
    this.connected = false;
    this.stopBeat();
    for (const [, op] of this.pendingOps) op.reject(new Error($t("连接断开")));
    this.pendingOps.clear();
    if (code === 4003) this.markRemoved();
    // This device was revoked on another device of ours.
    if (code === 4010) {
      this.wantOpen = false;
      this.device.onRevoked?.();
    }
    this.onChange?.();
    if (this.wantOpen && this.autoReconnect && !this.removed) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        if (this.wantOpen && !this.ws) this.connect().catch(() => {});
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    }
  }

  // Phones freeze pages in the background and drop their sockets without a
  // close event, so a socket can look open long after it died. A heartbeat
  // finds that out: "ping" is answered with "pong" by Cloudflare itself (the
  // room's auto-response), without waking the Durable Object.
  private static readonly BEAT_MS = 25_000;
  private static readonly PROBE_MS = 5_000;

  private startBeat() {
    this.stopBeat();
    if (!this.autoReconnect) return;
    this.beatTimer = setInterval(() => this.probe(), VeilClient.BEAT_MS);
    (this.beatTimer as { unref?: () => void }).unref?.();
  }

  private stopBeat() {
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.beatTimer = this.probeTimer = undefined;
  }

  /** Ask the server for a sign of life; with none in a few seconds, give the socket up and reconnect. */
  private probe() {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || this.probeTimer) return;
    const asked = Date.now();
    try {
      ws.send("ping");
    } catch {}
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      if (this.ws !== ws || this.heardAt >= asked) return;
      this.log(`[${this.name}/${this.room}] no answer from the server, reconnecting`);
      this.giveUp(ws);
    }, VeilClient.PROBE_MS);
    (this.probeTimer as { unref?: () => void }).unref?.();
  }

  /** Stop waiting for a socket that is not coming back; dropped() then schedules the reconnect. */
  private giveUp(ws: WebSocket) {
    // close() on a dead socket can take a minute to report back: move on now.
    ws.onclose = ws.onmessage = ws.onerror = null;
    try {
      ws.close();
    } catch {}
    this.retryMs = 1000;
    this.dropped(ws, 1006);
  }

  /**
   * The page is in front again, or the network is back: do not wait for the
   * retry timer or the next heartbeat. Reconnects at once if the socket is
   * gone, and checks that it is alive if it looks open.
   */
  resume() {
    if (!this.wantOpen || this.removed) return;
    // Closing or closed, and the close event has not reached us (yet).
    if (this.ws && this.ws.readyState > 1) this.giveUp(this.ws);
    if (this.ws) return this.probe();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryMs = 1000;
    this.connect().catch(() => {});
  }

  disconnect() {
    this.wantOpen = false;
    this.stopBeat();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    if (this.profileTimer) clearTimeout(this.profileTimer);
    this.profileTimer = undefined;
    this.ws?.close();
    this.ws = undefined;
    this.connected = false;
  }

  /** Wait until everything received so far has been processed. */
  idle(): Promise<unknown> {
    return this.enqueue(async () => {});
  }

  private fail(e: unknown) {
    this.errors.push(e);
    this.log(`[${this.name}/${this.room}] ERROR`, e);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  private send(obj: unknown) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error($t("没有连上服务器"));
    this.ws.send(JSON.stringify(obj));
  }

  private markRemoved() {
    if (this.removed) return;
    this.removed = true;
    this.wantOpen = false;
    this.log(`[${this.name}] was removed from ${this.room}`);
    this.save();
  }

  // ---- incoming ------------------------------------------------------------

  private async handle(msg: any) {
    switch (msg.t) {
      case "members":
        this.roles = new Map((msg.members as { user: string; role: Role }[]).map((m) => [m.user, m.role]));
        this.onChange?.();
        return;
      case "welcome":
        return this.handleWelcome(msg.seq, msg.data);
      case "accepted":
        // Someone accepted an invite to this group (we are owner or admin).
        this.addAccepted(String(msg.user), String(msg.by ?? ""));
        return;
      case "devices":
        // Someone's devices changed: add the new one / remove the revoked one.
        this.scheduleDeviceSync(msg.user);
        // Stop accepting messages from a revoked device right away.
        this.device
          .devicesOf(msg.user, true)
          .then((d) => d.revoked.forEach((id) => this.revokedDevices.add(id)))
          .catch(() => {});
        return;
      case "retention":
        this.retention = { days: Number(msg.days) || 0, room: msg.room ?? null, server: Number(msg.server) || 0, vanish: Number(msg.vanish) || 0 };
        this.onChange?.();
        return;
      case "backlog":
        if (msg.expired && this.state && this.since > 0) {
          const days = this.retention?.days;
          const vanish = this.retention?.vanish || this.timer;
          this.system(
            this.since,
            99,
            vanish
              ? $t("这台设备离线期间，有一部分消息已经到了定时消失的时间（{timer}）或服务器的保留期限，已从服务器删除，所以没能收到。", { timer: timerText(vanish) })
              : days
                ? $t("这台设备离线期间，有一部分消息超过了服务器的保留期限（{days} 天），已从服务器删除，所以没能收到。其他设备上已经收到的记录不受影响。", { days })
                : $t("这台设备离线期间，有一部分消息超过了服务器的保留期限，已从服务器删除，所以没能收到。其他设备上已经收到的记录不受影响。"),
          );
        }
        for (const item of msg.items) await this.handleLogItem(item);
        // Saved outbox entries the server never stored: send them again.
        for (const id of this.restoredOutbox) {
          const p = this.pendingApp.get(id);
          this.pendingApp.delete(id);
          if (p && this.state && !this.removed) this.enqueue(() => this.sendAppNow(p.payload)).catch((e) => this.fail(e));
        }
        this.restoredOutbox.clear();
        return;
      case "msg":
        return this.handleLogItem(msg);
      case "ok": {
        const op = this.pendingOps.get(msg.id);
        this.pendingOps.delete(msg.id);
        op?.resolve();
        return;
      }
      case "reject": {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          this.stats.commitRejects++;
          p.consumed.length = 0; // nothing to wipe: new state was never used
          // We stay on the old state, so keys consumed meanwhile can go now.
          this.deferredWipe.forEach(zeroOutUint8Array);
          this.deferredWipe = [];
          p.resolve(msg.reason === "forbidden" ? { ok: false, error: msg.error } : { ok: false });
        }
        const app = this.pendingApp.get(msg.id);
        if (app) {
          this.pendingApp.delete(msg.id);
          this.stats.appRejects++;
          // Epoch moved under us; the commit that moved it is already queued
          // ahead of us, so re-encrypting now uses the new epoch.
          this.enqueue(() => this.sendAppNow(app.payload)).catch((e) => this.fail(e));
        }
        return;
      }
      case "error": {
        const op = msg.id && this.pendingOps.get(msg.id);
        if (op) {
          this.pendingOps.delete(msg.id);
          return op.reject(new Error(msg.error));
        }
        this.fail(new Error(msg.error));
      }
    }
  }

  private async handleWelcome(seq: number, data: string) {
    if (this.state) return;
    const m = decode(mlsMessageDecoder, fromB64(data));
    if (!m || m.wireformat !== wireformats.mls_welcome) throw new Error("bad welcome");
    // The Welcome names which of our key packages it was built for.
    const found = this.device.keyPackageFor(m.welcome.secrets.map((x) => toB64(x.newMember)));
    if (!found) throw new Error("welcome is not for any key package this device holds");
    const [ref, kp] = found;
    this.state = await joinGroup({
      context: this.device.ctx,
      welcome: m.welcome,
      keyPackage: kp.publicPackage,
      privateKeys: kp.privatePackage,
    });
    this.since = seq; // the commit that added us is already reflected
    this.joinSeq = seq;
    this.joinEpoch = this.epoch;
    this.joinedAt = Date.now();
    this.removed = false;
    const otherOfMine = this.leaves.some((l) => l.user === this.name && l.device !== this.device.id);
    this.system(
      seq,
      0,
      otherOfMine
        ? $t("这台设备加入了群聊。加入之前的消息不是加密给这台设备的（MLS 只加密给当时在群里的设备），可以由你的其他设备加密同步过来。")
        : $t("你加入了群聊。加入之前的消息看不到：那些消息不是加密给你的。"),
    );
    this.save();
    await this.saving; // state on disk before the key package is forgotten
    await this.device.dropKeyPackage(ref); // single use
    this.device.topUpKeyPackages().catch((e) => this.fail(e));
    this.log(`[${this.name}] joined ${this.room} at epoch ${this.epoch}`);
    this.onChange?.();
    this.scheduleDeviceSync();
    // Introduce myself: nobody here has seen my display name yet.
    this.scheduleProfile();
  }

  private async handleLogItem(item: {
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
    if (item.seq <= this.since) return;
    if (!this.state || this.removed) return; // not a member (yet / anymore)

    // Commits are sent over our logged-in socket, so the server says which
    // device sent them. Chat messages are sealed (no sender on the server):
    // we recognise our own by the random id we sent with them, and learn
    // everyone else's sender from MLS when decrypting.
    const mine = item.kind === "commit" && (item.device ? item.device === this.device.id : item.sender === this.name);
    if (mine && item.id) {
      const p = this.pending.get(item.id);
      if (p) {
        this.pending.delete(item.id);
        this.state = p.newState;
        p.consumed.forEach(zeroOutUint8Array);
        // The adopted state shares key buffers with the state those keys came
        // from, so zeroing them now would corrupt its previous-epoch keys.
        this.deferredWipe = [];
        this.since = item.seq;
        this.prevLeaves = { epoch: this.epoch - 1, leaves: p.before };
        this.noteMembership(item.seq, item.sender, p.before, true);
        this.save();
        p.resolve({ ok: true });
        this.onChange?.();
        return;
      }
    }
    if (item.kind === "app" && item.id) {
      const app = this.pendingApp.get(item.id);
      if (app) {
        this.pendingApp.delete(item.id);
        this.since = item.seq;
        this.applyPayload(item.seq, item.epoch, this.name, app.payload, item.at);
        this.save();
        return;
      }
    }
    if (item.kind === "app" && item.epoch < this.joinEpoch) {
      // Sent (within the server's grace window) under an epoch before we
      // joined: it was never encrypted for us. Skip it.
      this.since = item.seq;
      this.stats.skippedPreJoin++;
      this.save();
      return;
    }
    if (item.kind === "app" && item.device === this.device.id) {
      // (Logs from before sealed sender.) Our own message whose echo we
      // missed: MLS does not let us decrypt our own ciphertext.
      this.since = item.seq;
      this.save();
      return;
    }

    const m = decode(mlsMessageDecoder, fromB64(item.data));
    if (!m || (m.wireformat !== wireformats.mls_private_message && m.wireformat !== wireformats.mls_public_message)) {
      throw new Error("bad frame");
    }
    const before = this.leaves;
    const beforeEpoch = this.epoch;
    let res;
    // A commit may only change what the room checked and allowed. Without
    // this, a plain member could hide a removal inside the encrypted commit
    // and declare nothing to the server.
    let refused: string | null = null;
    const callback: IncomingMessageCallback | undefined =
      item.kind === "commit"
        ? (incoming) => {
            if (incoming.kind !== "commit") return "reject";
            refused = checkCommit(before, item.changes, item.device ?? null, incoming.senderLeafIndex, incoming.proposals.map((p) => p.proposal));
            return refused ? "reject" : "accept";
          }
        : undefined;
    try {
      res = await processMessage({ context: this.device.ctx, state: this.state, message: m, callback });
    } catch (e) {
      if (item.kind === "app") {
        // A chat message we cannot open: one of our own whose echo we
        // missed (MLS never lets the sender decrypt it), or one whose keys
        // are gone (sent long ago, the messages before it expired on the
        // server). Skip it rather than get stuck; the group state is fine.
        this.log(`[${this.name}/${this.room}] skipping message #${item.seq} (epoch ${item.epoch}): ${e}`);
        this.since = item.seq;
        this.stats.undecryptable++;
        this.save();
        return;
      }
      throw new Error(
        `${this.name} @epoch ${this.epoch}: cannot process ${item.kind} #${item.seq} from ${item.sender} (epoch ${item.epoch}): ${e}`,
      );
    }
    if (refused) {
      // Everyone honest refuses the same commit, so the group cannot move on
      // from here; better stuck and loud than quietly changed.
      throw new Error(`${this.name} @epoch ${this.epoch}: refusing commit #${item.seq} from ${item.sender}: ${refused}`);
    }
    this.state = res.newState;
    this.wipe(res.consumed);
    this.since = item.seq;
    this.stats.processed++;
    if (res.kind === "applicationMessage") {
      const leaf = this.leafAt(item.epoch, res.senderLeafIndex);
      if (!leaf) this.log(`[${this.name}/${this.room}] message #${item.seq} from unknown leaf ${res.senderLeafIndex}`);
      else if (this.revokedDevices.has(leaf.device)) {
        this.log(`[${this.name}/${this.room}] dropping message #${item.seq} from revoked device ${leaf.device}`);
        this.stats.fromRevoked++;
      } else this.applyPayload(item.seq, item.epoch, leaf.user, parsePayload(res.message), item.at);
    } else {
      this.prevLeaves = { epoch: beforeEpoch, leaves: before };
      if (!this.leaves.some((l) => l.device === this.device.id)) this.markRemoved();
      this.noteMembership(item.seq, item.sender, before, false);
      this.onChange?.();
    }
    this.save();
  }

  /** Who held a leaf in a given epoch (the current one, or the one before). */
  private leafAt(epoch: number, index: number): Leaf | undefined {
    const leaves = epoch !== this.epoch && this.prevLeaves?.epoch === epoch ? this.prevLeaves.leaves : this.leaves;
    return leaves.find((l) => l.index === index);
  }

  /**
   * `at`: when the room received it (server clock). Disappearing messages
   * count from then, not from the sender's clock, which may be off.
   */
  private applyPayload(seq: number, epoch: number, sender: string, p: Payload, at?: number) {
    if (p.type === "timer") {
      // Who the owner and admins are comes from the server's member list;
      // the sender is authenticated by MLS. Anyone else's is ignored.
      const role = this.roles.get(sender);
      if (role !== "owner" && role !== "admin") {
        this.log(`[${this.name}] ignoring timer from ${sender} (${role ?? "not a member"})`);
        return;
      }
      const s = cleanTimer(p.seconds);
      if (s !== this.timer) {
        this.timer = s;
        const who = sender === this.name ? $t("你") : userToken(sender);
        // A repeat is for members who joined since (they cannot read the
        // original); to them it is not news that someone changed it.
        if (p.repeat) this.system(seq, 0, s ? $t("本群开启了消息定时消失：新消息送达 {timer}后，会从所有成员的设备上删除", { timer: timerText(s) }) : $t("本群的消息定时消失已关闭"));
        else if (s) this.system(seq, 0, $t("{who}把消息定时消失设为 {timer}：之后的新消息送达 {timer}后，会从所有成员的设备上删除", { who, timer: timerText(s) }));
        else this.system(seq, 0, $t("{who}关闭了消息定时消失：之后的新消息会一直保留", { who }));
      }
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "read") {
      // Never further than where the receipt itself sits in the log.
      const upTo = Math.min(Math.floor(p.upTo), seq);
      if (!(upTo > (this.reads.get(sender) ?? 0))) return;
      this.reads.set(sender, upTo);
      if (sender === this.name) this.onSelfRead?.(upTo);
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "unknown") return;
    if (p.type === "pin") {
      const k = savedKey(p.item);
      const had = this.pins.some((x) => savedKey(x) === k);
      const rest = this.pins.filter((x) => savedKey(x) !== k);
      if (p.on) {
        // Already up: it keeps its place, and whoever pinned it first.
        if (had || rest.length >= (this.personal ? FAVS_MAX : PINS_MAX)) return;
        const item: Saved = { ...p.item, by: sender, seq };
        // Never longer than the message itself would live here.
        const orig = item.room ? undefined : this.messages.find((m) => m.id === item.id);
        const exp = orig ? orig.expiresAt : item.expiresAt ?? (this.timer && !this.personal ? Date.now() + this.timer * 1000 : undefined);
        if (exp === undefined) delete item.expiresAt;
        else item.expiresAt = exp;
        if (exp !== undefined && exp <= Date.now()) return;
        rest.push(item);
      } else if (!had) return;
      this.pins = rest;
      if (!this.personal && had !== p.on) {
        const who = sender === this.name ? $t("你") : userToken(sender);
        this.system(seq, 0, p.on ? $t("{who}置顶了一条消息", { who }) : $t("{who}取消了一条置顶", { who }));
      }
      this.scheduleSweep();
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "task") return this.applyTask(seq, sender, p, at);
    if (p.type === "edit" || p.type === "recall") {
      // On a message this device has. Its author may, within the group's
      // time limit (counted on the server's clock, the same for everyone);
      // the owner and admins may recall anyone's, any time.
      const m = this.messages.find((x) => x.id === p.target);
      // A pinned copy follows its message. (On a device that joined later and
      // has only the copy, there is no arrival time to check the limit against.)
      const pin = this.pins.find((x) => !x.room && x.id === p.target);
      if (pin && !m && (pin.sender === sender || (p.type === "recall" && this.canRecallOthers(sender, pin.sender)))) {
        if (p.type === "recall") this.pins = this.pins.filter((x) => x !== pin);
        else if (pin.kind === "text" && p.text.trim()) pin.text = cut(p.text, PIN_TEXT_MAX);
        this.save();
        this.onChange?.();
      }
      if (!m || m.kind === "system") return;
      const late = this.editWindow > 0 && (Number(at) || Date.now()) - (m.recv ?? m.ts) > this.editWindow * 1000;
      const mine = m.sender === sender && !late;
      if (p.type === "edit") {
        if (!mine || m.kind !== "text" || !p.text.trim()) return;
        m.text = p.text;
        m.edited = p.ts || Date.now();
        if (p.at?.length) m.at = p.at;
        else delete m.at;
        if (m.all && !hasAllTag(p.text)) delete m.all;
        if (pin) pin.text = cut(p.text, PIN_TEXT_MAX);
      } else {
        const role = this.roles.get(sender);
        // Not in a chat of two: there, each can only take back their own.
        const manager = (role === "owner" || role === "admin") && this.roles.get(m.sender) !== "owner" && this.members.length > 2;
        if (!mine && !(manager && m.sender !== sender)) return;
        const before = { ...m };
        const who = sender === this.name ? $t("你") : userToken(sender);
        m.text =
          m.sender === sender ? $t("{who}撤回了一条消息", { who })
          : m.sender === this.name ? $t("{who}撤回了你的一条消息", { who })
          : $t("{who}撤回了{whose}的一条消息", { who, whose: userToken(m.sender) });
        m.kind = "system";
        m.recalled = true;
        delete m.file;
        delete m.ai;
        delete m.re;
        delete m.at;
        delete m.all;
        delete m.reactions;
        delete m.edited;
        // Its decrypted attachment goes too, and its pin.
        if (before.file) this.onExpire?.([before]);
        if (pin) this.pins = this.pins.filter((x) => x !== pin);
      }
      if (!this.unsaved.includes(m)) this.unsaved.push(m);
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "pins") {
      // Only what this device could not have seen itself: pins made before it
      // joined. Anything later it has from the log, unpinning included.
      const have = new Set(this.pins.map(savedKey));
      const now = Date.now();
      const add = p.list.filter((x) => x.seq <= this.joinSeq && !have.has(savedKey(x)) && !(x.expiresAt !== undefined && x.expiresAt <= now));
      if (!add.length) return;
      this.pins = [...add, ...this.pins].sort((a, b) => a.seq - b.seq).slice(-(this.personal ? FAVS_MAX : PINS_MAX));
      this.scheduleSweep();
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "notice") {
      const role = this.roles.get(sender);
      if (role !== "owner" && role !== "admin") {
        this.log(`[${this.name}] ignoring notice from ${sender} (${role ?? "not a member"})`);
        return;
      }
      const cur = this.notice;
      if (p.repeat) {
        // For members who joined since; not news to those who have it (or a newer one).
        if (cur && cur.ts >= p.ts) return;
        this.notice = { text: p.text, by: p.by ?? sender, ts: p.ts, seq };
      } else {
        if (!p.text && !cur?.text) return;
        this.notice = { text: p.text, by: sender, ts: p.ts, seq };
        const who = sender === this.name ? $t("你") : userToken(sender);
        this.system(seq, 0, !p.text ? $t("{who}撤下了群公告", { who }) : cur?.text ? $t("{who}更新了群公告", { who }) : $t("{who}发布了群公告", { who }));
        if (p.text && sender !== this.name) this.onNotice?.(this.notice);
      }
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "react") {
      // On a message this device has (not one from before it joined, or one
      // that has disappeared). The reaction goes when the message does.
      const m = this.messages.find((x) => x.id === p.target);
      if (!m || m.kind === "system") return;
      const all = { ...(m.reactions ?? {}) };
      const who = (all[p.emoji] ?? []).filter((u) => u !== sender);
      if (p.on) {
        if (!(p.emoji in all) && Object.keys(all).length >= REACTIONS_MAX) return;
        who.push(sender);
      }
      if (who.length) all[p.emoji] = who;
      else delete all[p.emoji];
      if (Object.keys(all).length) m.reactions = all;
      else delete m.reactions;
      if (!this.unsaved.includes(m)) this.unsaved.push(m);
      this.save();
      this.onChange?.();
      return;
    }
    // Chat payloads: when (if ever) they disappear.
    const exp = p.type === "text" || p.type === "file" || p.type === "ai" ? effectiveTtl(p.exp, this.timer) : 0;
    const timed: Pick<ChatMessage, "expiresAt" | "ttl"> = {};
    if (exp) {
      const now = Date.now();
      const base = Math.min(Number(at) || now, now);
      timed.expiresAt = base + exp * 1000;
      timed.ttl = exp;
      if (timed.expiresAt <= now) {
        // Arrived after its time was up (this device was offline): never shown.
        this.stats.expiredOnArrival++;
        return;
      }
    }
    const recv: Pick<ChatMessage, "recv"> = Number(at) ? { recv: Number(at) } : {};
    if (p.type === "meta") {
      let changed = false;
      // A repeat (for someone who just joined) carries the name as the sender
      // knows it: it fills in a missing name, it does not rename.
      if (p.name !== this.groupName && !(p.repeat && this.groupName)) {
        const first = !this.groupName;
        this.groupName = p.name;
        // The adder re-sends the name for each new member; only note real renames.
        if (!first) this.system(seq, 0, $t("{who} 把群名改成了「{name}」", { who: sender === this.name ? $t("你") : userToken(sender), name: p.name }));
        changed = true;
      }
      // The group's avatar: only the owner's and admins' count. Left out
      // (a rename, an older client): it stays as it is.
      const role = this.roles.get(sender);
      if (p.avatar !== undefined && (role === "owner" || role === "admin") && !sameAvatar(p.avatar, this.groupAvatar)) {
        if (!p.repeat) {
          const who = sender === this.name ? $t("你") : userToken(sender);
          this.system(seq, 1, p.avatar ? $t("{who}换了群头像", { who }) : $t("{who}去掉了群头像", { who }));
        }
        if (!p.repeat || !this.groupAvatar) {
          this.groupAvatar = p.avatar;
          changed = true;
        }
      }
      if (changed) (this.save(), this.onChange?.());
      return;
    }
    if (p.type === "profile") {
      const before = this.profiles.get(sender);
      this.profiles.set(sender, { name: p.name, seq, ts: p.ts, ...(p.avatar ? { avatar: p.avatar } : {}) });
      // Renames are noted, so nobody can quietly take on someone else's name.
      if (before && before.name !== p.name && sender !== this.name) {
        const was = before.name ? $t("「{name}」", { name: before.name }) : userToken(sender);
        this.system(seq, 0, p.name ? $t("{was}把显示名改成了「{name}」", { was, name: p.name }) : $t("{was}去掉了显示名", { was }));
      }
      if (sender === this.name) {
        this.profileEpoch = Math.max(this.profileEpoch, epoch);
        // Mine, from this device or another of mine: this group has it, and
        // a newer one from another device becomes this device's name too.
        this.profileSent = Math.max(this.profileSent, p.ts);
        this.device.adoptProfile({ name: p.name, ts: p.ts, avatar: p.avatar }).catch((e) => this.fail(e));
      }
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "settings") {
      // Who the owner is comes from the server's member list; the sender is
      // authenticated by MLS. Anyone else's settings are ignored.
      if (this.roles.get(sender) !== "owner") {
        this.log(`[${this.name}] ignoring settings from non-owner ${sender}`);
        return;
      }
      const who = sender === this.name ? $t("你") : $t("群主@@主语");
      let n = 0;
      if (p.ai !== this.aiEnabled) {
        this.aiEnabled = p.ai;
        this.system(seq, n++, p.ai ? $t("{who}开启了本群的 @AI", { who }) : $t("{who}关闭了本群的 @AI", { who }));
      }
      if (p.edit !== undefined && p.edit !== this.editWindow) {
        this.editWindow = p.edit;
        this.system(seq, n++, p.edit ? $t("{who}把消息的撤回和编辑时限设为 {limit}", { who, limit: editWindowText(p.edit) }) : $t("{who}取消了消息的撤回和编辑时限", { who }));
      }
      const before = this.teamAi;
      if (JSON.stringify(p.team) !== JSON.stringify(before)) {
        this.teamAi = p.team;
        if (!p.team) this.system(seq, n++, $t("{who}移除了本群共享的 AI Key", { who }));
        else if (!before || before.apiKey !== p.team.apiKey) this.system(seq, n++, $t("{who}设置了本群共享的 AI Key（{model}），大家 @AI 时不用自己准备 Key", { who, model: p.team.model }));
        else this.system(seq, n++, $t("{who}把本群的 AI 模型改成了 {model}", { who, model: p.team.model }));
      }
      this.save();
      this.onChange?.();
      return;
    }
    if (p.type === "file") {
      this.push({ id: String(seq), seq, kind: "file", sender, text: fileText(p.file), file: p.file, epoch, ts: p.ts, ...timed, ...recv });
      return;
    }
    if (p.type === "ai") {
      this.push({ id: String(seq), seq, kind: "ai", sender, text: p.text, ai: p.ai, epoch, ts: p.ts, ...timed, ...recv });
      return;
    }
    const extra: Pick<ChatMessage, "re" | "at" | "all" | "th"> = {};
    if (p.re) extra.re = p.re;
    if (p.th) extra.th = p.th;
    if (p.at?.length) extra.at = p.at;
    // "@所有人" counts only from the owner and admins.
    if (p.all && hasAllTag(p.text) && ["owner", "admin"].includes(this.roles.get(sender) ?? "")) extra.all = true;
    this.push({ id: String(seq), seq, kind: "text", sender, text: p.text, epoch, ts: p.ts, ...timed, ...extra, ...recv });
  }

  /**
   * A to-do message. Any member may create a task, tick it and hand it on;
   * removing one is for whoever created it, the owner and admins. Changes
   * apply in log order, so all devices agree.
   */
  private applyTask(seq: number, sender: string, p: Extract<Payload, { type: "task" }>, at?: number) {
    const who = sender === this.name ? $t("你") : userToken(sender);
    const whom = (u: string) => (u === sender ? (u === this.name ? $t("自己@@你") : $t("自己")) : u === this.name ? $t("你@@宾语") : userToken(u));
    // The note stays in the chat for good, so it names the task only when the task does too.
    const title = (t: Task) => (t.expiresAt ? $t("一条待办") : $t("待办「{text}」", { text: shorten(t.text, 40) }));
    if (p.op === "add") {
      const t: Task = { id: String(seq), text: p.text, by: sender, ts: p.ts };
      if (p.to) t.to = p.to;
      if (p.src) t.src = p.src;
      // With a timer on, a to-do lives as long as a message would.
      const exp = effectiveTtl(p.exp, this.timer);
      if (exp) {
        const now = Date.now();
        t.expiresAt = Math.min(Number(at) || now, now) + exp * 1000;
        if (t.expiresAt <= now) return;
      }
      if (this.tasks.has(t.id) || !makeRoom(this.tasks)) return;
      this.tasks.set(t.id, t);
      this.system(seq, 0, t.to ? $t("{who}创建了{title}，交给{whom}", { who, title: title(t), whom: whom(t.to) }) : $t("{who}创建了{title}", { who, title: title(t) }));
      this.scheduleSweep();
    } else if (p.op === "set") {
      const t = this.tasks.get(p.id);
      if (!t) return;
      let n = 0;
      if (p.done !== undefined && p.done !== !!t.done) {
        if (p.done) t.done = { by: sender, ts: p.ts };
        else delete t.done;
        this.system(seq, n++, p.done ? $t("{who}完成了{title}", { who, title: title(t) }) : $t("{who}重新打开了{title}", { who, title: title(t) }));
      }
      if (p.to !== undefined && (p.to ?? undefined) !== t.to) {
        if (p.to) t.to = p.to;
        else delete t.to;
        this.system(seq, n++, p.to ? $t("{who}把{title}交给了{whom}", { who, title: title(t), whom: whom(p.to) }) : $t("{who}取消了{title}的负责人", { who, title: title(t) }));
      }
      if (!n) return;
    } else if (p.op === "del") {
      const t = this.tasks.get(p.id);
      const role = this.roles.get(sender);
      if (!t || (t.by !== sender && role !== "owner" && role !== "admin")) return;
      this.tasks.delete(t.id);
      this.system(seq, 0, $t("{who}删除了{title}", { who, title: title(t) }));
    } else {
      // From whoever added new members: only tasks this device has never
      // heard of, and none that claim to be newer than this very message.
      let n = 0;
      for (const t of p.tasks) {
        if (this.tasks.has(t.id) || Number(t.id) >= seq || (t.expiresAt && t.expiresAt <= Date.now()) || !makeRoom(this.tasks)) continue;
        this.tasks.set(t.id, t);
        n++;
      }
      if (!n) return;
      this.scheduleSweep();
    }
    this.save();
    this.onChange?.();
  }

  /** System notes for who (and which devices) joined / left in a commit. */
  private noteMembership(seq: number, by: string, before: Leaf[], byMe: boolean) {
    const after = this.leaves;
    const usersBefore = new Set(before.map((l) => l.user));
    const usersAfter = new Set(after.map((l) => l.user));
    const devBefore = new Set(before.map((l) => l.device));
    const devAfter = new Set(after.map((l) => l.device));
    const who = (u: string) => (u === this.name ? $t("你") : userToken(u));
    const whom = (u: string) => (u === this.name ? $t("你@@宾语") : userToken(u));
    let n = 1;
    let added = false;
    for (const u of usersAfter) if (!usersBefore.has(u)) (added = true), this.system(seq, n++, $t("{who} 邀请 {whom} 加入了群聊", { who: who(by), whom: whom(u) }));
    for (const l of after) {
      if (devBefore.has(l.device) || !usersBefore.has(l.user)) continue;
      added = true;
      this.system(seq, n++, l.user === this.name ? $t("你的一台新设备加入了群聊（它看不到之前的消息）") : $t("{user} 的一台新设备加入了群聊（它看不到之前的消息）", { user: userToken(l.user) }));
    }
    // New members and devices can't read earlier settings. When someone else
    // added them, the owner tells them again (the owner's own adds do this
    // in add() and syncDevices()).
    if (added && !byMe && this.role === "owner" && this.hasSettings) {
      this.updateSettings({}).catch((e) => this.log(`[${this.name}] resend settings: ${e}`));
    }
    // Same for the disappearing-message timer. (Their messages would still
    // disappear: every message carries its own timer, and the server deletes
    // the ciphertext. This is so they see the setting and follow it too.)
    if (added && !byMe && this.role === "owner" && this.timer) {
      this.resendTimer().catch((e) => this.log(`[${this.name}] resend timer: ${e}`));
    }
    // And for what is pinned.
    if (added && !byMe && this.role === "owner") this.resendPins().catch((e) => this.log(`[${this.name}] resend pins: ${e}`));
    // And the announcement.
    if (added && !byMe && this.role === "owner" && this.notice?.text) {
      this.resendNotice().catch((e) => this.log(`[${this.name}] resend notice: ${e}`));
    }
    // And the group's avatar (whoever added them sent the name, but only
    // the owner's and admins' word counts for the avatar).
    if (added && !byMe && this.role === "owner" && this.groupAvatar) {
      this.resendMeta().catch((e) => this.log(`[${this.name}] resend avatar: ${e}`));
    }
    // Nor anyone's display name: everyone introduces themselves again
    // (whoever added them already did, in afterAdd()).
    if (added && !byMe) this.scheduleProfile();
    for (const u of usersBefore) if (!usersAfter.has(u)) this.system(seq, n++, $t("{who} 把 {whom} 移出了群聊", { who: who(by), whom: whom(u) }));
    for (const l of before) {
      if (devAfter.has(l.device) || !usersAfter.has(l.user)) continue;
      this.system(seq, n++, l.user === this.name ? $t("你的一台设备已移出群聊") : $t("{user} 的一台设备已移出群聊", { user: userToken(l.user) }));
    }
  }

  private system(seq: number, n: number, text: string) {
    this.push({ id: `${seq}.${n}`, seq, kind: "system", sender: "", text, epoch: this.epoch, ts: Date.now() });
  }

  /**
   * Forward secrecy: zero keys once used. ts-mls states are immutable and
   * share buffers, so while one of our commits is in flight (its new state
   * was derived from an older state) we must not zero anything the pending
   * state may still reference. Found in this PoC: zeroing here breaks
   * decryption of previous-epoch messages after our commit is accepted.
   */
  private wipe(keys: Uint8Array[]) {
    if (this.pending.size > 0) this.deferredWipe.push(...keys);
    else keys.forEach(zeroOutUint8Array);
  }

  private push(m: ChatMessage) {
    if (this.messages.some((x) => x.id === m.id)) return;
    this.messages.push(m);
    this.unsaved.push(m);
    this.save();
    if (m.expiresAt !== undefined && m.expiresAt < this.sweepDue) this.scheduleSweep();
    this.onMessage?.(m);
  }

  /** Tell the group the timer again, unchanged (new members cannot read the earlier one). */
  private resendTimer(): Promise<void> {
    return this.enqueue(() => this.sendAppNow({ type: "timer", seconds: this.timer, ts: Date.now(), repeat: true }));
  }

  /** Settings differ from what a new member's client assumes, so they need telling. */
  private get hasSettings(): boolean {
    return this.aiEnabled || !!this.teamAi || this.editWindow !== EDIT_WINDOW_DEFAULT;
  }

  private resendNotice(): Promise<void> {
    const n = this.notice!;
    return this.enqueue(() => this.sendAppNow({ type: "notice", text: n.text, ts: n.ts, by: n.by, repeat: true }));
  }

  // ---- outgoing ------------------------------------------------------------

  /** Start the MLS group for a room we just created on the server (we are its only member). */
  createGroup(groupName: string) {
    return this.enqueue(async () => {
      if (this.state) throw new Error("already in a group");
      const kp = await this.device.newKeyPackage(); // our own leaf; never uploaded
      this.state = await createGroup({
        context: this.device.ctx,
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
  sendText(text: string, opts: { re?: string; at?: string[]; all?: boolean; th?: string } = {}): Promise<void> {
    const p: Extract<Payload, { type: "text" }> = { type: "text", text, ts: Date.now() };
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
    return this.enqueue(() => this.sendAppNow(p));
  }

  /** Whether `by` (owner or admin) may take back a message of `author`. */
  private canRecallOthers(by: string, author: string): boolean {
    const role = this.roles.get(by);
    return (role === "owner" || role === "admin") && by !== author && this.roles.get(author) !== "owner" && this.members.length > 2;
  }

  /** A message of this room as a quote (for a reply, or as the start of a thread). */
  private quote(id: string): Quote | undefined {
    const orig = this.messages.find((m) => m.id === id && m.kind !== "system");
    if (!orig) return undefined;
    const q: Quote = { id: orig.id, sender: orig.sender };
    if (orig.kind === "ai") q.ai = true;
    // With a timer on, the quote would keep the text past its time: id only.
    if (!this.timer && !orig.expiresAt) q.text = shorten(orig.kind === "file" ? fileLabel(orig) : orig.text, QUOTE_MAX);
    return q;
  }

  // ---- pins and favourites --------------------------------------------------------

  /** A message of this room as the copy that gets pinned (or kept as a favourite). */
  copyOf(id: string, max = PIN_TEXT_MAX): SavedDraft | undefined {
    const m = this.messages.find((x) => x.id === id && x.kind !== "system");
    if (!m || m.kind === "system") return undefined;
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
    return this.enqueue(() => this.sendAppNow({ type: "pin", on, item: draft, ts: Date.now() }));
  }

  /** Tell the group the pins again (new members and devices cannot read the earlier ones). */
  private async resendPins(): Promise<void> {
    // A few at a time: a favourite can hold a long text.
    for (let i = 0; i < this.pins.length; i += 8) {
      const list = this.pins.slice(i, i + 8);
      await this.enqueue(() => this.sendAppNow({ type: "pins", list, ts: Date.now() }));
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
    return this.enqueue(() => this.sendAppNow({ type: "task", ts: Date.now(), ...exp, ...op }));
  }

  /** Tick or untick a to-do, or give it to someone (`to: null` = nobody). */
  setTask(id: string, change: { done?: boolean; to?: string | null }): Promise<void> {
    const op = cleanTaskOp({ op: "set", id, ...change });
    if (!op || !this.tasks.has(id)) return Promise.reject(new Error($t("这条待办已经不在了")));
    return this.enqueue(() => this.sendAppNow({ type: "task", ts: Date.now(), ...op }));
  }

  /** Remove a to-do (its creator, the owner or an admin). */
  delTask(id: string): Promise<void> {
    const t = this.tasks.get(id);
    if (!t) return Promise.reject(new Error($t("这条待办已经不在了")));
    if (t.by !== this.name && !this.canManage) return Promise.reject(new Error($t("只有创建人、群主和管理员能删除待办")));
    return this.enqueue(() => this.sendAppNow({ type: "task", ts: Date.now(), op: "del", id }));
  }

  /** Hand the open to-dos to members who just joined (they cannot read the messages that created them). */
  private async syncTasks(): Promise<void> {
    let tasks = this.taskList.filter((t) => !t.done).slice(-TASKS_SYNC_MAX);
    while (tasks.length > 1 && JSON.stringify(tasks).length > 30_000) tasks = tasks.slice(1);
    if (!tasks.length) return;
    await this.enqueue(() => this.sendAppNow({ type: "task", ts: Date.now(), op: "sync", tasks }));
  }

  // ---- edit, recall, announcement ------------------------------------------------

  /** Whether I may still edit / recall this message (the group's time limit; owner and admins may recall others'). */
  can(action: "edit" | "recall", m: ChatMessage): boolean {
    if (m.kind === "system" || !this.state || this.removed) return false;
    const inTime = !this.editWindow || Date.now() - (m.recv ?? m.ts) < this.editWindow * 1000;
    if (m.sender === this.name) return inTime && (action === "recall" || m.kind === "text");
    return action === "recall" && this.canManage && this.roles.get(m.sender) !== "owner" && this.members.length > 2;
  }

  /** Change the text of a message of mine. Encrypted like any message; others see "已编辑". */
  editText(target: string, text: string, at: string[] = []): Promise<void> {
    const m = this.messages.find((x) => x.id === target);
    if (!m || m.kind !== "text" || m.sender !== this.name) return Promise.reject(new Error($t("这条消息不能编辑")));
    if (!this.can("edit", m)) return Promise.reject(new Error($t("发出超过 {limit}的消息不能再编辑", { limit: editWindowText(this.editWindow) })));
    if (!text.trim()) return Promise.reject(new Error($t("内容不能为空")));
    const p: Extract<Payload, { type: "edit" }> = { type: "edit", target, text, ts: Date.now() };
    const ids = cleanMentions(at);
    if (ids.length) p.at = ids;
    return this.enqueue(() => this.sendAppNow(p));
  }

  /** Take a message back: every device that has it replaces it with a note. */
  recall(target: string): Promise<void> {
    const m = this.messages.find((x) => x.id === target);
    if (!m || m.kind === "system") return Promise.reject(new Error($t("这条消息已经不在了")));
    if (!this.can("recall", m)) {
      return Promise.reject(new Error(m.sender === this.name ? $t("发出超过 {limit}的消息不能再撤回", { limit: editWindowText(this.editWindow) }) : $t("只有群主和管理员能撤回别人的消息")));
    }
    return this.enqueue(() => this.sendAppNow({ type: "recall", target, ts: Date.now() }));
  }

  /** Owner or admin: post the group's announcement (empty text takes it down). */
  setNotice(text: string): Promise<void> {
    if (!this.canManage) return Promise.reject(new Error($t("只有群主和管理员能发群公告")));
    const t = text.trim();
    if ([...t].length > NOTICE_MAX) return Promise.reject(new Error($t("群公告最多 {n} 字", { n: NOTICE_MAX })));
    return this.enqueue(() => this.sendAppNow({ type: "notice", text: t, ts: Date.now() }));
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
      await this.enqueue(() => this.sendAppNow({ type: "read", upTo, ts: Date.now() }));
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
    return this.enqueue(() => this.sendAppNow({ type: "ai", text, ai: meta, ts: Date.now() }));
  }

  /**
   * Send an attachment: encrypt it here with a fresh key, upload the
   * ciphertext to the room's file store, then send the key and name to the
   * group in an MLS message. Resolves once the message is on its way.
   */
  async sendFile(data: Uint8Array, name: string, mime = "", voice?: VoiceInfo): Promise<FileRef> {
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
      await this.enqueue(() => this.sendAppNow({ type: "file", file, ts: Date.now() }));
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
    return this.enqueue(() => this.sendAppNow({ type: "react", target, emoji: e, on, ts: Date.now() }));
  }

  /** Tell the room whether this device counts as away (see `away`). */
  setAway(away: boolean) {
    if (this.away === away) return;
    this.away = away;
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ t: "away", away }));
  }

  /** Rename the group. The name is encrypted like any message. */
  rename(name: string): Promise<void> {
    return this.enqueue(async () => {
      await this.sendAppNow({ type: "meta", name, ts: Date.now() });
    });
  }

  /**
   * Give the group an avatar (a picture already cropped and shrunk), or with
   * null take it away. Owner and admins. The picture is encrypted here; the
   * group gets its key inside MLS, like the name.
   */
  async setGroupAvatar(picture: Uint8Array | null): Promise<void> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能换群头像"));
    const avatar = picture ? await this.device.uploadAvatar(picture, this.room) : null;
    await this.enqueue(() => this.sendAppNow({ type: "meta", name: this.groupName, ts: Date.now(), avatar }));
    if (!avatar) await this.device.deleteAvatar(this.room).catch((e) => this.log(`[${this.name}] avatar: ${e}`));
  }

  /** The group's name and avatar again, for members and devices that just joined. */
  private resendMeta(): Promise<void> {
    return this.enqueue(() =>
      this.sendAppNow({ type: "meta", name: this.groupName, ts: Date.now(), repeat: true, ...(this.canManage ? { avatar: this.groupAvatar } : {}) }),
    );
  }

  /** A member's avatar as last announced in this group, if they have one. */
  avatarOf(user: string): AvatarRef | undefined {
    return this.profiles.get(user)?.avatar;
  }

  private async sendAppNow(payload: Payload, tries = 0) {
    if (!this.state || this.removed) throw new Error("not in a group");
    if (!this.ws || this.ws.readyState !== 1) throw new Error($t("没有连上服务器"));
    // Chat messages carry the timer they were sent under (receivers also
    // apply the group's, whichever is shorter).
    if ((payload.type === "text" || payload.type === "file" || payload.type === "ai") && payload.exp === undefined && this.timer) {
      payload = { ...payload, exp: this.timer };
    }
    if (payload.type === "task" && payload.op === "add" && payload.exp === undefined && this.timer) payload = { ...payload, exp: this.timer };
    const res = await createApplicationMessage({
      context: this.device.ctx,
      state: this.state,
      // Padded to a size bucket, so the ciphertext does not give away the length.
      message: pad(te.encode(JSON.stringify(payload))),
    });
    this.state = res.newState;
    this.wipe(res.consumed);
    const id = crypto.randomUUID();
    this.pendingApp.set(id, { payload, tries });
    const { token } = await this.sendToken();
    this.postSealed(id, this.epoch, toB64(encode(mlsMessageEncoder, res.message)), token);
    this.save();
    this.onChange?.();
  }

  /**
   * This epoch's send token: any member can derive it from MLS, the server
   * only knows its hash. Posting with it proves membership without saying
   * who is posting.
   */
  private async sendToken(state = this.state!): Promise<{ token: string; hash: string }> {
    const epoch = Number(state.groupContext.epoch);
    if (state === this.state && this.tokenCache?.epoch === epoch) return this.tokenCache;
    const raw = await mlsExporter(state.keySchedule.exporterSecret, "veil send token", new Uint8Array(), 32, this.device.impl);
    const t = { epoch, token: toB64(raw), hash: hex(sha256(raw)) };
    if (state === this.state) this.tokenCache = t;
    return t;
  }

  /**
   * Sealed sender: post the ciphertext without our login cookie. Our echo
   * comes back over the socket like everyone's; failures are handled here.
   */
  private postSealed(id: string, epoch: number, data: string, token: string, attempt = 0) {
    this.postChain = this.postChain.then(async () => {
      let status = 0;
      let body: { ok?: boolean; reason?: string; epoch?: number; error?: string } = {};
      try {
        const r = await fetch(this.api("/send"), {
          method: "POST",
          credentials: "omit",
          headers: { "content-type": "application/json" },
          // quiet: not a chat message (names, settings, timers), so nobody needs a notification.
          body: JSON.stringify({ id, epoch, data, token, quiet: !notifies(this.pendingApp.get(id)?.payload) }),
        });
        status = r.status;
        body = (await r.json().catch(() => ({}))) as typeof body;
        if (r.ok && body.ok) return;
      } catch (e) {
        // Network trouble: try the same ciphertext again a few times.
        if (attempt < 4 && this.pendingApp.has(id)) {
          setTimeout(() => this.postSealed(id, epoch, data, token, attempt + 1), 500 * 2 ** attempt);
          return;
        }
        this.log(`[${this.name}/${this.room}] sealed send failed: ${e}`);
      }
      await this.enqueue(() => this.sealedFailed(id, epoch, data, status, body));
    });
  }

  private async sealedFailed(id: string, epoch: number, data: string, status: number, body: { reason?: string; epoch?: number; error?: string }) {
    const p = this.pendingApp.get(id);
    if (!p) return;
    const tries = (p.tries ?? 0) + 1;
    if (body.reason === "no-token" && body.epoch === epoch && epoch === this.epoch && tries < 5) {
      // Nobody registered this epoch's token yet (a new room, or one from
      // before sealed sender). Register it over our socket, then post again.
      p.tries = tries;
      const t = await this.sendToken();
      // Not awaited here: the "ok" comes through this same queue.
      this.op({ t: "token", epoch, hash: t.hash }).then(
        () => this.postSealed(id, epoch, data, t.token),
        () => this.enqueue(() => this.sealedFailed(id, epoch, data, 0, {})),
      );
      return;
    }
    this.pendingApp.delete(id);
    if (body.reason === "stale-epoch" || body.reason === "no-token") {
      // The epoch moved on: re-encrypt once we have caught up.
      this.stats.appRejects++;
      if (tries < 10) this.enqueue(() => this.sendAppNow(p.payload, tries)).catch((e) => this.fail(e));
      return;
    }
    if (body.reason === "bad-token" && tries < 3) {
      // Someone registered a wrong token for this epoch. Start a new epoch
      // (our commit carries the right token) and send again after it.
      this.rotate()
        .catch((e) => this.fail(e))
        .finally(() => this.enqueue(() => this.sendAppNow(p.payload, tries)).catch((e) => this.fail(e)));
      return;
    }
    // Could not reach the server: keep it in the outbox, resent on the next connect.
    if (status === 0) {
      this.pendingApp.set(id, p);
      this.restoredOutbox.add(id);
      return;
    }
    this.save();
    this.onChange?.();
    this.fail(new Error(body.error ?? $t("发送失败（HTTP {status}）", { status })));
  }

  /** Send a request over the socket and wait for its "ok". */
  private op(msg: Record<string, unknown>): Promise<void> {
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
    const { kps, missing } = await this.device.claimKeyPackages(user, undefined, this.room);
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
   */
  private addAccepted(user: string, by: string) {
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
   */
  private async afterAdd() {
    if (this.groupName || (this.canManage && this.groupAvatar)) await this.resendMeta();
    if (this.role === "owner" && this.hasSettings) await this.updateSettings({});
    if (this.canManage && this.timer) await this.resendTimer();
    await this.resendPins();
    await this.syncTasks();
    if (this.canManage && this.notice?.text) await this.resendNotice();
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
      await this.enqueue(() => this.sendAppNow({ type: "profile", name: p.name, ts: p.ts, ...(p.avatar ? { avatar: p.avatar } : {}) }));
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
   */
  private scheduleProfile() {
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
          await this.syncOnce();
        } while (this.syncAgain);
      } finally {
        this.syncing = undefined;
      }
    })();
    return this.syncing;
  }

  private async syncOnce() {
    if (!this.state || this.removed || !this.connected) return;
    // Everyone the room lists as a member, including members whose devices
    // were all removed (they may have a new one now).
    const users = [...new Set([...this.members, ...this.roles.keys()])];
    const have = new Set(this.leaves.map((l) => l.device));
    const toAdd: { user: string; devices: string[] }[] = [];
    const revoked = new Set<string>();
    for (const u of users) {
      const d = await this.device.devicesOf(u);
      const missing = [...d.active.keys()].filter((id) => !have.has(id));
      if (missing.length) toAdd.push({ user: u, devices: missing });
      for (const id of d.revoked) {
        this.revokedDevices.add(id);
        if (have.has(id)) revoked.add(id);
      }
    }
    if (!toAdd.length && !revoked.size) return;
    const claimed: { user: string; device: string; kp: KeyPackage }[] = [];
    for (const a of toAdd) {
      try {
        const { kps } = await this.device.claimKeyPackages(a.user, a.devices, this.room);
        claimed.push(...kps.map((k) => ({ user: a.user, device: k.device, kp: k.kp })));
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
        // No key packages yet: the device announces itself again once it has some.
      }
    }
    if (!claimed.length && !revoked.size) return;
    let added = 0;
    await this.commit(async (state) => {
      // Re-check against the group as it is now: someone may have beaten us to it.
      const now = leavesOf(state);
      const present = new Set(now.map((l) => l.device));
      const adds = claimed.filter((c) => !present.has(c.device));
      const removeDevices = now.filter((l) => revoked.has(l.device) && l.device !== this.device.id).map(({ user, device }) => ({ user, device }));
      added = adds.length;
      if (!adds.length && !removeDevices.length) return null;
      return { proposals: [], adds, removeDevices };
    });
    if (added) await this.afterAdd();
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
    return this.enqueue(() => this.sendAppNow({ type: "settings", ai: change.ai ?? this.aiEnabled, team, ts: Date.now(), edit: change.edit ?? this.editWindow }));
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
   * Build a commit on the current epoch and ask the room to accept it.
   * If someone else's commit won the epoch, catch up and rebuild. `build`
   * may return null when, on the current state, there is nothing to do.
   */
  private commit(build: (s: ClientState) => Promise<Built | null>) {
    const run = async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const { done } = await this.enqueue(async () => {
          if (!this.state || this.removed) throw new Error("not in a group");
          const b = await build(this.state);
          if (!b) return { done: Promise.resolve({ ok: true } as Verdict) };
          const proposals = [...b.proposals];
          for (const a of b.adds ?? []) {
            proposals.push(await processKeyPackage({ context: this.device.ctx, state: this.state, keyPackage: a.kp }));
          }
          for (const r of b.removeDevices ?? []) {
            const leaf = leavesOf(this.state).find((l) => l.device === r.device);
            if (leaf) proposals.push(removeProposal(leaf.index));
          }
          const r = await createCommit({
            context: this.device.ctx,
            state: this.state,
            extraProposals: proposals,
            ratchetTreeExtension: true,
          });
          const id = crypto.randomUUID();
          const done = new Promise<Verdict>((resolve) =>
            this.pending.set(id, { resolve, newState: r.newState, consumed: r.consumed, before: this.leaves }),
          );
          const adds = (b.adds ?? []).map(({ user, device }) => ({ user, device }));
          const welcome = adds.length && r.welcome ? toB64(encode(mlsMessageEncoder, r.welcome)) : undefined;
          // The new epoch's send token (its hash), so members can post sealed right away.
          const { hash: token } = await this.sendToken(r.newState);
          this.stats.commitsSent++;
          try {
            this.send({
              t: "commit",
              id,
              epoch: this.epoch,
              data: toB64(encode(mlsMessageEncoder, r.commit)),
              welcome,
              adds,
              removes: b.removes ?? [],
              removeDevices: b.removeDevices ?? [],
              token,
            });
          } catch (e) {
            this.pending.delete(id);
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
    const p = this.commitLock.then(run);
    this.commitLock = p.catch(() => {});
    return p;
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

function parsePayload(bytes: Uint8Array): Payload {
  const v = JSON.parse(td.decode(unpad(bytes)));
  if (v?.type === "meta" && typeof v.name === "string") {
    return {
      type: "meta",
      name: v.name.slice(0, 100),
      ts: Number(v.ts) || 0,
      ...(v.avatar === null ? { avatar: null } : cleanAvatar(v.avatar) ? { avatar: cleanAvatar(v.avatar) } : {}),
      ...(v.repeat === true ? { repeat: true } : {}),
    };
  }
  if (v?.type === "ai" && typeof v.text === "string") {
    const a = v.ai ?? {};
    const ai: AiMeta = {
      model: String(a.model ?? "?").slice(0, 100),
      question: String(a.question ?? "").slice(0, AI_QUESTION_MAX),
      shared: Array.isArray(a.shared) ? a.shared.slice(0, AI_SHARED_MAX).map(String) : [],
    };
    return { type: "ai", text: v.text, ai, ts: Number(v.ts) || 0, ...expOf(v) };
  }
  if (v?.type === "profile") {
    const avatar = cleanAvatar(v.avatar);
    return { type: "profile", name: cleanDisplayName(v.name), ts: Number(v.ts) || 0, ...(avatar ? { avatar } : {}) };
  }
  if (v?.type === "read") return { type: "read", upTo: Math.max(0, Math.floor(Number(v.upTo)) || 0), ts: Number(v.ts) || 0 };
  if (v?.type === "timer") return { type: "timer", seconds: cleanTimer(v.seconds), ts: Number(v.ts) || 0, repeat: v.repeat === true };

  if (v?.type === "task") {
    const op = cleanTaskOp(v);
    return op ? { type: "task", ts: Number(v.ts) || 0, ...expOf(v), ...op } : { type: "unknown" };
  }
  if (v?.type === "settings") {
    return { type: "settings", ai: v.ai === true, team: cleanTeamAi(v.team), ts: Number(v.ts) || 0, ...(v.edit === undefined ? {} : { edit: cleanEditWindow(v.edit) }) };
  }
  if (v?.type === "pin") {
    const item = cleanSaved(v.item);
    return item ? { type: "pin", on: v.on !== false, item, ts: Number(v.ts) || 0 } : { type: "unknown" };
  }
  if (v?.type === "pins") {
    const list = (Array.isArray(v.list) ? v.list.slice(0, FAVS_MAX) : []).map(cleanSavedEntry).filter((x: Saved | null): x is Saved => !!x);
    return { type: "pins", list, ts: Number(v.ts) || 0 };
  }
  if (v?.type === "edit" || v?.type === "recall") {
    if (typeof v.target !== "string" || !/^\d{1,16}$/.test(v.target)) return { type: "unknown" };
    if (v.type === "recall") return { type: "recall", target: v.target, ts: Number(v.ts) || 0 };
    if (typeof v.text !== "string") return { type: "unknown" };
    const at = cleanMentions(v.at);
    return { type: "edit", target: v.target, text: v.text, ts: Number(v.ts) || 0, ...(at.length ? { at } : {}) };
  }
  if (v?.type === "notice") {
    const text = typeof v.text === "string" ? [...v.text.trim()].slice(0, NOTICE_MAX).join("") : "";
    const by = typeof v.by === "string" && /^[a-z0-9_-]{1,32}$/.test(v.by) ? v.by : undefined;
    return { type: "notice", text, ts: Number(v.ts) || 0, ...(v.repeat === true ? { repeat: true, by } : {}) };
  }
  if (v?.type === "react") {
    const emoji = cleanReaction(v.emoji);
    if (!emoji || typeof v.target !== "string" || !/^\d{1,16}$/.test(v.target)) return { type: "unknown" };
    return { type: "react", target: v.target, emoji, on: v.on !== false, ts: Number(v.ts) || 0 };
  }
  if (v?.type === "file") {
    const file = parseFileRef(v.file);
    if (file) return { type: "file", file, ts: Number(v.ts) || 0, ...expOf(v) };
    return { type: "text", text: $t("[无法识别的附件]"), ts: Number(v.ts) || 0, ...expOf(v) };
  }
  // A payload type from a newer version: skip it (not an empty bubble).
  if (typeof v?.type === "string" && v.type !== "text") return { type: "unknown" };
  const out: Extract<Payload, { type: "text" }> = { type: "text", text: String(v?.text ?? ""), ts: Number(v?.ts) || 0, ...expOf(v) };
  const re = cleanQuote(v?.re);
  if (re) out.re = re;
  const at = cleanMentions(v?.at);
  if (at.length) out.at = at;
  const th = cleanQuote(v?.th);
  if (th) out.th = th;
  if (v?.all === true) out.all = true;
  return out;
}

const expOf = (v: any): { exp?: number } => (cleanTimer(v?.exp) ? { exp: cleanTimer(v.exp) } : {});


const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function cleanTeamAi(t: any): TeamAi | null {
  if (!t || typeof t !== "object") return null;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
  const team: TeamAi = {
    provider: t.provider === "openai" ? "openai" : "anthropic",
    baseUrl: str(t.baseUrl, 300),
    model: str(t.model, 100),
    apiKey: str(t.apiKey, 500),
  };
  return team.model && team.apiKey ? team : null;
}

const msgKey = (room: string, m: ChatMessage) => `msg:${room}:${String(m.seq).padStart(12, "0")}.${m.id.split(".")[1] ?? ""}`;

function userOf(identity: Uint8Array): string {
  return decodeIdentity(identity)?.u ?? "?";
}

/** Every device in the group, with its MLS leaf index. */
function leavesOf(state: ClientState): Leaf[] {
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

/** What the room allowed a commit to change (server: worker.ts CommitChanges). */
export type CommitChanges = {
  adds: { user: string; device: string }[];
  removes: string[];
  removeDevices: { user: string; device: string }[];
};

/**
 * Does a commit's (decrypted) content stay within what the room allowed?
 * The room checks who may add and remove people, but it cannot read the
 * commit, only what the committer declared. Here every member checks that
 * the commit adds no device and removes no leaf beyond that declaration.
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
    return `proposal type ${p.proposalType} is not used by Veil`;
  }
  return null;
}

const removeProposal = (leafIndex: number) => ({ proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } }) as Proposal;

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
