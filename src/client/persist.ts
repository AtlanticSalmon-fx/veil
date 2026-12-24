// What VeilClient (veil.ts) keeps on the device for a room, between page
// loads: the MLS group state, the read position and everything members told
// the group (names, settings, pins, to-dos, ...). The plaintext history is
// stored message by message beside it (msgKey). A new piece of room state
// that must survive a reload: a field in SavedRoom, and a line in each of
// restoreRoom() and snapshotRoom().
import { type SavedAdmission, loadAdmission, saveAdmission } from "./admit.js";
import { clientStateDecoder, clientStateEncoder, decode, encode } from "ts-mls";
import { fromB64, toB64 } from "../shared/b64.js";
import { cleanAvatar, type AvatarRef } from "../shared/avatar.js";
import type { Task } from "../shared/tasks.js";
import type { Hook } from "../shared/hook.js";
import type { Saved } from "./saved.js";
import type { VeilClient } from "./veil.js";
import * as older from "./older.js";
import * as searchIndex from "./searchIndex.js";
import { scheduleSweep } from "./timeline.js";
import type { Store } from "./store.js";
import { type ChatMessage, type Notice, type Payload, type Profile, type TeamAi, cleanEditWindow, cleanTimer } from "./messages.js";

export type SavedRoom = {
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
  /** The history may hold messages that disappear (absent: not known; older.ts looks). */
  timed?: boolean;
  /** Webhooks (with their keys), ids of notifications already shown, and notifications that wait for a key. */
  hooks?: Hook[];
  hookSeen?: string[];
  hookStash?: VeilClient["hookStash"];
  /** Members without a device in the group, and whom a one-to-one chat is for (roster.ts). */
  absent?: string[];
  only?: string[] | null;
  /** Who may be added without asking (admit.ts). */
  admission?: SavedAdmission;
};

/** Where a message of the history is stored (in log order). */
export const msgKey = (room: string, m: ChatMessage) => `msg:${room}:${String(m.seq).padStart(12, "0")}.${m.id.split(".")[1] ?? ""}`;

/**
 * How many messages of a room's history are read when it starts, and each
 * time the person scrolls further back (VeilClient.loadOlder). Reading and
 * decrypting the whole history at every start got slower with every message
 * kept (scripts/history-bench.ts).
 */
export const HISTORY_PAGE = 150;
/** More are read at start when that many are unread, up to this many. */
export const HISTORY_START_MAX = 1000;

/** A room's saved state and the newest part of its history, read from the store before its client starts (VeilClient.init). */
export interface LoadedRoom {
  saved?: SavedRoom;
  /** The newest messages, in log order. */
  messages: ChatMessage[];
  /** Store keys of the older messages, not read yet, in log order. */
  older?: string[];
}

/** The log seq in a message's store key (msgKey). */
export const keySeq = (k: string) => parseInt(k.slice(k.lastIndexOf(":") + 1), 10);
/** The room in a message's store key (room ids may contain ":"; the seq part never does). */
const keyRoom = (k: string) => k.slice(4, k.lastIndexOf(":"));

/**
 * Of a room's message keys (in order), read the newest: a page, or more
 * when more than that came after `readUpTo` (the last seq read here), so
 * the unread count and the summary of what is new see them all.
 */
export async function readTail(store: Store, keys: string[], readUpTo?: number): Promise<{ messages: ChatMessage[]; older: string[] }> {
  let i = Math.max(0, keys.length - HISTORY_PAGE);
  if (readUpTo !== undefined && readUpTo >= 0) {
    const floor = Math.max(0, keys.length - HISTORY_START_MAX);
    while (i > floor && keySeq(keys[i - 1]) > readUpTo) i--;
  }
  if (i >= keys.length) return { messages: [], older: keys };
  const want = new Set(keys.slice(i));
  // One read for the lot. (Only keys listed: one written meanwhile is already in memory.)
  const got = await store.range<ChatMessage>(keys[i], keys[keys.length - 1]);
  return { messages: got.filter(([k]) => want.has(k)).map(([, m]) => m), older: keys.slice(0, i) };
}

/** One room's saved history: the newest part, and the keys of the rest. */
export async function loadHistory(store: Store, room: string, readUpTo?: number) {
  const keys = (await store.keys(`msg:${room}:`)).filter((k) => keyRoom(k) === room);
  return readTail(store, keys, readUpTo);
}

/**
 * Every room saved on this device, with the newest part of its history:
 * the keys of all messages in one read (nothing decrypted), then one read
 * per room of just its newest messages. So starting costs about the same
 * with a few groups or many (scripts/startup-bench.ts), and with a short
 * history or a long one (scripts/history-bench.ts). `readUpTo`: per room,
 * the last seq read on this device.
 */
export async function loadRooms(store: Store, readUpTo?: Record<string, number> | Promise<Record<string, number>>): Promise<Map<string, LoadedRoom>> {
  const [saved, keys] = await Promise.all([store.list<SavedRoom>("room:"), store.keys("msg:")]);
  const byRoom = new Map<string, string[]>();
  for (const k of keys) {
    const room = keyRoom(k);
    const list = byRoom.get(room);
    if (list) list.push(k);
    else byRoom.set(room, [k]);
  }
  const marks = (await readUpTo) ?? {};
  const out = new Map<string, LoadedRoom>(saved.map(([k, v]) => [k.slice(5), { saved: v, messages: [] }]));
  // History imported for a room not saved here (yet) is read by that room's own init().
  await Promise.all(
    [...out].map(async ([id, r]) => {
      const { messages, older } = await readTail(store, byRoom.get(id) ?? [], marks[id]);
      r.messages = messages;
      r.older = older;
    }),
  );
  return out;
}

