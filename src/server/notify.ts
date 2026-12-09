// Tell every room a user is in that their devices changed. Members' clients
// then add the new device to the MLS group, or remove the revoked one.
import type { Room } from "./worker.js";

export interface NotifyEnv {
  DB: D1Database;
  ROOM: DurableObjectNamespace<Room>;
}

export async function notifyRooms(env: NotifyEnv, user: string, revoked: string | null = null) {
  const rows = await env.DB.prepare("SELECT room FROM room_members WHERE user=?").bind(user).all<{ room: string }>();
  await Promise.all(
    rows.results.map((r) => env.ROOM.get(env.ROOM.idFromName(r.room)).devicesChanged(user, revoked).catch(() => {})),
  );
}
