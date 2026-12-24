// Closing what a signed-out account or device still has open: a WebSocket is
// checked when it connects, not after.
import type { Room } from "./room.js";
import type { Sync } from "./sync.js";

export interface ConnectionsEnv {
  DB: D1Database;
  ROOM: DurableObjectNamespace<Room>;
  SYNC: DurableObjectNamespace<Sync>;
}

/** Every group the account is in moves to a new epoch (room.ts locked()). */
export async function rotateRooms(env: ConnectionsEnv, user: string): Promise<void> {
  const rooms = await env.DB.prepare("SELECT room FROM room_members WHERE user=?").bind(user).all<{ room: string }>();
  for (let i = 0; i < rooms.results.length; i += 50) {
    await Promise.all(rooms.results.slice(i, i + 50).map((r) => env.ROOM.get(env.ROOM.idFromName(r.room)).locked(user).catch(() => {})));
  }
}

/** Close the account's connections, to its Sync object and to every group; with `device`, only that device's. */
export async function closeConnections(env: ConnectionsEnv, user: string, device?: string): Promise<void> {
  await env.SYNC.get(env.SYNC.idFromName(`sync:${user}`)).signedOut(device).catch(() => {});
  const rooms = await env.DB.prepare("SELECT room FROM room_members WHERE user=?").bind(user).all<{ room: string }>();
  for (let i = 0; i < rooms.results.length; i += 50) {
    await Promise.all(rooms.results.slice(i, i + 50).map((r) => env.ROOM.get(env.ROOM.idFromName(r.room)).signedOut(user, device).catch(() => {})));
  }
}
