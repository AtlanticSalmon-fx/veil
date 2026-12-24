// Favourites (see ../session.ts).
//
// My own copies of messages, in a room that holds only my devices (to the
// server: a one-to-one chat with myself). Same encryption as any group, and
// nobody else is in it; each of my devices gets the list when it joins.
import type { VeilClient } from "../../src/client/veil.js";
import { FAV_TEXT_MAX, type Saved } from "../../src/client/saved.js";
import { $t } from "../i18n/index.js";
import { type RoomEntry, bump, device, rooms, ui } from "./core.js";
import { ensureRoom, refreshRooms } from "./rooms.js";
import { roomTitle } from "./views.js";

/** The room of my own devices. Known on this device once it is (roster.ts); before that, what the server says, if nobody else is in it. */
export function isSelf(r: RoomEntry): boolean {
  const { only, members, name } = r.client;
  if (!r.info || only === null) return false;
  return only ? only.length === 1 : r.info.dm === name && members.every((u) => u === name);
}
export const selfRoom = () => [...rooms.values()].find(isSelf);

export function favorites(): Saved[] {
  void ui.tick;
  return [...(selfRoom()?.client.pins ?? [])].reverse();
}
export const isFavorite = (roomId: string, id: string) => (void ui.tick, !!selfRoom()?.client.pins.some((p) => p.room === roomId && p.id === id));

/**
 * "ready": this device can read and change the favourites. "none": I have
 * none yet. "waiting": another device of mine has them and has not let this
 * one in yet (it does when it is next online).
 */
export function favoritesState(): "ready" | "none" | "waiting" {
  void ui.tick;
  const r = selfRoom();
  return !r ? "none" : r.client.state && !r.client.removed ? "ready" : "waiting";
}

export async function openFavorites(fresh = false): Promise<VeilClient> {
  let r = fresh ? undefined : selfRoom();
  let created = false;
  if (!r) {
    const me = device!.name;
    const res = await device!.openDm(me, fresh);
    created = res.created;
    r = await ensureRoom(res.id, { id: res.id, role: "owner", addedAt: Date.now(), owner: me, memberCount: 1, dm: me });
  }
  const c = r.client;
  if (!c.connected) await c.connect();
  if (!c.state && created) await c.createGroup("", [c.name]);
  if (!c.state || c.removed) throw new Error($t("这台设备还没同步到你的收藏：你的另一台设备上线后会自动同步过来"));
  if (!isSelf(r)) throw new Error($t("服务器给出的房间里还有别人，没有把收藏放进去"));
  return c;
}

/** Keep a copy of a message as a favourite, or drop it. */
export async function setFavorite(roomId: string, id: string, on: boolean) {
  const from = rooms.get(roomId);
  const have = selfRoom()?.client.pins.find((p) => p.room === roomId && p.id === id);
  const item = on ? from?.client.copyOf(id, FAV_TEXT_MAX) : have;
  if (!item || !from) return;
  const c = await openFavorites();
  await c.keep(on ? { ...item, room: roomId, roomName: roomTitle(from) } : item, on);
  bump();
}
export async function dropFavorite(item: Saved) {
  await (await openFavorites()).keep(item, false);
}

/** No device of mine can read the old favourites any more: give them up and start empty. */
export async function restartFavorites() {
  await openFavorites(true);
  await refreshRooms();
}