/** Put a saved room back into a client that is starting up. */
export function restoreRoom(c: VeilClient, saved: SavedRoom) {
  if (saved.state) {
    const s = decode(clientStateDecoder, fromB64(saved.state));
    if (!s) throw new Error("bad saved state");
    c.state = s;
  }
  c.since = saved.since;
  c.joinEpoch = saved.joinEpoch;
  c.removed = saved.removed;
  c.groupName = saved.name;
  c.groupAvatar = cleanAvatar(saved.avatar) ?? null;
  c.joinedAt = saved.joinedAt ?? 0;
  c.aiEnabled = !!saved.aiEnabled;
  c.teamAi = saved.teamAi ?? null;
  c.profiles = new Map(saved.profiles ?? []);
  c.profileSent = saved.profileSent ?? 0;
  c.timer = cleanTimer(saved.timer);
  c.reads = new Map(saved.reads ?? []);
  c.pins = (saved.pins ?? []).filter((p) => !(p.expiresAt !== undefined && p.expiresAt <= Date.now()));
  c.joinSeq = saved.joinSeq ?? 0;
  const nowT = Date.now();
  c.tasks = new Map((saved.tasks ?? []).filter((t) => !(t.expiresAt && t.expiresAt <= nowT)).map((t) => [t.id, t]));
  c.editWindow = cleanEditWindow(saved.editWindow);
  c.notice = saved.notice ?? null;
  c.timed = saved.timed;
  c.hooks = new Map((saved.hooks ?? []).map((h) => [h.id, h]));
  c.hookSeen = saved.hookSeen ?? [];
  c.hookStash = saved.hookStash ?? [];
  c.absent = new Set(saved.absent ?? []);
  c.absentUnknown = !!saved.state && !saved.absent;
  c.only = saved.only;
  c.admission = loadAdmission(saved.admission);
  for (const o of saved.outbox ?? []) {
    c.pendingApp.set(o.id, { payload: o.payload });
    c.restoredOutbox.add(o.id);
  }
}

/** The room as it is now, taken synchronously so the state and `since` always match. */
export function snapshotRoom(c: VeilClient): SavedRoom {
  return {
    state: c.state ? toB64(encode(clientStateEncoder, c.state)) : undefined,
    since: c.since,
    joinEpoch: c.joinEpoch,
    removed: c.removed,
    name: c.groupName,
    avatar: c.groupAvatar,
    joinedAt: c.joinedAt,
    aiEnabled: c.aiEnabled,
    teamAi: c.teamAi,
    profiles: [...c.profiles],
    profileSent: c.profileSent,
    timer: c.timer,
    reads: [...c.reads],
    pins: c.pins,
    joinSeq: c.joinSeq,
    tasks: [...c.tasks.values()],
    editWindow: c.editWindow,
    notice: c.notice,
    timed: c.timed,
    hooks: [...c.hooks.values()],
    hookSeen: c.hookSeen,
    hookStash: c.hookStash,
    absent: c.absentUnknown ? undefined : [...c.absent],
    only: c.only,
    admission: saveAdmission(c.admission),
    outbox: [...c.pendingApp].map(([id, p]) => ({ id, payload: p.payload })),
  };
}

/** Load saved state and history for a room (VeilClient.init). */
export async function initRoom(c: VeilClient, loaded?: LoadedRoom) {
  if (c.ownDevice) await c.device.init();
  const saved = loaded ? loaded.saved : await c.device.store.get<SavedRoom>(`room:${c.room}`);
  if (saved) restoreRoom(c, saved);
  // Only the newest part of the history (also history imported from
  // another of our devices before we joined); the rest is read when wanted.
  const hist = loaded ?? (await loadHistory(c.device.store, c.room));
  const all = hist.messages;
  c.older = hist.older ?? [];
  // Whatever disappeared while the page was closed goes before anyone sees it.
  const now = Date.now();
  const gone = all.filter((m) => m.expiresAt !== undefined && m.expiresAt <= now);
  for (const m of gone) await c.device.store.del(msgKey(c.room, m));
  searchIndex.dropped(c, gone.map((m) => m.id));
  c.messages = all.filter((m) => !gone.includes(m));
  await older.peekPins(c);
  // Older ones that disappear: found in the background, after starting.
  if (c.older.length && c.timed !== false) {
    const t = setTimeout(() => older.scanOlder(c).catch((e) => c.log(`[${c.name}/${c.room}] older history: ${e}`)), 3000);
    (t as { unref?: () => void }).unref?.();
  }
  // A long history from before the search index: indexed once, in the background.
  if (c.older.length) searchIndex.buildLater(c);
  scheduleSweep(c);
}

/** Save state + read position together, after the current step finishes (VeilClient.save). */
export function saveRoom(c: VeilClient) {
  if (c.saveQueued) return;
  c.saveQueued = true;
  c.saving = c.saving.then(async () => {
    c.saveQueued = false;
    // Snapshot synchronously so state and `since` always match.
    const rec = snapshotRoom(c);
    const msgs = c.unsaved.splice(0);
    // History first: if we stop in between, the next start replays from the
    // old position and rewrites the same keys, so nothing is lost.
    for (const m of msgs) await c.device.store.put(msgKey(c.room, m), m);
    await searchIndex.written(c, msgs);
    await c.device.store.put(`room:${c.room}`, rec);
  }).catch((e) => c.fail(e));
}
