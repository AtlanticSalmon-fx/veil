// What VeilClient (veil.ts) keeps on the device for a room, between page
// loads: the MLS group state, the read position and everything members told
// the group (names, settings, pins, to-dos, ...). The plaintext history is
// stored message by message beside it (msgKey). A new piece of room state
// that must survive a reload: a field in SavedRoom, and a line in each of
// restoreRoom() and snapshotRoom().
import { clientStateDecoder, clientStateEncoder, decode, encode } from "ts-mls";
import { fromB64, toB64 } from "../shared/b64.js";
import { cleanAvatar, type AvatarRef } from "../shared/avatar.js";
import type { Task } from "../shared/tasks.js";
import type { Hook } from "../shared/hook.js";
import type { Saved } from "./saved.js";
import type { VeilClient } from "./veil.js";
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
  /** Webhooks (with their keys), ids of notifications already shown, and notifications that wait for a key. */
  hooks?: Hook[];
  hookSeen?: string[];
  hookStash?: VeilClient["hookStash"];
};

/** Where a message of the history is stored (in log order). */
export const msgKey = (room: string, m: ChatMessage) => `msg:${room}:${String(m.seq).padStart(12, "0")}.${m.id.split(".")[1] ?? ""}`;

/** A room's saved state and history, read from the store before its client starts (VeilClient.init). */
export interface LoadedRoom {
  saved?: SavedRoom;
  messages: ChatMessage[];
}

/**
 * Every room saved on this device, with its history: two reads of the store
 * for all of them instead of two per room, so starting with many groups costs
 * about what starting with a few does (scripts/startup-bench.ts).
 */
export async function loadRooms(store: Store): Promise<Map<string, LoadedRoom>> {
  const [saved, msgs] = await Promise.all([store.list<SavedRoom>("room:"), store.list<ChatMessage>("msg:")]);
  const out = new Map<string, LoadedRoom>(saved.map(([k, v]) => [k.slice(5), { saved: v, messages: [] }]));
  for (const [k, m] of msgs) {
    // msg:<room>:<seq>.<id> (msgKey); keys come sorted, so each room's history is in order.
    const room = k.slice(4, k.lastIndexOf(":"));
    const r = out.get(room) ?? [...out].find(([id]) => k.startsWith(`msg:${id}:`))?.[1];
    // History imported for a room not saved here (yet): read by that room's own init().
    r?.messages.push(m);
  }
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
  c.hooks = new Map((saved.hooks ?? []).map((h) => [h.id, h]));
  c.hookSeen = saved.hookSeen ?? [];
  c.hookStash = saved.hookStash ?? [];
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
    hooks: [...c.hooks.values()],
    hookSeen: c.hookSeen,
    hookStash: c.hookStash,
    outbox: [...c.pendingApp].map(([id, p]) => ({ id, payload: p.payload })),
  };
}
