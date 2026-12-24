// The rooms of this device (see ../session.ts): one VeilClient per room,
// kept in step with the server's list; which room is open and what has been
// read in it; read receipts and threads. Only the rooms in use are
// connected (lazy.ts).
import { markRaw } from "vue";
import type { ChatMessage, LoadedRoom, VeilClient } from "../../src/client/veil.js";
import type { RoomInfo } from "../../src/client/device.js";
import { forgetFile } from "../fileCache.js";
import { localNotify } from "../notify.js";
import { type RoomEntry, bump, device, mls, rooms, ui } from "./core.js";
import { hiddenFrom, mentionsMe } from "./views.js";
import { ensureDmPeers, refreshRoomInvites } from "./invites.js";
import { noteUnread } from "./ai.js";
import { lazy } from "./lazy.js";
import { watchChatFlags } from "./chatlist.js";
import { isSelf } from "./favorites.js";
/** `loaded`: its saved state and history, when already read (openLocal reads every room's at once). */
export async function ensureRoom(id: string, info?: RoomInfo, loaded?: LoadedRoom): Promise<RoomEntry> {
  let r = rooms.get(id);
  if (!r) {
    const { VeilClient } = await mls();
    if (rooms.has(id)) return ensureRoom(id, info);
    const client = markRaw(new VeilClient({ device: device!, room: id, autoReconnect: true }));
    client.onChange = bump;
    client.onMessage = (m) => {
      // Backlog arriving in the room that is already open (the page was just
      // loaded, or was in the background): still "unread" for the summary.
      if (ui.activeId === id && ui.unreadFrom[id] === undefined && m.kind !== "system" && m.sender !== client.name && (m.ts < Date.now() - 60_000 || document.visibilityState !== "visible")) {
        ui.unreadFrom[id] = ui.lastRead[id] ?? "";
      }
      bump();
      // Someone else's new message (not one replayed from the backlog).
      // A mention gets through even when the room is muted.
      if (m.kind !== "system" && m.sender !== client.name && !hiddenFrom(m) && m.ts > Date.now() - 60_000) localNotify(id, mentionsMe(m)).catch(() => {});
    };
    // A new announcement is for everyone: it gets through like a mention.
    client.onNotice = () => {
      bump();
      if (ui.activeId === id && document.visibilityState === "visible") markRead(id);
      else localNotify(id, true).catch(() => {});
    };
    // Another device of mine read this far: it is read here too.
    client.onSelfRead = (upTo) => {
      if (upTo <= (parseInt(ui.lastRead[id] ?? "", 10) || 0)) return;
      ui.lastRead[id] = String(upTo);
      device?.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
    };
    // Disappearing messages: their decrypted attachments go with them.
    client.onExpire = (gone) => gone.forEach((m) => m.file && forgetFile(m.file.id));
    lazy.add(client);
    r = { id, client, info };
    rooms.set(id, r);
    await client.init(loaded);
    if (!ui.roomIds.includes(id)) ui.roomIds.push(id);
  }
  if (info) {
    r.info = info;
    // At start (loaded), the infos come from what was saved: nothing to save.
    if (!loaded) saveRoomInfos();
  }
  // The room with only my own devices holds my favourites (see below).
  r.client.settlePair(r.info?.dm);
  r.client.personal = isSelf(r);
  if (r.client.personal && !r.client.onChats) watchChatFlags(r);
  return r;
}

let savedRooms = "";
/** What the server says about each group, kept for the next start: it draws the list before asking (openLocal). */
export function saveRoomInfos() {
  const json = JSON.stringify([...rooms.values()].flatMap((r) => (r.info ? [r.info] : [])));
  if (json === savedRooms || !device) return;
  savedRooms = json;
  device.store.put("ui:rooms", JSON.parse(json)).catch(() => {});
}

/** Sync with the server's list: new invites appear, removals are noticed. */
export async function refreshRooms(listed?: Promise<RoomInfo[]>) {
  if (!device) return;
  const list = await (listed ?? device.listRooms());
  const ids = new Set(list.map((r) => r.id));
  for (const info of list) {
    const isNew = !rooms.has(info.id);
    const r = await ensureRoom(info.id, info);
    // A group this device is not in yet (just added, or a new device):
    // connect for the Welcome. The others connect when they have news.
    if (isNew && !r.client.state) lazy.wake(info.id);
  }
  for (const r of rooms.values()) {
    if (!ids.has(r.id)) r.info = undefined;
  }
  saveRoomInfos();
  refreshRoomInvites().catch(() => {});
  ensureDmPeers();
  bump();
}

/** New group: a room on the server, then a one-member MLS group in it. */
export async function createRoom(name: string) {
  const id = await device!.createRoom();
  const r = await ensureRoom(id, { id, role: "owner", addedAt: Date.now(), owner: device!.name, memberCount: 1 });
  await r.client.connect();
  await r.client.createGroup(name);
  select(id);
  bump();
  return id;
}

export function select(id: string) {
  if (id) noteUnread(id);
  ui.activeId = id;
  lazy.setActive(id);
  history.replaceState(history.state, "", id ? `#${id}` : location.pathname + location.search);
  markRead(id);
}

export function markRead(id: string) {
  const c = rooms.get(id)?.client;
  const last = c?.messages.at(-1);
  queueReceipt(id);
  // The announcement sits at the top of the open room: it has been shown.
  const n = c?.notice?.seq ?? 0;
  if (n > (ui.noticeSeen[id] ?? 0)) {
    ui.noticeSeen[id] = n;
    device?.store.put("ui:noticeSeen", { ...ui.noticeSeen }).catch(() => {});
  }
  if (!last || ui.lastRead[id] === last.id) return;
  ui.lastRead[id] = last.id;
  device?.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
}

// ---- read receipts ------------------------------------------------------------------
//
// When a room is on screen, tell the group how far I have read: one small
// MLS message (VeilClient.sendRead), a moment after the last new message, so
// a burst of messages costs one receipt. Turned off, this device sends none
// and shows none.

const receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function queueReceipt(id: string) {
  if (!ui.receipts || receiptTimers.has(id)) return;
  receiptTimers.set(
    id,
    setTimeout(() => {
      receiptTimers.delete(id);
      const c = rooms.get(id)?.client;
      if (!c || !ui.receipts || ui.activeId !== id || document.visibilityState !== "visible") return;
      const last = [...c.messages].reverse().find((m) => m.kind !== "system" && m.sender !== c.name);
      if (last) c.sendRead(last.seq).catch((e) => console.warn("read receipt", e));
    }, 800),
  );
}

export async function setReceipts(on: boolean) {
  ui.receipts = on;
  await device!.store.put("ui:receipts", on);
  if (on && ui.activeId) queueReceipt(ui.activeId);
}

/** Who has read a message of mine (IDs); empty when receipts are off here. */
export function readersOf(c: VeilClient, m: ChatMessage): string[] {
  return ui.receipts ? c.readBy(m.seq, m.sender) : [];
}

// ---- threads --------------------------------------------------------------------------
//
// A thread hangs off one message; its replies show in the thread, not in the
// main chat. Which replies are new to me is kept on this device only.

/** Mark a thread read up to its newest reply. */
export function markThreadSeen(roomId: string, root: string) {
  const last = rooms.get(roomId)?.client.messages.findLast((m) => m.th?.id === root);
  const k = `${roomId}:${root}`;
  if (!last || (ui.threadSeen[k] ?? 0) >= last.seq) return;
  ui.threadSeen[k] = last.seq;
  device?.store.put("ui:threadSeen", { ...ui.threadSeen }).catch(() => {});
}

